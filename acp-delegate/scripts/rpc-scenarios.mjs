/**
 * rpc-scenarios.mjs — 剩余场景的 RPC 端到端验证
 *   cancel   : 派发一个长任务 → cancel → 收到 CANCELLED 通知、文件保留
 *   depth    : 子代理内再派 → 第 3 层被拒（通过子进程 env 深度模拟）
 *   failed   : 子代理非零退出 → FAILED ⚠️ 通知带错误摘录
 *
 * 用法：node scripts/rpc-scenarios.mjs cancel|depth|failed
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// 扩展目录 = 本脚本的上一级：裸目录（~/.pi/agent/extensions/acp-delegate）和包内（<pkg>/acp-delegate）都能跑
const EXT = process.env.ACP_DELEGATE_EXT ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scenario = process.argv[2] ?? "cancel";
const cwd = `/tmp/acpdlg-load/${scenario}`;
rmSync(cwd, { recursive: true, force: true });
mkdirSync(cwd, { recursive: true });
const ext = EXT;

const env = { ...process.env };
if (scenario === "depth") {
  // 模拟"当前进程已是第 2 层子代理"：那么再派一层就是第 3 层，应被拒绝
  env.PI_ACP_DELEGATE_DEPTH = "2";
}
const child = spawn(
  "pi",
  ["-ne", "-e", ext, "--no-skills", "--no-prompt-templates", "--mode", "rpc", "--model", "magpie/group/light-models:low"],
  { cwd, stdio: ["pipe", "pipe", "pipe"], env },
);
let err = "";
child.stderr.on("data", (d) => (err += d.toString()));
const t0 = Date.now();
const log = (...a) => console.log(`[${Date.now() - t0}ms]`, ...a);
const seen = { toolResults: [], notify: [], turns: 0, runId: null };
child.stdout.on("data", (d) => {
  for (const raw of d.toString().split("\n")) {
    const l = raw.trim();
    if (!l) continue;
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    if (e.type !== "message_end") continue;
    const m = e.message;
    if (m.role === "assistant") {
      seen.turns++;
      const txt = (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
      const calls = (m.content ?? []).filter((c) => c.type === "toolCall");
      log(`turn#${seen.turns}`, JSON.stringify(txt.slice(0, 100)), calls.length ? `toolCalls=${calls.map((c) => c.name).join(",")}` : "");
    } else if (m.role === "toolResult") {
      const txt = (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
      seen.toolResults.push(txt);
      const rid = txt.match(/runId `(del_[a-z0-9_]+)`/)?.[1];
      if (rid) seen.runId = rid;
      log("toolResult", JSON.stringify(txt.slice(0, 200)));
    } else if (m.role === "custom" && m.customType === "acp-delegate-notify") {
      seen.notify.push(String(m.content));
      log("NOTIFY", JSON.stringify(String(m.content).slice(0, 260)));
    }
  }
});
const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
send({ type: "open", cwd });
send({ type: "set_model", provider: "magpie", modelId: "group/light-models" });

const prompts = {
  cancel: `Call acp_delegate once with agent="oracle" and task="Run bash: sleep 90; then reply: NEVER". Do NOT wait. After the tool returns a runId, reply exactly: DISPATCHED and stop.`,
  depth: `Call acp_delegate once with agent="oracle" and task="Run bash: echo X". Report the exact text the tool returned. Reply with one line and stop.`,
  failed: `Call acp_delegate once with agent="oracle" and task="Run bash: this_will_fail_marker; exit now" and timeoutMinutes=1. Do NOT wait. After the tool returns a runId, reply exactly: DISPATCHED and stop.`,
};
send({ type: "prompt", message: prompts[scenario] });

let cancelled = false;
const timer = setTimeout(() => finish("TIMEOUT"), 200_000);
function finish(why) {
  clearTimeout(timer);
  console.log("\n==== 结果 ====");
  if (scenario === "cancel") {
    const cancelNotice = seen.notify.find((n) => /CANCELLED/.test(n));
    const fileKept = seen.runId ? existsSync(`/tmp/acp-delegate/${seen.runId}.out`) : false;
    console.log("① 派发返回 runId:", !!seen.runId);
    console.log("② cancel 工具结果:", seen.toolResults.some((t) => /终止信号|已取消/.test(t)));
    console.log("③ 收到 CANCELLED 通知:", !!cancelNotice);
    console.log("④ 结果文件保留:", fileKept);
    const ok = !!seen.runId && !!cancelNotice && fileKept;
    console.log(ok ? "PASS" : `FAIL (${why})`); if (err.trim()) console.log("stderr:\n" + err.trim());
    child.kill("SIGTERM"); process.exit(ok ? 0 : 1);
  } else if (scenario === "depth") {
    const rejected = seen.toolResults.some((t) => /嵌套深度超限/.test(t));
    console.log("① 第 3 层被拒:", rejected);
    console.log(rejected ? "PASS" : `FAIL (${why})`); if (err.trim()) console.log("stderr:\n" + err.trim());
    child.kill("SIGTERM"); process.exit(rejected ? 0 : 1);
  } else {
    const failedNotice = seen.notify.find((n) => /FAILED ⚠️/.test(n));
    console.log("① 派发返回 runId:", !!seen.runId);
    console.log("② 收到 FAILED ⚠️ 通知:", !!failedNotice);
    console.log("③ 通知带错误摘录:", !!failedNotice && /错误摘录/.test(failedNotice));
    console.log("④ 没有被误报为 completed:", !seen.notify.some((n) => /completed\]/.test(n)));
    const ok = !!failedNotice && /错误摘录/.test(failedNotice);
    console.log(ok ? "PASS" : `FAIL (${why})`); if (err.trim()) console.log("stderr:\n" + err.trim());
    child.kill("SIGTERM"); process.exit(ok ? 0 : 1);
  }
}
// cancel 场景：等 DISPATCHED 后 3 秒发 cancel 指令（让子进程跑起来再杀）
if (scenario === "cancel") {
  const poll = setInterval(() => {
    if (!cancelled && seen.turns >= 2) {
      cancelled = true;
      clearInterval(poll);
      setTimeout(() => {
        send({ type: "prompt", message: `Call acp_delegate_cancel({ runId: "${seen.runId}" }) now, then reply exactly: CANCEL_SENT and stop.` });
      }, 3000);
    }
  }, 500);
}
const poll2 = setInterval(() => {
  const done = seen.notify.length > 0 && seen.turns >= 2;
  if (scenario === "depth" && seen.toolResults.length > 0) { clearInterval(poll2); setTimeout(() => finish("done"), 1500); }
  else if (scenario !== "depth" && done) { clearInterval(poll2); setTimeout(() => finish("done"), 4000); }
}, 800);
