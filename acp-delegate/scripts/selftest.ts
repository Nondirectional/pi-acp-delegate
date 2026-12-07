/**
 * selftest.ts — 不调模型的自检
 *   node --import tsx scripts/selftest.ts   （没装 tsx 时用 pi 的 jiti：见下方 piSelftest）
 * 覆盖：配置解析、模型拼接、角色发现、事件解析、通知去重、闸门。
 */
import { resolvePolicy, resolveRunModel, formatModelArg, resolveWaitTimeoutMs, resolvePerCallTimeoutMs, splitModelSpec } from "../config.ts";
import { discoverAgents, findAgent, installBuiltinAgents } from "../agents.ts";
import { applyEventLine, newEventState, assistantText } from "../events.ts";
import { Gate, taskTitle, buildChildEnv, buildPiArgs } from "../runner.ts";
import { formatRunSection, alreadyDelivered, Notifier } from "../notify.ts";
import { orderRuns } from "../fleet.ts";
import type { Policy } from "../config.ts";
import type { Runner, DelegateRun } from "../runner.ts";

let fails = 0;
function eq(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fails++; console.error("✗", name, "\n   got ", JSON.stringify(got), "\n   want", JSON.stringify(want)); }
  else console.log("✓", name);
}

// config
eq("policy 默认", resolvePolicy({}), { maxDepth: 2, syncTimeoutMs: 300000, idleTimeoutMs: 300000, asyncTimeoutMs: 1800000, maxConcurrent: Infinity, notifyIfRead: "skip", fleetShortcut: "ctrl+alt+d", notifyCoalesceMs: 300 });
eq("policy env 覆盖", resolvePolicy({ PI_ACP_DELEGATE_MAX_DEPTH: "3", PI_ACP_DELEGATE_ASYNC_TIMEOUT_MINUTES: "0", PI_ACP_DELEGATE_MAX_CONCURRENT: "2" }).maxDepth, 3);
eq("policy 0 关闭", resolvePolicy({ PI_ACP_DELEGATE_ASYNC_TIMEOUT_MINUTES: "0" }).asyncTimeoutMs, null);
eq("policy 非法回退", resolvePolicy({ PI_ACP_DELEGATE_MAX_DEPTH: "abc" }).maxDepth, 2);
eq("splitModelSpec 后缀", splitModelSpec("magpie/group/light-models:max"), { model: "magpie/group/light-models", thinking: "max" });
eq("resolveRunModel input 优先", formatModelArg(resolveRunModel({ model: "a/b:high" }, { model: "c/d", thinking: "low" }, "e/f")), "a/b:high");
eq("resolveRunModel 角色优先于父", formatModelArg(resolveRunModel({}, { model: "c/d", thinking: "low" }, "e/f")), "c/d:low");
eq("resolveRunModel 继承父模型不继承 thinking", resolveRunModel({}, {}, "e/f"), { model: "e/f", thinking: undefined });
eq("resolveRunModel thinkingLevel 参数", resolveRunModel({ thinkingLevel: "high" }, {}, "e/f"), { model: "e/f", thinking: "high" });
eq("resolveRunModel off 原样保留（本机默认 max，不传等于没关）", resolveRunModel({ thinkingLevel: "off" }, {}, "e/f"), { model: "e/f", thinking: "off" });
	eq("formatModelArg off 拼后缀", formatModelArg({ model: "e/f", thinking: "off" }), "e/f:off");
eq("waitTimeout 秒纠偏", resolveWaitTimeoutMs(180), 180000);
eq("waitTimeout 毫秒直通", resolveWaitTimeoutMs(5000), 5000);
eq("perCall 0 关闭", resolvePerCallTimeoutMs(0, 1000), null);
eq("perCall 非法回退", resolvePerCallTimeoutMs(-1, 1000), 1000);
// R4：所有配置项可用环境变量覆盖
eq("env notifyIfRead", resolvePolicy({ PI_ACP_DELEGATE_NOTIFY_IF_READ: "always" }).notifyIfRead, "always");
eq("env notifyIfRead 非法回退", resolvePolicy({ PI_ACP_DELEGATE_NOTIFY_IF_READ: "maybe" }).notifyIfRead, "skip");
eq("env fleetShortcut 空串禁用", resolvePolicy({ PI_ACP_DELEGATE_FLEET_SHORTCUT: "" }).fleetShortcut, "");
eq("env notifyCoalesceMs", resolvePolicy({ PI_ACP_DELEGATE_NOTIFY_COALESCE_MS: "50" }).notifyCoalesceMs, 50);

// agents
installBuiltinAgents();
const agents = discoverAgents(process.cwd());
eq("发现 5 个内置角色", agents.map(a => a.name).sort(), ["oracle", "planner", "researcher", "reviewer", "worker"]);
eq("reviewer 工具白名单", findAgent(agents, "reviewer")?.tools, ["read", "bash", "grep", "find", "ls"]);
eq("worker 无白名单", findAgent(agents, "worker")?.tools, undefined);
eq("reviewer 模型", findAgent(agents, "reviewer")?.model, "magpie/group/light-models");
eq("大小写不敏感", findAgent(agents, "Reviewer")?.name, "reviewer");
eq("角色提示词非空", (findAgent(agents, "reviewer")?.systemPrompt.length ?? 0) > 100, true);

// events
const st = newEventState();
let out = "";
let act = "";
const sink = { out: { write: (c: string) => { out += c; } }, activity: { write: (c: string) => { act += c; } } };
applyEventLine(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "你好" } }), st, sink);
applyEventLine(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "c0", toolName: "read" } }), st, sink);
applyEventLine(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", id: "c0", name: "read", arguments: { path: "x.ts" } } } }), st, sink);
applyEventLine(JSON.stringify({ type: "message_update", usage: { input: 10, output: 2, cacheRead: 1, cacheWrite: 0, totalTokens: 13, cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 } } }), st, sink);
applyEventLine(JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "最终回复" }] }] }), st, sink);
eq("流式 delta 写入 out", out, "你好");
eq("agent_end 权威全文", st.finalText, "最终回复");
eq("usage 累加", st.usage.totalTokens, 13);
eq("activity 记了工具调用", act.includes("read(path=\"x.ts\")"), true);
// 1.8 真实事件样本：toolcall_start 字段是 toolName；参数在 toolcall_end.toolCall.arguments 里才完整
{
  const s2 = newEventState(); let a2 = "";
  const k2 = { out: { write: () => {} }, activity: { write: (c: string) => { a2 += c; } } };
  applyEventLine(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "c1", toolName: "ls" } }), s2, k2);
  applyEventLine(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", id: "c1", name: "ls", arguments: { path: "/tmp" } } } }), s2, k2);
  eq("toolcall_start 用 toolName", s2.lastActivity.includes("ls"), true);
  eq("toolcall_end 记完整调用", a2.includes("ls(path=\"/tmp\")"), true);
  eq("工具名不是问号", !/→ \?/.test(a2), true);
}
eq("非 JSON 行不崩", applyEventLine("some warning text", st, sink), false);
eq("assistantText 跳过 thinking", assistantText({ content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "y" }] }), "y");

// gate
const g = new Gate(() => 1);
const order: string[] = [];
eq("gate 立即启动", g.launchOrQueue("a", () => order.push("a")), true);
eq("gate 超额排队", g.launchOrQueue("b", () => order.push("b")), false);
g.release();
eq("gate release 后 FIFO 启动", order, ["a", "b"]);

// notify 格式
const run: any = { runId: "del_t1", agent: "reviewer", title: "评审 X", status: "failed", exitCode: 1, outFile: "/tmp/x.out", state: { errors: ["boom"] }, stderrTail: "" };
eq("failed 头", formatRunSection(run).split("\n")[0], "[acp_delegate FAILED ⚠️] **reviewer** (runId `del_t1`, exit 1)");
run.status = "completed"; run.exitCode = 0; run.injected = true;
eq("alreadyDelivered", alreadyDelivered(run).includes("不重复正文"), true);
eq("taskTitle 跳过协议行", taskTitle("Active task: x\n\n真正标题"), "真正标题");
eq("orderRuns 运行中在前", orderRuns([{ status: "completed", startedAt: 1, finishedAt: 5 } as any, { status: "running", startedAt: 2 } as any]).map(r => r.status), ["running", "completed"]);

// child env：深度传播 + 清父会话 id（曾经因 spec.maxDepth 不存在把 "undefined" 写进 env）
{
  const env = buildChildEnv({ agentName: "oracle", systemPrompt: "", cwd: "/tmp", depth: 2, childSync: false, sync: false, maxDepth: 2 });
  eq("child env depth", env.PI_ACP_DELEGATE_DEPTH, "2");
  eq("child env maxDepth 是数字", env.PI_ACP_DELEGATE_MAX_DEPTH, "2");
  eq("child env 清掉父 session id", env.PI_SESSION_ID, undefined);
// argv 必须带 --session：新 run 用 runId 同名文件，续跑用旧文件。
// （曾经因为 SpawnSpec.sessionFile 被删、spawn 没把 run.sessionFile 传回去，新 run 静默落到默认 session 目录，resume 链路断）
{
  const base = { agentName: "oracle", systemPrompt: "x", cwd: "/tmp", depth: 1, childSync: false, sync: false, maxDepth: 2 };
  const a1 = buildPiArgs(base, "/tmp/del_a.session.jsonl");
  eq("新 run argv 带 --session", a1.includes("--session") && a1[a1.indexOf("--session") + 1] === "/tmp/del_a.session.jsonl", true);
  const a2 = buildPiArgs({ ...base, resumeSessionFile: "/tmp/del_old.session.jsonl" }, "/tmp/del_b.session.jsonl");
  eq("续跑 argv 的 --session 是旧文件", a2[a2.indexOf("--session") + 1] === "/tmp/del_old.session.jsonl", true);
  eq("不带 --session-dir（已废弃用法）", a2.includes("--session-dir"), false);
}
}

// notifier 竞态：run 结束入队 → 同一 tick 被 wait 取走 → flush 时不得再注入
{
  const sent: string[] = [];
  const fakePi = { sendMessage: (m: { content: string }) => { sent.push(m.content); } } as never;
  const policy = resolvePolicy({});
  const mk = (id: string) => ({ runId: id, agent: "oracle", title: "t", status: "completed", exitCode: 0, outFile: "/x/" + id, state: { errors: [] }, stderrTail: "" }) as unknown as DelegateRun;
  const r1 = mk("del_a"), r2 = mk("del_b");
  const runner = { runs: new Map([["del_a", r1], ["del_b", r2]]), undelivered: () => [] } as unknown as Runner;
  const n = new Notifier(fakePi, runner, policy);
  n.enqueue(r1); n.enqueue(r2);
  r1.consumed = true; // wait 抢先取走
  n.flush();
  eq("flush 跳过已 consumed 的 run", sent.length, 1);
  eq("通知只含未取走的 run", sent[0]?.includes("del_b") && !sent[0]?.includes("del_a"), true);
  eq("已注入标记", [r1.injected, r2.injected], [undefined, true]);
}
// flush 发送失败：batch 与 lost 都要放回队列，不能丢
{
  let fail = true;
  const fakePi = { sendMessage: () => { if (fail) throw new Error("boom"); } } as never;
  const mk = (id: string) => ({ runId: id, agent: "oracle", title: "t", status: "completed", exitCode: 0, outFile: "/x/" + id, state: { errors: [] }, stderrTail: "" }) as unknown as DelegateRun;
  const a = mk("del_x"), b = mk("del_y");
  b.notifyQueued = false; // 假装 b 是上一轮丢的（undelivered）
  const runner = { runs: new Map([["del_x", a], ["del_y", b]]), undelivered: () => [b] } as unknown as Runner;
  const n = new Notifier(fakePi, runner, resolvePolicy({}));
  n.enqueue(a);
  n.flush();
  eq("发送失败：batch 放回队列", a.notifyQueued, true);
  eq("发送失败：lost 也放回队列", b.notifyQueued, true);
  eq("发送失败：无人被标 injected", [a.injected, b.injected], [undefined, undefined]);
  fail = false; n.flush();
  eq("重试后两者都注入", [a.injected, b.injected], [true, true]);
}
// markRead 只认 .out；读 .activity 不算看到结论
{
  const fakePi = { sendMessage: () => {} } as never;
  const r = { runId: "del_z", agent: "oracle", title: "t", status: "completed", exitCode: 0, finishedAt: 1, outFile: "/x/del_z.out", activityFile: "/x/del_z.activity", state: { errors: [] }, stderrTail: "" } as unknown as DelegateRun;
  const runner = { runs: new Map([["del_z", r]]), undelivered: () => [] } as unknown as Runner;
  const n = new Notifier(fakePi, runner, resolvePolicy({}));
  eq("读 activity 不抑制", n.markRead("/x/del_z.activity", 100), false);
  eq("读 activity 不记 readAt（不是结果文件）", r.readAt, undefined);
  eq("读 out 且 completed 抑制", n.markRead("/x/del_z.out", 101), true);
  const r2 = { ...r, runId: "del_w", outFile: "/x/del_w.out", status: "failed", readAt: undefined, readSuppressed: undefined } as DelegateRun;
  const n2 = new Notifier(fakePi, { runs: new Map([["del_w", r2]]), undelivered: () => [] } as unknown as Runner, resolvePolicy({}));
  eq("failed 永不抑制", n2.markRead("/x/del_w.out", 102), false);
  const r3 = { ...r, runId: "del_v", outFile: "/x/del_v.out", readAt: undefined, readSuppressed: undefined } as DelegateRun;
  const n3 = new Notifier(fakePi, { runs: new Map([["del_v", r3]]), undelivered: () => [] } as unknown as Runner, resolvePolicy({}));
  eq("命令含 runId 但不含 .out 路径 → 不标", n3.markReadByCommand('grep foo /tmp/acp-delegate/del_v.activity'), false);
  eq("cat .out → 标", n3.markReadByCommand("cat /x/del_v.out"), true);
}

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
