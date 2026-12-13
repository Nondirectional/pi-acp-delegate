/**
 * selftest.ts — 不调模型的自检
 *   用法：bash scripts/selftest.sh（把源码镜像到 /tmp 后用 pi 自带的 jiti 加载，与 pi 加载扩展同一条路径）
 * 覆盖：配置解析、模型拼接、角色发现、事件解析、通知去重、闸门、/submodel 的解析与 frontmatter 改写。
 */
import { existsSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolvePolicy, resolveRunModel, formatModelArg, resolveWaitTimeoutMs, resolvePerCallTimeoutMs, splitModelSpec, currentDepth, isSubagent, shouldInjectSystemNote, resolveErrorStreakLimit, PI_DEFAULT_MAX_RETRIES, DEPTH_ENV } from "../config.ts";
import { discoverAgents, findAgent, installBuiltinAgents, builtinAgentTemplates, resolveIncludes, installSharedFragments, extensionDir } from "../agents.ts";
import { applyEventLine, newEventState, assistantText } from "../events.ts";
import { Gate, taskTitle, taskWithProtocol, buildChildEnv, buildPiArgs, extensionArgsForChild, extensionLoadedViaArgv, packageExtensionEntries } from "../runner.ts";
import { applyChange, buildTable, buildTargets, describeThinkingSummary, findTarget, formatResult, parseModelSpec, parseThinkingSpec, resetTarget, setFrontmatterField, THINKING_TARGET_ID } from "../submodel.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatRunSection, alreadyDelivered, Notifier, DELEGATE_SYSTEM_NOTE } from "../notify.ts";
import { orderRuns, widgetLines, widgetModel, widgetRow, widgetSegments, widgetLine, oneLine, WIDGET_MAX_ROWS } from "../fleet.ts";
import type { Policy } from "../config.ts";
import type { AgentConfig } from "../agents.ts";
import { Runner, type DelegateRun } from "../runner.ts";

/** 去掉 ANSI（truncateToWidth 截断时会在省略号前插 reset）。 */
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
let fails = 0;
function eq(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fails++; console.error("✗", name, "\n   got ", JSON.stringify(got), "\n   want", JSON.stringify(want)); }
  else console.log("✓", name);
}

// config
eq("policy 默认", resolvePolicy({}), { maxDepth: 2, syncTimeoutMs: 300000, idleTimeoutMs: 300000, asyncTimeoutMs: 1800000, maxConcurrent: Infinity, notifyIfRead: "skip", fleetShortcut: "ctrl+alt+d", notifyCoalesceMs: 300, errorStreakLimit: "auto", terminalGraceMs: 10000 });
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
// 看门狗旋钮：连续错误阈值（数字 / auto / 0 关闭）与终局失败宽限（秒）
{
  eq("ERROR_STREAK 缺省 auto（跟随 pi 的 retry.maxRetries）", resolvePolicy({}).errorStreakLimit, "auto");
  eq("ERROR_STREAK=5 直通", resolvePolicy({ PI_ACP_DELEGATE_ERROR_STREAK: "5" }).errorStreakLimit, 5);
  eq("ERROR_STREAK=0 关闭", resolvePolicy({ PI_ACP_DELEGATE_ERROR_STREAK: "0" }).errorStreakLimit, 0);
  eq("ERROR_STREAK=AUTO 大小写不敏感", resolvePolicy({ PI_ACP_DELEGATE_ERROR_STREAK: " AUTO " }).errorStreakLimit, "auto");
  eq("ERROR_STREAK=abc 回退 auto（不能回退成关闭）", resolvePolicy({ PI_ACP_DELEGATE_ERROR_STREAK: "abc" }).errorStreakLimit, "auto");
  eq("ERROR_STREAK=-1 回退 auto", resolvePolicy({ PI_ACP_DELEGATE_ERROR_STREAK: "-1" }).errorStreakLimit, "auto");
  eq("ERROR_STREAK=1.5 回退 auto", resolvePolicy({ PI_ACP_DELEGATE_ERROR_STREAK: "1.5" }).errorStreakLimit, "auto");
  eq("TERMINAL_GRACE_SECONDS 缺省 10s", resolvePolicy({}).terminalGraceMs, 10000);
  eq("TERMINAL_GRACE_SECONDS=3 → 3000ms", resolvePolicy({ PI_ACP_DELEGATE_TERMINAL_GRACE_SECONDS: "3" }).terminalGraceMs, 3000);
  eq("TERMINAL_GRACE_SECONDS=0 = 不设宽限", resolvePolicy({ PI_ACP_DELEGATE_TERMINAL_GRACE_SECONDS: "0" }).terminalGraceMs, 0);
  eq("TERMINAL_GRACE_SECONDS 非法回退", resolvePolicy({ PI_ACP_DELEGATE_TERMINAL_GRACE_SECONDS: "x" }).terminalGraceMs, 10000);
  eq("TERMINAL_GRACE_SECONDS=-1 回退", resolvePolicy({ PI_ACP_DELEGATE_TERMINAL_GRACE_SECONDS: "-1" }).terminalGraceMs, 10000);
  eq("TERMINAL_GRACE_SECONDS 小数回退", resolvePolicy({ PI_ACP_DELEGATE_TERMINAL_GRACE_SECONDS: "1.5" }).terminalGraceMs, 10000);
  // 超大秒数夹到 setTimeout 上限（2^31−1 ms）：不夹的话 Node 会告警并立即触发，"配大点"反而变成立即杀
  eq("TERMINAL_GRACE_SECONDS 超大夹到 setTimeout 上限", resolvePolicy({ PI_ACP_DELEGATE_TERMINAL_GRACE_SECONDS: "1e9" }).terminalGraceMs, 0x7fffffff);
  eq("TERMINAL_GRACE_SECONDS 正常大值不夹", resolvePolicy({ PI_ACP_DELEGATE_TERMINAL_GRACE_SECONDS: "86400" }).terminalGraceMs, 86_400_000);
  // auto 的解析：严格大于 pi 的 maxRetries + 1（不抢在 pi 最后一次合法重试之前），再留 1 次余量
  eq("auto: pi 默认 3 → 5", resolveErrorStreakLimit("auto", PI_DEFAULT_MAX_RETRIES), 5);
  eq("auto: 本机 10 → 12", resolveErrorStreakLimit("auto", 10), 12);
  eq("auto: pi 关闭重试(0) → 2（单次瞬时错误仍有余量）", resolveErrorStreakLimit("auto", 0), 2);
  eq("auto: 读不到 pi 设置 → 按默认 3 算 5", resolveErrorStreakLimit("auto", undefined), 5);
  eq("auto: NaN/非法 → 按默认算", resolveErrorStreakLimit("auto", NaN), 5);
  eq("auto: 小数向下取整", resolveErrorStreakLimit("auto", 2.9), 4);
  eq("固定值不受 pi 设置影响", resolveErrorStreakLimit(7, 10), 7);
  eq("固定 0（关闭）不受 pi 设置影响", resolveErrorStreakLimit(0, 10), 0);
  // Runner 阈值的懒解析：构造时不读 pi；setErrorStreakLimit 之后生效；未解析时按 pi 默认值
  const mkRunner = (p: Partial<Policy>) => new Runner(resolvePolicy(p));
  eq("Runner 未解析时 effectiveStreakLimit 按 pi 默认值", mkRunner({}).effectiveStreakLimit, 5);
  eq("Runner setErrorStreakLimit(10) → 12", mkRunner({}).setErrorStreakLimit(10), 12);
  const r2 = mkRunner({ PI_ACP_DELEGATE_ERROR_STREAK: "4" });
  eq("Runner 固定阈值：setErrorStreakLimit 不改它", r2.setErrorStreakLimit(10), 4);
  eq("Runner 固定阈值：effective 不变", r2.effectiveStreakLimit, 4);
  const r3 = mkRunner({ PI_ACP_DELEGATE_ERROR_STREAK: "0" });
  eq("Runner 关闭：始终 0", [r3.setErrorStreakLimit(10), r3.effectiveStreakLimit], [0, 0]);
  const r4 = mkRunner({});
  r4.setErrorStreakLimit(undefined);
  eq("Runner 读不到 pi 设置 → 5", r4.effectiveStreakLimit, 5);
}
// 阶段 1：嵌套深度解析 + 系统提示注入守卫（子代理不该被告知"你可以派发"）
eq("depth 未设 → 0", currentDepth({}), 0);
eq("depth 空串 → 0", currentDepth({ [DEPTH_ENV]: "" }), 0);
eq("depth 非数字 → 0", currentDepth({ [DEPTH_ENV]: "abc" }), 0);
eq("depth 负数 → 0", currentDepth({ [DEPTH_ENV]: "-1" }), 0);
eq("depth 子代理 1", currentDepth({ [DEPTH_ENV]: "1" }), 1);
eq("depth 孙代理 2", currentDepth({ [DEPTH_ENV]: "2" }), 2);
eq("isSubagent 主会话 false", isSubagent({}), false);
eq("isSubagent 子代理 true", isSubagent({ [DEPTH_ENV]: "1" }), true);
eq("系统提示说明：主会话注入", shouldInjectSystemNote({}), true);
eq("系统提示说明：子代理不注入", shouldInjectSystemNote({ [DEPTH_ENV]: "1" }), false);
eq("系统提示说明：非法深度值不误判为子代理", shouldInjectSystemNote({ [DEPTH_ENV]: "x" }), true);

// 主会话侧的派发纪律必须自带。曾经这里是一句「纪律见 AGENTS.md 的某节」，用户把那节删了就只剩个
// 指向虚空的引用，主会话什么纪律也没拿到——所以既断言“不引用”，也断言“该有的几条真在”。
{
  eq("系统提示说明不引用 AGENTS.md（纪律不外推给宿主配置）", /AGENTS\.md/.test(DELEGATE_SYSTEM_NOTE), false);
  const noteRules: Array<[string, RegExp]> = [
    ["task 自包含", /自包含/],
    ["禁止再派发", /禁止再派发/],
    ["并行派发", /并行派发/],
  ];
  for (const [label, re] of noteRules) eq(`系统提示说明含「${label}」`, re.test(DELEGATE_SYSTEM_NOTE), true);

  // 每个内置角色都要在 promptGuidelines 里点名。光出现在工具描述的角色清单里不够：
  // 清单只给 name/description，早期只点名 3 个时 planner/oracle 就成了“存在但想不起来用”。
  const idxSrc = readFileSync(join(extensionDir(), "index.ts"), "utf-8");
  const gStart = idxSrc.indexOf("promptGuidelines:");
  const guidelines = idxSrc.slice(gStart, idxSrc.indexOf("],", gStart));
  eq("promptGuidelines 段提取成功", guidelines.length > 100, true);
  for (const a of builtinAgentTemplates()) eq(`promptGuidelines 点名 ${a.name}`, guidelines.includes(a.name), true);
}

// agents
installBuiltinAgents();
const agents = discoverAgents(process.cwd());
eq("发现 5 个内置角色", agents.map(a => a.name).sort(), ["oracle", "planner", "researcher", "reviewer", "worker"]);
eq("reviewer 工具白名单", findAgent(agents, "reviewer")?.tools, ["read", "bash", "grep", "find", "ls"]);
eq("worker 无白名单", findAgent(agents, "worker")?.tools, undefined);
eq("reviewer 模板不写 model（继承父会话模型）", findAgent(builtinAgentTemplates(), "reviewer")?.model, undefined);
eq("reviewer 模板 thinking 默认 max", findAgent(builtinAgentTemplates(), "reviewer")?.thinking, "max");
eq("内置模板恰好 5 个（_shared/ 不被当角色）", builtinAgentTemplates().map(a => a.name).sort(), ["oracle", "planner", "researcher", "reviewer", "worker"]);
eq("大小写不敏感", findAgent(agents, "Reviewer")?.name, "reviewer");
eq("角色提示词非空", (findAgent(agents, "reviewer")?.systemPrompt.length ?? 0) > 100, true);

// 提示词分层阶段 2：include 解析 + _shared 片段安装 + taskWithProtocol 收窄（纯函数/临时目录，不碰 ~/.pi）
{
  // 片段正文前 20 个字符：后面断言“守则拼进去了”与“守则在角色书之前”都用它当锚点
  const pkgAgents = join(extensionDir(), "agents");
  const conduct = readFileSync(join(pkgAgents, "_shared", "subagent-conduct.md"), "utf-8").trim().slice(0, 20);

  eq("5 个内置模板都 include subagent-conduct", builtinAgentTemplates().map(a => a.include).every(i => JSON.stringify(i) === JSON.stringify(["subagent-conduct"])), true);
  const sps = builtinAgentTemplates().map(a => a.systemPrompt);
  eq("守则拼进 systemPrompt（含 禁止 / acp_delegate）", sps.every(s => s.startsWith(conduct) && s.includes("禁止") && s.includes("acp_delegate")), true);
  // 守则是通用底座拼在前面，角色书（“你是一名…”）在后、离 task 更近
  eq("角色书在守则之后", sps.every(s => s.indexOf("你是一名") > s.indexOf(conduct)), true);
  // 解析写的是 include 行本身；systemPrompt 是拼装结果。两者都要看住，防止只改了其中一处
  eq("include 行解析正确", builtinAgentTemplates().every(a => Array.isArray(a.include) && a.include.length === 1), true);

  // 提示词分层阶段 3：面向子代理的规矩只在守则一处（AGENTS.md 里的重复节已删，这里守角色书这份）
  // 守则已覆盖的四条硬规矩，角色书正文不得再用自己的话重说一遍。
  //
  // 角色书正文 = systemPrompt 去掉守则前缀。注意用守则**全文**的长度来切：上面的 conduct 只是前 20 字的锚点，
  // 拿它切会剩下大半守则（第一版就这么错过，20 条断言整齐划一全红）。两层各带一条前置断言，
  // 切错了会先在前置上红，不会悄悄去匹配半截守则。
  const conductFull = readFileSync(join(pkgAgents, "_shared", "subagent-conduct.md"), "utf-8");
  const roleBook = (s: string) => s.slice(conductFull.length);
  // 只匹配“又下了一遍指令”的措辞，不匹配话题词：worker 的汇报栏目就叫「范围外发现」，
  // 那是守则「记在汇报里」的落地形式，不是重复。防的是再写一句“只做范围内 / 不要顺手改”。
  const dupRules: Array<[string, RegExp]> = [
    ["禁止再派发", /不要调用 acp_delegate|trellis_subagent/],
    ["只做范围内", /只做[^。\n]{0,12}范围内|不要顺手改/],
    ["先读再改", /动手前先读|读明白/],
    ["不做 git 写操作", /不做 git|不要 commit/],
  ];
  // 同一套规矩查两处，因为它们会漂移：
  //   第一层 包内模板 —— 随包发布的默认值
  //   第二层 本机实际生效的角色文件 —— installBuiltinAgents 对已存在的文件不覆盖（用户定制优先），
  //           包内模板改了本机那份不会跟着变；第一层全绿不代表子代理拿到的提示词合规
  const checkNoDup = (prefix: string, list: AgentConfig[], where: (a: AgentConfig) => string) => {
    // 前置：守则前缀逐字一致，否则 slice 会切错位
    eq(`${prefix}守则前缀与包内逐字一致（否则无法剥离）`, list.every(a => a.systemPrompt.startsWith(conductFull)), true);
    eq(`${prefix}剥离守则后以「你是一名」开头`, list.every(a => roleBook(a.systemPrompt).trimStart().startsWith("你是一名")), true);
    for (const a of list) {
      const book = roleBook(a.systemPrompt);
      for (const [label, re] of dupRules) {
        const hit = book.match(re);
        // 失败时把命中的措辞原样带出来，一眼看出该删哪句
        eq(`${prefix} ${where(a)} 无「${label}」`, hit ? `重复守则「${label}」：「${hit[0]}」` : null, null);
      }
    }
  };
  checkNoDup("角色书", builtinAgentTemplates(), a => a.name);
  checkNoDup("本机角色文件", discoverAgents(process.cwd()), a => a.filePath);

  // resolveIncludes 纯函数：包内命中（roleDir 指向不存在目录，回退到包内）
  eq("resolveIncludes 包内命中", resolveIncludes(["subagent-conduct"], "/nonexistent-role-dir", pkgAgents, () => {}), readFileSync(join(pkgAgents, "_shared", "subagent-conduct.md"), "utf-8"));
  // 找不到：返回空串 + warn 一次（片段缺失不抛错，只降级）
  const warns: string[] = [];
  eq("resolveIncludes 找不到 → 空串", resolveIncludes(["nope"], "/nonexistent", "/nonexistent2", (m) => warns.push(m)), "");
  eq("resolveIncludes 找不到 → warn 一次且含名字", warns.length === 1 && warns[0].includes("nope"), true);
  // roleDir 优先于 pkg（项目级/用户级覆盖包内默认的覆盖链路）
  const tmpA = join(tmpdir(), "acpdlg-selftest-includes");
  rmSync(tmpA, { recursive: true, force: true });
  mkdirSync(join(tmpA, "_shared"), { recursive: true });
  writeFileSync(join(tmpA, "_shared", "x.md"), "FROM_ROLE_DIR");
  const tmpPkgX = join(pkgAgents, "_shared", "x.md");
  writeFileSync(tmpPkgX, "FROM_PKG");
  eq("resolveIncludes roleDir 优先于 pkg", resolveIncludes(["x"], tmpA, pkgAgents, () => {}), "FROM_ROLE_DIR");
  rmSync(tmpPkgX);
  rmSync(tmpA, { recursive: true, force: true });

  // installSharedFragments：不碰 ~/.pi，写到 tmpdir；验“首写 / 幂等 / 内容不同才覆盖”三态
  const dst = join(tmpdir(), "acpdlg-selftest-shared");
  rmSync(dst, { recursive: true, force: true });
  const pkgFile = join(pkgAgents, "_shared", "subagent-conduct.md");
  eq("installSharedFragments 首次写入", installSharedFragments(dst), ["subagent-conduct.md"]);
  eq("installSharedFragments 内容等于包内", readFileSync(join(dst, "subagent-conduct.md"), "utf-8"), readFileSync(pkgFile, "utf-8"));
  eq("installSharedFragments 幂等（内容相同不写）", installSharedFragments(dst), []);
  writeFileSync(join(dst, "subagent-conduct.md"), readFileSync(pkgFile, "utf-8").replace("主会话", "改掉一字节"));
  eq("installSharedFragments 内容不同则覆盖", installSharedFragments(dst), ["subagent-conduct.md"]);
  eq("installSharedFragments 覆盖后回到包内内容", readFileSync(join(dst, "subagent-conduct.md"), "utf-8"), readFileSync(pkgFile, "utf-8"));
  rmSync(dst, { recursive: true, force: true });

  // taskWithProtocol 收窄：身份/守则交给角色 include，协议头只留随调用变化的交付方式
  const asyncT = taskWithProtocol("hello", false);
  eq("协议头（异步）含包裹标签", asyncT.includes("<acp-delegate-task>"), true);
  eq("协议头（异步）含落盘说明", asyncT.includes("落盘"), true);
  eq("协议头（异步）不再重复身份句", !asyncT.includes("干净"), true);
  eq("协议头（异步）task 原样在末尾", asyncT.split("\n").at(-1), "hello");
  const syncT = taskWithProtocol("hello", true);
  eq("协议头（同步）含直接返回说明", syncT.includes("直接作为结果"), true);
  eq("协议头（同步）不含落盘说明", !syncT.includes("落盘"), true);
  eq("taskTitle 仍跳过协议行（taskWithProtocol 后）", taskTitle(taskWithProtocol("Active task: x\n正文", false)), "正文");
}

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
// provider 错误的权威信号：message_end(assistant).stopReason / errorMessage；终局失败看 agent_end.willRetry
// 背景（实测 pi 1.9）：JSON 模式下 provider 报错也 exit 0，只有预检失败才 exit 1——所以 exit code 说明不了成败。
{
  const k = { out: { write: () => {} }, activity: { write: (c: string) => { act += c; } } };
  const md = (s: ReturnType<typeof newEventState>, o: object) =>
    applyEventLine(JSON.stringify({ type: "message_end", message: { role: "assistant", ...o } }), s, k);
  const ae = (s: ReturnType<typeof newEventState>, o: object) => applyEventLine(JSON.stringify({ type: "agent_end", ...o }), s, k);
  const err = (msg: string, content: unknown[] = []) => ({ role: "assistant", stopReason: "error", errorMessage: msg, content });

  // 连续 error 累计 streak；errorMessage 进 errors（失败通知的错误摘录靠它）与活动日志
  const s3 = newEventState();
  md(s3, { stopReason: "error", errorMessage: "403: Forbidden" });
  md(s3, { stopReason: "error", errorMessage: "500: oops" });
  eq("连续 error 累计 streak", s3.errorStreak, 2);
  eq("lastStopReason 记录", s3.lastStopReason, "error");
  eq("最后一次 error 原文", s3.lastErrorMessage, "500: oops");
  eq("errorMessage 进 errors（通知错误摘录靠它）", s3.errors, ["403: Forbidden", "500: oops"]);
  eq("活动日志记了 !! 错误行", act.includes("!! 403: Forbidden") && act.includes("!! 500: oops"), true);
  eq("从未成功时 firstSuccessAt=0", s3.firstSuccessAt, 0);
  // aborted 来自用户中止，不是 provider 的错：不动 streak、不记成功
  md(s3, { stopReason: "aborted" });
  eq("aborted 不清零 streak", s3.errorStreak, 2);
  eq("aborted 不记为成功", s3.firstSuccessAt, 0);
  // 成功一次清零 streak 并记 firstSuccessAt
  md(s3, { stopReason: "toolUse", content: [{ type: "toolCall", id: "c", name: "read", arguments: {} }] });
  eq("成功一次清零 streak", s3.errorStreak, 0);
  eq("成功一次记 firstSuccessAt", s3.firstSuccessAt > 0, true);
  // 没有 errorMessage 的 error 也计数，但不往 errors 里塞空串
  const s3b = newEventState();
  md(s3b, { stopReason: "error" });
  eq("无 errorMessage 的 error 也计数", [s3b.errorStreak, s3b.errors.length, s3b.lastErrorMessage], [1, 0, undefined]);

  // agent_end.willRetry：重试中的每一轮都是 true，不是终局
  const s4 = newEventState();
  md(s4, { stopReason: "error", errorMessage: "500" });
  ae(s4, { messages: [err("500")], willRetry: true });
  eq("willRetry=true 不置 terminalError（pi 还在重试）", s4.terminalError, undefined);
  eq("willRetry 记录为 true", s4.willRetry, true);
  // 缺字段 = 不知道，绝不能当成 false（老版本 pi / 裁剪过的事件）：否则每个中间轮都被判终局
  const s5 = newEventState();
  ae(s5, { messages: [err("500")] });
  eq("willRetry 缺字段不当终局（保守）", s5.terminalError, undefined);
  eq("willRetry 缺字段保持 undefined", s5.willRetry, undefined);
  // 终局：willRetry=false + 末条 assistant 是 error
  const s6 = newEventState();
  md(s6, { stopReason: "error", errorMessage: "403: Forbidden" });
  ae(s6, { messages: [{ role: "user", content: [] }, err("403: Forbidden")], willRetry: false });
  eq("willRetry=false + 末条 error → terminalError", s6.terminalError, "403: Forbidden");
  // agent_end 被中止（Esc）不算 provider 终局失败
  const s7 = newEventState();
  ae(s7, { messages: [err("x")], willRetry: false, aborted: true });
  eq("aborted 的 agent_end 不置 terminalError", s7.terminalError, undefined);
  eq("aborted 标记置位", s7.aborted, true);
  // 权威全文跳过 error 消息：流式断连前吐的半截文本不是交付
  const s8 = newEventState();
  ae(s8, {
    messages: [
      { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "" }, { type: "toolCall", id: "c", name: "ls", arguments: {} }] },
      { role: "toolResult", toolCallId: "c", toolName: "ls", content: [{ type: "text", text: "ok" }] },
      { role: "assistant", content: [{ type: "text", text: "真正的结论" }] },
      err("500", [{ type: "text", text: "半截" }]),
    ],
    willRetry: false,
  });
  eq("finalText 跳过 error 消息（不取半截）", s8.finalText, "真正的结论");
  eq("末条 error 仍判终局（哪怕前面有文本）", s8.terminalError, "500");
  // 正常完成：末条 stop，无 terminalError
  const s9 = newEventState();
  md(s9, { stopReason: "stop", content: [{ type: "text", text: "完成" }] });
  ae(s9, { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "完成" }] }], willRetry: false });
  eq("正常完成无 terminalError", [s9.terminalError, s9.lastStopReason, s9.finalText], [undefined, "stop", "完成"]);
  // pi 的自动重试事件只记活动日志（它是"为什么跑了这么久"的证据）
  applyEventLine(JSON.stringify({ type: "auto_retry_start", attempt: 3, maxAttempts: 10, delayMs: 8000, errorMessage: "ETIMEDOUT" }), s9, k);
  applyEventLine(JSON.stringify({ type: "auto_retry_end", success: true, attempt: 3 }), s9, k);
  eq("auto_retry 记活动日志", act.includes("⏳ 自动重试 3/10，8.0s 后：ETIMEDOUT") && act.includes("自动重试成功"), true);
  eq("auto_retry 不动 streak", s9.errorStreak, 0);
  eq("agent_end (will retry) 标注", act.includes("agent_end (will retry)"), true);

  // 防误杀回归锁：error → pi 自动重试 → 成功 → 正常完成，全链路不得出现 terminalError，末态必须像正常完成
  const s10 = newEventState();
  md(s10, { stopReason: "error", errorMessage: "500 oops" });
  ae(s10, { messages: [err("500 oops")], willRetry: true });
  applyEventLine(JSON.stringify({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "500 oops" }), s10, k);
  applyEventLine(JSON.stringify({ type: "agent_start" }), s10, k);
  md(s10, { stopReason: "toolUse", content: [{ type: "toolCall", id: "c", name: "read", arguments: {} }] });
  ae(s10, { messages: [{ role: "assistant", stopReason: "toolUse", content: [] }], willRetry: false });
  md(s10, { stopReason: "stop", content: [{ type: "text", text: "修好了" }] });
  ae(s10, { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "修好了" }] }], willRetry: false });
  eq("重试成功链路：terminalError 始终未置", s10.terminalError, undefined);
  eq("重试成功链路：lastStopReason 最终为 stop（close 据此判 completed）", s10.lastStopReason, "stop");
  eq("重试成功链路：firstSuccessAt>0（之后看门狗永久短路）", s10.firstSuccessAt > 0, true);
  eq("重试成功链路：errorStreak 清零", s10.errorStreak, 0);
  eq("重试成功链路：finalText 是成功后的文本", s10.finalText, "修好了");

  // 上下文溢出恢复：agent_end.willRetry=false 之后 pi 还会"压缩后续跑"一次，中间要调 LLM 做摘要。
  // 这时不能当终局（否则在 pi 自我修复时把它杀掉）；只有二次溢出 compaction_end(willRetry=false,errorMessage) 才是终局。
  const s11 = newEventState();
  md(s11, { stopReason: "error", errorMessage: "prompt is too long: 250000 tokens > maximum context length" });
  ae(s11, { messages: [err("prompt is too long")], willRetry: false });
  eq("溢出首次：agent_end(willRetry=false) 先置 terminalError", !!s11.terminalError, true);
  applyEventLine(JSON.stringify({ type: "compaction_start", reason: "overflow" }), s11, k);
  eq("compaction_start 撤销终局判定", s11.terminalError, undefined);
  eq("compaction_start 置 compacting", s11.compacting, true);
  applyEventLine(JSON.stringify({ type: "compaction_end", reason: "overflow", result: {}, aborted: false, willRetry: true }), s11, k);
  eq("compaction_end(willRetry=true)：仍是待续跑，不置终局", [s11.terminalError, s11.compacting], [undefined, false]);
  // 续跑成功
  md(s11, { stopReason: "stop", content: [{ type: "text", text: "压缩后完成" }] });
  eq("溢出后续跑成功：lastStopReason=stop", s11.lastStopReason, "stop");
  // 二次溢出：pi 明确放弃
  const s12 = newEventState();
  md(s12, { stopReason: "error", errorMessage: "prompt is too long" });
  applyEventLine(JSON.stringify({ type: "compaction_start", reason: "overflow" }), s12, k);
  applyEventLine(JSON.stringify({ type: "compaction_end", reason: "overflow", result: undefined, aborted: false, willRetry: false, errorMessage: "Context overflow recovery failed after one compact-and-retry attempt." }), s12, k);
  eq("二次溢出 compaction_end(willRetry=false,errorMessage) → 终局", s12.terminalError, "Context overflow recovery failed after one compact-and-retry attempt.");
  eq("二次溢出：lastStopReason 置 error（close 据此判 failed）", s12.lastStopReason, "error");
  eq("二次溢出：errorMessage 进 errors", s12.errors.some((x) => x.includes("recovery failed")), true);
  // 手动 / 阈值压缩（非溢出）不碰终局
  const s13 = newEventState();
  applyEventLine(JSON.stringify({ type: "compaction_start", reason: "threshold" }), s13, k);
  applyEventLine(JSON.stringify({ type: "compaction_end", reason: "threshold", result: {}, aborted: false, willRetry: false }), s13, k);
  eq("阈值压缩不动 terminalError", [s13.terminalError, s13.compacting, s13.lastStopReason], [undefined, false, undefined]);
  // 未置 terminalError 时 compaction_start 不多写日志
  eq("未置终局时 compaction_start 不写撤销日志", act.split("撤销终局判定").length - 1, 1);
}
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
  // runner 写的 env 必须能被 config 读回并判为子代理：这是「子代理不注入通知说明」成立的前提
  eq("child env 回读 depth = 2", currentDepth(env), 2);
  eq("child env 判为子代理（不注入系统提示说明）", shouldInjectSystemNote(env), false);
// argv 必须带 --session：新 run 用 runId 同名文件，续跑用旧文件。
// （曾经因为 SpawnSpec.sessionFile 被删、spawn 没把 run.sessionFile 传回去，新 run 静默落到默认 session 目录，resume 链路断）
{
  const base = { agentName: "oracle", systemPrompt: "x", cwd: "/tmp", depth: 1, childSync: false, sync: false, maxDepth: 2 };
  const a1 = buildPiArgs(base, "/tmp/del_a.session.jsonl");
  eq("新 run argv 带 --session", a1.includes("--session") && a1[a1.indexOf("--session") + 1] === "/tmp/del_a.session.jsonl", true);
  const a2 = buildPiArgs({ ...base, resumeSessionFile: "/tmp/del_old.session.jsonl" }, "/tmp/del_b.session.jsonl");
  eq("续跑 argv 的 --session 是旧文件", a2[a2.indexOf("--session") + 1] === "/tmp/del_old.session.jsonl", true);
  eq("不带 --session-dir（已废弃用法）", a2.includes("--session-dir"), false);
  // 子代理显式加载父进程那份扩展：整棵派发树跑同一份代码（否则仓库改了、子代理还在跑 git 安装副本）
  eq("未指定 selfPackageDir 时不加 -e", a1.includes("-e"), false);
  const a3 = buildPiArgs({ ...base, selfPackageDir: "/repo" }, "/tmp/del_c.session.jsonl");
  // selfPackageDir 读的是磁盘上的 package.json；selftest 跑在 /tmp 的镜像里没有清单，
  // 所以由 selftest.sh 用 ACP_DELEGATE_PKG_ROOT 把真实包根传进来（没传就跳过这段）
  const REPO = process.env.ACP_DELEGATE_PKG_ROOT;
  if (REPO && existsSync(join(REPO, "package.json"))) {
    const entries = packageExtensionEntries(REPO);
    eq("包清单 pi.extensions → 单入口的绝对路径（subagent-models 已并入）", entries.sort(), [join(REPO, "acp-delegate/index.ts")]);
    eq("-e 传的是入口文件而不是目录（目录会与默认发现重复加载、撞同名工具）", entries.every((f) => f.endsWith(".ts")), true);
    // 正常安装（父不是靠 -e 本包起的）：只加 -e，不关默认发现，MCP/skills/其它扩展照常
    const args = extensionArgsForChild(REPO, ["pi", "--mode", "rpc"]);
    eq("正常安装：-e 参数成对", args.filter((x) => x === "-e").length, 1);
    eq("正常安装：不带 -ne", args.includes("-ne") || args.includes("--no-extensions"), false);
    // 开发态（父用 -e 本包入口起的，机器上还有一份安装副本）：必须 -ne，否则两份不同路径撞同名工具
    const E = join(REPO, "acp-delegate/index.ts");
    const dev = extensionArgsForChild(REPO, ["node", "cli.js", "-ne", "-e", E, "--mode", "rpc"]);
    eq("开发态：-ne 在最前", dev.slice(0, 1), ["-ne"]);
    eq("开发态：传本包入口", dev.slice(1), ["-e", E]);
    eq("开发态判定：-e 给目录也算", extensionLoadedViaArgv(REPO, ["pi", "-e", join(REPO, "acp-delegate")]), true);
    eq("开发态判定：--extension 长选项也算", extensionLoadedViaArgv(REPO, ["pi", "--extension", E]), true);
    eq("开发态判定：-e 指向别的包不算", extensionLoadedViaArgv(REPO, ["pi", "-e", "/other/pkg/index.ts"]), false);
    eq("开发态判定：-e 是最后一个参数没有值，不越界", extensionLoadedViaArgv(REPO, ["pi", "-e"]), false);
    eq("凑不出入口时返回空（走默认发现）", extensionArgsForChild("/nonexistent/pkg", ["pi", "-e", "/nonexistent/pkg/index.ts"]), []);
  }
  // 没有清单：兑底 <dir>/index.ts；连兑底都没有 → 空数组，让子进程走默认发现
  const bare = join(tmpdir(), "acpdlg-selftest-bare");
  mkdirSync(bare, { recursive: true });
  eq("无 package.json 且无 index.ts → 空（走默认发现）", packageExtensionEntries(bare), []);
  writeFileSync(join(bare, "index.ts"), "export default () => {};\n");
  eq("无 package.json 但有 index.ts → 兑底入口", packageExtensionEntries(bare), [join(bare, "index.ts")]);
  writeFileSync(join(bare, "package.json"), JSON.stringify({ pi: { extensions: ["./a.ts"] } }));
  eq("清单里的入口文件不存在 → 不传", packageExtensionEntries(bare), [join(bare, "index.ts")]);
  rmSync(bare, { recursive: true, force: true });
  const a0 = buildPiArgs({ ...base, selfPackageDir: "/nonexistent/pkg" }, "/tmp/del_0.session.jsonl");
  eq("凑不出入口时 argv 不加 -e（回退到默认发现）", a0.includes("-e"), false);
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

// /submodel（submodel.ts，原独立扩展 subagent-models 并入本入口）：全部在 tmpdir 里做，不碰 ~/.pi
{
  const dir = join(tmpdir(), "acpdlg-selftest-submodel");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const roles = ["oracle", "planner", "researcher", "reviewer", "worker"];
  for (const r of roles) writeFileSync(join(dir, `${r}.md`), `---\nname: ${r}\ndescription: 测试角色 ${r}\n# 用户手写的注释，改 model 时必须保留\n---\n你是一名测试。\n`);
  // discoverAgents 读的是用户级/项目级目录；这里只需验证 applyChange 写回的内容能被同一套解析口径读回，
  // 所以用假 agents（filePath 指向 tmp）驱动写入，再自己读文件核对
  const fake = roles.map((r) => ({ name: r, description: `测试角色 ${r}`, systemPrompt: "你是一名测试。", source: "user" as const, filePath: join(dir, `${r}.md`) }));
  const reg = { find: () => undefined, getAvailable: () => [{ provider: "p", id: "m1", name: "模型一" }, { provider: "p", id: "m2" }, { provider: "p", id: "embed", type: "embedding" }], getAll: () => [] };
  const ctx = { cwd: dir, model: { provider: "pp", id: "main" }, modelRegistry: reg, hasUI: false };

  // 解析：provider/id[:thinking] + 可选 thinking 参数
  eq("parseModelSpec 后缀", parseModelSpec("a/b:high", undefined), { model: "a/b", thinking: "high" });
  eq("parseModelSpec 参数", parseModelSpec("a/b", "low"), { model: "a/b", thinking: "low" });
  eq("parseModelSpec 参数优先于后缀", parseModelSpec("a/b:high", "low"), { model: "a/b", thinking: "low" });
  eq("parseModelSpec 无 thinking", parseModelSpec("a/b", undefined), { model: "a/b" });
  eq("parseModelSpec 拒绝非 provider/id", "error" in parseModelSpec("bad", undefined), true);
  eq("parseModelSpec 拒绝非法 thinking", "error" in parseModelSpec("a/b", "nope"), true);
  eq("parseThinkingSpec", parseThinkingSpec("xhigh"), { thinking: "xhigh" });
  eq("parseThinkingSpec 拒绝非法", "error" in parseThinkingSpec("nope"), true);
  eq("parseThinkingSpec 拒绝空", "error" in parseThinkingSpec(undefined), true);

  // 目标：每个角色一个 bc:<role>，外加 bc:thinking；大小写不敏感，不带前缀的角色名也认
  const targets = buildTargets(fake);
  eq("targets = 5 个角色 + bc:thinking", targets.map((t) => t.id), [...roles.map((r) => `bc:${r}`), THINKING_TARGET_ID]);
  eq("findTarget 大小写不敏感", findTarget(targets, "Reviewer")?.id, "bc:reviewer");
  eq("findTarget 不带前缀也认", findTarget(targets, "worker")?.id, "bc:worker");
  eq("findTarget 批量 thinking", findTarget(targets, "BC:THINKING")?.kind, "thinking");
  eq("findTarget 未知", findTarget(targets, "trellis:research"), undefined); // Trellis 目标已随合并砍掉
  // 完整 id 优先于裸角色名：自定义一个叫 thinking 的角色时，裸写 thinking 命中批量目标，带前缀的不受影响
  {
    const t2 = buildTargets([{ ...fake[0], name: "thinking" }, fake[1]]);
    eq("findTarget 完整 id 优先（裸写 thinking 命中批量目标，不是同名角色）", findTarget(t2, "thinking")?.kind, "thinking");
    eq("findTarget 带前缀的角色名", findTarget(t2, "bc:thinking")?.kind, "role");
    eq("findTarget 裸角色名回退", findTarget(t2, "planner")?.kind, "role");
  }
  {
    const r0 = applyChange(fake, undefined, { model: "p/m1" }, ctx);
    eq("applyChange 未知目标不抛错，返回 ok:false 并列出可用 target", r0.ok === false && r0.error!.includes("bc:oracle") && r0.error!.includes(THINKING_TARGET_ID), true);
  }

  // frontmatter 逐行改写：只动目标行，注释与顺序原样保留；清除后回到原样
  const src0 = readFileSync(join(dir, "reviewer.md"), "utf-8");
  const s1 = setFrontmatterField(src0, "model", "p/m1");
  eq("setFrontmatterField 追加并保留注释", s1, "---\nname: reviewer\ndescription: 测试角色 reviewer\n# 用户手写的注释，改 model 时必须保留\nmodel: p/m1\n---\n你是一名测试。\n");
  eq("setFrontmatterField 覆盖已有值", setFrontmatterField(s1, "model", "p/m2").split("\n").filter((l) => l.startsWith("model:")), ["model: p/m2"]);
  eq("setFrontmatterField 清除回到原样", setFrontmatterField(s1, "model", null), src0);
  eq("setFrontmatterField 全部清除后 frontmatter 整段移除", setFrontmatterField("---\nmodel: p/m1\n---\n正文\n", "model", null), "正文\n");
  eq("setFrontmatterField 没有 frontmatter 时新建", setFrontmatterField("正文\n", "thinking", "max"), "---\nthinking: max\n---\n正文\n");
  // 与 pi 的 extractFrontmatter 同口径：这三种文件 pi 都能正常读，改写不能把它们写坏（reviewer 实测）
  // BOM：不能在文件最前面再新建一块 frontmatter（否则 pi 读到新的、丢 name/description）
  const bom = setFrontmatterField("\uFEFF---\nname: x\ndescription: d\n---\n正文\n", "model", "p/m");
  eq("BOM 文件：不新建第二块 frontmatter", bom.split("\n---").length, 2);
  eq("BOM 文件：改在原有块里且 BOM 保留", bom, "\uFEFF---\nname: x\ndescription: d\nmodel: p/m\n---\n正文\n");
  // 结束行带尾随空格
  const trail = setFrontmatterField("---\nname: x\ndescription: d\n---  \n正文\n", "model", "p/m");
  eq("结束行尾随空格：改在原有块里", trail.split("\n---").length, 2);
  eq("结束行尾随空格：结果正确", trail, "---\nname: x\ndescription: d\nmodel: p/m\n---\n正文\n");
  // CRLF：frontmatter 重拼沿用 CRLF，不产生混合换行
  const crlf = setFrontmatterField("---\r\nname: x\r\n---\r\n正文1\r\n正文2\r\n", "model", "p/m");
  eq("CRLF 文件：沿用 CRLF", crlf, "---\r\nname: x\r\nmodel: p/m\r\n---\r\n正文1\r\n正文2\r\n");
  eq("CRLF 文件：无混合换行", /(?<!\r)\n/.test(crlf), false);

  // 写入：单角色 set / reset，批量 thinking；写完的文件要能被原样读回
  const r1 = applyChange(fake, findTarget(targets, "bc:reviewer")!, { model: "p/m1", thinking: "high" }, ctx);
  eq("applyChange 单角色 ok", r1.ok, true);
  eq("applyChange 单角色写进文件", readFileSync(join(dir, "reviewer.md"), "utf-8").split("\n").filter((l) => /^(model|thinking):/.test(l)), ["model: p/m1", "thinking: high"]);
  eq("applyChange 汇报含 target 与文件", r1.summary.includes("bc:reviewer") && r1.summary.includes(join(dir, "reviewer.md")), true);
  eq("applyChange 模型不在注册表 → 仅警告不阻断", r1.warning?.includes("p/m1") ?? false, true);
  eq("applyChange 拒绝非法 thinking", applyChange(fake, findTarget(targets, "bc:reviewer")!, { thinking: "nope" }, ctx).ok, false);
  eq("applyChange 角色文件不存在 → 报错指路不乱写", applyChange([{ ...fake[0], filePath: join(dir, "nope.md") }], { kind: "role", id: "bc:nope", short: "bc:nope", role: "nope", file: join(dir, "nope.md"), supportsThinking: true }, { model: "p/m1" }, ctx).ok, false);
  const rT = applyChange(fake, findTarget(targets, THINKING_TARGET_ID)!, { thinking: "medium" }, ctx);
  eq("applyChange bc:thinking 写全部角色文件", rT.ok && roles.every((r) => readFileSync(join(dir, `${r}.md`), "utf-8").includes("thinking: medium")), true);
  // 汇总基于刚写的那批（不重新 discoverAgents：那读的是 ~/.pi/agent/agents，与这里的临时目录无关）
  eq("applyChange bc:thinking 汇总 = 刚写入的等级与文件数", rT.summary.includes("thinking=medium") && rT.summary.includes("已写入 5 个角色文件"), true);
  // 批量写入与单角色同口径：列目标时还在、写之前被删的文件 → 跳过并汇报，不重建成只有 thinking: 的坏文件
  rmSync(join(dir, "worker.md"));
  const rMiss = applyChange(fake, findTarget(targets, THINKING_TARGET_ID)!, { thinking: "low" }, ctx);
  eq("bc:thinking 遇缺失文件：仍 ok", rMiss.ok, true);
  eq("bc:thinking 遇缺失文件：不重建孤儿文件", existsSync(join(dir, "worker.md")), false);
  eq("bc:thinking 遇缺失文件：汇总只含已写的（4 个）", rMiss.summary.includes("已写入 4 个角色文件") && rMiss.summary.includes("跳过 1 个") && rMiss.summary.includes("worker.md"), true);
  eq("bc:thinking 遇缺失文件：其余文件已写入 low", ["oracle", "planner", "researcher", "reviewer"].every((r) => readFileSync(join(dir, `${r}.md`), "utf-8").includes("thinking: low")), true);
  writeFileSync(join(dir, "worker.md"), "---\nname: worker\ndescription: 测试角色 worker\n---\n你是一名测试。\n");
  eq("bc:thinking 没有角色时报错而不是假成功", applyChange([], findTarget(buildTargets([]), THINKING_TARGET_ID)!, { thinking: "low" }, ctx).ok, false);
  eq("bc:thinking 不接受 model", applyChange(fake, findTarget(targets, THINKING_TARGET_ID)!, { model: "p/m1" }, ctx).ok, false);
  eq("reset 单角色清除 model 与 thinking", (() => { resetTarget(fake, findTarget(targets, "bc:reviewer")!, ctx); return readFileSync(join(dir, "reviewer.md"), "utf-8"); })(), src0);
  resetTarget(fake, findTarget(targets, THINKING_TARGET_ID)!, ctx);
  eq("reset bc:thinking 清除全部", roles.every((r) => !/^thinking:/m.test(readFileSync(join(dir, `${r}.md`), "utf-8"))), true);
  eq("formatResult 错误带 ❌", formatResult({ ok: false, error: "x" }), "❌ x");
  eq("formatResult 成功含 ✅ 与生效说明", formatResult(r1).startsWith("✅") && formatResult(r1).includes("下次 acp_delegate 派发即生效") && formatResult(r1).includes("⚠"), true);

  // 配置表：列出每个角色 + 批量 thinking；不再出现 Trellis 分组
  const table = buildTable(fake, ctx);
  eq("配置表列出全部角色", roles.every((r) => table.includes(`bc:${r}`)), true);
  eq("配置表含 bc:thinking", table.includes(THINKING_TARGET_ID), true);
  eq("配置表不含 Trellis", /trellis/i.test(table), false);
  eq("汇总：全部未设", describeThinkingSummary(fake), "thinking 未设 → pi 默认");
  eq("汇总：一致", describeThinkingSummary(fake.map((a) => ({ ...a, thinking: "high" }))), "thinking=high");
  eq("汇总：不一致逐个列出", describeThinkingSummary([{ ...fake[0], thinking: "high" }, { ...fake[1] }]), "oracle=high · planner=(未设)");

  rmSync(dir, { recursive: true, force: true });
}

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
