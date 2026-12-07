/**
 * fleet.ts — "舰队"视图：运行中任务的实时状态 + /acp-fleet 列表
 *
 * 两个用途：
 *   1. widget：pi 编辑器下方（状态栏上方）常驻一小块，一行一个正在跑的子代理——
 *      角色 / 工作时长 / 任务标题 / 最近一次工具调用，让用户不用翻日志就知道后台在干什么。
 *   2. /acp-fleet：本会话所有 run 的列表（运行中在前、已结束按时间倒序），选中可看活动日志尾部。
 *      TUI 下是带边框的 overlay；非 TUI（rpc/print）退化为纯文本。
 */

import { existsSync, readFileSync, statSync } from "node:fs";

import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import type { DelegateRun, Runner } from "./runner.ts";
import type { Usage } from "./events.ts";

export function fmtDuration(ms: number): string {
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return s ? `${m}m${s}s` : `${m}m`;
}

export function statusIcon(r: DelegateRun): string {
  switch (r.status) {
    case "queued":
      return "⏳";
    case "running":
      return "▶";
    case "completed":
      return "✓";
    case "failed":
      return "✗";
    case "cancelled":
      return "⊘";
  }
}

export function fmtUsage(u: Usage): string {
  const tok = (n: number) => (n >= 1_000_000 ? (n / 1_000_000).toFixed(1) + "M" : n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));
  const cost = u.cost.total;
  return `${tok(u.input + u.cacheRead)}in/${tok(u.output)}out${cost ? ` $${cost.toFixed(4)}` : ""}`;
}

export function sumUsage(runs: DelegateRun[]): Usage {
  const total = runs.reduce(
    (acc, r) => {
      acc.input += r.state.usage.input;
      acc.output += r.state.usage.output;
      acc.cacheRead += r.state.usage.cacheRead;
      acc.cacheWrite += r.state.usage.cacheWrite;
      acc.totalTokens += r.state.usage.totalTokens;
      acc.cost.total += r.state.usage.cost.total;
      return acc;
    },
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  );
  return total;
}

/** 运行中优先（最早的在前），其后按结束时间倒序。 */
export function orderRuns(runs: DelegateRun[]): DelegateRun[] {
  const live = runs.filter((r) => r.status === "running" || r.status === "queued").sort((a, b) => a.startedAt - b.startedAt);
  const done = runs
    .filter((r) => r.status !== "running" && r.status !== "queued")
    .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
  return [...live, ...done];
}

/** widget 最多列几个 run。pi 对 widget 有 10 行硬上限（超出只显示"truncated"），这里留出余量给表头与折叠行。 */
export const WIDGET_MAX_ROWS = 6;
/** 图标列：▶(1列)/⏳(2列) + 至少 1 个视觉空格，定宽 3 保证两种状态混排时后面的列对齐。 */
const ICON_COL = 3;
const AGENT_COL = 11;
const DURATION_COL = 8;

/** 任务标题压成单行：换行/制表符变空格，连续空白合并。 */
export function oneLine(s: string): string {
  return s.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
}

export interface WidgetRow {
  icon: string;
  agent: string;
  /** 工作时长；排队中的 run 为 undefined（渲染成"排队"）。 */
  duration?: string;
  title: string;
  /** 最近一次工具调用摘要，可能为空。 */
  activity: string;
}

/** 把一个 run 整理成 widget 行的纯数据，渲染与自检都读它。 */
export function widgetRow(r: DelegateRun, now = Date.now()): WidgetRow {
  const running = r.status === "running" && r.startedAt > 0;
  return {
    icon: statusIcon(r),
    agent: r.agent,
    duration: running ? fmtDuration(now - r.startedAt) : undefined,
    title: oneLine(r.title) || "(无标题)",
    activity: oneLine(r.state.lastActivity ?? ""),
  };
}

/** 按可见宽度截断（中文/emoji 占多列），到上限就换成省略号。宽度 ≤0 返回空串。 */
export function clip(s: string, width: number): string {
  return width <= 0 ? "" : truncateToWidth(s, width, "…");
}

/**
 * 去掉终端转义序列。clip() 截断时会在省略号前插一个裸 reset（\x1b[0m）：终端里无害，
 * 但 TUI 行内无颜色时它多余，RPC 客户端更不该收到。各渲染路径出列前都过一遍。
 */
export function plain(s: string): string {
  return stripTerminalSequences(s);
}

/** 按可见宽度右补空格。String.prototype.padEnd 按码元数算，中文会多占一倍——这里不能用。 */
export function padEndW(s: string, width: number): string {
  const pad = width - visibleWidth(s);
  return pad > 0 ? s + " ".repeat(pad) : clip(s, width);
}

/** 按可见宽度左补空格（时长列右对齐用）。 */
export function padStartW(s: string, width: number): string {
  const pad = width - visibleWidth(s);
  return pad > 0 ? " ".repeat(pad) + s : clip(s, width);
}

/** 一行 widget 的分段：纯文本，调用方按语义着色后再拼。 */
export interface WidgetSegments {
  icon: string;
  /** 已 padEnd 到角色列宽。 */
  agent: string;
  /** 已 padStart 到时长列宽。 */
  duration: string;
  /** 已按剩余宽度截断。 */
  title: string;
  /** 已截断；空串表示本行不放活动。 */
  activity: string;
}

/** 分段拼回一行（icon 已含对齐空格，直接接角色列）。 */
export function joinSegments(s: WidgetSegments): string {
  return `${s.icon}${s.agent} ${s.duration}  ${s.title}${s.activity ? ` · ${s.activity}` : ""}`;
}

/**
 * 单行布局：`图标 角色  时长  标题 · 活动`。
 *
 * 角色与时长是定宽列（角色左对齐、时长右对齐），这样多个 run 叠在一起时标题起始列对齐，扫一眼就能找到任务；
 * 标题拿剩余宽度的约 55%，其余留给活动。窄终端下先舍活动再舍标题，保证标题始终看得见一半以上。
 * 全部是纯文本：着色后的串不好再做宽度计算，着色交给调用方。
 *
 * 极窄终端（< 固定列宽度）的角色/时长列会按比例让位，至少保 4 列给角色、4 列给时长（"12m3s" 放不下就截，"排队"放得下）。
 */
export function widgetSegments(row: WidgetRow, width: number): WidgetSegments {
  const SEP = 1 + 2; // 角色后 1 空格、时长后 2 空格
  // 图标列定宽 3：▶ 补 2 空格、⏳ 补 1 空格——运行中/排队的行混排时后面的列才对齐
  const iconW = ICON_COL;
  // 期望的固定列宽，窄屏时按剩余空间等比压缩
  let agentCol = AGENT_COL;
  let durCol = DURATION_COL;
  const avail = width - iconW - SEP; // 图标 + 分隔符之后能给两列的空间
  if (avail < agentCol + durCol) {
    const shrink = Math.max(0, avail);
    agentCol = Math.max(4, Math.min(agentCol, Math.ceil((shrink * AGENT_COL) / (AGENT_COL + DURATION_COL))));
    durCol = Math.max(4, Math.min(durCol, Math.max(0, shrink - agentCol)));
    // 两列都顶到最小值还放不下：时长列让出全部剩余
    if (agentCol + durCol > shrink) agentCol = Math.max(0, shrink - durCol);
  }
  const fixed = iconW + SEP + agentCol + durCol;
  const rest = Math.max(0, width - fixed);
  let titleW = Math.min(visibleWidth(row.title), Math.floor((rest * 55) / 100));
  // 活动留 45%，但要减去它前面的 " · " 分隔符
  let actW = Math.min(visibleWidth(row.activity), Math.floor((rest * 45) / 100) - 3);
  // 活动连分隔符都放不下就整段不要，标题拿剩余宽度
  if (actW < 4) {
    titleW = Math.min(visibleWidth(row.title), rest);
    actW = 0;
  }
  return {
    icon: padEndW(row.icon, iconW),
    agent: padEndW(row.agent, agentCol),
    duration: padStartW(row.duration ?? "排队", durCol),
    title: clip(row.title, titleW),
    activity: actW > 0 ? clip(row.activity, actW) : "",
  };
}

export function widgetLine(row: WidgetRow, width: number): string {
  return joinSegments(widgetSegments(row, width));
}

export interface WidgetModel {
  head: string;
  rows: WidgetRow[];
  /** 超出 WIDGET_MAX_ROWS 被折叠的个数。 */
  more: number;
}

/** 从 runner 取当前要在 widget 上显示的内容；没有运行中任务时 rows 为空、more 为 0。 */
export function widgetModel(runner: Runner, now = Date.now()): WidgetModel {
  const live = orderRuns([...runner.runs.values()]).filter((r) => r.status === "running" || r.status === "queued");
  if (live.length === 0) return { head: "", rows: [], more: 0 };
  return {
    head: `acp-delegate · ${live.length} 运行中${runner.queuedCount ? ` · ${runner.queuedCount} 排队` : ""}`,
    rows: live.slice(0, WIDGET_MAX_ROWS).map((r) => widgetRow(r, now)),
    more: Math.max(0, live.length - WIDGET_MAX_ROWS),
  };
}

/** widget 的纯文本行（RPC 走 extension_ui_request 只认字符串数组；也是自检的断言对象）。 */
export function widgetLines(runner: Runner, now = Date.now(), width = 100): string[] {
  return widgetTextLines(widgetModel(runner, now), width);
}

export function widgetTextLines(m: WidgetModel, width: number): string[] {
  if (m.rows.length === 0) return [];
  const lines = [m.head, ...m.rows.map((r) => plain(widgetLine(r, Math.max(0, width - 2))))];
  if (m.more > 0) lines.push(`… 还有 ${m.more} 个，/acp-fleet 查看`);
  return lines;
}

/** 文件尾部若干字节（按行对齐）。读不到返回空串。 */
export function readTail(file: string, maxBytes = 2048): string {
  try {
    if (!file || !existsSync(file)) return "";
    const size = statSync(file).size;
    if (size === 0) return "";
    const start = Math.max(0, size - maxBytes);
    const buf = readFileSync(file);
    let text = buf.subarray(start).toString("utf-8");
    if (start > 0) {
      const i = text.indexOf("\n");
      if (i >= 0) text = text.slice(i + 1); // 丢掉被截断的半行
    }
    return text;
  } catch {
    return "";
  }
}

/** 一行一条的 run 摘要。 */
export function runLine(r: DelegateRun, now = Date.now(), width = 100): string {
  const dur = r.startedAt ? fmtDuration((r.finishedAt ?? now) - r.startedAt) : "-";
  const flag = r.timedOut ? ` (${r.timedOut})` : "";
  const usage = r.status === "running" ? "" : ` ${fmtUsage(r.state.usage)}`;
  let line = `${statusIcon(r)} ${r.agent.padEnd(11)} ${r.status.padEnd(9)} ${dur.padStart(6)}  ${r.runId}  ${r.title}${flag}${usage}`;
  if (line.length > width) line = line.slice(0, width - 1) + "…";
  return line;
}

/** /acp-fleet 的纯文本快照（非 TUI 用，也作为 TUI overlay 的内容源）。 */
export function fleetSnapshot(runner: Runner, selected: number, now = Date.now(), width = 100): string {
  const runs = orderRuns([...runner.runs.values()]);
  if (runs.length === 0) return "acp-delegate：本会话还没有派发过子代理。";
  const lines = [`acp-fleet · 共 ${runs.length} 个 run（${runner.activeCount} 运行中 / ${runner.queuedCount} 排队）`, ""];
  runs.forEach((r, i) => lines.push(`${i === selected ? "❯" : " "} ${runLine(r, now, width - 2)}`));
  const sel = runs[Math.min(selected, runs.length - 1)];
  if (sel) {
    lines.push("", `── ${sel.runId} ${sel.status}${sel.modelUsed ? ` · ${sel.modelUsed}` : ""} ──`, `task: ${sel.title}`, `out:  ${sel.outFile}`);
    if (sel.resumedFrom) lines.push(`resumedFrom: ${sel.resumedFrom}`);
    if (sel.stderrTail.trim()) lines.push("stderr 尾部:", tail(sel.stderrTail, 600));
    lines.push("活动日志尾部:", readTail(sel.activityFile, 1500) || "(空)");
  }
  return lines.join("\n");
}

function tail(s: string, n: number): string {
  const t = s.trim();
  return t.length > n ? "…" + t.slice(-n) : t;
}
