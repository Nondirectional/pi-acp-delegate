#!/usr/bin/env bash
# tui-widget-smoke.sh — 在伪终端里起真正的 pi TUI，派一个子代理，抓渲染流验证 widget 与 /acp-fleet
#
# 验的是 RPC 验不到的那条路径：组件工厂（着色 + 缓存 + belowEditor 布局）。
# 手法：script(1) 提供伪终端，PI_TUI_WRITE_LOG 让 pi-tui 把每一帧原始 ANSI 写到日志；
# 跑完后从日志里把可读文本抠出来，断言：
#   widget  位于编辑器之下、状态栏之上，行里含 角色 / 时长 / 任务标题 / 活动，三种主题色各就各位
#   /acp-fleet  ctrl+alt+d 能打开带边框的 overlay（曾经因 createRequire 解析不到 pi-tui 一直降级成 notify）
#
# 已知不验：/reload 后 widget 是否重建。reload 会先 session_shutdown → shutdownAll() 杀掉所有子代理，
# 之后没有运行中的 run，widget 本就不该显示——没有可观察的信号。
#
# 用法：bash scripts/tui-widget-smoke.sh
# 退出码：0 全部通过；1 任一项失败/超时。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CWD=/tmp/acpdlg-load/tui-widget
LOG=/tmp/acpdlg-load/tui-write.log
DUR="${TUI_SMOKE_SECONDS:-45}"
rm -rf "$CWD" "$LOG"; mkdir -p "$CWD"

# 子代理跑 sleep 25：留足时间开 overlay 看一眼再关掉
PROMPT='Call acp_delegate exactly once with agent="oracle" and task="Run bash: sleep 25 && echo TUI_OK; then reply exactly: DONE". Do NOT call acp_delegate_wait. After the tool returns a runId, reply with exactly one line: DISPATCHED and stop.'

# 按键时序：28s 后 widget 已稳定显示 → ctrl+alt+d 开 overlay（legacy 编码：ESC + Ctrl-D 控制字符）→ 3s 后 Esc 关
drive() {
  sleep 28
  printf '\x1b\x04'
  sleep 3
  printf '\x1b'
  sleep 12
}
set +e
drive | timeout --signal=TERM "$DUR" script -qec "stty rows 40 cols 100; PI_TUI_WRITE_LOG='$LOG' pi -ne -e '$HERE' --no-skills --no-prompt-templates --model magpie/group/light-models:low '$PROMPT'" /dev/null >/dev/null 2>&1
set -e

[ -s "$LOG" ] || { echo "✗ 没拿到渲染日志（pi 可能没起来）"; exit 1; }

node - "$LOG" <<'EOF'
const fs = require("node:fs");
const log = fs.readFileSync(process.argv[2], "utf-8");
// 抠出可读文本（去 CSI/OSC 序列）；颜色断言直接在原始流上做
const text = log.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "");
const has = (re) => re.test(log);
const hasText = (re) => re.test(text);
// 颜色断言注意：pi-tui 是差分渲染，颜色序列只在首次绘制该段时发出、后续帧没变就不重发，
// 所以要在整条渲染流里找"SGR 紧跟内容"，不能只看最后一帧。
const checks = [
  ["渲染日志非空且体量正常", log.length > 2000],
  ["widget 表头出现", hasText(/acp-delegate · 1 运行中/)],
  ["widget 行含角色 + 时长 + 任务标题", hasText(/oracle\s+\d+s\s+Run bash: sleep 25/)],
  ["时长走过 ≥5s（定时器在走秒）", hasText(/oracle\s+[5-9]s\s+Run bash/)],
  ["活动列随工具调用变化（onActivity 即时刷新）", hasText(/oracle\s+\d+s\s+Run bash[^\n]*· bash\(command=/)],
  // 标题 59 列：活动列出现前拿满剩余宽度（不截）；活动列出现后被压到 40 列（截成 TUI_OK; th…）。
  // 两种帧都合法，断言不能依赖差分渲染恰好发出带尾随空格的那一帧（曾经因此偶发失败）。
  ["标题在活动列出现后按宽度截断", hasText(/TUI_OK; th…/) || (hasText(/echo TUI_OK; then reply exactly: DONE/) && !hasText(/DONE · /))],
  ["图标/角色带 accent 色", has(/\x1b\[[0-9;]*m▶/)],
  ["时长带 muted 色（右对齐）", has(/\x1b\[[0-9;]*m\s+\d+s\x1b\[[0-9;]*m  /)],
  ["表头带 dim 色", has(/\x1b\[[0-9;]*macp-delegate · 1 运行中/)],
  ["活动分隔符带 dim 色", has(/\x1b\[[0-9;]*m · bash/)],
  ["/acp-fleet overlay 打开（边框 + 标题）", /╭[─]+╮/.test(text) && /acp-fleet  ↑↓ 选择 · Esc 关闭/.test(text)],
  ["overlay 边框带 border 色", has(/\x1b\[[0-9;]*m╭/)],
  ["overlay 标题带 accent 色", has(/\x1b\[[0-9;]*m acp-fleet/)],
  ["overlay 里有选中标记与 run 行", /❯ ▶ oracle|❯ ⏳ oracle/.test(text)],
];
let ok = true;
for (const [n, p] of checks) { console.log(`${p ? "✓" : "✗"} ${n}`); if (!p) ok = false; }
// 差分渲染会把多行内容压进同一个物理行，按关键词切出片段再按空白归一去重
const uniq = (re, n) => [...new Set((text.match(re) || []).map((l) => l.replace(/\s+/g, " ").trim()))].slice(-n);
console.log("\n— 渲染流里的 widget 行（去重）—");
for (const l of uniq(/acp-delegate · 1 运行中[^\x1b]*(?:▶  oracle\s+\d+s[^\x1b]*)?/g, 4)) console.log("  │ " + l.slice(0, 110));
for (const l of uniq(/▶  oracle\s+\d+s\s+Run bash[^\x1b]*/g, 5)) console.log("  │ " + l.slice(0, 110));
console.log("\n— overlay 行（去重）—");
for (const l of uniq(/[│╭╰][^\x1b]*/g, 6)) console.log("  │ " + l.slice(0, 110));
process.exit(ok ? 0 : 1);
EOF
