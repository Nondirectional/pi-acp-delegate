/**
 * rpc-widget-test.mjs — 用 pi 的 RPC 模式验证 widget 内容
 *
 * 做什么：起一个 pi --mode rpc，派一个会跑几秒的子代理，截获扩展 UI 请求（extension_ui_request）里的
 * setWidget 调用，断言：
 *   ① widgetPlacement 是 belowEditor（编辑器下方、状态栏上方）
 *   ② 至少有一次推送的行里同时含 角色名 / 任务标题 / 时长（数字+s 或 m）
 *   ③ run 结束后收到一次 widgetLines=undefined 的清空
 * RPC 下 setWidget 只认字符串数组（走 extension_ui_request），验的是 widgetLines() 的纯文本路径；
 * TUI 的组件工厂路径（着色/缓存）由 selftest 的 widgetSegments 用例 + 人工 /acp-fleet 覆盖。
 *
 * 用法：node scripts/rpc-widget-test.mjs
 * 退出码：0 全部通过；1 任一项失败/超时。
 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const EXT = process.env.ACP_DELEGATE_EXT ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cwd = "/tmp/acpdlg-load/rpc-widget";
rmSync(cwd, { recursive: true, force: true });
mkdirSync(cwd, { recursive: true });

const child = spawn(
  "pi",
  ["-ne", "-e", EXT, "--no-skills", "--no-prompt-templates", "--mode", "rpc", "--model", "magpie/group/light-models:low"],
  { cwd, stdio: ["pipe", "pipe", "pipe"] },
);
let stderr = "";
child.stderr.on("data", (d) => (stderr += d.toString()));

const seen = { pushes: [], cleared: false, toolResult: null, notified: false };
const t0 = Date.now();
const limit = 240_000;
const el = () => `[${Date.now() - t0}ms]`;

child.stdout.on("data", (d) => {
  for (const raw of d.toString().split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "extension_ui_request" && e.method === "setWidget" && e.widgetKey === "acp-delegate") {
      if (e.widgetLines === undefined || e.widgetLines === null) {
        if (seen.pushes.length > 0) seen.cleared = true;
        console.log(`${el()} setWidget → 清空 (placement=${e.widgetPlacement})`);
      } else {
        seen.pushes.push({ lines: e.widgetLines, placement: e.widgetPlacement });
        console.log(`${el()} setWidget ↓ placement=${e.widgetPlacement}\n${e.widgetLines.map((l) => "    │ " + l).join("\n")}`);
      }
    } else if (e.type === "message_end" && e.message?.role === "toolResult") {
      const txt = (e.message.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
      if (/runId `del_/.test(txt) && /后台运行中/.test(txt)) seen.toolResult = txt;
    } else if (e.type === "message_end" && e.message?.role === "custom" && e.message.customType === "acp-delegate-notify") {
      seen.notified = true;
    }
  }
});

const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
send({ type: "open", cwd });
send({ type: "set_model", provider: "magpie", modelId: "group/light-models" });
// 让子代理至少跑几秒（sleep 6），保证 widget 至少被推一两次且时长列有值
send({
  type: "prompt",
  message:
    'Call acp_delegate exactly once with agent="oracle" and task="Run bash: sleep 6 && echo WIDGET_OK; then reply exactly: DONE". ' +
    "Do NOT call acp_delegate_wait. After the tool returns a runId, reply with exactly one line: DISPATCHED and stop.",
});

const timer = setTimeout(() => finish("TIMEOUT"), limit);
function finish(why) {
  clearTimeout(timer);
  const checks = [
    ["① placement = belowEditor", seen.pushes.length > 0 && seen.pushes.every((p) => p.placement === "belowEditor")],
    [
      "② 行里含角色 / 任务标题 / 时长",
      seen.pushes.some((p) => {
        const all = p.lines.join("\n");
        return /oracle/.test(all) && /WIDGET_OK|sleep/.test(all) && /\b\d+(s|m\d*s?)\b/.test(all) && /运行中/.test(all);
      }),
    ],
    ["③ run 结束后清空 widget", seen.cleared],
    ["④ 异步派发返回 runId", !!seen.toolResult],
    ["⑤ 完成通知注入", seen.notified],
  ];
  console.log("\n==== 结果 ====");
  let ok = true;
  for (const [name, pass] of checks) {
    console.log(`${pass ? "✓" : "✗"} ${name}`);
    if (!pass) ok = false;
  }
  if (stderr.trim()) console.log("stderr:\n" + stderr.trim().slice(-1500));
  console.log(ok ? "PASS" : `FAIL (${why})`);
  child.kill("SIGTERM");
  process.exit(ok ? 0 : 1);
}
// 收到完成通知后再给 1.5s 让清空推送到达
const poll = setInterval(() => {
  if (seen.notified) {
    clearInterval(poll);
    setTimeout(() => finish("done"), 1500);
  }
}, 500);
