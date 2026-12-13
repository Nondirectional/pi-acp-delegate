/**
 * runner.ts — 子代理子进程的生命周期管理
 *
 * 职责：
 *   1. 组装 pi CLI 参数（模型、思考等级、工具白名单、角色系统提示词、会话文件）
 *   2. spawn 子进程，prompt 走 stdin（避免 argv 长度上限）
 *   3. 五道看门狗：空闲（多久没输出）、同步/异步硬时限、终局失败宽限、连续错误
 *      - 前三道是"它太慢"；后两道是"它没救了"：provider 持续报错时 pi 会自动重试（默认 3 次，
 *        可配到 10 次），期间 stdout 一直有输出、空闲看门狗永远不触发，只能一路跑到硬时限。
 *   4. 并发闸门：同时跑太多子进程会抢 CPU/撞限流，超出的排队（FIFO）
 *   5. cancel：杀进程或从队列摘除
 *
 * 终态判定（RunnerResult.status）：
 *   completed  exit 0、末条 assistant 不是 error、且有回复文本
 *   failed     exit≠0；或末条 assistant 的 stopReason=error（pi 的 JSON 模式报错也 exit 0，exit code
 *              说明不了成败）；或 exit 0 但零文本（thinking-only 停止不算交付）；或被看门狗杀
 *   cancelled  被 acp_delegate_cancel 或父会话中止
 *
 * 为什么用 `pi --mode json -p`：pi 官方的一次性模式，输出逐行 JSON，跨平台、无外部依赖，
 * 事件足够丰富（工具调用、usage、agent_end 全都有）。trellis 扩展用同一机制跑了很久。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve, sep } from "node:path";

import { resolveErrorStreakLimit, type Policy } from "./config.ts";
import { packageDir } from "./agents.ts";
import { applyEventLine, finalizeOut, newEventState, type EventState } from "./events.ts";

export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

/** 一次委派（run）的全部状态。notify.ts / fleet.ts 都读它。 */
export interface DelegateRun {
  runId: string;
  agent: string;
  /** 任务全文（给子代理的 prompt）。 */
  task: string;
  /** 任务标题：task 的首个非空行，截到 80 字符，用于通知头与列表。 */
  title: string;
  cwd: string;
  startedAt: number;
  finishedAt?: number;
  status: RunStatus;
  exitCode?: number | null;
  exitSignal?: string | null;
  /** 看门狗终止时的原因，例如 "idle 5m"、"async 30m"。 */
  timedOut?: string;
  resumedFrom?: string;
  child?: ChildProcess;
  state: EventState;
  /** 结果文件三件套的路径。 */
  outFile: string;
  activityFile: string;
  sessionFile?: string;
  stderrTail: string;
  /** 投递去重：通知已注入 / wait 已取走 / 因模型已读而抑制。 */
  injected?: boolean;
  consumed?: boolean;
  readSuppressed?: boolean;
  /** 模型在 finishedAt 之后 read 过结果文件的时间戳。 */
  readAt?: number;
  /** 终态时唤醒 wait 的回调。 */
  waiter?: () => void;
  cancelRequested?: boolean;
  /** 父工具调用的 signal（主会话 Esc 中止时传播给子进程）。 */
  parentSignal?: AbortSignal;
  /** 实际使用的模型串（验收用，fleet 列表里也显示）。 */
  modelUsed?: string;
  /** 已进入通知合并队列，等下一次批量投递。 */
  notifyQueued?: boolean;
  /**
   * 本次 run 生效的连续错误阈值（policy.errorStreakLimit 的 "auto" 已落成数字；0 = 关闭）。
   * 派发时快照：同一个 run 的判定口径不该因中途改设置而变。
   */
  errorStreakLimit?: number;
}

/** 子进程启动所需的一切。create() 时组装好，排队期间原样保存。 */
export interface SpawnSpec {
  agentName: string;
  systemPrompt: string;
  /** 工具白名单；undefined = pi 默认全集。 */
  tools?: string[];
  /** 已拼好的 `--model` 值，undefined 表示不传。 */
  modelArg?: string;
  thinkingArg?: string;
  cwd: string;
  /** resumeFrom 对应的旧会话文件；有则用 --session 续跑。 */
  resumeSessionFile?: string;
  /** 当前嵌套深度（父的深度+1）。 */
  depth: number;
  /** true = 子进程里 acp_delegate 自动同步（一次性宿主）。 */
  childSync: boolean;
  /** 同步模式（父在等结果）。决定用哪条硬时限。 */
  sync: boolean;
  /** 嵌套深度上限，传播给子进程，让整棵派发树用同一个上限。 */
  maxDepth: number;
  /**
   * 父进程实际加载的包根目录（含 package.json），子进程据此用 -e 显式加载同一份扩展，
   * 让整棵派发树跑同一份代码。不传则子进程走 pi 默认包发现，可能加载到另一份副本
   * （仓库工作区改了、git 安装副本没改），出现"主会话是新代码、子代理是旧代码"的错位。
   * create() 默认填 packageDir()。
   */
  selfPackageDir?: string;
}

export interface LaunchOptions {
  task: string;
  resumedFrom?: string;
  /** 本次调用的硬时限（毫秒）；undefined = 用策略默认。null = 本次不限。 */
  timeoutMs?: number | null;
  parentSignal?: AbortSignal;
}

/** SIGTERM 后这么久还没退就 SIGKILL。给子进程一点清理时间。 */
export const KILL_GRACE_MS = 1500;
const STDERR_KEEP = 32 * 1024;
const ACTIVITY_HEADER_MAX = 200;

/** 所有 run 的落盘目录。固定在 $TMPDIR/acp-delegate，沿用前身方案的路径，老习惯不变。 */
export function outDir(): string {
  return join(tmpdir(), "acp-delegate");
}

export function newRunId(): string {
  const t = Date.now().toString(36).slice(-6);
  const r = Math.random().toString(36).slice(2, 6);
  return `del_${t}_${r}`;
}

/** 任务标题：跳过协议行（显式 "Active task:" 标记，以及 taskWithProtocol 的包裹块）后取第一行正文，截 80 字。 */
export function taskTitle(task: string): string {
  // 真实链路里 title 取自原始 task（create 时还没加协议头）；这里的 replace 是兼容
  // "直接把带协议头的文本喂进来"的调用方：把 <acp-delegate-task>…</acp-delegate-task> 整块去掉。
  const stripped = task.replace(/^<acp-delegate-task>[\s\S]*?<\/acp-delegate-task>\s*\n?/, "");
  const line =
    stripped
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("Active task:")) ?? "";
  return line.length > 80 ? line.slice(0, 77) + "…" : line;
}

// ── pi CLI 定位 ─────────────────────────────────────────────────────────

/**
 * 找到 pi 的 CLI 入口。
 * 优先用当前进程的 node 跑 cli.js（保证和父会话同一个 pi 版本），找不到再退回 PATH 里的 `pi`。
 * 与项目里 trellis 扩展的 resolvePiCli 同源，经过实际验证。
 */
export function resolvePiCli(): { command: string; args: string[] } {
  for (const arg of process.argv) {
    if (/pi-coding-agent[\\/]dist[\\/]cli\.js$/i.test(arg)) {
      const p = resolve(arg);
      if (existsSync(p)) return { command: process.execPath, args: [p] };
    }
  }
  const cands: string[] = [];
  const add = (base: string) =>
    cands.push(join(base, "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"));
  const prefix = process.env.npm_config_prefix;
  if (prefix) add(prefix);
  if (process.env.APPDATA) add(join(process.env.APPDATA, "npm"));
  for (const e of (process.env.PATH ?? "").split(delimiter)) {
    if (e.trim()) add(dirname(e.trim()));
  }
  for (const c of cands) if (existsSync(c)) return { command: process.execPath, args: [c] };
  return { command: "pi", args: [] };
}

// ── 子进程参数 ───────────────────────────────────────────────────────────

/**
 * 组装 argv。
 * 不加 --no-extensions：子代理需要 MCP 工具、skills 等扩展才能干活；这也意味着子进程会加载
 * 本扩展、能再派子代理——嵌套深度上限就是为这个场景设的。
 *
 * 会话文件：新 run 用 <outDir>/<runId>.session.jsonl（pi 对不存在的 --session 路径会就地创建）；
 * 续跑（resumeFrom）则直接 --session 旧文件——pi 会加载旧对话并在同一文件里追加，
 * 这才是"续跑"而不是"重开"。
 */
export function buildPiArgs(spec: SpawnSpec, sessionFile?: string): string[] {
  const args = ["--mode", "json", "-p"];
  // 显式加上父进程加载的这份扩展，整棵派发树跑同一份代码（见 extensionArgsForChild）
  if (spec.selfPackageDir) args.push(...extensionArgsForChild(spec.selfPackageDir));
  // 续跑用旧文件（pi 会加载旧对话并追加）；新 run 用 create() 里按 runId 生成的路径
  const session = spec.resumeSessionFile ?? sessionFile;
  if (session) args.push("--session", session);
  if (spec.modelArg) args.push("--model", spec.modelArg);
  if (spec.thinkingArg) args.push("--thinking", spec.thinkingArg);
  if (spec.tools && spec.tools.length > 0) args.push("--tools", spec.tools.join(","));
  // 角色系统提示词用追加而不是替换：保留 pi 的基础编码助手提示与工具说明。
  args.push("--append-system-prompt", spec.systemPrompt);
  return args;
}

/** 子进程环境变量：传播嵌套深度；清掉父会话 id 防撞；一次性宿主下强制同步。 */
export function buildChildEnv(spec: SpawnSpec): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PI_SESSION_ID;
  delete env.PI_SESSIONID;
  env.PI_ACP_DELEGATE_DEPTH = String(spec.depth);
  env.PI_ACP_DELEGATE_MAX_DEPTH = String(spec.maxDepth);
  if (spec.childSync) env.PI_ACP_DELEGATE_FORCE_SYNC = "1";
  return env;
}

/**
 * 子进程加载本扩展的 -e 参数（见 SpawnSpec.selfPackageDir）。
 *
 * 两件事：
 *
 * 1. 传**入口文件**而不是目录。pi 对扩展按 resolvedPath 去重，但 `-e <目录>` 与包管理器从
 *    package.json 解析出的 `<目录>/index.ts` 是两个不同的 key，同一份扩展会被加载两遍，同名工具
 *    让第二份整体加载失败（实测生产形态也会炸：`Tool "acp_delegate" conflicts with <同一路径>`）。
 *    传入口文件则与默认发现命中同一 key，只加载一次，MCP / 其它扩展照常。
 *
 * 2. 开发态加 `-ne`。父进程自己是靠 `-e <本包某入口>` 加载的（pi -e /path/to/acp-delegate 起的），
 *    说明机器上默认发现里还有另一份安装副本；子进程若同时拿到"仓库入口 + 默认发现"就是两份不同
 *    路径的同一扩展，必撞。只能 `-ne -e <仓库入口…>`：子进程只跑父这份扩展，其它扩展丢失——
 *    开发态可接受，且与父用 `-ne` 起时行为一致。判定依据就是 process.argv 里的 -e 是否指向本包。
 *
 * 入口清单以 package.json 的 pi.extensions 为准（本包只有一个入口）；读不到清单时退回
 * `<dir>/index.ts`；一个入口都凑不出来就返回空数组，让子进程走默认发现（旧行为）。
 */
export function extensionArgsForChild(pkgDir: string, argv: string[] = process.argv): string[] {
  const files = packageExtensionEntries(pkgDir);
  if (files.length === 0) return [];
  const dev = extensionLoadedViaArgv(pkgDir, argv);
  return [...(dev ? ["-ne"] : []), ...files.flatMap((f) => ["-e", f])];
}

/** 父进程的 argv 里有没有指向 pkgDir 之内的 -e / --extension（目录或入口文件都算）。 */
export function extensionLoadedViaArgv(pkgDir: string, argv: string[] = process.argv): boolean {
  const root = resolve(pkgDir);
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] !== "-e" && argv[i] !== "--extension") continue;
    const p = resolve(argv[i + 1]);
    if (p === root || p.startsWith(root + sep) || dirname(p) === root) return true;
  }
  return false;
}

/** 读包清单 pi.extensions，解析成绝对路径；只保留实际存在的文件。 */
export function packageExtensionEntries(pkgDir: string): string[] {
  const out: string[] = [];
  try {
    const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf-8")) as { pi?: { extensions?: unknown } };
    const list = Array.isArray(manifest.pi?.extensions) ? manifest.pi!.extensions : [];
    for (const e of list) {
      if (typeof e !== "string" || !e) continue;
      const p = resolve(pkgDir, e);
      if (existsSync(p)) out.push(p);
    }
  } catch {
    // 没有 package.json 或不是合法 JSON：走下面的兜底
  }
  if (out.length > 0) return out;
  const fallback = join(pkgDir, "index.ts");
  return existsSync(fallback) ? [fallback] : [];
}

/**
 * 给任务文本加协议头放最前面：<acp-delegate-task> 包裹标签 + 一句“结果怎么交付”。
 * 身份与通用守则由角色 include 的共享片段负责（提示词分层 L2），这里只留随调用变化的信息：
 * 同步模式结果是工具返回值；异步模式结果落盘到结果文件。
 * 包裹标签必须保留——selftest 的 taskTitle 断言依赖协议行在首行的形态。
 */
export function taskWithProtocol(task: string, sync: boolean): string {
  return [
    "<acp-delegate-task>",
    sync
      ? "你的最终回复会直接作为结果返回给主会话。"
      : "你的最终回复会落盘到结果文件，主会话读取的就是它；完整结论写在最终回复正文里。",
    "</acp-delegate-task>",
    "",
    task,
  ].join("\n");
}

// ── 并发闸门 ─────────────────────────────────────────────────────────────

/** FIFO 队列。容量可在运行期变化（策略是只读的，但留这个口子给以后的运行期调整）。 */
export class Gate {
  private queue: Array<{ runId: string; launch: () => void }> = [];
  active = 0;
  private capacity: () => number;
  constructor(capacity: () => number) {
    this.capacity = capacity;
  }
  get queued() {
    return this.queue.length;
  }
  /** 有空位就立刻启动并返回 true；否则入队返回 false。 */
  launchOrQueue(runId: string, launch: () => void): boolean {
    if (this.active < this.capacity()) {
      this.active += 1;
      launch();
      return true;
    }
    this.queue.push({ runId, launch });
    return false;
  }
  /** 排队中的 run 被取消：从队列摘掉。返回是否真的在队列里。 */
  dequeue(runId: string): boolean {
    const i = this.queue.findIndex((q) => q.runId === runId);
    if (i < 0) return false;
    this.queue.splice(i, 1);
    return true;
  }
  /** 一个 run 结束：释放名额并按 FIFO 启动下一个。返回因容量不足无法启动的滞留项。 */
  release(): { runId: string }[] {
    this.active = Math.max(0, this.active - 1);
    const stranded: { runId: string }[] = [];
    while (this.queue.length > 0 && this.active < this.capacity()) {
      const next = this.queue.shift()!;
      this.active += 1;
      next.launch();
    }
    if (this.active >= this.capacity()) {
      for (const q of this.queue.splice(0)) stranded.push({ runId: q.runId });
    }
    return stranded;
  }
}

// ── Runner ───────────────────────────────────────────────────────────────

export interface RunCallbacks {
  onStart?: (run: DelegateRun) => void;
  onDone?: (run: DelegateRun) => void;
  /** 子代理每有新活动（工具调用开始/结束、文本块结束）时触发，widget 据此即时刷新。 */
  onActivity?: (run: DelegateRun) => void;
}

export class Runner {
  readonly runs = new Map<string, DelegateRun>();
  private gate = new Gate(() => this.policy.maxConcurrent);
  /** 为 true 时把子进程 argv 写进活动日志，验收"角色模型/工具白名单是否生效"用。 */
  logArgv = true;

  /**
   * 连续错误看门狗的生效阈值。policy.errorStreakLimit 为 "auto" 时在 session_start 里由 index.ts
   * 调 setErrorStreakLimit() 落成数字（那时才能读 pi 的 retry.maxRetries）；派发时若仍是 "auto"
   * （一次性宿主没走 session_start）就按 pi 默认值算。
   */
  private streakLimit: number | "auto";

  private policy: Policy;
  private cb: RunCallbacks;
  constructor(policy: Policy, cb: RunCallbacks = {}) {
    this.policy = policy;
    this.cb = cb;
    this.streakLimit = policy.errorStreakLimit;
    mkdirSync(outDir(), { recursive: true });
    mkdirSync(join(outDir(), "sessions"), { recursive: true });
  }

  /** 把 "auto" 落成数字（见 resolveErrorStreakLimit）。之后新派发的 run 用新阈值。 */
  setErrorStreakLimit(piMaxRetries: number | undefined): number {
    this.streakLimit = resolveErrorStreakLimit(this.policy.errorStreakLimit, piMaxRetries);
    return this.streakLimit;
  }

  /** 当前生效的连续错误阈值（"auto" 未解析时按 pi 默认值算），只读。 */
  get effectiveStreakLimit(): number {
    return typeof this.streakLimit === "number" ? this.streakLimit : resolveErrorStreakLimit("auto", undefined);
  }

  get activeCount(): number {
    let n = 0;
    for (const r of this.runs.values()) if (r.status === "running") n++;
    return n;
  }
  get queuedCount(): number {
    return this.gate.queued;
  }

  /** 创建 run 记录并进入闸门。返回的 run 可能是 running 也可能是 queued。 */
  create(spec: SpawnSpec, opts: LaunchOptions): DelegateRun {
    // 子代理跑父进程加载的这份代码，而不是让子进程自己再发现一遍（见 SpawnSpec.selfPackageDir）
    spec = { ...spec, selfPackageDir: spec.selfPackageDir ?? packageDir() };
    const runId = newRunId();
    const outFile = join(outDir(), `${runId}.out`);
    const activityFile = join(outDir(), `${runId}.activity`);
    // 会话文件与 runId 同名：/acp-fleet、通知、resume 三处显示的路径才对得上
    const sessionFile = join(outDir(), `${runId}.session.jsonl`);
    writeFileSync(outFile, "", "utf-8");
    writeFileSync(
      activityFile,
      `[acp-delegate] agent=${spec.agentName} cwd=${spec.cwd} depth=${spec.depth} sync=${spec.sync}\n[task] ${opts.task.slice(0, ACTIVITY_HEADER_MAX)}\n`,
      "utf-8",
    );
    const run: DelegateRun = {
      runId,
      agent: spec.agentName,
      task: opts.task,
      title: taskTitle(opts.task),
      cwd: spec.cwd,
      startedAt: 0,
      status: "queued",
      state: newEventState(),
      outFile,
      activityFile,
      sessionFile,
      stderrTail: "",
      resumedFrom: opts.resumedFrom,
      parentSignal: opts.parentSignal,
      modelUsed: spec.modelArg,
      errorStreakLimit: this.effectiveStreakLimit,
    };
    this.runs.set(runId, run);
    const hardMs = opts.timeoutMs ?? (spec.sync ? this.policy.syncTimeoutMs : this.policy.asyncTimeoutMs);
    this.gate.launchOrQueue(runId, () => this.spawn(run, spec, opts, hardMs));
    this.cb.onStart?.(run);
    return run;
  }

  private spawn(run: DelegateRun, spec: SpawnSpec, opts: LaunchOptions, hardMs: number | null): void {
    run.startedAt = Date.now();
    run.status = "running";
    const inv = resolvePiCli();
    const args = [...inv.args, ...buildPiArgs(spec, run.sessionFile)];
    if (this.logArgv) appendFileSync(run.activityFile, `[argv] ${inv.command} ${args.join(" ")}\n`, "utf-8");
    // 续跑时 run.sessionFile 指向旧文件（实际写入的那个），cancel/resume 链路才能一路串下去
    if (spec.resumeSessionFile) {
      run.sessionFile = spec.resumeSessionFile;
      appendFileSync(run.activityFile, `[resume] from ${spec.resumeSessionFile}\n`, "utf-8");
    }

    const child = spawn(inv.command, args, {
      cwd: spec.cwd,
      env: buildChildEnv({ ...spec, maxDepth: this.policy.maxDepth }),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    run.child = child;

    let buf = "";
    let stderr = "";
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;

    const sink = {
      out: { write: (c: string) => appendFileSync(run.outFile, c, "utf-8") },
      activity: { write: (c: string) => appendFileSync(run.activityFile, c, "utf-8") },
    };

    const clearTimers = () => {
      for (const t of [idleTimer, hardTimer, killTimer, graceTimer]) if (t) clearTimeout(t);
      idleTimer = hardTimer = killTimer = graceTimer = null;
    };

    /** 终态落定。只会执行一次；之后的 close/kill 事件全部忽略。 */
    const finish = (status: RunStatus, code: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimers();
      run.parentSignal?.removeEventListener("abort", onParentAbort);
      run.status = status;
      run.exitCode = code;
      run.exitSignal = signal;
      run.finishedAt = Date.now();
      run.stderrTail = stderr.slice(-4096);
      // agent_end 给的是权威全文，用它覆盖流式拼接的版本。
      if (run.state.ended && run.state.finalText.trim()) finalizeOut(run.outFile, run.state.finalText);
      // 防御：容量在运行期被改成 0（当前策略只读，理论触发不到）时，排队项不能永远 queued。
      for (const s of this.gate.release()) {
        const r = this.runs.get(s.runId);
        if (r && r.status === "queued") {
          r.status = "cancelled";
          r.finishedAt = Date.now();
          r.waiter?.();
        }
      }
      this.cb.onDone?.(run);
      run.waiter?.();
    };
    const killTree = (reason: string) => {
      // 两道"没救了"看门狗可能在同一个 chunk 里先后触发：保留第一次的原因，
      // 否则 run.timedOut 被后一次覆盖，通知头上的原因就成了随机的那个。
      if (settled || run.timedOut) return;
      run.timedOut = reason;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, KILL_GRACE_MS);
      killTimer.unref?.();
    };

    const onParentAbort = () => {
      run.cancelRequested = true;
      killTree("parent aborted");
    };    run.parentSignal?.addEventListener("abort", onParentAbort, { once: true });

    // ── "没救了"看门狗（与上面三道"太慢"看门狗互补）────────────────────────
    //
    // 为什么需要：provider 持续报错时 pi 会自动重试（默认 3 次，可配到 10 次），每次重试都有新的
    // agent_start…agent_end 事件，stdout 一直有输出 → 空闲看门狗永远不触发；单次请求再叠加超时，
    // 就能把硬时限吃满。这两道只认 pi 自己给的"失败"信号，不猜。

    /**
     * 终局失败宽限：agent_end.willRetry === false 且末条 assistant 是 error，pi 不会再重试，正常情况下
     * 随后就自己退出。久不退（teardown 卡住，如 MCP 关闭挂死）才杀。只武装一次；0 = 不设宽限。
     * 不直接 SIGTERM：pi 退出前要走 disposeRuntime（关 MCP、会话落盘），打断它可能丢会话文件。
     */
    const armTerminalGrace = () => {
      if (graceTimer || !run.state.terminalError || this.policy.terminalGraceMs <= 0) return;
      const sec = Math.round(this.policy.terminalGraceMs / 1000);
      appendFileSync(run.activityFile, `[grace] pi 已判定终局失败，${sec}s 内未退出则终止\n`, "utf-8");
      graceTimer = setTimeout(() => killTree(`terminal error, no exit in ${sec}s`), this.policy.terminalGraceMs);
      graceTimer.unref?.();
    };
    /**
     * 连续错误看门狗：整 run 从未成功过一次请求、又连错到阈值 → 不再干等 pi 的退避重试。
     * 只管"从未成功"：模型正常响应过一次之后再出错，.out 与会话文件里已有成果、续跑价值高，
     * 交给 pi 自己的重试与硬时限。阈值默认跟随 pi 的 retry.maxRetries + 2（见 resolveErrorStreakLimit）。
     */
    const checkErrorStreak = () => {
      const limit = run.errorStreakLimit ?? 0;
      if (limit <= 0 || run.timedOut) return;
      if (run.state.firstSuccessAt !== 0 || run.state.errorStreak < limit) return;
      killTree(`error streak ${run.state.errorStreak} (no successful request)`);
    };
    const afterEvent = () => {
      if (run.timedOut) return;
      // 终局判定被撤销（compaction_start：pi 改走"压缩后续跑"）→ 撤宽限，它还要活一阵
      if (graceTimer && !run.state.terminalError) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      armTerminalGrace();
      checkErrorStreak();
    };

    // 空闲看门狗：每收到一行输出就重置。关闭时（null）告警一次——挂死只能靠 cancel。
    const armIdle = () => {
      if (!this.policy.idleTimeoutMs) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () => killTree(`idle ${Math.round(this.policy.idleTimeoutMs! / 60000)}m`),
        this.policy.idleTimeoutMs,
      );
      idleTimer.unref?.();
    };
    if (!this.policy.idleTimeoutMs && !Runner.idleWarned) {
      Runner.idleWarned = true;
      console.error("[acp-delegate] 空闲看门狗已关闭（PI_ACP_DELEGATE_IDLE_TIMEOUT_MINUTES=0）：挂死的子代理只能用 acp_delegate_cancel 终止");
    }
    if (hardMs) {
      const label = `${spec.sync ? "sync" : "async"} ${Math.round(hardMs / 60000)}m`;
      hardTimer = setTimeout(() => killTree(label), hardMs);
      hardTimer.unref?.();
    }
    armIdle();

    child.stdout?.on("data", (d: Buffer) => {
      armIdle();
      buf += d.toString("utf-8");
      if (buf.length > 1024 * 1024) buf = buf.slice(-1024 * 1024);
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      const before = run.state.lastActivity;
      let acted = false;
      for (const l of lines) {
        applyEventLine(l, run.state, sink);
        // 放在循环内而不是循环后：一个大 chunk 里跨过阈值也要立即处置，不等下一个 chunk
        if (run.timedOut) break;
        afterEvent();
        // 只在活动真的变了时通知：流式 delta 一秒能来几十行，逐行回调会让 widget 重建到卡顿
        if (run.state.lastActivity !== before) acted = true;
      }
      if (acted) this.cb.onActivity?.(run);
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf-8");
      if (stderr.length > STDERR_KEEP) stderr = stderr.slice(-STDERR_KEEP);
    });
    child.on("error", (e) => {
      run.state.errors.push(`spawn: ${e.message}`);
      finish("failed", null, null);
    });
    child.on("close", (code, signal) => {
      if (settled) return; // error 事件已收尾，不再重复写日志
      if (buf.trim()) applyEventLine(buf, run.state, sink);
      appendFileSync(
        run.activityFile,
        `[exit] code=${code ?? "?"} signal=${signal ?? "-"}${run.timedOut ? ` timedOut=${run.timedOut}` : ""}\n`,
        "utf-8",
      );
      if (run.cancelRequested) {
        finish("cancelled", code, signal ?? "SIGTERM");
        return;
      }
      if (run.timedOut) {
        // 被看门狗杀：pi 收到 SIGTERM 直接退出，stderr 往往是空的——不补这一句，通知里就只有一个
        // 光秃秃的 FAILED 头，错误摘录为空，主会话看不出是"超时"还是"崩了"。
        run.state.errors.push(`看门狗终止（${run.timedOut}）：子代理在时限内没有完成`);
        finish("failed", code, signal);
        return;
      }
      if (code === 0 && run.state.lastStopReason === "error" && !run.state.compacting) {
        // 实测（pi 1.9）：JSON 模式下 provider 报错也 exit 0，只有预检失败（model 不存在 / 无 API key）才 exit 1。
        // stopReason=error 是权威判定，必须排在"exit 0 + 有文本"之前——provider 流式吐了半截文本
        // 再报错时，finalText 非空，以前会被判成 completed，主会话拿到的是半截话且以为成功了。
        if (run.state.errors.length === 0) run.state.errors.push(run.state.lastErrorMessage || "TERMINAL_ERROR: 模型请求失败（stopReason=error）");
        finish("failed", code, signal);
        return;
      }
      if (code === 0 && run.state.finalText.trim()) {
        finish("completed", code, signal);
        return;
      }
      if (code === 0) {
        // exit 0 但没文本：thinking 预算耗尽或静默终止，什么都没交付——不能当完成。
        run.state.errors.push("NO_FINAL_OUTPUT: 子代理正常退出但没有产生任何回复文本");
      } else if (stderr.trim()) {
        run.state.errors.push(stderr.trim().slice(-600));
      }
      finish("failed", code, signal);
    });
    child.stdin?.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code !== "EPIPE") run.state.errors.push(`stdin: ${e.message}`);
    });
    // prompt 走 stdin，pi 原样当作用户消息。进程已死（spawn 失败）就不写了。
    if (!settled) child.stdin?.end(taskWithProtocol(opts.task, spec.sync));
  }

  private static idleWarned = false;

  /** 取消。queued 的直接摘掉；running 的发 SIGTERM 并标 cancelRequested（与看门狗的 timedOut 分开）。 */
  cancel(runId: string): DelegateRun | undefined {
    const run = this.runs.get(runId);
    if (!run) return undefined;
    if (run.status === "queued") {
      run.cancelRequested = true;
      this.gate.dequeue(runId);
      run.status = "cancelled";
      run.finishedAt = Date.now();
      run.waiter?.();
      return run;
    }
    if (run.status === "running") {
      run.cancelRequested = true;
      run.child?.kill("SIGTERM");
      const t = setTimeout(() => run.child?.kill("SIGKILL"), KILL_GRACE_MS);
      t.unref?.();
      return run;
    }
    return run;
  }

  /** 会话结束：杀掉所有还在跑/排队的子进程，别留孤儿；阻塞中的 wait 也要被唤醒。 */
  shutdownAll(): void {
    for (const r of this.runs.values()) {
      if (r.status === "running") {
        r.cancelRequested = true;
        r.child?.kill("SIGTERM");
      } else if (r.status === "queued") {
        r.cancelRequested = true;
        this.gate.dequeue(r.runId);
        r.status = "cancelled";
        r.finishedAt = Date.now();
        r.waiter?.();
      }
    }
  }

  /** 终态但还没被任何人取走结果的 run（用于"恢复提示"）。 */
  undelivered(excludeRunId?: string): DelegateRun[] {
    return [...this.runs.values()].filter(
      (r) =>
        r.runId !== excludeRunId &&
        (r.status === "completed" || r.status === "failed") &&
        !r.injected &&
        !r.consumed &&
        !r.readSuppressed &&
        !r.notifyQueued,
    );
  }

  /** 等到 run 终态。已终态立即返回。多个 wait 同时等同一 run 时都能被唤醒。 */
  wait(run: DelegateRun, ms: number): Promise<DelegateRun> {
    if (run.status === "completed" || run.status === "failed" || run.status === "cancelled")
      return Promise.resolve(run);
    return new Promise((resolve) => {
      const prev = run.waiter;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (timer) clearTimeout(timer);
        // 只摘掉自己这一节，别把后面挂上来的 waiter 一起拆掉
        if (run.waiter === done) run.waiter = undefined;
        resolve(run);
      };
      // 链式：终态时从链头依次唤醒，每个 wait 各自 resolve
      run.waiter = () => {
        prev?.();
        done();
      };
      timer = setTimeout(done, ms);
      timer.unref?.();
    });
  }
}
