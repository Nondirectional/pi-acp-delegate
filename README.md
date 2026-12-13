# pi-acp-delegate

给 [pi coding agent](https://pi.dev) 的异步子代理派发扩展。主会话当"指挥官"，把调研 / 实现 / 评审这类边界清晰的工作交给干净上下文的子代理并行做，主会话只看结论。

一个扩展，提供：

| 类别 | 内容 |
|---|---|
| 工具 | `acp_delegate` / `acp_delegate_wait` / `acp_delegate_cancel`：派发、等待、取消；`subagent_models`：按角色切换模型 / 思考等级 |
| 命令 | `/acp-fleet` 运行列表；`/submodel` 角色模型配置 |
| 角色 | 5 个内置角色（reviewer / researcher / worker / planner / oracle） |

`/submodel` 与 `subagent_models` 原先是同包的独立扩展 subagent-models（还管 Trellis 的子代理模型），现已并入本扩展并**只管本扩展自己的角色**：两者唯一的交点就是角色文件的 frontmatter，拆成两个入口没有收益。

工具名与参数沿袭自本包的前身方案（一个把异步子代理和上下文压缩捆在一起的 pi 扩展）自带的 `acp_delegate`，但**不含任何上下文压缩**——子代理是独立的 pi 进程，用它自己的原生压缩。写这个包的原因就是只想要那套子代理、不想要压缩。

## 安装

```bash
pi install git:github.com/Nondirectional/pi-acp-delegate
# 或者先用 -e 试一次，不写入配置
pi -e git:github.com/Nondirectional/pi-acp-delegate
```

要求：pi ≥ 1.8（用到 `--mode json` 事件流、`sendMessage` 触发轮次、`appendUsage`）。升级用 `pi update --extensions`。

安装后**重启 pi**。首次加载会把 5 个内置角色复制到 `~/.pi/agent/agents/`（已存在的文件不覆盖，那是你的定制）。

### 验证

```bash
# 不调模型的自检（配置解析 / 角色发现 / 事件解析 / 通知去重 / 并发闸门 / widget 布局），期望最后一行"全部通过"
bash ~/.pi/agent/npm/node_modules/pi-acp-delegate/acp-delegate/scripts/selftest.sh

# 真 TUI 冒烟（伪终端里起 pi，验 widget 位置/着色与 /acp-fleet overlay），需要能连到模型
bash ~/.pi/agent/npm/node_modules/pi-acp-delegate/acp-delegate/scripts/tui-widget-smoke.sh

# 真实派一次：-p 一次性模式下 acp_delegate 自动同步，直接回传子代理的回复
pi -p 'Call acp_delegate with agent="researcher" and task="Run bash: echo HELLO; reply exactly: DONE". Report the result.'
```

## 用法

```
acp_delegate({ agent: "reviewer", task: "..." })          → 立即返回 runId，后台运行
acp_delegate_wait({ runId: "del_xxx", timeout: 120000 })   → 阻塞到结束，取结果
acp_delegate_cancel({ runId: "del_xxx" })                  → 取消
```

- 默认异步：派发后立刻返回 runId；子代理结束时自动注入一条**完成通知**（只带结果文件路径，不带正文），模型需要细节就 `read` 那个路径。失败的通知带 `FAILED ⚠️` 头和错误摘录，不会静默。
- `pi -p` / JSON / SDK 等一次性宿主下自动降级为同步，结果直接作为工具结果返回。
- TUI 与 RPC（`pi --mode rpc`）下保持异步。主模型派发后**不必**立刻 `wait`：有未投递的后台 run 时 pi 不会进入 `agent_settled`，等全部终态后以完成通知作为新一轮的起点（见下文"RPC 宿主下的异步派发"）。
- 结果三件套在 `$TMPDIR/acp-delegate/<runId>.{out,activity,session.jsonl}`：`.out` 是最终回复，`.activity` 是工具调用流水，`.session.jsonl` 供 `resumeFrom` 续跑。
- `/acp-fleet`（或 `ctrl+alt+d`）看本会话所有 run。运行中任务在**编辑器下方、状态栏上方**有一块 widget，一行一个：`角色 · 工作时长 · 任务标题 · 最近活动`，时长每秒走，活动随子代理的工具调用即时变；超过 6 个折叠成一行提示。

### 角色

| 角色 | 工具 | 用途 |
|---|---|---|
| `reviewer` | read, bash, grep, find, ls | 只读评审，结论带 file:line |
| `researcher` | 同上 | 只读调研，梳理调用链 |
| `planner` | 同上 | 分步执行计划 |
| `oracle` | 同上 | 方案选型 / 排错思路 |
| `worker` | pi 完整默认工具集 | 改代码、跑命令 |

角色文件在 `~/.pi/agent/agents/<role>.md`：frontmatter 写 `name / description / include / tools / model / thinking`，正文是系统提示词。**项目级** `.pi/agents/<role>.md` 同名覆盖用户级。

frontmatter 支持 `include: [name, …]`：把共享提示词片段拼进系统提示词（拼在角色书正文之前）。片段按名字依次在角色文件同目录的 `_shared/<name>.md` 找（项目级/用户级可覆盖包内默认），找不到再找包内 `agents/_shared/`；都没有就告警并跳过，不抛错。内置 5 角色都 include 了 `subagent-conduct`（子代理通用守则：禁止再派发 / 只做范围内 / 汇报格式等）。安装时包内 `agents/_shared/*.md` 会同步到 `~/.pi/agent/agents/_shared/`——始终以包内为准，只在内容不同时才写；角色文件则是存在不覆盖，两者策略不同。

工具白名单是护栏不是安全边界——`bash` 理论上能写文件，角色提示词里明确禁止了，但别把它当沙箱。

### 模型与思考等级

优先级：本次调用的 `model` / `thinkingLevel` > 角色文件 frontmatter > 父会话当前模型（只继承模型，不继承 thinking）。

内置角色模板**不写 `model:`**，子代理继承父会话模型；`thinking: max` 是默认。按角色改：

```bash
/submodel set bc:reviewer provider/model-id high     # 写 reviewer.md 的 frontmatter，下次派发即生效
/submodel set bc:thinking medium                      # 全部角色（含项目级）一起改
/submodel list
```

`bc:` 这个前缀是历史命名（沿袭自前身方案的配置命名），现在就是"acp_delegate 角色"的意思。模型串支持 `provider/id:<thinking>` 后缀。

- 目标清单来自角色发现（`discoverAgents`），所以**项目级** `.pi/agents/` 的自定义角色同样可以 `/submodel set bc:<name> …`，写入的是该角色实际生效的那份文件。
- `bc:thinking` 批量改的是**全部**角色（含项目级）的 `thinking:`。
- 只在主会话可用：子代理进程里调用会被告知"由主会话管理"，与「禁止嵌套派发」同一口径。
- 早先版本还支持 `trellis:*` / `trellis-claude:*` 目标，随合并一并移除。

### 运行约束（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PI_ACP_DELEGATE_MAX_DEPTH` | 2 | 嵌套深度上限；子代理内再派到第 3 层会被拒绝 |
| `PI_ACP_DELEGATE_SYNC_TIMEOUT_MINUTES` | 5 | 同步模式硬时限 |
| `PI_ACP_DELEGATE_IDLE_TIMEOUT_MINUTES` | 5 | 异步模式空闲看门狗（多久没输出就杀） |
| `PI_ACP_DELEGATE_ASYNC_TIMEOUT_MINUTES` | 30 | 异步模式硬时限 |
| `PI_ACP_DELEGATE_MAX_CONCURRENT` | 不限 | 同时运行的后台子代理上限，超出排队 |
| `PI_ACP_DELEGATE_NOTIFY_IF_READ` | skip | 模型已 `read` 过结果文件就不补发通知；`always` 关闭此行为 |
| `PI_ACP_DELEGATE_FLEET_SHORTCUT` | ctrl+alt+d | 空串 = 不注册快捷键 |
| `PI_ACP_DELEGATE_NOTIFY_COALESCE_MS` | 300 | 多个 run 在窗口内完成 → 合并成一条通知 |
| `PI_ACP_DELEGATE_ERROR_STREAK` | auto | 连续错误看门狗：整 run **从未成功过一次请求**、又连续 N 次 provider 报错就提前收工。`auto` = pi 的 `retry.maxRetries + 2`；填数字则固定；`0` = 关闭。见下文 |
| `PI_ACP_DELEGATE_TERMINAL_GRACE_SECONDS` | 10 | pi 已判定"不会再重试"却不退出时的宽限秒数；`0` = 不设宽限，只等 pi 自己退 |

时限类设 `0` = 关闭。非法值只告警并回退默认，不会让会话起不来。

#### 看门狗：五道，各管什么

| 看门狗 | 管什么 | 默认 |
|---|---|---|
| 空闲 | 子进程多久没有 stdout 输出就杀 | 5m |
| 同步 / 异步硬时限 | 总时长封顶 | 5m / 30m |
| **终局失败宽限** | pi 明确放弃（`agent_end.willRetry=false` 且末条 assistant 是 error）后还不退出，等这么久再杀 | 10s |
| **连续错误** | 从未成功过一次请求、又连错到阈值——不再干等 pi 的退避重试 | auto |

后两道是新加的，起因是一个真实故障：provider 持续报错时 pi 会**自动重试**（次数由你的 pi 设置 `retry.maxRetries` 决定，默认 3，本机设了 10），每次重试都有新的事件输出 → 空闲看门狗永远不触发 → 单次请求再叠加超时，一路把硬时限吃满。

**`ERROR_STREAK` 的 N 怎么取**：必须**大于你 pi 的 `retry.maxRetries + 1`**，否则一次正常重试（比如 429 → 429 → 429 → 成功）就会被误杀。`auto` 就是按这个规则算的：默认 3 → N=5；本机 10 → N=12。填固定数字时自己心算。只在"整 run 从未成功过一次请求"时生效——模型正常响应过一次之后再出错，`.out` 与会话文件里已有成果、续跑价值高，交给 pi 自己的重试与硬时限。

**为什么成败不看 exit code**：pi 的 JSON 模式下 provider 报错也 `exit 0`（只有预检失败，如 model 不存在 / 无 API key，才 exit 1）。扩展现在以 `stopReason` 为准：末条 assistant 是 error 就判 failed，provider 的错误原文（403 / 500 / 限流）直接进失败通知的错误摘录。以前这种 run 要么只有一个光秃秃的 `NO_FINAL_OUTPUT`，要么——如果 provider 流式吐了半截文本再报错——被误判成 `completed`。

### RPC 宿主下的异步派发

RPC 宿主（IDE、daemon、自己的客户端）通常是"一个任务拉一个 `pi --mode rpc` 子进程、跑完就关"的模式。扩展在这里做了两件事，宿主侧要知道：

**1. `agent_settled` 之前不会 settle。** 主模型调用 `acp_delegate` 拿到 runId 就结束本轮时，steer 队列是空的，pi 本来会立刻发 `agent_settled`——宿主一收到就关 stdin，pi 关停，还在跑的子代理被连带杀掉，通知永远送不到。现在扩展注册了 `agent_before_settle`：有未投递的后台 run 就阻塞到它们全部终态，再把完成通知以 `custom_message` entry 注入并 `continue`，pi 回到 `agent_start` 开新一轮，模型在新一轮里读到结果。`agent_settled` 只会在通知投递完、新轮也结束后才发出。
   - 通知在 RPC 事件流里表现为 `entry_appended`（`entry.type === "custom_message"`，`customType === "acp-delegate-notify"`），**不是** `message_end role=custom`；后者只在主模型还在忙（流式/工具执行中）时才会出现。
   - 宿主**以 `agent_settled` 作为关停边界是兼容的**；像 nontica daemon 那样在 `agent_settled` 后关 stdin 没问题。不要用 `agent_end` 当边界——重试、压缩、通知续跑都会让 `agent_end` 之后还有新一轮。
   - TUI 下这条路径同样生效：它消除了原来 `sendMessage(steer)` 与 settle 的竞态。等待期间按 Esc 只停止等待、**不杀子代理**（与 `acp_delegate_wait` 对中止的语义一致），run 结束后仍会收到通知。

**2. 心跳。** 只要有 running/queued 的 run，扩展每 60s 调一次 `ctx.ui.setStatus("acp-delegate", …)`。RPC 下每次调用都写一条 `extension_ui_request`（`method: "setStatus"`）协议记录，不进会话文件、不进 LLM 上下文；TUI 下是 footer 状态栏的一行"等待 N 个子代理 · 已等 Xm"。宿主的 idle watchdog **必须把任何可解析的协议记录算作活动**，不能只看 `agent_*` / `message_*` 事件——否则 `acp_delegate_wait` 长等待期间（主会话 stdout 完全静默、子代理在后台跑）会被误判卡死，wait 被打断，子代理以 `parent aborted` 收场。

一个没能覆盖的场景：宿主在 run 期间被取消/超时（任务级 deadline、用户取消、daemon 重连）仍会 SIGTERM pi，进而杀掉子代理——这超出扩展的控制范围，只能靠 `resumeFrom` 续跑。

### 派发纪律（扩展自带，注入主会话系统提示）

这一节的动作主体是**主会话（指挥官）**。规矩由扩展自己的 `DELEGATE_SYSTEM_NOTE`（`notify.ts`，经 `before_agent_start` 注入 section，只在深度 0 生效）直接给到模型，**不外包给宿主机器上的 `AGENTS.md`**：换个机器 / 新项目 / CI 里那份文件可能根本不存在，扩展的行为不该取决于它。真踩过这个坑——纪律写在 AGENTS.md 的「子代理派发」节、扩展里只留一句“见该节”，那节被删之后就成了指向虚空的死引用，主会话一条纪律也没拿到（selftest 现在有一组断言看住：`DELEGATE_SYSTEM_NOTE` 不得出现 `AGENTS.md`，且“自包含 / 禁止再派发 / 并行派发”三条必须在）。`AGENTS.md` 里不必留副本。

面向子代理的规矩（禁止再派发 / 只做范围内 / 汇报格式）是另一份：共享守则 `agents/_shared/subagent-conduct.md`，经角色 `include` 进入子代理系统提示。两边不重叠。

- 任务必须**完整自包含**：子代理看不到主会话上下文，路径 / 目标 / 约束都要写全。
- 每次派发都在 task 里写明：`禁止嵌套派发：不要调用 acp_delegate / trellis_subagent 再派子代理，全部工作由你自己完成。` 扩展有深度上限兜底，但提示词是第一道防线（守则是第二道：它拦的是子代理自己）。
- 独立任务在同一条消息里并行派发；`wait` 是唯一取结果途径，没有"查状态"工具，不要轮询。
- 大任务给足时限：读 10+ 文件的评审 20 分钟很正常，默认 30 分钟够；超了用 `timeoutMinutes` 放宽。

提示词分层的现状与后续计划见 [提示词分层](#提示词分层)；源码仓库位置、结果文件、环境变量、自检命令见 [扩展速查](#扩展速查)。

## 扩展速查

面向维护本扩展的开发者：源码与安装副本的位置、结果文件、全部旋钮、自检与端到端测试命令。

### 源码与安装副本

| 位置 | 路径 | 说明 |
|---|---|---|
| 源码仓库 | `~/Projects/pi-acp-delegate` | 开发在这里改 |
| 安装副本 | `~/.pi/agent/git/github.com/Nondirectional/pi-acp-delegate/` | 以 git 包形式加载；`pi update --extensions` 后更新 |
| 内置角色模板 | `<包>/acp-delegate/agents/<role>.md` | 随包发布 |
| 共享守则片段 | `<包>/acp-delegate/agents/_shared/*.md` | 随包发布，启动时同步到用户级目录 |
| 用户级角色 | `~/.pi/agent/agents/<role>.md` | 已存在**不覆盖**，是用户的定制 |
| 用户级片段 | `~/.pi/agent/agents/_shared/*.md` | **始终以包内为准**，内容不同才写 |

### 结果文件

结果三件套在 `os.tmpdir()/acp-delegate/`（Linux 即 `/tmp/acp-delegate/`，macOS 为 `$TMPDIR/acp-delegate/`；注意 Linux 上 `TMPDIR` 环境变量通常为**空**，别照字面拼路径）：

| 文件 | 内容 |
|---|---|---|
| `<runId>.out` | 子代理最终回复文本，主会话 `read` 的就是它 |
| `<runId>.activity` | 一行一个事件的活动日志（工具调用、thinking 段落摘要、错误），排障用 |
| `<runId>.session.jsonl` | pi 自己写的子代理会话文件，`resumeFrom` 依赖它 |

每次派发的工具返回里都会直接给出 `结果文件:` 的绝对路径，正常用不着自己拼。

### 环境变量

全局旋钮只走环境变量：`PI_ACP_DELEGATE_{MAX_DEPTH,SYNC_TIMEOUT_MINUTES,IDLE_TIMEOUT_MINUTES,ASYNC_TIMEOUT_MINUTES,MAX_CONCURRENT,NOTIFY_IF_READ,FLEET_SHORTCUT,NOTIFY_COALESCE_MS,ERROR_STREAK,TERMINAL_GRACE_SECONDS}`，`0` = 关闭时限。逐项含义与默认值见上文「用法 → 运行约束（环境变量）」。

### 自检与测试

- 不调模型：`bash scripts/selftest.sh`，期望最后一行"全部通过"。脚本把源码镜像到 `/tmp` 后用 pi 自带的 jiti 加载（与 pi 加载扩展同一条路径；裸 node 看不到 `@earendil-works/pi-ai` 的 `Type` 导出）。若失败项形如 `本机角色文件不重复守则：<路径> 无「…」`，不是代码坏了，是本机 `~/.pi/agent/agents/` 里的角色文件落后于包内模板，按 [改了角色模板之后](#改了角色模板之后) 同步
- RPC 端到端（需要能连到模型）：`node scripts/rpc-{async-test,scenarios,settle-test,resume-test,widget-test}.mjs`
- 看门狗（直接驱动 Runner，不起主会话）：`node scripts/runner-watchdog-test.mjs [A] [B]`——A 用坏 key 复现 provider 403 终局（需能访问 api.groq.com），B 用 `127.0.0.1:9` 复现连续错误被提前杀（不碰网络）
- 真 TUI：`bash scripts/tui-widget-smoke.sh`
- 以上命令都在 `acp-delegate/` 目录下执行

### 改了角色模板之后

`installBuiltinAgents` 对已存在的角色文件**不覆盖**（用户定制优先），所以改内置模板后它**不会**自动同步到本机 `~/.pi/agent/agents/`，需要手动同步；共享片段 `_shared/` 则由 `installSharedFragments` 每次启动自动同步，不用管。selftest 里「本机角色文件不重复守则」那组断言就是这条漂移的报警器。

同步前先 diff 一眼，本机角色文件可能带着你手工加的 `model:` / `thinking:`，直接覆盖会丢：

```bash
cd ~/Projects/pi-acp-delegate/acp-delegate
for r in oracle planner researcher reviewer worker; do diff agents/$r.md ~/.pi/agent/agents/$r.md; done
# 确认差异只是自己要丢弃的，再逐个复制；只想对齐正文、保留 frontmatter 定制的，手工合并
```

### 子进程加载哪份扩展

子代理进程用 `-e` 显式加载**父进程实际加载的那份**本包（按 `package.json` 的 `pi.extensions` 清单传入口文件），整棵派发树跑同一份代码。否则子进程走 pi 默认包发现，仓库工作区改了、git 安装副本没改时，会出现"主会话新代码、子代理旧代码"的错位（阶段 1 就是这样被端到端测试抓出来的）。

两个细节：

- `-e` 必须传入口文件而不是目录。pi 按 resolvedPath 给扩展去重，`-e <目录>` 与包管理器解析出的 `<目录>/index.ts` 是两个 key，同一份扩展会被加载两遍，同名工具让第二份整体加载失败。
- 父进程自己是靠 `-e` 本包起的（开发态 `pi -e /path/to/acp-delegate`），说明机器上默认发现里还有一份安装副本，子进程必须 `-ne -e <仓库入口…>`，否则两份不同路径的同一扩展必撞。代价是开发态子进程没有 MCP 等其它扩展——与父用 `-ne` 起时一致。正常安装不受影响。

## 同名工具冲突（装前必读）

本包不依赖任何上下文压缩方案，但**不要和它的前身方案（npm 包 `billion-context`）同时装**——两者都注册 `acp_delegate`，pi 的扩展加载器对同名工具是**直接拒绝加载**，不是覆盖。

装本包前，先在那台机器上把它卸干净：

```bash
# 1) pi 扩展依赖：从 ~/.pi/agent/npm/package.json 删掉 billion-context，然后 reconcile
pi update --extensions
ls ~/.pi/agent/npm/node_modules | grep -i billion      # 期望：无输出

# 2) 全局 CLI 与数据目录（装过才有；会一并清掉会话数据与它的 MITM 根 CA）
npm --prefix ~/.local uninstall -g billion-context
rm -rf ~/.local/bin/bili ~/.local/bin/bili-proxy \
       ~/.config/billion-context ~/.cache/billion-context \
       ~/.local/state/billion-context ~/.local/share/billion-context
```

## 已知限制

- `resumeFrom` 只在该 run 的 `.session.jsonl` 已落盘时可用；被中途 cancel 在工具执行中的 run 可能没落盘（pi 的落盘时机决定，扩展改不了）。
- usage 统计在 Anthropic 流式线路下可能双计（`message_update` 与 `message_end` 各带一份）；openai-completions 线路实测正常。若发现用量翻倍，改 `acp-delegate/events.ts` 只保留 `message_end` 那一路。
- `/acp-fleet` 的 TUI overlay 与 widget 的着色依赖 pi 宿主提供 `@earendil-works/pi-tui`（以 ESM 别名注入，扩展用动态 `import()` 取）；拿不到时分别退化为纯文本提示和无色字符串 widget。
- widget 的"状态栏下方"指编辑器之下、状态栏之上——pi 的 footer 是内置组件，扩展只能整体替换（`setFooter`），不值得为它顶掉 pwd / token / 模型那一行。

## 开发

```
acp-delegate/
├── index.ts        装配：工具 / 命令 / 快捷键 / 事件钩子
├── agents.ts       角色发现与 frontmatter 解析，内置角色安装
├── config.ts       策略解析（env > 默认）、模型/思考解析、超时纠偏
├── runner.ts       子进程生命周期、五道看门狗、并发闸门、终态判定
├── events.ts       pi --mode json 事件流解析（含 stopReason / willRetry / compaction）
├── notify.ts       完成通知：合并投递、去重状态机、notifyIfRead、恢复提示
├── fleet.ts        /acp-fleet 与 widget：列布局（按可见宽度截断、窄屏让位）与纯文本行
├── submodel.ts     /submodel 与 subagent_models：按角色改 frontmatter 的 model / thinking
├── agents/         内置角色模板
└── scripts/        selftest.sh（纯函数自检）、rpc-*.mjs（RPC 端到端）、runner-watchdog-test.mjs（看门狗）、tui-widget-smoke.sh（真 TUI 渲染流冒烟）
```

`scripts/rpc-*.mjs` 是用 pi 的 RPC 模式做的端到端测试（异步通知 / 并行 / wait 去重 / cancel / 嵌套 / resume / widget 内容），需要能连到模型。
`scripts/rpc-settle-test.mjs` 专门验证 RPC 宿主兼容性：客户端一收到 `agent_settled` 就关 stdin（模拟 nontica daemon），断言通知先于 settle 到达、新轮读到子代理结果、等待期间有 setStatus 心跳。
`scripts/tui-widget-smoke.sh` 用 `script(1)` 起真正的 TUI 并抓 `PI_TUI_WRITE_LOG`，验 RPC 验不到的组件路径：位置、三种主题色、`/acp-fleet` overlay 能打开。

## 提示词分层

子代理是独立的 pi 进程，会加载与主会话相同的用户级 `AGENTS.md`、项目级 `AGENTS.md`、skills 和扩展，再加角色文件（`--append-system-prompt`）。

**实测（pi 1.8，2026-12-10，biohub-platform 项目下派出的只读角色，系统提示合计 24222 字符）**：

| section | 字符 | 占比 | 来源 | 子代理是否需要 |
|---|---|---|---|---|
| skills | 12522 | 51.7% | `~/.pi/agent/skills/*` | 只读角色用不到 |
| project_context | 7654 | 31.6% | **用户级** `AGENTS.md`（2451）+ **项目级** `AGENTS.md`（4934）拼在一起 | 项目级要看项目；用户级里约 4 成是主会话专用或已下沉 |
| docs | 1311 | 5.4% | pi 内置 | 否 |
| rules | 655 | 2.7% | pi 内置（按所选工具生成） | 是 |
| tools | 617 | 2.5% | 所选工具的描述 | 是 |
| addendum | 865 | 3.6% | 角色 include 的守则 + 角色书 | 是 |
| mcp_servers | 425 | 1.8% | pi 按 MCP 配置生成 | 视角色而定 |
| preamble / cwd | 173 | 0.7% | pi 内置 | 是 |

（阶段 0 时的旧表写的是 skills 43.8% / project_context 21.8% / docs 14.0%，那是另一次量测的 cwd 与口径；上表为阶段 3 完成后重测，并已逐项与真实子代理会话对账。）

**能瘦的只有两块**：skills（约一半，见阶段 4）和 project_context 里的**用户级那一段**。项目级 `AGENTS.md` 是各项目自己的内容，不归本扩展管；pi 的 `--no-context-files` 又是全局开关（关了连项目级一起没），所以分层只能"用户级瘦身 + 角色文件 include"两招并用。

目标形态是四层各归其位：

| 层 | 位置 | 受众 |
|---|---|---|
| L0 通用规矩 | `~/.pi/agent/AGENTS.md` | 主 + 子 |
| L1 派发纪律 | 扩展的 `DELEGATE_SYSTEM_NOTE`（`notify.ts`，仅深度 0 注入） | 仅主会话 |
| L2 子代理守则 | 角色文件 `include` 的共享片段 | 仅子代理 |
| L3 角色书 | `agents/<role>.md` | 该角色 |

推进顺序：

- [x] 阶段 0：修正 AGENTS.md 过期事实；标注受众；README 同步措辞
- [x] 阶段 1：子代理深度 >0 时不再注入 `acp-delegate-notifications` section（`config.shouldInjectSystemNote`，`before_agent_start` 据此跳过）；子进程显式加载父进程那份扩展（见下）；`rpc-async-test.mjs` 新增断言 ⑤
- [x] 阶段 2：角色文件支持 `include: [name, …]`（`agents.resolveIncludes`），新增 `agents/_shared/subagent-conduct.md`（禁止再派发 / 只做范围内 / 汇报格式等通用守则），5 个内置角色都 include 它并删掉了重复句子；`installSharedFragments` 把包内 `_shared/` 同步到用户级目录（始终以包内为准，内容不同才写）；`taskWithProtocol` 收窄为只剩随调用变化的交付方式一句
- [x] 阶段 3：AGENTS.md 删除「禁止嵌套派发」整节与「扩展速查」小节（前者已被 L2 守则覆盖，后者是本仓库的开发备忘，移到本文 [扩展速查](#扩展速查)节）；面向子代理的规矩从此只在 `_shared/subagent-conduct.md` 一处；worker.md 删掉重申守则的那条。selftest 的「角色书不重复守则」检查分两层：包内模板一层，**本机已安装的角色文件**一层（`installBuiltinAgents` 存在不覆盖，包内改了本机不会跟，前者全绿不代表子代理拿到的提示词合规；后者失败时直接给出文件路径与命中的措辞）
- [ ] 阶段 4（可选）：只读角色默认 `--no-skills`，角色 frontmatter `skills:` 转成显式 `--skill`
- [x] 阶段 5：L1 从 AGENTS.md 收回扩展——用户把「子代理派发」整节从 `~/.pi/agent/AGENTS.md` 删了，扩展里那句“纪律见 AGENTS.md”随之变成死引用；纪律内联进 `DELEGATE_SYSTEM_NOTE`（连带 `promptGuidelines` 补齐 planner / oracle 的选型提示）；selftest 新增断言组：note 不引用 `AGENTS.md`、三条硬规矩在文内、5 个内置角色都被 `promptGuidelines` 点名

约束：pi 的 `--no-context-files` 是全局开关，无法只关用户级 AGENTS.md 而保留项目级，所以只能"瘦身 + 角色文件 include"两招并用。

### 阶段 3 实测效果

用户级 `AGENTS.md`：**2451 → 1494 字符（−39%）**。以两条真实子代理会话为锚点（只把用户级那一段替换掉、其余 section 取真实值）：

| 锚点 | 系统提示合计 | 用户级段占系统提示 |
|---|---|---|
| 只读角色 @ biohub-platform | 24222 → 23265（−4.0%） | 10.1% → 6.4% |
| worker @ work-dispatcher | 25308 → 24351（−3.8%） | 9.7% → 6.1% |

收益是真实的但不大：用户级 AGENTS.md 本来就只占系统提示约一成，大头是 skills（约一半）和项目级上下文。

**两个容易踩的坑**：

1. **改了 `AGENTS.md` / 角色文件后，已经在跑的 pi 主会话不会重新读。** 主会话把它们缓存在内存里，之后派出的子代理继承的仍是旧内容（实测：磁盘已改 6 分钟后新派发的子代理，system 消息里仍是瘦身前的全文）。要看效果必须重启派发它的那个主会话。
2. **量占比时别把 `project_context` 整段当成用户级 AGENTS.md。** 它是 `loadProjectContextFiles` 把用户级和项目级拼在一起的一个 section，按 `<project_instructions path="…">` 标签切开才能分别量；不同 cwd 下派出的子代理，这一段的长度差别很大，不能互相充当对照。

### 怎么复核这些数字

不调模型：取任意一个 run 的 `.session.jsonl`，找 `role=system` 的那条消息，`message.sections` 是一个 `{section名: 文本}` 的对象，各项 `length` 之和就是系统提示总字符数；`project_context` 里按标签切出用户级块单独量。`/tmp/acp-delegate/` 下保留着历史 run 的会话，可以拿来对不同时期的 AGENTS.md 做对比（按 session 文件的 mtime 分桶即可）。

子进程加载哪份扩展（`-e` 入口清单 / 开发态 `-ne`）见上文 [扩展速查](#扩展速查)，不在此重复。

## License

MIT
