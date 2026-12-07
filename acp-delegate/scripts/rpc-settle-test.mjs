/**
 * rpc-settle-test.mjs — 验证 agent_before_settle 接管：RPC 宿主一收到 agent_settled 就关 stdin 的兼容性
 *
 * 模拟 nontica daemon 的行为：pi --mode rpc 派发一个异步子代理（不 wait），客户端在收到第一条
 * agent_settled 时立即 child.stdin.end()（旧 daemon 的关停边界）。修复后：
 *   - 主模型派发完要说 DISPATCHED 并停 → 以前此刻就会 settle；
 *   - 现在 before_settle handler 会阻塞到子代理终态，把完成通知以 custom_message entry
 *     （经 _commitBoundaryDrafts 持久化，RPC 事件流里表现为 entry_appended）+ continue:true
 *     注入新一轮，所以 agent_settled 不应该出现在通知之前；
 *   - 通知之后出现新的 agent_start，模型读到子代理结果（含 SETTLE_OK），然后才 agent_settled
 *     → 关 stdin → 有序退出；
 *   - 等待期间 stdout 有周期性 extension_ui_request(method=setStatus) 心跳（子代理任务带 sleep 70，
 *     保证至少一次 60s 心跳）。
 *
 * 已知（pi 1.8.0 实测）：boundary 注入的 custom_message 不产生 message_start/message_end
 * （continue 走 runContinuation，注入的消息已在上下文里，不再重发），
 * 所以通知的观察点用 entry_appended，不用 message_end role=custom。
 *
 * 用法：node scripts/rpc-settle-test.mjs   （需要能连到模型；全程约 2~3 分钟）
 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// 扩展目录 = 本脚本的上一级：裸目录（~/.pi/agent/extensions/acp-delegate）和包内（<pkg>/acp-delegate）都能跑
const EXT = process.env.ACP_DELEGATE_EXT ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cwd = "/tmp/acpdlg-load/settle";
rmSync(cwd, { recursive: true, force: true });
mkdirSync(cwd, { recursive: true });

// 子代理任务带 sleep 70：派发后主模型立刻说完，等待窗口 ≥70s，足以观察到 ≥1 次 60s 心跳
const task = "Run bash: sleep 70 && echo SETTLE_OK; then reply exactly: SETTLE_OK";

const child = spawn(
  "pi",
  ["-ne", "-e", EXT, "--no-skills", "--no-prompt-templates", "--mode", "rpc", "--model", "magpie/group/light-models:low"],
  { cwd, stdio: ["pipe", "pipe", "pipe"] },
);
let stderr = "";
child.stderr.on("data", (d) => (stderr += d.toString()));

const seen = {
  toolResult: null,      // 派发回执（含 runId）
  dispatched: false,     // 第一轮模型回复 DISPATCHED
  settledAt: null,       // 第一条 agent_settled 的时间戳
  stdinClosedAt: null,   // 我们关 stdin 的时间戳
  notifyEntry: null,     // entry_appended 的 acp-delegate-notify custom_message
  notifyBeforeSettled: false, // 通知是否先于 agent_settled 到达
  notifyAt: null,
  newAgentStart: false,  // 通知之后出现的新 agent_start
  heartbeatCount: 0,     // setStatus 心跳条数
  heartbeatsAt: [],      // 心跳到达时间
  finalText: "",         // 最后一条 assistant 文本
  readResult: false,     // 新一轮里模型读到了子代理结果（参考项，不参与判定）
  runId: null,
};
let notifySeen = false;
let stdinClosed = false;
const t0 = Date.now();
const log = (...a) => console.log(`[${Date.now() - t0}ms]`, ...a);

child.stdout.on("data", (d) => {
  for (const raw of d.toString().split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }

    // 心跳：setStatus 走 extension_ui_request（不进会话文件、不进 LLM 上下文）
    if (e.type === "extension_ui_request" && e.method === "setStatus" && e.statusKey === "acp-delegate" && e.statusText) {
      seen.heartbeatCount += 1;
      seen.heartbeatsAt.push(Date.now() - t0);
      log("heartbeat setStatus:", JSON.stringify(e.statusText));
      continue;
    }

    // 通知注入：before_settle 路径经 boundary drafts 持久化，事件流里是 entry_appended
    if (e.type === "entry_appended" && e.entry?.type === "custom_message" && e.entry?.customType === "acp-delegate-notify") {
      notifySeen = true;
      seen.notifyEntry = e.entry;
      seen.notifyAt = Date.now() - t0;
      seen.notifyBeforeSettled = seen.settledAt === null;
      const content = typeof e.entry.content === "string" ? e.entry.content : JSON.stringify(e.entry.content);
      log("NOTIFY entry_appended:", JSON.stringify(content.slice(0, 220)));
      continue;
    }

    if (e.type === "agent_start") {
      if (notifySeen) seen.newAgentStart = true;
      log("agent_start", notifySeen ? "(after notify)" : "");
    } else if (e.type === "agent_settled") {
      log("agent_settled");
      // 模拟 daemon：一收到 agent_settled 立即关 stdin（只有第一次关）
      if (!stdinClosed) {
        stdinClosed = true;
        seen.settledAt = Date.now() - t0;
        seen.stdinClosedAt = seen.settledAt;
        child.stdin.end();
      }
    } else if (e.type === "message_end") {
      const m = e.message;
      if (m.role === "assistant") {
        const txt = (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
        const calls = (m.content ?? []).filter((c) => c.type === "toolCall");
        log(`assistant: ${JSON.stringify(txt.slice(0, 120))}${calls.length ? ` toolCalls=${calls.map((c) => c.name).join(",")}` : ""}`);
        if (/DISPATCHED/.test(txt)) seen.dispatched = true;
        if (txt.trim()) seen.finalText = txt;
      } else if (m.role === "toolResult") {
        const txt = (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
        log("toolResult:", JSON.stringify(txt.slice(0, 150)));
        if (/SETTLE_OK/.test(txt)) seen.readResult = true;
        const rid = txt.match(/runId `(del_[a-z0-9_]+)`/)?.[1];
        if (rid && /后台运行中/.test(txt)) {
          seen.toolResult = txt;
          seen.runId = rid;
        }
      }
    }
  }
});

const send = (o) => {
  if (stdinClosed) return; // stdin 已关就不再写（不该发生：写只会发生在关之前）
  child.stdin.write(JSON.stringify(o) + "\n");
};
send({ type: "set_model", provider: "magpie", modelId: "group/light-models" });
send({
  type: "prompt",
  message:
    `Call acp_delegate exactly once with agent="oracle" and task=${JSON.stringify(task)}. ` +
    "Do NOT call acp_delegate_wait. After the tool returns a runId, reply with exactly one line: DISPATCHED and stop. " +
    "Later, when a completion notification arrives, read the result file it names and report the sub-agent's final reply verbatim.",
});

// 总时限：派发(~30s) + 子代理 sleep 70 + 回复(~30s) + 注入轮(~60s) + 余量
const limit = 360_000;
const timer = setTimeout(() => finish("TIMEOUT"), limit);
let finished = false;
function finish(why) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  console.log("\n==== 结果 ====");
  console.log("① 通知先于 agent_settled 到达（pi 没有提前 settle）:", !!seen.notifyEntry && seen.notifyBeforeSettled,
    `notify@${seen.notifyAt}ms settled@${seen.settledAt}ms`);
  console.log("② 收到 acp-delegate-notify 注入（entry_appended custom_message）:", !!seen.notifyEntry);
  // ③ 的硬性部分是机制：通知 entry 带着该 runId、通知后开了新轮、新轮给出了回复。
  // 模型是否真的 read 结果文件属于模型行为（light-models 偶尔只回"已完成"），只作为参考行打印，不参与判定。
  const notifyHasRun = !!seen.notifyEntry && String(seen.notifyEntry.content ?? "").includes(seen.runId ?? "\u0000");
  const turnAfterNotify = seen.finalText.trim().length > 0 && seen.settledAt !== null && !!seen.notifyEntry;
  console.log("③ 通知后出现新 agent_start 且新一轮给出回复:", notifyHasRun && seen.newAgentStart && turnAfterNotify,
    notifyHasRun ? "" : "(通知 entry 不含 runId)", JSON.stringify(seen.finalText.slice(0, 100)));
  console.log("   （参考）模型是否读到/提到了子代理结果:", /SETTLE_OK/.test(seen.finalText) || seen.readResult);
  console.log("④ 等待期间有 setStatus 心跳（≥1 次）:", seen.heartbeatCount >= 1, `count=${seen.heartbeatCount} at=[${seen.heartbeatsAt.join(",")}]ms`);
  if (!seen.toolResult || !seen.dispatched) console.log("   （前置检查）派发回执:", !!seen.toolResult, "DISPATCHED:", seen.dispatched);
  if (stderr.trim()) console.log("stderr:\n" + stderr.trim());
  const ok = !!seen.toolResult && seen.dispatched && !!seen.notifyEntry && seen.notifyBeforeSettled && notifyHasRun && seen.newAgentStart && turnAfterNotify && seen.heartbeatCount >= 1;
  console.log(ok ? "PASS" : `FAIL (${why})`);
  try { child.kill("SIGTERM"); } catch {}
  process.exit(ok ? 0 : 1);
}

// 收尾条件：通知之后已有新一轮回复，且已经 settle（stdin 已关）。
// 再等几秒让退出落定，然后判定。
const poll = setInterval(() => {
  if (notifySeen && seen.finalText.trim() && seen.settledAt !== null) {
    clearInterval(poll);
    setTimeout(() => finish("done"), 3000);
  }
}, 1000);
