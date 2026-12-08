/**
 * rpc-async-test.mjs — 用 pi 的 RPC 模式验证异步链路
 *
 * 做什么：起一个 pi --mode rpc 子进程，发一条"派发后立刻停"的提示，然后持续读事件直到：
 *   ① 看到工具结果里返回 runId（异步派发成功，父没有阻塞）
 *   ② 看到父模型回复 DISPATCHED（第一轮结束）
 *   ③ 看到一条 customType=acp-delegate-notify 的消息（完成通知注入）
 *   ④ 看到由通知触发的第二轮 assistant 回复（triggerTurn 生效）
 * 任何一步超时都算失败并打印已收到的事件。
 *
 * 通知的观察点有两个（命中任一即可）：
 *   - entry_appended 的 custom_message：主模型空闲时走 agent_before_settle 的 entries 注入（RPC 宿主下的主路径；
 *     pi 1.8 对 boundary 注入的消息只发 entry_appended，不发 message_start/end）；
 *   - message_end role=custom：主模型还在忙时走 Notifier.flush() 的 sendMessage(steer)。
 *
 * 用法：node scripts/rpc-async-test.mjs [role] [task]
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// 扩展目录 = 本脚本的上一级：裸目录（~/.pi/agent/extensions/acp-delegate）和包内（<pkg>/acp-delegate）都能跑
const EXT = process.env.ACP_DELEGATE_EXT ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
const role = process.argv[2] ?? "oracle";
const task = process.argv[3] ?? "Run bash: echo ASYNC_OK; then reply with exactly: ORACLE_DONE";
const cwd = "/tmp/acpdlg-load/rpc";
rmSync(cwd, { recursive: true, force: true });
mkdirSync(cwd, { recursive: true });

const ext = EXT;
const child = spawn(
  "pi",
  ["-ne", "-e", ext, "--no-skills", "--no-prompt-templates", "--mode", "rpc", "--model", "magpie/group/light-models:low"],
  { cwd, stdio: ["pipe", "pipe", "pipe"] },
);
let stderr = "";
child.stderr.on("data", (d) => (stderr += d.toString()));

const seen = { toolResult: null, dispatched: false, notify: null, secondTurn: false, turns: 0 };
const t0 = Date.now();
const limit = 240_000;

child.stdout.on("data", (d) => {
  for (const raw of d.toString().split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "entry_appended" && e.entry?.type === "custom_message" && e.entry?.customType === "acp-delegate-notify") {
      // before_settle 路径：通知作为 boundary entry 持久化，只发 entry_appended
      console.log(`[${Date.now() - t0}ms] NOTIFY entry_appended: ${JSON.stringify(String(e.entry.content).slice(0, 220))}`);
      seen.notify = e.entry;
    } else if (e.type === "message_end") {
      const m = e.message;
      if (m.role === "assistant") {
        seen.turns += 1;
        const txt = (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
        const calls = (m.content ?? []).filter((c) => c.type === "toolCall");
        console.log(`[${Date.now() - t0}ms] assistant turn#${seen.turns}: ${JSON.stringify(txt.slice(0, 120))}${calls.length ? ` toolCalls=${calls.map((c) => c.name).join(",")}` : ""}`);
        if (/DISPATCHED/.test(txt)) seen.dispatched = true;
        if (seen.notify && seen.turns >= 2) seen.secondTurn = true;
      } else if (m.role === "toolResult") {
        const txt = (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
        console.log(`[${Date.now() - t0}ms] toolResult: ${JSON.stringify(txt.slice(0, 160))}`);
        if (/runId `del_/.test(txt) && /后台运行中/.test(txt)) seen.toolResult = txt;
      } else if (m.role === "custom") {
        console.log(`[${Date.now() - t0}ms] custom(${m.customType}): ${JSON.stringify(String(m.content).slice(0, 220))}`);
        if (m.customType === "acp-delegate-notify") seen.notify = m;
      } else if (m.role === "user") {
        console.log(`[${Date.now() - t0}ms] user: ${JSON.stringify(String(m.content?.[0]?.text ?? "").slice(0, 80))}`);
      }
    } else if (e.type === "agent_end" || e.type === "agent_settled") {
      console.log(`[${Date.now() - t0}ms] ${e.type}`);
    }
  }
});

const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
send({ type: "open", cwd });
send({ type: "set_model", provider: "magpie", modelId: "group/light-models" });
send({
  type: "prompt",
  message: `Call acp_delegate exactly once with agent="${role}" and task=${JSON.stringify(task)}. Do NOT call acp_delegate_wait. After the tool returns a runId, reply with exactly one line: DISPATCHED and stop.`,
});

const timer = setTimeout(() => finish("TIMEOUT"), limit);

/**
 * ⑤ 提示词下沉（阶段 1）：子代理的系统提示里不该有 acp-delegate-notifications section。
 * 子代理进程同样加载了本扩展，但 before_agent_start 在深度 >0 时必须跳过注入——
 * 那段说明讲的是"怎么等通知、怎么重派失败 run"，全是主会话的事，还会暗示子代理可以派发。
 * 从工具结果里的 .out 路径推出同名 .session.jsonl，读它的 system message sections。
 */
function subagentSystemSections() {
  const out = seen.toolResult.match(/结果文件: (\S+\.out)/)?.[1];
  if (!out) return null;
  const session = out.replace(/\.out$/, ".session.jsonl");
  try {
    for (const line of readFileSync(session, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (e.message?.role === "system" && e.message.sections) return Object.keys(e.message.sections);
    }
  } catch { /* 还没落盘 */ }
  return null;
}
function finish(why) {
  clearTimeout(timer);
  const sections = subagentSystemSections();
  const noNotifySection = sections !== null && !sections.includes("acp-delegate-notifications");
  const ok = seen.toolResult && seen.dispatched && seen.notify && seen.secondTurn && noNotifySection;
  console.log("\n==== 结果 ====");
  console.log("① 异步立即返回 runId:", !!seen.toolResult);
  console.log("② 第一轮 DISPATCHED:", seen.dispatched);
  console.log("③ 完成通知注入:", !!seen.notify);
  console.log("④ 通知触发第二轮:", seen.secondTurn);
  console.log("⑤ 子代理系统提示无 acp-delegate-notifications:", noNotifySection, sections ? `sections=${sections.join(",")}` : "(子会话未落盘)");
  if (stderr.trim()) console.log("stderr:\n" + stderr.trim());
  console.log(ok ? "PASS" : `FAIL (${why})`);
  child.kill("SIGTERM");
  process.exit(ok ? 0 : 1);
}
// 第二轮结束（agent_settled 且已满足 ④）即收工
const poll = setInterval(() => {
  if (seen.secondTurn) { clearInterval(poll); setTimeout(() => finish("done"), 1500); }
}, 500);
