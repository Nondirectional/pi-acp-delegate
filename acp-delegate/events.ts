/**
 * events.ts — 解析 `pi --mode json` 的事件流
 *
 * 子进程每行输出一个 JSON 事件。我们关心的只有几类：
 *   message_update  流式增量（thinking/text 的 delta）与块结束（text_end 带权威全文）
 *   message_end     一条完整消息结束，assistant 消息在这里带 usage（token/费用）与 stopReason——
 *                   provider 失败的权威信号（pi 的 JSON 模式下报错也 exit 0，不能看 exit code）
 *   tool_execution_*  工具调用的开始/结束，写进活动日志供 /acp-fleet 看进度、排失败
 *   agent_end       回合全部结束，messages 里是完整对话；willRetry=false 且末条是 error = pi 不再重试。
 *                   注意这**不等于**终局：上下文溢出时 pi 还会压缩后续跑一次，看 compaction_*
 *   auto_retry_*    pi 的自动重试（429/5xx/网络错误），只记活动日志
 *   compaction_*    上下文压缩。溢出恢复会"压缩后续跑"，终局判定要跟着它撤/置
 *   agent_settled   收尾完成。之后若还卡着不退出，属于进程 teardown 问题，不算任务超时
 *
 * 落盘三件套（都在 $TMPDIR/acp-delegate/ 下）：
 *   <runId>.out        子代理的最终回复文本（给主会话 read 用的就是它）
 *   <runId>.activity   一行一个事件的活动日志（工具调用、thinking 段落摘要、错误）
 *   <runId>.session.jsonl  pi 自己写的会话文件，供 resumeFrom 续跑
 *
 * 为什么 .out 以 agent_end 的最后一条 assistant 文本为准、而不是自己拼 delta：
 * 流式 delta 可能因为截断/重试漏掉一段；pi 在 agent_end 给出的是它认定的最终消息，更可靠。
 * 流式期间仍把 text_delta 追加进文件，是为了模型中途 read 时能看到进度。
 */

import { appendFileSync, writeFileSync } from "node:fs";

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

export function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** 累加 usage。多轮工具调用的会话里每条 assistant 消息各带一份 usage，需要加总。 */
export function addUsage(a: Usage, b: Partial<Usage> | undefined): Usage {
  if (!b) return a;
  a.input += b.input ?? 0;
  a.output += b.output ?? 0;
  a.cacheRead += b.cacheRead ?? 0;
  a.cacheWrite += b.cacheWrite ?? 0;
  a.reasoning = (a.reasoning ?? 0) + (b.reasoning ?? 0);
  a.totalTokens += b.totalTokens ?? 0;
  const c = b.cost;
  if (c) {
    a.cost.input += c.input ?? 0;
    a.cost.output += c.output ?? 0;
    a.cost.cacheRead += c.cacheRead ?? 0;
    a.cost.cacheWrite += c.cacheWrite ?? 0;
    a.cost.total += c.total ?? 0;
  }
  return a;
}

/** 把 pi 的 usage 对象转成我们自己的形状（pi 的 cost 多一个 totalFromProvider 字段，不要）。 */
export function toUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const c = (r.cost ?? {}) as Record<string, unknown>;
  return {
    input: num(r.input),
    output: num(r.output),
    cacheRead: num(r.cacheRead),
    cacheWrite: num(r.cacheWrite),
    reasoning: typeof r.reasoning === "number" ? r.reasoning : undefined,
    totalTokens: num(r.totalTokens),
    cost: { input: num(c.input), output: num(c.output), cacheRead: num(c.cacheRead), cacheWrite: num(c.cacheWrite), total: num(c.total) },
  };
}

/** 从一条 assistant 消息里抽出纯文本部分（跳过 thinking 块）。 */
export function assistantText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: "text"; text: string } => !!b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string")
    .map((b) => b.text)
    .join("");
}

/** 工具调用的简短摘要，给活动日志和 widget 用：`read(path="x")` 这种一行。 */
export function toolLabel(name: string, args: unknown): string {
  const a = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const keys = Object.keys(a).slice(0, 3);
  const parts = keys.map((k) => {
    const v = a[k];
    const s = typeof v === "string" ? v : JSON.stringify(v);
    const shown = s.length > 60 ? s.slice(0, 57) + "…" : s;
    return `${k}=${JSON.stringify(shown)}`;
  });
  return `${name}(${parts.join(", ")})`;
}

export interface EventSink {
  /** 文件写入面。生产环境是真实文件；自检脚本可以传内存收集器。 */
  out: { write(chunk: string): void };
  activity: { write(chunk: string): void } | null;
}

export interface EventState {
  usage: Usage;
  /** agent_end 已到：最终回复已确定。 */
  ended: boolean;
  /** agent_settled 已到：子进程认为可以退出了。 */
  settled: boolean;
  /** 最终回复（agent_end 时写入；流式期间为目前已追加的文本）。 */
  finalText: string;
  aborted: boolean;
  /** 最近一次工具调用摘要，widget 上显示"正在干什么"。 */
  lastActivity: string;
  toolCalls: number;
  errors: string[];
  /**
   * 最近一条 assistant 消息的 stopReason（stop / toolUse / length / error / aborted / deferred）。
   * 终态判定靠它：pi 的 JSON 模式下 provider 报错也 exit 0，exit code 说明不了成败。
   */
  lastStopReason?: string;
  /** 最近一次 provider 错误的原文（403 / 500 / rate limit…）。 */
  lastErrorMessage?: string;
  /**
   * 第一次成功（stopReason 既不是 error 也不是 aborted）的时间戳；0 = 整 run 从未成功过。
   * 连续错误看门狗只在"从未成功"时生效：模型正常响应过一次之后再出错，交给 pi 自己的重试与硬时限。
   */
  firstSuccessAt: number;
  /** 连续 error 的 assistant 消息条数；成功一次清零，aborted 不动（它来自用户中止，不是 provider 的错）。 */
  errorStreak: number;
  /**
   * 最近一次 agent_end 的 willRetry。undefined = 事件里没带这个字段（老版本 pi）——必须当成"不知道"，
   * 不能当成 false：否则每一个正在退避重试的中间轮都会被误判成终局。
   */
  willRetry?: boolean;
  /**
   * 终局失败：pi 已判定不会重试（agent_end.willRetry === false 且末条 assistant 是 error）。
   * runner 据此武装宽限定时器——正常情况下 pi 随后自己退出，宽限只是 teardown 卡住时的兑底。
   */
  terminalError?: string;
  /** 正在压缩（compaction_start 到 compaction_end 之间）：此时 pi 还会调 LLM 做摘要，不是终局。 */
  compacting: boolean;
}

export function newEventState(): EventState {
  return {
    usage: emptyUsage(),
    ended: false,
    settled: false,
    finalText: "",
    aborted: false,
    lastActivity: "",
    toolCalls: 0,
    errors: [],
    firstSuccessAt: 0,
    errorStreak: 0,
    compacting: false,
  };
}

function ts(): string {
  return new Date().toISOString().slice(11, 19);
}

/**
 * 处理一行事件。返回 true 表示这行是认识的 JSON 事件。
 * 任何解析异常都吞掉并在活动日志里记一笔——子进程偶尔会在 stdout 混入非 JSON 的告警行。
 */
export function applyEventLine(line: string, state: EventState, sink: EventSink): boolean {
  const s = line.trim();
  if (!s) return false;
  let evt: unknown;
  try {
    evt = JSON.parse(s);
  } catch {
    sink.activity?.write(`${ts()} [stdout] ${s.slice(0, 300)}\n`);
    return false;
  }
  if (!evt || typeof evt !== "object") return false;
  const e = evt as Record<string, unknown>;
  const type = e.type;

  if (type === "message_update") {
    addUsage(state.usage, toUsage(e.usage));
    const ev = (e.assistantMessageEvent ?? {}) as Record<string, unknown>;
    const et = ev.type;
    if (et === "text_delta" && typeof ev.delta === "string") {
      state.finalText += ev.delta;
      sink.out.write(ev.delta);
    } else if (et === "text_end") {
      // 块结束不做追加：agent_end 会用权威全文整体重写 .out，这里只记一笔活动。
      sink.activity?.write(`${ts()} · text_end\n`);
    } else if (et === "toolcall_start") {
      // 1.8 的事件里字段叫 toolName（不是 name）；参数此时还在流式 delta 中，end 时才完整。
      state.toolCalls += 1;
      const name = String(ev.toolName ?? ev.name ?? "?");
      state.lastActivity = name;
      sink.activity?.write(`${ts()} → ${name}…\n`);
    } else if (et === "toolcall_end") {
      const tc = (ev.toolCall ?? {}) as { name?: string; arguments?: unknown };
      const name = String(tc.name ?? "?");
      const label = toolLabel(name, tc.arguments);
      state.lastActivity = label;
      if (ev.isError === true) {
        const msg = typeof ev.result === "string" ? ev.result.slice(0, 300) : "";
        state.errors.push(`${ev.name ?? "?"}: ${msg}`);
        sink.activity?.write(`${ts()} ✗ ${ev.name ?? "?"} ${msg}\n`);
      } else {
        sink.activity?.write(`${ts()} ✓ ${label}\n`);
      }
    } else if (et === "error") {
      const msg = String(ev.error ?? "unknown error");
      state.errors.push(msg);
      sink.activity?.write(`${ts()} !! ${msg.slice(0, 300)}\n`);
    }
    return true;
  }

  if (type === "message_end") {
    const m = (e.message ?? {}) as Record<string, unknown>;
    if (m.role === "assistant") {
      addUsage(state.usage, toUsage(m.usage));
      const stop = typeof m.stopReason === "string" ? m.stopReason : undefined;
      if (stop) state.lastStopReason = stop;
      if (stop === "error") {
        // provider 失败的权威信号。原文同时进 errors：失败通知的错误摘录读的就是它——
        // 以前这里只累加 usage，主会话看到的摘录是空的"NO_FINAL_OUTPUT"，看不出是 403 还是限流。
        state.errorStreak += 1;
        const msg = typeof m.errorMessage === "string" ? m.errorMessage.trim() : "";
        if (msg) {
          state.lastErrorMessage = msg;
          state.errors.push(msg.slice(0, 300));
          sink.activity?.write(`${ts()} !! ${msg.slice(0, 300)}\n`);
        }
      } else if (stop === "stop" || stop === "toolUse" || stop === "length") {
        // 显式枚举而不是"非 error 非 aborted"：pi 将来新增 stopReason 取值时不至于静默记成功。
        // length（输出被截断）也算成功过一次：请求确实被 provider 正常响应了，之后交给硬时限。
        // aborted 既不算成功也不算 provider 的错：不动 streak、不记 firstSuccessAt。
        // 顺序很重要——若让 aborted 落进这个分支，一次 Esc 就会让看门狗对本 run 永久失效。
        state.errorStreak = 0;
        if (!state.firstSuccessAt) state.firstSuccessAt = Date.now();
      }
    }
    if (m.role === "toolResult" && m.isError === true) {
      const msg = assistantText(m).slice(0, 300);
      state.errors.push(msg);
      sink.activity?.write(`${ts()} ✗ toolResult ${msg}\n`);
    }
    return true;
  }

  if (type === "agent_end") {
    state.ended = true;
    const msgs = Array.isArray(e.messages) ? e.messages : [];
    // 字段缺失时保持 undefined（见 EventState.willRetry）：绝不能缺省成 false。
    state.willRetry = typeof e.willRetry === "boolean" ? e.willRetry : undefined;
    const aborted = e.aborted === true;
    // 从后往前找最后一条有文本的 assistant 消息
    let lastAssistant: Record<string, unknown> | undefined;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i] as Record<string, unknown>;
      if (!m || m.role !== "assistant") continue;
      lastAssistant ??= m;
      // error 消息在流式断连前可能已吐过半截文本，那不是交付：跳过，继续往前找。
      // 不跳过的话这半截会被当权威全文写进 .out，终态判定也更容易被它带偏。
      if (m.stopReason === "error") continue;
      const t = assistantText(m);
      if (t.trim()) {
        state.finalText = t;
        break;
      }
    }
    // 终局失败：pi 明确不会再重试了。重试中的每一轮 willRetry 都是 true，不会命中这里。
    if (lastAssistant?.stopReason === "error" && state.willRetry === false && !aborted) {
      const own = typeof lastAssistant.errorMessage === "string" ? lastAssistant.errorMessage.trim() : "";
      state.terminalError = own || state.lastErrorMessage || "provider error";
      sink.activity?.write(`${ts()} 终局失败（pi 不再重试）\n`);
    }
    if (aborted) state.aborted = true;
    sink.activity?.write(`${ts()} agent_end${state.willRetry === true ? " (will retry)" : ""}\n`);
    return true;
  }

  // pi 的自动重试：记一行就够，它是"为什么这个 run 跑了这么久"的直接证据。
  if (type === "auto_retry_start") {
    const attempt = typeof e.attempt === "number" ? e.attempt : "?";
    const max = typeof e.maxAttempts === "number" ? e.maxAttempts : "?";
    const delay = typeof e.delayMs === "number" ? (e.delayMs / 1000).toFixed(1) + "s" : "?";
    const msg = typeof e.errorMessage === "string" ? e.errorMessage.slice(0, 200) : "";
    sink.activity?.write(`${ts()} ⏳ 自动重试 ${attempt}/${max}，${delay} 后${msg ? `：${msg}` : ""}\n`);
    return true;
  }
  if (type === "auto_retry_end") {
    const ok = e.success === true;
    sink.activity?.write(`${ts()} ${ok ? "自动重试成功" : "自动重试耗尽"}\n`);
    return true;
  }

  if (type === "agent_settled") {
    state.settled = true;
    if (e.aborted === true) state.aborted = true;
    sink.activity?.write(`${ts()} agent_settled\n`);
    return true;
  }

  // 上下文溢出恢复：agent_end.willRetry=false 之后 pi 还会"压缩 + 续跑"一次（pi 的 _checkCompaction），
  // 中间要调一次 LLM 做摘要——这一步的 agent_end 里 willRetry 就是 false（overflow 不走 auto-retry），
  // 光看它会误判成终局、在 pi 自我修复时把它杀掉。子代理读很多文件时最容易撞，所以必须跟着事件走。
  if (type === "compaction_start") {
    if (state.terminalError !== undefined) {
      state.terminalError = undefined;
      sink.activity?.write(`${ts()} ↻ 上下文溢出，pi 正在压缩后续跑（撤销终局判定）\n`);
    }
    state.compacting = true;
    return true;
  }
  if (type === "compaction_end") {
    state.compacting = false;
    const willRetry = e.willRetry === true;
    const aborted = e.aborted === true;
    const reason = typeof e.reason === "string" ? e.reason : "?";
    if (willRetry) {
      sink.activity?.write(`${ts()} ↻ 压缩完成，续跑（${reason}）\n`);
    } else if (e.errorMessage) {
      // 二次溢出：pi 明确放弃恢复，这是真正的终局
      state.terminalError = String(e.errorMessage);
      state.lastStopReason = "error";
      state.errors.push(String(e.errorMessage).slice(0, 300));
      sink.activity?.write(`${ts()} !! 压缩恢复失败（${reason}）：${String(e.errorMessage).slice(0, 200)}\n`);
    } else {
      sink.activity?.write(`${ts()} 压缩完成（${reason}，不续跑${aborted ? "，已中止" : ""}）\n`);
    }
    return true;
  }

  if (type === "turn_end") {
    sink.activity?.write(`${ts()} turn_end\n`);
    return true;
  }
  return true;
}

/** 用最终文本重写 .out（agent_end 的权威版本覆盖流式拼接的版本）。 */
export function finalizeOut(outFile: string, text: string): void {
  writeFileSync(outFile, text, "utf-8");
}

export function appendActivity(file: string, text: string): void {
  appendFileSync(file, text, "utf-8");
}
