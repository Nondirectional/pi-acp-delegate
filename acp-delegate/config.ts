/**
 * config.ts — 运行策略（policy）解析
 *
 * 为什么要有这一层：
 *   子代理的超时、并发、嵌套深度这些"旋钮"会随任务性质变化（长评审要放宽时限、
 *   小机器要限并发）。我们把所有旋钮收口在这里统一解析，其它模块只读结果。
 *
 * 解析顺序：环境变量 > 内置默认值。不引入配置文件——前身方案用 ~/.pi/acp.json
 * 是因为它还要放压缩参数；我们只有几个旋钮，环境变量足够，少一个文件就少一处漂移。
 * 环境变量名沿用前身方案的 PI_ACP_DELEGATE_* 命名，用户已有的 shell 配置继续有效。
 *
 * 坚持一条原则：非法值只告警并回退，绝不抛错。配置写错不该让整个 pi 会话起不来。
 */

/** pi 支持的思考等级。顺序即强弱。 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface Policy {
  /** 嵌套深度上限：主会话=0，第一层子代理=1。默认 2 表示允许"主→子→孙"，孙不能再派。 */
  maxDepth: number;
  /** 同步模式硬时限（毫秒）；null = 不限。 */
  syncTimeoutMs: number | null;
  /** 异步模式空闲看门狗（毫秒）：这么久没有任何输出就杀掉；null = 关闭。 */
  idleTimeoutMs: number | null;
  /** 异步模式硬时限（毫秒）；null = 不限。 */
  asyncTimeoutMs: number | null;
  /** 同时运行的后台子代理上限；Infinity = 不限。 */
  maxConcurrent: number;
  /** 模型在运行结束后已经 read 过结果文件，是否还补发通知。 */
  notifyIfRead: "skip" | "always";
  /** /acp-fleet 的快捷键；"" 表示不注册。 */
  fleetShortcut: string;
  /** 多个 run 在这个窗口内先后完成 → 合并成一条通知，减少对主会话的打断。 */
  notifyCoalesceMs: number;
  /**
   * 连续错误看门狗：整 run 从未成功过一次请求、又连续这么多次 provider 报错就提前收工；0 = 关闭。
   * "auto"（默认）= 跟随 pi 的 retry.maxRetries + 2：pi 自己放弃前多留一次余量，既不会误杀正常重试，
   * 也不必让用户手算。加载期读不到 pi 设置，"auto" 在 session_start 时由 resolveErrorStreakLimit() 落成数字。
   */
  errorStreakLimit: number | "auto";
  /**
   * 终局失败宽限（毫秒）：pi 已判定"不会再重试"却不退出时，等这么久再杀；0 = 不设宽限，只等 pi 自己退。
   * 正常情况下 pi 在 agent_settled 后几百毫秒内退出，宽限只是 teardown 卡住时的兜底。
   */
  terminalGraceMs: number;
}

const MINUTE = 60_000;

/** 终局失败宽限的默认秒数。单独成常量是为了让回退表达式不写成容易出错的 `默认/1000`。 */
const TERMINAL_GRACE_DEFAULT_SECONDS = 10;

/** pi 默认 retry.maxRetries=3。读不到 pi 设置（老版本 / 一次性宿主）时 "auto" 按这个算。 */
export const PI_DEFAULT_MAX_RETRIES = 3;

/** 内置默认值。单独成表是为了让"默认是什么"一眼可见，也方便自检脚本对照。 */
export const DEFAULT_POLICY: Policy = {
  maxDepth: 2,
  syncTimeoutMs: 5 * MINUTE,
  idleTimeoutMs: 5 * MINUTE,
  asyncTimeoutMs: 30 * MINUTE,
  maxConcurrent: Infinity,
  notifyIfRead: "skip",
  fleetShortcut: "ctrl+alt+d",
  notifyCoalesceMs: 300,
  errorStreakLimit: "auto",
  terminalGraceMs: TERMINAL_GRACE_DEFAULT_SECONDS * 1000,
};

/** 环境变量名集中在这里，文档与自检都引用这一张表。 */
export const ENV = {
  maxDepth: "PI_ACP_DELEGATE_MAX_DEPTH",
  syncTimeout: "PI_ACP_DELEGATE_SYNC_TIMEOUT_MINUTES",
  idleTimeout: "PI_ACP_DELEGATE_IDLE_TIMEOUT_MINUTES",
  asyncTimeout: "PI_ACP_DELEGATE_ASYNC_TIMEOUT_MINUTES",
  maxConcurrent: "PI_ACP_DELEGATE_MAX_CONCURRENT",
  notifyIfRead: "PI_ACP_DELEGATE_NOTIFY_IF_READ",
  fleetShortcut: "PI_ACP_DELEGATE_FLEET_SHORTCUT",
  notifyCoalesce: "PI_ACP_DELEGATE_NOTIFY_COALESCE_MS",
  errorStreak: "PI_ACP_DELEGATE_ERROR_STREAK",
  terminalGrace: "PI_ACP_DELEGATE_TERMINAL_GRACE_SECONDS",
} as const;

/** 把环境变量里的"分钟"解析成毫秒。0/负数视为关闭（null）；非数字回退默认并告警。 */
function minutesToMs(raw: string | undefined, name: string, fallback: number | null): number | null {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    warn(`${name}=${JSON.stringify(raw)} 不是数字，回退默认 ${fallback === null ? "关闭" : fallback / MINUTE + "分钟"}`);
    return fallback;
  }
  if (n <= 0) return null;
  return Math.floor(n * MINUTE);
}

function positiveInt(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    warn(`${name}=${JSON.stringify(raw)} 不是 ≥1 的整数，回退默认 ${fallback}`);
    return fallback;
  }
  return n;
}

/** setTimeout 的毫秒上限（2^31−1，约 24.8 天）：超过它 Node 会告警并**立即触发**，配得过大反而变成立即杀。 */
const MAX_TIMER_MS = 0x7fffffff;

/**
 * 连续错误阈值的解析：数字（≥0，0 = 关闭）或 "auto"（跟随 pi 的 retry.maxRetries + 2）。
 * 非法值告警并回退 auto——回退到关闭会让用户以为看门狗在跑，比回退 auto 更糟。
 */
function parseErrorStreakLimit(raw: string | undefined, name: string): number | "auto" {
  if (raw === undefined) return "auto";
  const s = raw.trim().toLowerCase();
  if (s === "auto") return "auto";
  const n = Number(s);
  if (Number.isInteger(n) && n >= 0) return n;
  warn(`${name}=${JSON.stringify(raw)} 不是 ≥0 的整数或 auto，回退 auto`);
  return "auto";
}

/** 非负整数秒（0 = 关闭）转毫秒，夹到 setTimeout 上限。非法值告警并回退，绝不抛错。 */
function nonNegIntSeconds(raw: string | undefined, name: string, fallbackSeconds: number): number {
  if (raw === undefined) return fallbackSeconds * 1000;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    warn(`${name}=${JSON.stringify(raw)} 不是 ≥0 的整数，回退默认 ${fallbackSeconds}`);
    return fallbackSeconds * 1000;
  }
  return Math.min(n * 1000, MAX_TIMER_MS);
}

function warn(msg: string): void {
  // 用 console.error 而不是抛错：扩展加载期的告警会出现在 pi 的启动横幅里，不阻断会话。
  console.error(`[acp-delegate] 配置告警：${msg}`);
}

/** 读环境变量并解析成策略。传 env 是为了自检脚本可以注入假环境。 */
export function resolvePolicy(env: NodeJS.ProcessEnv = process.env): Policy {
  const notifyIfRead = env[ENV.notifyIfRead];
  const coalesce = env[ENV.notifyCoalesce];
  return {
    maxDepth: positiveInt(env[ENV.maxDepth], ENV.maxDepth, DEFAULT_POLICY.maxDepth),
    syncTimeoutMs: minutesToMs(env[ENV.syncTimeout], ENV.syncTimeout, DEFAULT_POLICY.syncTimeoutMs),
    idleTimeoutMs: minutesToMs(env[ENV.idleTimeout], ENV.idleTimeout, DEFAULT_POLICY.idleTimeoutMs),
    asyncTimeoutMs: minutesToMs(env[ENV.asyncTimeout], ENV.asyncTimeout, DEFAULT_POLICY.asyncTimeoutMs),
    maxConcurrent:
      env[ENV.maxConcurrent] === undefined ? DEFAULT_POLICY.maxConcurrent : positiveInt(env[ENV.maxConcurrent], ENV.maxConcurrent, DEFAULT_POLICY.maxConcurrent),
    notifyIfRead:
      notifyIfRead === undefined
        ? DEFAULT_POLICY.notifyIfRead
        : notifyIfRead === "skip" || notifyIfRead === "always"
          ? notifyIfRead
          : (warn(`${ENV.notifyIfRead}=${JSON.stringify(notifyIfRead)} 非法，回退 ${DEFAULT_POLICY.notifyIfRead}`), DEFAULT_POLICY.notifyIfRead),
    // 快捷键：环境变量设为空串 = 显式禁用；未设 = 默认
    fleetShortcut: env[ENV.fleetShortcut] === undefined ? DEFAULT_POLICY.fleetShortcut : env[ENV.fleetShortcut]!,
    notifyCoalesceMs:
      coalesce === undefined
        ? DEFAULT_POLICY.notifyCoalesceMs
        : Number.isFinite(Number(coalesce)) && Number(coalesce) >= 0
          ? Math.floor(Number(coalesce))
          : (warn(`${ENV.notifyCoalesce}=${JSON.stringify(coalesce)} 非法，回退 ${DEFAULT_POLICY.notifyCoalesceMs}`), DEFAULT_POLICY.notifyCoalesceMs),
    errorStreakLimit: parseErrorStreakLimit(env[ENV.errorStreak], ENV.errorStreak),
    terminalGraceMs: nonNegIntSeconds(env[ENV.terminalGrace], ENV.terminalGrace, TERMINAL_GRACE_DEFAULT_SECONDS),
  };
}

/**
 * 把策略里的 "auto" 落成具体阈值。pi 的 retry.maxRetries 决定"连续多少条 error 之后 pi 才放弃"
 * （默认 3 → 第 4 条后 willRetry=false），阈值取 maxRetries + 2：
 *   - 严格大于 maxRetries + 1，绝不抢在 pi 的最后一次合法重试之前动手（误杀一次正常重试的代价远高于多等一轮）；
 *   - 多出的第 2 次是余量——pi 关闭重试（enabled=false / maxRetries=0）时阈值是 2 而不是 1，
 *     单次瞬时错误仍有机会被 pi 自己的下一轮救回来。
 * 读不到 pi 设置时按 PI_DEFAULT_MAX_RETRIES 算。已是数字的策略原样返回。
 */
export function resolveErrorStreakLimit(limit: number | "auto", piMaxRetries: number | undefined): number {
  if (limit !== "auto") return limit;
  const n = typeof piMaxRetries === "number" && Number.isFinite(piMaxRetries) && piMaxRetries >= 0 ? Math.floor(piMaxRetries) : PI_DEFAULT_MAX_RETRIES;
  return n + 2;
}

// ── 模型 / 思考等级解析 ─────────────────────────────────────────────────

const SUFFIX_RE = /:(off|minimal|low|medium|high|xhigh|max)$/i;

export function normalizeThinking(v: unknown): ThinkingLevel | undefined {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return (THINKING_LEVELS as readonly string[]).includes(s) ? (s as ThinkingLevel) : undefined;
}

/**
 * 从 model 字符串里拿掉 `:<thinking>` 后缀后剩余的部分。供需要单独传 --thinking 的场景用。
 */
export function stripModelSuffix(raw: string | undefined): string | undefined {
  return splitModelSpec(raw).model;
}

export interface ModelSpec {
  /** `provider/id`，不带 thinking 后缀。 */
  model?: string;
  thinking?: ThinkingLevel;
}

/**
 * 把 `provider/id:<thinking>` 拆成 model + thinking。
 * 思考等级可以写在模型串后面（pi CLI 同款写法），这是"一处写两件事"的简写。
 */
export function splitModelSpec(raw: string | undefined): ModelSpec {
  if (!raw) return {};
  const s = raw.trim();
  const m = s.match(SUFFIX_RE);
  if (m) return { model: s.slice(0, m.index!), thinking: normalizeThinking(m[1]) };
  return { model: s };
}

/**
 * 决定子进程用什么模型和思考等级。
 *
 * 优先级（高 → 低）：
 *   1. 本次调用的 model / thinkingLevel 参数
 *   2. 角色文件 frontmatter 的 model / thinking
 *   3. 父会话当前模型（只继承模型，不继承 thinking——让子进程用 pi 自己的默认）
 *
 * 为什么 thinking 不从父会话继承：主会话常常开 max 做深度思考，但只读调研用不到，
 * 白烧 token。让角色文件自己决定，没写就用 pi 默认。
 */
export function resolveRunModel(
  input: { model?: string; thinkingLevel?: string },
  role: { model?: string; thinking?: string },
  parentModel?: string,
): ModelSpec {
  const fromInput = splitModelSpec(input.model);
  const fromRole = splitModelSpec(role.model);
  const model = fromInput.model ?? fromRole.model ?? (parentModel ? splitModelSpec(parentModel).model : undefined);
  const thinking =
    normalizeThinking(input.thinkingLevel) ??
    fromInput.thinking ??
    normalizeThinking(role.thinking) ??
    fromRole.thinking;
  // off 必须原样保留：本机 pi 默认 thinking 是 max，"不传"不等于"关闭"。
  return { model, thinking };
}

/** 拼成 pi CLI 认识的 `--model` 参数值。没有模型就返回 undefined（让子进程用默认模型）。 */
export function formatModelArg(spec: ModelSpec): string | undefined {
  if (!spec.model) return undefined;
  return spec.thinking ? `${spec.model}:${spec.thinking}` : spec.model;
}

/**
 * wait 工具的 timeout 参数纠偏。
 * 模型经常把"秒"当"毫秒"传（写 180 以为是 3 分钟）。低于 1 秒的等待没有意义，
 * 所以 ≤1000 的值一律按秒重新解释，再夹到 [1s, 上限] 区间。
 */
export function resolveWaitTimeoutMs(raw: number | undefined, maxMs = 10 * MINUTE): number {
  const MIN = 1000;
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) return maxMs;
  let ms = raw;
  if (raw <= 1000) ms = raw * 1000;
  return Math.min(Math.max(Math.floor(ms), MIN), maxMs);
}

/** 单次调用的 timeoutMinutes 覆盖。非法值回退到 fallbackMs；上限 24 小时，防手滑。 */
export function resolvePerCallTimeoutMs(raw: number | undefined, fallbackMs: number | null): number | null {
  const MAX = 24 * 60 * MINUTE;
  if (raw === undefined) return fallbackMs;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    warn(`timeoutMinutes=${JSON.stringify(raw)} 非法，回退默认`);
    return fallbackMs;
  }
  if (n === 0) return null;
  return Math.min(Math.floor(n * MINUTE), MAX);
}

// ── 嵌套深度 ───────────────────────────────────────────────────────────

/** 当前进程的嵌套深度：主会话 0，子代理里是父深度+1（由 runner.buildChildEnv 写进 env）。 */
export const DEPTH_ENV = "PI_ACP_DELEGATE_DEPTH";

const DEPTH_RE = /^\d+$/;

/**
 * 读当前进程的嵌套深度。未设 / 空串 / 非数字一律当主会话（0），不抛错——
 * 这个值来自我们自己写的 env，但手敲启动时也可能写错，不能因此让会话起不来。
 * 传 env 是为了自检脚本可以注入假环境。
 */
export function currentDepth(env: NodeJS.ProcessEnv = process.env): number {
  const v = env[DEPTH_ENV];
  return v && DEPTH_RE.test(v) ? Number(v) : 0;
}

/** 是否运行在 acp_delegate 派出的子代理进程里。 */
export function isSubagent(env: NodeJS.ProcessEnv = process.env): boolean {
  return currentDepth(env) > 0;
}

/**
 * 是否该把「完成通知说明」注入系统提示。只给主会话：子代理不等通知、也不再派发，
 * 注进去只会在系统提示里暗示"你可以派发"，与禁止嵌套派发相悷。
 * 单独成函数是为了自检能直接断言，不用拉起 pi。
 */
export function shouldInjectSystemNote(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isSubagent(env);
}
