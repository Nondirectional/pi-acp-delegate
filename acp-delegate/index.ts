/**
 * acp-delegate — 主会话的异步子代理派发扩展
 *
 * 背景：主会话是"指挥官"，调研/实现/评审这类边界清晰的工作应该交给干净上下文的子代理并行做，
 * 主会话只看结论。这样主会话上下文不被几万行代码阅读污染，也天然并行。
 * 本扩展是 acp_delegate 的独立实现，替代前身方案（那套把子代理和上下文压缩绑在一起，用户只想要前者），
 * 三个工具名、参数 schema、运行语义与之保持一致，既有用法无需改动。
 *
 * 三个工具：
 *   acp_delegate          派发。默认异步：立刻返回 runId，子代理后台跑，结束后注入完成通知。
 *   acp_delegate_wait     阻塞等某个 run 结束并取结果（唯一的取结果途径，没有"查状态"工具）。
 *   acp_delegate_cancel   取消运行中/排队中的 run。
 *
 * 角色模型配置（submodel.ts）：/submodel 命令与 subagent_models 工具，按角色改 model / thinking。
 * 原先是独立扩展 subagent-models（与 acp-delegate 同包、两个入口），现已并入本入口——两者唯一的
 * 交点就是角色文件的 frontmatter，拆成两个扩展没有收益，反而多一处入口清单要同步。
 *
 * 上下文管理：子代理是独立的 pi 进程，用它自己的原生压缩；本扩展不做任何压缩。
 *
 * 文件布局见 design 文档；本文件只做装配。
 */

import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { Type } from "@earendil-works/pi-ai";
import type { Component } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";

import { discoverAgents, findAgent, formatAgentList, installBuiltinAgents, installSharedFragments, type AgentConfig } from "./agents.ts";
import {
  currentDepth,
  formatModelArg,
  resolvePerCallTimeoutMs,
  resolvePolicy,
  resolveRunModel,
  resolveWaitTimeoutMs,
  shouldInjectSystemNote,
  THINKING_LEVELS,
  type Policy,
} from "./config.ts";
import { DELEGATE_SYSTEM_NOTE, NOTIFY_CUSTOM_TYPE, Notifier, alreadyDelivered, formatWaitBody } from "./notify.ts";
import { Runner, type DelegateRun } from "./runner.ts";
import { fleetSnapshot, fmtDuration, plain, widgetLines, widgetModel, widgetSegments } from "./fleet.ts";
import { registerSubmodel } from "./submodel.ts";

// pi-tui 由 pi 宿主以 ESM 别名提供（jiti 模块映射），createRequire 走的是 CJS 解析，看不到它——
// 曾经因此一直 require 失败、/acp-fleet overlay 从没真正显示过。改用动态 import()，结果缓存在模块级；
// 同步回调（消息渲染器）只读已到的缓存，没到就降级，不能因为一个 UI 包让整个扩展加载失败。
type PiTui = typeof import("@earendil-works/pi-tui");
let tui: PiTui | null = null;
const tuiReady: Promise<PiTui | null> = import("@earendil-works/pi-tui").then(
  (m) => (tui = m),
  () => null,
);
/** 同步读缓存；没加载完或拿不到返回 null。 */
function piTui(): PiTui | null {
  return tui;
}

/** 一次性宿主（print/json/SDK）没有"后台"可言，异步会自动降级为同步。 */
function hostIsOneShot(mode: string | undefined): boolean {
  if (process.env.PI_ACP_DELEGATE_FORCE_SYNC === "1") return true;
  return mode !== "tui" && mode !== "rpc";
}

interface DelegateInput {
  agent: string;
  task?: string;
  resumeFrom?: string;
  cwd?: string;
  model?: string;
  thinkingLevel?: string;
  async?: boolean;
  showThinking?: boolean;
  timeoutMinutes?: number;
}

type ToolRes = {
  content: { type: "text"; text: string }[];
  details?: unknown;
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } };
};

function text(s: string, details?: unknown): ToolRes {
  return { content: [{ type: "text", text: s }], details };
}

function usageOf(run: DelegateRun): ToolRes["usage"] | undefined {
  const u = run.state.usage;
  return u.totalTokens > 0
    ? { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, totalTokens: u.totalTokens, cost: u.cost }
    : undefined;
}

/** 打开 /acp-fleet 的函数；命令与快捷键共用。 */
type OpenFleet = (ctx: ExtensionContext) => Promise<void>;

/**
 * settle 等待的态势（index.ts 内部）。有活 run 且主模型要 settle 时，
 * agent_before_settle handler 会阻塞到全部子代理终态，然后一次性投递完成通知。
 *
 * - aborted：Esc（TUI，经 onTerminalInput 拦截）或 ctx.abort()（RPC）置位；置位后
 *   handler 立刻返回 undefined（不注入不 continue），让 pi 正常 settle——但不杀子代理，
 *   与 acp_delegate_wait 对 abort 的语义一致（停止等待，保留后台）。
 * - TUI 下才注册 input 监听：pi 1.8 的扩展快捷键不能覆写内置 Esc（app.interrupt 在
 *   RESERVED_KEYBINDINGS_FOR_EXTENSION_CONFLICTS 里，registerShortcut("escape") 会被
 *   静默丢弃），而 onTerminalInput 的 handler 在输入分发的最前段、先于内置键绑定，
 *   返回 { consume: true } 就能拦住这次 Esc。
 * - inputUnsubscribe 是 pi-tui 返回的注销函数；等待结束/会话结束必须调，否则监听器常驻、
 *   以后的 Esc 全部被吞。
 */
interface SettleWaitState {
  active: boolean;
  aborted: boolean;
  /** TUI 的输入监听注销函数；rpc/print 下为 null。 */
  inputUnsubscribe: (() => void) | null;
  /**
   * 中止信号的可等待句柄：Esc 置位 aborted 的同时 resolve 它，让阻塞在 runner.wait 上的 handler
   * 立刻醒来。没有它，aborted 只是一个标志，handler 要等子代理自己跑完才会看到——Esc 就白按了
   * （实测：Esc 后 handler 仍阻塞 40s 直到子代理结束）。
   */
  abortWake: Promise<void>;
  abortResolve: (() => void) | null;
}

const HEARTBEAT_INTERVAL_MS = 60_000;
/** pi 1.8.0 的 Esc 原始字节序列（无修饰键的裸 ESC）。非 Windows 终端发送 \x1b。 */
const RAW_ESC = "\x1b";

export default function (pi: ExtensionAPI) {
  const policy: Policy = resolvePolicy();
  const installed = installBuiltinAgents();
  if (installed.length > 0) console.error(`[acp-delegate] 已安装内置角色到 ~/.pi/agent/agents/: ${installed.join(", ")}`);
  // 共享片段（_shared/）紧跟角色安装：角色文件的 include 要能找到它。只在内容不同时才写，
  // 返回值非空说明这次启动真的更新了片段（升级后第一次启动），打一条日志。
  const shared = installSharedFragments();
  if (shared.length > 0) console.error(`[acp-delegate] 已更新共享片段: ${shared.join(", ")}`);

  // 通知管理器需要 runner，runner 的 onDone 又要通知——先用一个可变引用把它们接起来。
  let notifier: Notifier | null = null;
  /** settle 等待的态势：在 pi 装配之后创建（见 const settle）。 */
  const settle: SettleWaitState = { active: false, aborted: false, inputUnsubscribe: null, abortWake: Promise.resolve(), abortResolve: null };
  // 注：引用 settle 的 agent_before_settle handler 在下面注册，两者都在本闭包内，无初始化顺序问题。
  const runner = new Runner(policy, {
    onStart: () => updateWidget(),
    onDone: (run) => {
      updateWidget();
      notifier?.enqueue(run);
    },
    // 子代理每次工具调用开始/结束都即时刷新 widget 的"正在干什么"列
    onActivity: () => requestWidgetRender(),
  });
  notifier = new Notifier(pi, runner, policy);

  // ── widget：编辑器下方（状态栏上方）常驻，一行一个正在跑的子代理 ─────────────
  //   角色 · 工作时长 · 任务标题 · 最近活动
  //
  // 两种宿主两种做法：
  //   TUI  用组件工厂（setWidget 的第二个重载）：render(width) 直接拿到可用宽度，不用猜终端列宽；
  //        组件只建一次，每秒/每次活动只 invalidate + requestRender，不重建组件树。
  //   RPC  setWidget 只认字符串数组（走 extension_ui_request，客户端自己渲染），按需推。
  //   print/json（hasUI=false）没有 UI，完全不碰。
  //
  // TUI 组件不在运行数归零时销毁：setWidget(undefined) 会让 pi 丢掉组件，下次派发得重建；
  // 而"没有任务"时 render() 返回空行就够了，不占高度。
  let widgetTimer: ReturnType<typeof setInterval> | null = null;
  let widgetDirty = true; // 组件 render 缓存失效标记
  /**
   * 当前会话的 ExtensionUIContext（session_start 时存下）。setWidget/setStatus 只在 ctx.ui 上，不在 pi 上。
   * setStatus 的用途：settle 等待期间每 60s 写一条状态文本。RPC 下每次调用都产生一条
   * extension_ui_request 协议记录（宿主把它当活动心跳）；TUI 下显示在 footer 状态栏。
   */
  let widgetUi: Pick<ExtensionUIContext, "setWidget" | "setStatus"> | null = null;
  /** TUI 组件的宿主句柄：有它就走 invalidate + requestRender，没有就走字符串数组。 */
  let widgetTui: { requestRender(): void } | null = null;

  /** 心跳定时器：有活 run 时每 60s 一次（见 updateHeartbeat）。 */
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  /** 心跳/状态文本的起点：本波（连续有活 run 的时期）开始的时间。 */
  let heartbeatStartedAt = 0;

  /** 是否存在还没终态的 run（running 或排队）。 */
  function hasLiveRuns(): boolean {
    for (const r of runner.runs.values()) {
      if (r.status === "running" || r.status === "queued") return true;
    }
    return false;
  }

  /**
   * 把 policy.errorStreakLimit 的 "auto" 落成数字（跟随 pi 的 retry.maxRetries + 2）。
   * pi.getSettings() 在扩展加载期会抛 notInitialized，只有 session_start 绑定后才可用，
   * 所以在 session_start 里调。任何失败都留在 pi 默认值上，不能让会话起不来。
   */
  function resolveStreakLimit(): void {
    try {
      const s = pi.getSettings?.() as { retry?: { maxRetries?: unknown } } | undefined;
      runner.setErrorStreakLimit(typeof s?.retry?.maxRetries === "number" ? s.retry.maxRetries : undefined);
    } catch {
      runner.setErrorStreakLimit(undefined);
    }
  }

  /**
   * 心跳：只要有活 run 就每 60s 写一条 setStatus。
   *
   * 为什么需要它：RPC 宿主（如 nontica daemon）把"stdout 上有任何可解析协议记录"当活动信号，
   * 主会话长静默（尤其 acp_delegate_wait 阻塞、settle 等待）期间会被误判卡死。
   * setStatus 在 RPC 下每次调用都写一条 extension_ui_request，不进会话文件、不进 LLM 上下文；
   * TUI 下只是 footer 状态栏的一行文本。没有 ui（print/json，hasUI=false）时整个心跳跳过。
   */
  function updateHeartbeat() {
    if (!hasLiveRuns()) {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (heartbeatStartedAt !== 0) {
        heartbeatStartedAt = 0;
        widgetUi?.setStatus("acp-delegate", undefined); // 清除 footer 状态
      }
      return;
    }
    if (heartbeatStartedAt === 0) heartbeatStartedAt = Date.now();
    if (!heartbeatTimer) {
      heartbeatTimer = setInterval(() => {
        if (!widgetUi) return;
        const waited = fmtDuration(Date.now() - heartbeatStartedAt);
        widgetUi.setStatus("acp-delegate", `等待 ${runner.activeCount + runner.queuedCount} 个子代理 · 已等 ${waited}`);
      }, HEARTBEAT_INTERVAL_MS);
      heartbeatTimer.unref?.(); // 不拖住进程退出；session_shutdown 时显式清掉
    }
  }

  /** 请求重绘：TUI 下让组件缓存失效并请求渲染；其它宿主改推字符串数组。 */
  function requestWidgetRender() {
    widgetDirty = true;
    if (widgetTui) {
      widgetTui.requestRender();
      return;
    }
    pushWidgetLines();
  }

  /** 没有 TUI 组件时的降级路径（RPC）：按当前状态推/清字符串数组 widget。 */
  function pushWidgetLines() {
    if (!widgetUi) return;
    const lines = widgetLines(runner, Date.now());
    widgetUi.setWidget("acp-delegate", lines.length === 0 ? undefined : lines, { placement: "belowEditor" });
  }

  /** 运行数变化（起跑/结束）时调：按需起停走秒定时器与心跳，并重绘。 */
  function updateWidget() {
    updateHeartbeat();
    if (runner.activeCount === 0 && runner.queuedCount === 0) {
      if (widgetTimer) {
        clearInterval(widgetTimer);
        widgetTimer = null;
      }
    } else if (!widgetTimer) {
      // 只负责走秒（活动变化另有 onActivity 即时刷新）。unref：不让定时器拖住进程退出。
      widgetTimer = setInterval(() => requestWidgetRender(), 1000);
      widgetTimer.unref?.();
    }
    requestWidgetRender();
  }

  // ── 角色缓存（2 秒内同 cwd 不重复扫目录） ─────────────────────────────
  let agentsCache: { cwd: string; agents: AgentConfig[]; at: number } | null = null;
  function agentsFor(cwd: string): AgentConfig[] {
    const now = Date.now();
    if (!agentsCache || agentsCache.cwd !== cwd || now - agentsCache.at > 2000) {
      agentsCache = { cwd, agents: discoverAgents(cwd), at: now };
    }
    return agentsCache.agents;
  }

  // ── 工具实现 ───────────────────────────────────────────────────────────
  function resolveCwd(input: DelegateInput, ctxCwd: string): string {
    if (!input.cwd) return ctxCwd;
    const p = isAbsolute(input.cwd) ? input.cwd : resolve(ctxCwd, input.cwd);
    if (!existsSync(p) || !statSync(p).isDirectory()) throw new Error(`cwd 不是有效目录: ${p}`);
    return p;
  }

  async function runDelegate(input: DelegateInput, ctx: ExtensionContext, signal?: AbortSignal): Promise<ToolRes> {
    const depth = currentDepth();
    if (depth + 1 > policy.maxDepth) {
      return text(
        `已拒绝：嵌套深度超限（当前 ${depth}，上限 ${policy.maxDepth}）。\n` +
          (depth >= 1
            ? "你是子代理，不应再派子代理。若任务过大，做完能做的部分并在汇报里说明「需要拆分」，由主会话决定。\n"
            : ""),
      );
    }
    const ctxCwd = ctx.cwd ?? process.cwd();
    const agents = agentsFor(ctxCwd);
    const role = findAgent(agents, input.agent);
    if (!role) return text(`未知角色 "${input.agent}"。可用角色：\n${formatAgentList(agents)}`);

    let task = (input.task ?? "").trim();
    const resumeRun = input.resumeFrom ? runner.runs.get(input.resumeFrom) : undefined;
    if (input.resumeFrom && !resumeRun) return text(`resumeFrom "${input.resumeFrom}" 不是本会话已知的 runId。`);
    if (resumeRun && !task) task = resumeRun.task; // 续跑不给 task 就沿用原任务
    if (!task) return text("task 不能为空。");

    // 模型/思考：input > 角色文件 > 父会话。父模型从 ctx.model 拿（provider/id）。
    const parentModel = ctx.model?.provider && ctx.model?.id ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
    const ms = resolveRunModel(input, { model: role.model, thinking: role.thinking }, parentModel);
    const modelArg = formatModelArg(ms);
    const oneShot = hostIsOneShot(ctx.mode);
    const wantAsync = input.async !== false && !oneShot;
    const timeoutMs = resolvePerCallTimeoutMs(
      input.timeoutMinutes,
      wantAsync ? policy.asyncTimeoutMs : policy.syncTimeoutMs,
    );

    // runId 与会话文件路径都由 Runner.create 统一生成（<outDir>/<runId>.session.jsonl），
    // 保证两者永远一致；续跑时 resumeSessionFile 指向旧 run 的会话文件。
    const run = runner.create(
      {
        agentName: role.name,
        systemPrompt: role.systemPrompt,
        tools: role.tools,
        modelArg,
        // 有模型串时 thinking 已拼进 --model；没有时单独传 --thinking（off 也要传，本机默认 max）
        thinkingArg: modelArg ? undefined : ms.thinking,
        cwd: resolveCwd(input, ctxCwd),
        resumeSessionFile: resumeRun?.sessionFile,
        depth: depth + 1,
        childSync: oneShot,
        sync: !wantAsync,
      },
      { task, resumedFrom: resumeRun?.runId, timeoutMs, parentSignal: signal },
    );
    updateWidget(); // 起跑/排队：开始走秒并重绘

    if (wantAsync) {
      return text(
        `已派发 **${role.name}** (runId \`${run.runId}\`)，后台运行中。\n` +
          `结果文件: ${run.outFile}\n` +
          `不要轮询。需要结果时用 acp_delegate_wait({ runId: "${run.runId}" })，或等完成通知自动送达。\n` +
          `看门狗: 空闲 ${policy.idleTimeoutMs ? Math.round(policy.idleTimeoutMs / 60000) + "m" : "关"} / 总时限 ${timeoutMs ? Math.round(timeoutMs / 60000) + "m" : "关"}。`,
        { runId: run.runId, agent: role.name, async: true },
      );
    }

    // 同步：父就在这等。
    const done = await runner.wait(run, timeoutMs ?? 24 * 60 * 60_000);
    return waitResult(done, timeoutMs ?? 0);
  }

  /** wait / 同步 delegate 共用的结果组装。justFinished=true 表示正文还没通过别的途径给过模型。 */
  function waitResult(run: DelegateRun, waitedMs: number): ToolRes {
    if (run.status === "running" || run.status === "queued") {
      return text(
        `${run.agent} (runId \`${run.runId}\`) 仍在${run.status === "queued" ? "排队" : "运行"}，等待 ${Math.round(waitedMs / 1000)}s 后超时。\n` +
          `完成后会有通知；也可以再次 acp_delegate_wait。结果文件（部分输出）: ${run.outFile}`,
        { runId: run.runId, status: run.status },
      );
    }
    // 三个互斥标记任一为真都算"正文已到达模型"：通知注入过 / wait 取走过 / 模型自己 read 过。
    // 漏掉 consumed 会让同一 runId 的第二次 wait 再吐一遍全文（reviewer 发现；之前的 RPC 测试
    // 恰好因为另一次 flush 把它当 lost 带上才没暴露）。
    if (run.injected || run.consumed || run.readSuppressed) {
      return text(alreadyDelivered(run), { runId: run.runId, status: run.status });
    }
    run.consumed = true; // 正文由此结果交付；通知不再发
    const res = text(formatWaitBody(run), { runId: run.runId, status: run.status });
    const u = usageOf(run);
    if (u) res.usage = u;
    return res;
  }

  const ThinkingEnum = Type.Union(THINKING_LEVELS.map((t) => Type.Literal(t)));

  pi.registerTool({
    name: "acp_delegate",
    label: "ACP Delegate",
    description:
      "把一个自包含的任务交给一个运行在干净上下文里的子代理。默认异步：立即返回 runId，" +
      "完成后注入一条完成通知（只带结果文件路径）。用 acp_delegate_wait 取结果。\n\n角色清单：\n" +
      formatAgentList(discoverAgents(process.cwd())),
    promptSnippet:
      "Use acp_delegate for delegation. Dispatch prompts must be fully self-contained (paths, goals, constraints) — the sub-agent cannot see this conversation.",
    // 五个角色都要点名。工具描述里的角色清单只给 name/description，模型选型主要看这段 guidelines；
    // 早期只点名 researcher/reviewer/worker，planner/oracle 就成了「存在但想不起来用」——
    // description 里写得再准也压不过 guidelines 的先验。所以这里按用途逐个点名，不靠模型自己猜。
    promptGuidelines: [
      "Prefer acp_delegate with role researcher for read-only codebase exploration, reviewer for quality checks, worker for scoped implementation.",
      "Use planner to turn a large or risky change into an ordered plan (steps, verification commands, rollback points) before any code is written; use oracle for design/troubleshooting questions and trade-off advice where nothing should be edited.",
      "Independent tasks may be dispatched in parallel in the same message.",
    ],
    parameters: Type.Object({
      agent: Type.String({ description: "角色名（见角色清单）" }),
      task: Type.Optional(Type.String({ description: "完整、自包含的任务描述" })),
      resumeFrom: Type.Optional(Type.String({ description: "续跑：已存在 run 的 runId" })),
      cwd: Type.Optional(Type.String({ description: "子代理工作目录，默认当前目录" })),
      model: Type.Optional(Type.String({ description: "覆盖角色默认模型，provider/id[:thinking]" })),
      thinkingLevel: Type.Optional(ThinkingEnum),
      async: Type.Optional(Type.Boolean({ description: "默认 true（一次性宿主自动降级同步）" })),
      showThinking: Type.Optional(Type.Boolean({ description: "兼容字段，暂未使用" })),
      timeoutMinutes: Type.Optional(Type.Number({ description: "本次硬时限（分钟），覆盖默认" })),
    }),
    async execute(_id, input: DelegateInput, signal, _onUpdate, ctx) {
      return runDelegate(input, ctx ?? { cwd: process.cwd(), mode: process.env.PI_ACP_DELEGATE_FORCE_SYNC === "1" ? "print" : "tui", hasUI: false, ui: undefined as never }, signal);
    },
  });

  pi.registerTool({
    name: "acp_delegate_wait",
    label: "ACP Delegate Wait",
    description:
      "阻塞直到指定 run 结束并返回其结果。没有状态查询工具——这是唯一的取结果途径。超时只返回超时信息，完成后仍有通知。",
    promptSnippet: "Use acp_delegate_wait({ runId }) to block for a dispatched run's result. Do not poll.",
    parameters: Type.Object({
      runId: Type.String(),
      timeout: Type.Optional(Type.Integer({ description: "最长等待毫秒；≤1000 视为秒" })),
    }),
    async execute(_id, input: { runId: string; timeout?: number }, signal) {
      const run = runner.runs.get(input.runId);
      if (!run) return text(`未知 runId "${input.runId}"（本会话没有这个 run）。`);
      const ms = resolveWaitTimeoutMs(input.timeout);
      if (run.status === "running" || run.status === "queued") {
        // 父中止（Esc）时停止等待，但不杀子进程——用户可能只是想拿回控制权。
        signal?.addEventListener("abort", () => run.waiter?.(), { once: true });
      }
      const done = await runner.wait(run, ms);
      return waitResult(done, ms);
    },
  });

  pi.registerTool({
    name: "acp_delegate_cancel",
    label: "ACP Delegate Cancel",
    description: "取消运行中或排队中的 run。结果文件保留；若该 run 的会话文件已落盘，可用 acp_delegate({ resumeFrom }) 续跑。",
    parameters: Type.Object({ runId: Type.String() }),
    async execute(_id, input: { runId: string }) {
      const before = runner.runs.get(input.runId);
      if (!before) return text(`未知 runId "${input.runId}"。`);
      const run = runner.cancel(input.runId)!;
      updateWidget();
      const res = text(
        run.status === "cancelled" && before.status === "queued"
          ? `已取消排队中的 **${run.agent}** (runId \`${run.runId}\`)。`
          : `已发送终止信号给 **${run.agent}** (runId \`${run.runId}\`)；部分输出保留在 ${run.outFile}`,
        { runId: run.runId },
      );
      const u = usageOf(run);
      if (u) res.usage = u;
      return res;
    },
  });

  // ── /submodel 与 subagent_models：按角色切换模型 / 思考等级（submodel.ts）────
  // 角色文件每次派发现读，所以改完下一次 acp_delegate 即生效，不需要重启会话。
  registerSubmodel(pi);

  // ── 系统提示附录：让模型懂通知的规矩 ─────────────────────────────────
  // 用 sections 而不是返回 systemPrompt：pi 会按 section 做 diff 与前缀缓存，
  // 返回整段 systemPrompt 则每轮都是一次 cache miss（见 extensions.md before_agent_start）。
  //
  // 只给主会话：子代理进程同样加载了本扩展，但它的职责是把活干完、把结论写在最终回复里，
  // 既不该等谁的通知，更不该再派子代理。把这段注进去等于在系统提示里告诉它"你可以派发"，
  // 与「禁止嵌套派发」正面打架（实测子代理系统提示里它占 6%），所以深度 >0 一律跳过。
  // 角色文件（agents/*.md）里的行为约束才是子代理该看的那份。
  if (shouldInjectSystemNote()) {
    pi.on("before_agent_start", (event) => {
      const opts = (event as { systemPromptOptions?: { sections?: Record<string, string> } }).systemPromptOptions;
      if (!opts) return;
      opts.sections ??= {};
      opts.sections["acp-delegate-notifications"] = DELEGATE_SYSTEM_NOTE;
    });
  }

  // ── 通知在 TUI 里的渲染：去掉外层标签，状态行上色 ─────────────────────
  pi.registerMessageRenderer("acp-delegate-notify", (message, _opts, theme) => {
    const T = piTui()?.Text;
    const body = String(message.content)
      .replace(/<\/?acp_delegate_notifications>/g, "")
      .trim();
    // 同步回调：只读已到的缓存。扩展加载时已发起 import()，到第一条通知时基本都已就绪
    if (!T) {
      return { render: () => body.split("\n"), invalidate() {} };
    }
    const colored = body
      .split("\n")
      .map((l) =>
        l.startsWith("[acp_delegate FAILED") ? theme.fg("error", l)
        : l.startsWith("[acp_delegate") ? theme.fg("accent", l)
        : l,
      )
      .join("\n");
    return new T(colored, 1, 0);
  });

  // ── /acp-fleet 与快捷键 ───────────────────────────────────────────────
  const openFleet: OpenFleet = async (ctx) => {
    const width = 100;
    const snap = (sel: number) => fleetSnapshot(runner, sel, Date.now(), width);
    if (ctx.mode !== "tui" || !ctx.hasUI) {
      ctx.ui.notify?.(snap(0));
      return;
    }
    // 命令处理器是 async：这里可以等模块到位
    const tuiMod = (await tuiReady) ?? piTui();
    if (!tuiMod) {
      // pi-tui 拿不到（极端情况）：退化为纯文本，不能让 /acp-fleet 把宿主搞崩
      ctx.ui.notify?.(snap(0));
      return;
    }
    const { truncateToWidth: tw, matchesKey } = tuiMod;
    await ctx.ui.custom(
      async (t, theme, _kb, done) => {
        let sel = 0;
        let offset = 0;
        const comp: Component = {
          render(w: number): string[] {
            const n = Math.max(1, runner.runs.size);
            sel = ((sel % n) + n) % n;
            const lines = snap(sel).split("\n");
            const innerW = Math.max(10, w - 4);
            const border = (c: string) => theme.fg("border", c);
            const h = Math.max(6, (t.terminal.rows ?? 40) - 5);
            offset = Math.min(offset, Math.max(0, lines.length - h));
            const body = lines.slice(offset, offset + h).map((l) => border("│ ") + tw(l, innerW) + border(" │"));
            return [
              border(`╭${"─".repeat(innerW + 1)}╮`),
              border("│ ") + theme.fg("accent", tw(" acp-fleet  ↑↓ 选择 · Esc 关闭", innerW)) + border(" │"),
              ...body,
              border(`╰${"─".repeat(innerW + 1)}╯`),
            ];
          },
          invalidate() {},
          handleInput(data: string) {
            if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") done(undefined);
            else if (matchesKey(data, "up") || data === "k") { sel -= 1; this.invalidate(); }
            else if (matchesKey(data, "down") || data === "j") { sel += 1; this.invalidate(); }
            else if (matchesKey(data, "pageDown")) offset += 10;
            else if (matchesKey(data, "pageUp")) offset = Math.max(0, offset - 10);
            t.requestRender();
          },
        };
        return comp;
      },
      { overlay: true, overlayOptions: { anchor: "center", width: 100, maxHeight: 40 } },
    );
  };
  pi.registerCommand("acp-fleet", { description: "查看本会话的子代理运行列表", handler: async (_args, ctx) => openFleet(ctx) });
  if (policy.fleetShortcut) pi.registerShortcut(policy.fleetShortcut as never, { description: "打开 acp-fleet", handler: openFleet });

  // ── agent_before_settle：主模型要 settle 时等子代理终态，并接管完成通知的投递 ──
  //
  // 要解决的两个真实失效（都在 RPC 宿主 nontica daemon 下发现）：
  //   A. 派发后不 wait：主模型拿到 runId 就结束本轮 → steer 队列为空 → pi 发 agent_settled →
  //      宿主一收到就关 stdin → pi 关停 → session_shutdown 把还在跑的子代理连带杀掉，通知永远送不到。
  //   B. wait 中被宿主打断：宿主的 idle 看门狗只认 stdout 协议记录，长静默（子代理还在跑）被误判卡死。
  //
  // 机制：有未投递的后台 run 时，本 handler 阻塞到它们全部终态，然后用 entries + continue:true
  // 把完成通知作为新一轮的起点注入——pi 就不会发 agent_settled，宿主也不会关 stdin。
  // 心跳另算：只要有活 run，updateHeartbeat() 每 60s 写一条 setStatus（RPC 下是 stdout 协议记录）。
  pi.on("agent_before_settle", async (_event, ctx) => {
    if (!notifier) return undefined;
    // 零开销路径：没有需要本扩展出面的 run 就直接返回，不做任何事。
    const all = [...runner.runs.values()];
    const live = all.filter((r) => r.status === "running" || r.status === "queued");
    const hasPendingNotification = all.some(
      (r) =>
        // 上一轮刚终态、flush 定时器还没来得及跑的 run：也接管过来，消除定时器与 settle 的竞态。
        r.notifyQueued &&
        !r.consumed &&
        !r.injected &&
        !r.readSuppressed &&
        (r.status === "completed" || r.status === "failed" || r.status === "cancelled"),
    );
    if (live.length === 0 && !hasPendingNotification) return undefined;

    // 接管投递：等待期间 enqueue() 只标记、不再起 flush 定时器；顺手撤掉可能在等待前刚挂上的定时器。
    notifier.beginSettleWait();
    settle.active = true;
    settle.aborted = false;
    settle.abortWake = new Promise<void>((resolve) => {
      settle.abortResolve = resolve;
    });
    // TUI：把这次等待期间的 Esc 拦下来当"停止等待"，handler 及时退出、不杀子代理
    // （与 acp_delegate_wait 对 abort 的语义一致）。rpc/print 没有键盘，不注册。
    if (ctx.mode === "tui" && ctx.hasUI) {
      settle.inputUnsubscribe = ctx.ui.onTerminalInput((data) => {
        if (!settle.active || settle.aborted) return undefined;
        // 裸 ESC 的原始字节序列。注意 Alt+键 也以 \x1b 开头，误按会当成中止——
        // 后果与按 Esc 相同（放弃这次等待），可接受。
        if (data === RAW_ESC) {
          settle.aborted = true;
          settle.abortResolve?.(); // 唤醒下面 Promise.race 里的等待
          return { consume: true };
        }
        return undefined;
      });
    }
    try {
      if (live.length > 0) {
        // 逐个等到终态。wait 的 ms 必填，传一个大时限兜底：终态时 run.waiter 会提前唤醒；
        // 这个 24h 只是防御 waiter 丢失的 bug，别让主会话永远卡在 settle。timer 是 unref 的，不拖进程。
        await Promise.race([
          Promise.all(live.map((r) => runner.wait(r, 24 * 60 * 60_000))),
          settle.abortWake, // Esc：不等了，立刻往下走（不杀子代理）
        ]);
      }
    } finally {
      settle.active = false;
      settle.abortResolve = null;
      if (settle.inputUnsubscribe) {
        settle.inputUnsubscribe();
        settle.inputUnsubscribe = null;
      }
      notifier.endSettleWait();
    }
    // 被中止：不注入不 continue，让 pi 正常 settle（pi 对 abort 的压制自会处理续跑）。
    if (settle.aborted) return undefined;
    // 等待结束，把待通知的 run（等待期间新终态的 + 等待前已入队的）一次性拼装投递。
    const batch = notifier.settleBatch();
    if (batch.length === 0) return undefined; // 全被 wait/read 抢走：不注入不 continue，避免空转一轮
    const { content, runs } = notifier.compose(batch);
    notifier.markInjected(runs);
    return {
      entries: [
        {
          type: "custom_message",
          customType: NOTIFY_CUSTOM_TYPE,
          content,
          display: true,
          details: { runs: runs.map((r) => r.runId) },
        },
      ],
      continue: true,
    };
  });

  // ── 事件钩子 ───────────────────────────────────────────────────────────
  // widget 是会话级 UI：session_start 时装配，session_shutdown 时拆掉。
  // /new、/resume、/reload 都会走这对钩子（旧实例 shutdown → 新实例 start），不会留孤儿组件。
  pi.on("session_start", async (_event, ctx) => {
    // 连续错误阈值的 "auto" 要读 pi 的 retry.maxRetries：getSettings() 在扩展加载期会抛
    // notInitialized，只有 session_start 绑定后才可用（bindExtensions 之后才 emit 本事件，
    // TUI / RPC / print 一次性宿主都走这条路，且都先于任何工具调用）。失败只是留在 pi 默认值上。
    resolveStreakLimit();
    if (!ctx.hasUI) return; // print/json 没有 UI，什么都不做
    widgetUi = ctx.ui;
    if (ctx.mode !== "tui") return; // RPC：只走 pushWidgetLines 的字符串数组
    // 等 pi-tui 到位再装配组件；拿不到就退回字符串数组，不让 widget 拖垮扩展
    if (!(await tuiReady)) return;
    ctx.ui.setWidget(
      "acp-delegate",
      (t, theme) => {
        widgetTui = t;
        let cachedWidth = -1;
        let cachedLines: string[] = [];
        return {
          render(width: number): string[] {
            if (!widgetDirty && cachedWidth === width) return cachedLines;
            widgetDirty = false;
            cachedWidth = width;
            const m = widgetModel(runner, Date.now());
            if (m.rows.length === 0) return (cachedLines = []);
            const inner = Math.max(0, width - 2); // 留出左右各 1 列边距
            const lines = [theme.fg("dim", m.head)];
            for (const row of m.rows) {
              const s = widgetSegments(row, inner);
              // icon 段已含对齐空格（▶/⏳ 都是 3 列），直接接角色列。title/activity 先 strip：
              // truncateToWidth 截断时会在省略号前插一个裸 reset，行内无颜色时它多余，行尾时则被下一行的 fg 盖掉
              lines.push(
                theme.fg("accent", s.icon) +
                  theme.fg("accent", s.agent) +
                  " " +
                  theme.fg("muted", s.duration) +
                  "  " +
                  plain(s.title) +
                  (s.activity ? theme.fg("dim", ` · ${plain(s.activity)}`) : ""),
              );
            }
            if (m.more > 0) lines.push(theme.fg("dim", `… 还有 ${m.more} 个，/acp-fleet 查看`));
            return (cachedLines = lines);
          },
          invalidate() {
            widgetDirty = true;
          },
          dispose() {
            if (widgetTui === t) widgetTui = null;
          },
        };
      },
      { placement: "belowEditor" },
    );
    // 装配完立刻按当前状态刷一次
    requestWidgetRender();
  });
  pi.on("session_shutdown", () => {
    notifier?.shutdown();
    runner.shutdownAll();
    // settle 等待不可能还在跑（pi settle 之前不会走 shutdown），但防御式复位，别留态。
    settle.active = false;
    settle.aborted = false;
    if (settle.inputUnsubscribe) {
      settle.inputUnsubscribe();
      settle.inputUnsubscribe = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    heartbeatStartedAt = 0;
    if (widgetTimer) {
      clearInterval(widgetTimer);
      widgetTimer = null;
    }
    widgetTui = null;
    widgetUi = null;
  });
  // 模型 read/cat 结果文件 → 标记已读（notifyIfRead）
  pi.on("tool_call", (event) => {
    const ev = event as { toolName?: string; input?: Record<string, unknown> };
    if (ev.toolName === "read" && typeof ev.input?.path === "string") notifier?.markRead(ev.input.path);
    else if (ev.toolName === "bash" && typeof ev.input?.command === "string") notifier?.markReadByCommand(ev.input.command);
  });
  // 子代理 usage 交给 pi 计入会话统计（footer / /session）
  pi.on("tool_result", (event) => {
    const ev = event as { toolName?: string; usage?: ToolRes["usage"] };
    if ((ev.toolName === "acp_delegate" || ev.toolName === "acp_delegate_wait" || ev.toolName === "acp_delegate_cancel") && ev.usage) {
      pi.appendUsage?.({ kind: "subagent", note: ev.toolName, usage: ev.usage } as never);
    }
  });
}
