#!/usr/bin/env bash
# 不调模型的自检：把扩展源码镜像到 /tmp，并在旁边放 pi 自带依赖的软链，然后用 pi 自带的 jiti
# 跑 scripts/selftest.ts。
#
# 用法：bash scripts/selftest.sh
#
# 为什么要镜像：扩展在 pi 进程里运行时，这些包由宿主映射提供；裸 node 不认识映射，
# 而扩展目录下又不能放 node_modules（会被 pi 的扩展加载器当成真实依赖）。
#
# 为什么用 jiti 而不是裸 node：pi 加载扩展走的就是 jiti，裸 node 的 ESM 加载看不到
# @earendil-works/pi-ai 经 CJS 互操作暴露的 Type（TypeBox）命名空间，而本包的 index.ts 与
# submodel.ts 都要用它声明工具参数。走 jiti 等于"用 pi 的方式加载 pi 扩展"，结论更可信。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# 从 PATH 里的 pi 反推安装目录：沿 realpath 向上找名为 pi-coding-agent 的目录。
# npm 全局安装、nvm、Volta 都适用；找不到就直接报错退出，不猜路径（其它机器 node 版本不同）。
PI_BIN="$(readlink -f "$(command -v pi)" || true)"
[ -n "$PI_BIN" ] || { echo "找不到 pi 命令，请确认它在 PATH 里" >&2; exit 2; }
PI_PKG=""
d="$PI_BIN"
while [ "$d" != "/" ] && [ -n "$d" ]; do
  if [ "$(basename "$d")" = "pi-coding-agent" ] && [ -d "$d/node_modules/@earendil-works/pi-tui" ]; then PI_PKG="$d"; break; fi
  d="$(dirname "$d")"
done
[ -n "$PI_PKG" ] || { echo "从 $PI_BIN 反推不到 pi 安装目录（沿路径向上没找到 pi-coding-agent）" >&2; exit 2; }
JITI="$PI_PKG/node_modules/jiti/lib/jiti.mjs"
[ -f "$JITI" ] || JITI="$(readlink -f "$PI_PKG/node_modules/jiti" 2>/dev/null)/lib/jiti.mjs"
[ -f "$JITI" ] || { echo "找不到 pi 自带的 jiti（$PI_PKG/node_modules/jiti），无法按 pi 的方式加载扩展" >&2; exit 2; }

WORK=/tmp/acpdlg-selftest
rm -rf "$WORK"
mkdir -p "$WORK/node_modules/@earendil-works" "$WORK/scripts"
cp "$HERE"/*.ts "$WORK"/
cp "$HERE"/scripts/selftest.ts "$WORK/scripts/"
ln -sfn "$PI_PKG" "$WORK/node_modules/@earendil-works/pi-coding-agent"
ln -sfn "$PI_PKG/node_modules/@earendil-works/pi-ai" "$WORK/node_modules/@earendil-works/pi-ai"
ln -sfn "$PI_PKG/node_modules/@earendil-works/pi-tui" "$WORK/node_modules/@earendil-works/pi-tui"
# agents.ts 用 import.meta.url 找内置角色目录，镜像里也要有 agents/
cp -r "$HERE/agents" "$WORK/agents"

cd "$WORK"
# 真实包根（镜像里没有 package.json）：给 selftest 验"子进程 -e 入口清单"那段用
ACP_DELEGATE_PKG_ROOT="$(dirname "$HERE")" JITI="$JITI" exec node --no-warnings --input-type=module -e '
  process.argv.splice(1, 1, "scripts/selftest.ts"); // 让 selftest 里的 argv 相关逻辑与直接运行时一致
  const { createJiti } = await import(process.env.JITI);
  const jiti = createJiti(import.meta.url, { interopDefault: true, tryNative: false });
  await jiti.import("./scripts/selftest.ts");
'
