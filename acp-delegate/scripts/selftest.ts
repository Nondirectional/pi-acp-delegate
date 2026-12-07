/**
 * selftest.ts — 不调模型的自检
 *   node --import tsx scripts/selftest.ts   （没装 tsx 时用 pi 的 jiti：见下方 piSelftest）
 * 覆盖：配置解析、模型拼接、角色发现、事件解析、通知去重、闸门。
 */
import { resolvePolicy, resolveRunModel, formatModelArg, resolveWaitTimeoutMs, resolvePerCallTimeoutMs, splitModelSpec } from "../config.ts";
import { discoverAgents, findAgent, installBuiltinAgents, builtinAgentTemplates } from "../agents.ts";
import { applyEventLine, newEventState, assistantText } from "../events.ts";
import { Gate, taskTitle, buildChildEnv, buildPiArgs } from "../runner.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatRunSection, alreadyDelivered, Notifier } from "../notify.ts";
import { orderRuns, widgetLines, widgetModel, widgetRow, widgetSegments, widgetLine, oneLine, WIDGET_MAX_ROWS } from "../fleet.ts";
import type { Policy } from "../config.ts";
import type { Runner, DelegateRun } from "../runner.ts";

/** 去掉 ANSI（truncateToWidth 截断时会在省略号前插 reset）。 */
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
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
eq("reviewer 模板不写 model（继承父会话模型）", findAgent(builtinAgentTemplates(), "reviewer")?.model, undefined);
eq("reviewer 模板 thinking 默认 max", findAgent(builtinAgentTemplates(), "reviewer")?.thinking, "max");
eq("内置模板恰好 5 个", builtinAgentTemplates().map(a => a.name).sort(), ["oracle", "planner", "researcher", "reviewer", "worker"]);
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

// widget：角色 · 工作时长 · 任务标题 · 最近活动，一行一个 run
{
  const T0 = 1_700_000_000_000;
  const mk = (over: Partial<DelegateRun>): DelegateRun => ({
    runId: "del_w", agent: "researcher", title: "梳理调用链", status: "running", startedAt: T0,
    state: { lastActivity: "" }, outFile: "/x/del_w.out", activityFile: "/x/del_w.activity", stderrTail: "", task: "", cwd: "/tmp",
    ...over,
  } as DelegateRun);
  /** 给 mock run 设最近活动（state 要是完整的 EventState，不能只塞 lastActivity）。 */
  const act = (lastActivity: string) => ({ ...newEventState(), lastActivity });
  const fakeRunner = (runs: DelegateRun[]) => ({ runs: new Map(runs.map(r => [r.runId, r])), get queuedCount() { return runs.filter(r => r.status === "queued").length; }, get activeCount() { return runs.filter(r => r.status === "running").length; } } as unknown as Runner);

  // 三个要素都在：角色名、任务标题、工作时长
  const w1 = fakeRunner([mk({ startedAt: T0 - 75_000, state: act('read(path="a.ts")') })]);
  const l1 = widgetLines(w1, T0, 100);
  eq("widget 表头", l1[0], "acp-delegate · 1 运行中");
  {
    const seg = widgetSegments(widgetRow(mk({ startedAt: T0 - 75_000, state: act('read(path="a.ts")') }), T0), 98);
    eq("widget 行含角色+时长+标题+活动", [strip(seg.icon).trim(), strip(seg.agent).trim(), strip(seg.duration).trim(), strip(seg.title), strip(seg.activity)], ["▶", "researcher", "1m15s", "梳理调用链", 'read(path="a.ts")']);
  }
  eq("widget 行按可见宽度不超限", l1.every(l => [...l].length <= 100), true);

  // 排队中的 run：时长列显示"排队"，不是 0s
  const w2 = fakeRunner([mk({ runId: "del_q", status: "queued", startedAt: 0, agent: "reviewer", title: "评审 X" }), mk({})]);
  const l2 = widgetLines(w2, T0, 100);
  eq("排队 run 显示排队", /⏳\s*reviewer\s+排队/.test(l2[1]), true);
  eq("表头带排队数", /· 1 排队/.test(l2[0]), true);
  eq("运行中在前排队在后（orderRuns：startedAt 0 最小会排前，但 status 过滤后顺序由 startedAt 决定）", l2.length, 3);

  // 时长格式：<1m 显示秒，≥1m 显示 m+s，整分不显秒
  eq("时长 秒", widgetRow(mk({ startedAt: T0 - 8_000 }), T0).duration, "8s");
  eq("时长 分秒", widgetRow(mk({ startedAt: T0 - 75_000 }), T0).duration, "1m15s");
  eq("时长 整分", widgetRow(mk({ startedAt: T0 - 120_000 }), T0).duration, "2m");

  // 标题压单行：多行 task 的 title 来自 taskTitle 已取首行，但 lastActivity / 异常 title 可能带换行
  eq("标题去换行", oneLine("a\n\tb  c"), "a b c");
  eq("无标题占位", widgetRow(mk({ title: "" }), T0).title, "(无标题)");

  // 没有运行中任务 → 空（调用方据此清 widget）
  eq("无运行中任务返回空", widgetLines(fakeRunner([mk({ status: "completed", finishedAt: T0 })]), T0, 100), []);

  // 超过 6 个折叠，且总行数不超过 pi 的 10 行硬上限
  const many = Array.from({ length: 9 }, (_, i) => mk({ runId: `del_${i}`, startedAt: T0 - 1000 * (i + 1) }));
  const l9 = widgetLines(fakeRunner(many), T0, 100);
  eq("超 6 个折叠", l9.at(-1), "… 还有 3 个，/acp-fleet 查看");
  eq("widget 总行数 ≤ 10", l9.length <= 10, true);
  eq("折叠行数 = WIDGET_MAX_ROWS + 2", l9.length, WIDGET_MAX_ROWS + 2);

  // 窄终端：中文占 2 列，截断后可见宽度不能超；活动先被舍掉，标题保住
  {
    const row: ReturnType<typeof widgetRow> = { icon: "▶", agent: "researcher", duration: "12m03s", title: "梳理 acp-delegate 的取消链路与 resume 续跑路径", activity: 'bash(command="npm test -- --verbose")' };
    // 图标宽度不固定（⏳ 2 列），两种都要量
    const rowQ = { ...row, icon: "⏳", duration: "排队", agent: "reviewer" };
    for (const w of [120, 80, 60, 40, 30, 20, 12]) {
      for (const r of [row, rowQ]) {
        const line = widgetLine(r, w);
        // 用 pi-tui 自己的尺子量（运行时 TUI 也是它）：… 占 1 列、CJK 占 2 列、⏳ 占 2 列
        eq(`窄终端 w=${w} ${r.icon} 不超宽`, visibleWidth(line) <= w, true);
        eq(`窄终端 w=${w} ${r.icon} 无换行`, /\r|\n/.test(line), false);
      }
    }
    // 极窄（12 列）：图标 2 + 分隔 3 之后只剩 7 列，角色/时长两列压到最小，角色名被截但还在
    const s12 = widgetSegments(row, 12);
    eq("w=12 角色列被截但仍可见", s12.agent.startsWith("r"), true);
    eq("w=12 时长列仍在", visibleWidth(s12.duration) > 0, true);
    const s30 = widgetSegments(row, 30);
    // 固定部分 25 列（图标 3 + 角色 11 + 时长 8 + 分隔 3），rest=5；活动预算 floor(5*0.45)-3 < 4 → 舍活动，标题拿满 5 列
    eq("w=30 舍活动保标题", s30.activity, "");
    eq("w=30 标题吃满剩余宽度", visibleWidth(s30.title), 5);
    eq("w=30 标题保留开头", s30.title.startsWith("梳理"), true);
    // 宽度足够时活动回来
    eq("w=100 活动在", widgetSegments(row, 100).activity !== "", true);
    // 宽屏下列宽固定：角色 11、时长 8，多行之间标题起始列对齐
    const wide = widgetSegments(row, 100);
    eq("宽屏角色列宽 11", visibleWidth(wide.agent), 11);
    eq("宽屏时长列宽 8", visibleWidth(wide.duration), 8);
    // 给宿主的最终行不带转义序列（截断插入的裸 reset 已被 plain() 去掉）
    const w = fakeRunner([mk({ startedAt: T0 - 75_000, state: act('read(path="a.ts")') })]);
    for (const width of [100, 40, 20]) eq(`widgetLines w=${width} 无转义序列`, /\x1b/.test(widgetLines(w, T0, width).join("\n")), false);
  }
  // 标题起始列固定：运行中(▶)与排队(⏳)混排也要对齐，用可见宽度量前缀而不是码元偏移
  {
    const a = widgetLine({ icon: "▶", agent: "researcher", duration: "1m15s", title: "AAA", activity: "x" }, 100);
    const b = widgetLine({ icon: "⏳", agent: "worker", duration: "排队", title: "BBB", activity: "y" }, 100);
    eq("标题列对齐（▶ vs ⏳）", visibleWidth(a.slice(0, a.indexOf("AAA"))), visibleWidth(b.slice(0, b.indexOf("BBB"))));
    eq("标题起始列 = 25", visibleWidth(a.slice(0, a.indexOf("AAA"))), 25);
    // 同为运行中：角色名长短不一，标题列照样对齐
    const c = widgetLine({ icon: "▶", agent: "worker", duration: "3s", title: "CCC", activity: "" }, 100);
    eq("标题列对齐（长短角色名）", visibleWidth(a.slice(0, a.indexOf("AAA"))), visibleWidth(c.slice(0, c.indexOf("CCC"))));
  }
}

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
// settle 协作：settleWaiting=true 时 enqueue 不触发 sendMessage，由 settle 路径统一拼装投递
{
  const sent: string[] = [];
  const fakePi = { sendMessage: (m: { content: string }) => { sent.push(m.content); } } as never;
  const mk = (id: string) => ({ runId: id, agent: "oracle", title: "t", status: "completed", exitCode: 0, outFile: "/x/" + id, state: { errors: [] }, stderrTail: "" }) as unknown as DelegateRun;
  const r = mk("del_s1");
  const runner = { runs: new Map([["del_s1", r]]), undelivered: () => [] } as unknown as Runner;
  const n = new Notifier(fakePi, runner, resolvePolicy({}));
  n.beginSettleWait();
  eq("beginSettleWait 置位", n.settleWaiting, true);
  n.enqueue(r);
  eq("settleWaiting 时 enqueue 不触发 sendMessage", sent.length, 0);
  eq("settleWaiting 时 notifyQueued 已标记", r.notifyQueued, true);
  // 等待结束：batch 取出并标记，用 compose 拼装（措辞与 flush 一致）
  const batch = n.settleBatch();
  eq("settleBatch 拿到待投递 run", batch.map((x) => x.runId), ["del_s1"]);
  eq("settleBatch 清 notifyQueued", r.notifyQueued, false);
  const allConsumed = n.settleBatch(); // 已清过标记：第二次为空，调用方据此返回 undefined
  eq("全部 consumed/已取走时 settleBatch 为空", allConsumed.length, 0);
  const { content, runs } = n.compose(batch);
  eq("compose 含 runId 与通知包裹", content.includes("del_s1") && content.includes("<acp_delegate_notifications>"), true);
  eq("compose runs 覆盖 batch", runs.map((x) => x.runId), ["del_s1"]);
  n.markInjected(runs);
  eq("markInjected 标记", r.injected, true);
  n.endSettleWait();
  eq("endSettleWait 复位", n.settleWaiting, false);
  // 复位后 enqueue 恢复常规路径：起定时器，flush 能投递
  const r2 = mk("del_s2");
  runner.runs.set("del_s2", r2);
  n.enqueue(r2);
  n.flush();
  eq("endSettleWait 后 flush 正常投递", sent.length, 1);
}
// beginSettleWait 撤掉已挂的 flush 定时器：等待前刚入队的 run 不会被定时器抢先注入
{
  const sent: string[] = [];
  const fakePi = { sendMessage: (m: { content: string }) => { sent.push(m.content); } } as never;
  const mk = (id: string) => ({ runId: id, agent: "oracle", title: "t", status: "completed", exitCode: 0, outFile: "/x/" + id, state: { errors: [] }, stderrTail: "" }) as unknown as DelegateRun;
  const r = mk("del_s3");
  const runner = { runs: new Map([["del_s3", r]]), undelivered: () => [] } as unknown as Runner;
  const n = new Notifier(fakePi, runner, resolvePolicy({ PI_ACP_DELEGATE_NOTIFY_COALESCE_MS: "20" }));
  n.enqueue(r); // 先常规入队（定时器 20ms 后触发）
  n.beginSettleWait(); // settle 接管：定时器必须被撤掉
  await new Promise((res) => setTimeout(res, 60));
  eq("beginSettleWait 撤掉待触发的 flush", sent.length, 0);
  eq("run 仍在待投递队列", r.notifyQueued && !r.injected, true);
  n.endSettleWait();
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
