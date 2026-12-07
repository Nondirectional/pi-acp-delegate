/**
 * fleet.ts — "舰队"视图：运行中任务的实时状态 + /acp-fleet 列表
 *
 * 两个用途：
 *   1. widget：pi 编辑器下方常驻一小块，列出正在跑的子代理（角色 / 耗时 / 最近一次工具调用），
 *      让用户不用翻日志就知道后台在干什么。
 *   2. /acp-fleet：本会话所有 run 的列表（运行中在前、已结束按时间倒序），选中可看活动日志尾部。
 *      TUI 下是带边框的 overlay；非 TUI（rpc/print）退化为纯文本。
 */

import { existsSync, readFileSync, statSync } from "node:fs";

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

/** widget 行。没有运行中任务时返回空数组（调用方据此清掉 widget）。 */
export function widgetLines(runner: Runner, now = Date.now()): string[] {
  const live = orderRuns([...runner.runs.values()]).filter((r) => r.status === "running" || r.status === "queued");
  if (live.length === 0) return [];
  const head = `acp-delegate · ${live.length} 运行中${runner.queuedCount ? ` · ${runner.queuedCount} 排队` : ""}`;
  const rows = live.slice(0, 6).map((r) => {
    const dur = r.status === "running" && r.startedAt ? fmtDuration(now - r.startedAt) : "排队";
    // 工具标签可能很长（带参数），截到 48 字，别把 widget 撑折
    const act = r.state.lastActivity ? ` ${r.state.lastActivity.length > 48 ? r.state.lastActivity.slice(0, 47) + "…" : r.state.lastActivity}` : "";
    return ` ${statusIcon(r)} ${r.agent} ${dur}${act}`;
  });
  const more = live.length > 6 ? [` … 还有 ${live.length - 6} 个，/acp-fleet 查看`] : [];
  return [head, ...rows, ...more];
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
