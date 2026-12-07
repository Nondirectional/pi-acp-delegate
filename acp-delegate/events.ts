/**
 * events.ts — 解析 `pi --mode json` 的事件流
 *
 * 子进程每行输出一个 JSON 事件。我们关心的只有几类：
 *   message_update  流式增量（thinking/text 的 delta）与块结束（text_end 带权威全文）
 *   message_end     一条完整消息结束，assistant 消息在这里带 usage（token/费用）
 *   tool_execution_*  工具调用的开始/结束，写进活动日志供 /acp-fleet 看进度、排失败
 *   agent_end       回合全部结束，messages 里是完整对话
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
}

export function newEventState(): EventState {
  return { usage: emptyUsage(), ended: false, settled: false, finalText: "", aborted: false, lastActivity: "", toolCalls: 0, errors: [] };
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
    if (m.role === "assistant") addUsage(state.usage, toUsage(m.usage));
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
    // 从后往前找最后一条有文本的 assistant 消息
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i] as Record<string, unknown>;
      if (m && m.role === "assistant") {
        const t = assistantText(m);
        if (t.trim()) {
          state.finalText = t;
          break;
        }
      }
    }
    if (e.aborted === true) state.aborted = true;
    sink.activity?.write(`${ts()} agent_end\n`);
    return true;
  }

  if (type === "agent_settled") {
    state.settled = true;
    if (e.aborted === true) state.aborted = true;
    sink.activity?.write(`${ts()} agent_settled\n`);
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
