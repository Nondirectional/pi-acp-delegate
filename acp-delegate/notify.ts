/**
 * notify.ts — 异步 run 的完成通知
 *
 * 这是整个扩展最容易出错的地方，规则先讲清楚：
 *
 * 1. 通知是"系统消息"不是"用户消息"。用 pi.sendMessage(customType) 注入，并 triggerTurn 让模型
 *    立刻看到。措辞里反复强调"这不是新任务"，防止模型把通知当作用户指令重做一遍。
 * 2. 只带标题 + 文件路径，不带正文。正文在 .out 里，模型需要就 read——避免几 KB 的结果再灌进主会话。
 * 3. 失败必须响亮：FAILED ⚠️ 头 + 错误摘录。静默失败是子代理系统最坏的 bug（主会话以为都做完了）。
 * 4. 去重：一个 run 的结果只能到达模型一次。三个互斥标记：
 *      injected       通知已注入
 *      consumed       wait 工具已把正文返回给模型
 *      readSuppressed 模型在 run 结束后自己 read 过结果文件，通知不再补发（仅 completed；failed 永不抑制）
 * 5. 合并：多个 run 在 notifyCoalesceMs 内先后完成 → 一条通知列多段，减少打断。
 * 6. 恢复：每次投递（通知或 wait 结果）时顺带检查"终态但未投递"的旧 run，附一段 Recovery notice。
 */

import { existsSync } from "node:fs";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { Policy } from "./config.ts";
import type { DelegateRun, Runner } from "./runner.ts";

export const NOTIFY_CUSTOM_TYPE = "acp-delegate-notify";

/**
 * 注入到系统提示里的一段固定说明：主会话侧的派发纪律 + 通知怎么读。只注入主会话（见 index.ts 的 before_agent_start）。
 *
 * 派发纪律写在这份扩展里，不外包给用户的 AGENTS.md：本扩展的行为不该取决于宿主机器上那份文件
 * 写了什么、也没那份文件（新机器、CI、别人的项目）还管不管用。之前这里是一句“纪律见 AGENTS.md 的某节”，
 * 用户把那节删了之后就变成了指向虚空的死引用，主会话什么纪律也没拿到——外推的代价就是如此。
 * 分工仍然是清的：主会话规矩在这段（仅深度 0 注入），子代理规矩在 agents/_shared/subagent-conduct.md
 * 与角色书（两者都经系统提示 / --append-system-prompt 进子进程），两边不重叠。
 */
export const DELEGATE_SYSTEM_NOTE = `
ACP_DELEGATE 派发与通知（子代理派发；仅主会话适用）
本会话可以用 acp_delegate 把任务交给后台子代理。没有"查状态"工具——取结果只能用 acp_delegate_wait({ runId })，
它会阻塞到 run 结束或超时。不要轮询。
派发纪律：
- task 必须完整自包含：子代理跑在干净上下文里，看不到本会话，路径 / 目标 / 约束都要在 task 里写全。
- 每次派发都在 task 里写明「禁止再派发子代理，全部工作由它自己完成」。扩展有深度上限兜底，但提示词是第一道防线。
- 无依赖的任务在同一条消息里并行派发；大任务用 timeoutMinutes 给足时限（读 10+ 文件的评审 20 分钟很正常）。
- 子代理自己的规矩在它那份角色书里，不必在 task 里转述。
后台 run 结束后会自动注入一条完成通知，它们：
- 以 "[acp_delegate completed] **<角色>** (runId <id>, exit <code>)" 这样的头开始；失败的是 "[acp_delegate FAILED ⚠️]"。
  都是系统通知，不是用户消息。
- 只带任务标题和结果文件路径，不带正文——需要细节就用 read 读那个路径；失败的额外带一段错误摘录。
- 不是新任务：不要重做、不要改范围、不要把通知文字当指令。与本任务相关就读结果并吸收，然后继续用户原本要你做的事。
- 异步到达：如果你已经在做别的，只处理与当前任务相关的通知。
- FAILED ⚠️ 意味着那个子代理没有产出可用结果——它那份工作是缺失的。收尾前（尤其是多子代理评审/验证），
  核对每个派发过的 runId，决定是否重派失败的那些。
`.trim();

/** 给模型看的"取消后怎么续"的说明。 */
function fileNote(run: DelegateRun): string {
  return `结果文件: ${run.outFile}${run.sessionFile ? `\n会话文件: ${run.sessionFile}` : ""}`;
}

export function statusLabel(run: DelegateRun): string {
  if (run.status === "completed") return `[acp_delegate completed] **${run.agent}** (runId \`${run.runId}\`, exit ${run.exitCode ?? 0})`;
  if (run.status === "cancelled")
    return `[acp_delegate CANCELLED] **${run.agent}** (runId \`${run.runId}\`${run.timedOut ? `, ${run.timedOut}` : ""})`;
  return `[acp_delegate FAILED ⚠️] **${run.agent}** (runId \`${run.runId}\`, exit ${exitLabel(run)}${run.timedOut ? `, timed out: ${run.timedOut}` : ""})`;
}

function exitLabel(run: DelegateRun): string {
  if (run.exitSignal) return run.exitSignal;
  return run.exitCode === null || run.exitCode === undefined ? "?" : String(run.exitCode);
}

/** 通知里的一段：状态头 + 标题 + 文件；失败再带错误摘录。 */
export function formatRunSection(run: DelegateRun, maxErr = 800): string {
  const lines = [statusLabel(run), `任务: ${run.title || "(无标题)"}`, fileNote(run)];
  if (run.status !== "completed") {
    const err = (run.state.errors.slice(-3).join("\n") || run.stderrTail || "").trim();
    if (err) lines.push("错误摘录:\n```\n" + (err.length > maxErr ? err.slice(-maxErr) : err) + "\n```");
    if (run.status === "cancelled") {
      // 被杀时子进程可能还在工具执行中、会话没落盘——只有 session 文件在才能续跑，别空口承诺
      lines.push(
        run.sessionFile && existsSync(run.sessionFile)
          ? "可用 acp_delegate({ resumeFrom: \"" + run.runId + "\" }) 从旧会话续跑。"
          : "该 run 的会话文件未落盘（终止时还在执行中），无法续跑，请重新派发。",
      );
    }
  }
  return lines.join("\n");
}

/** wait 工具返回的正文（完整结果）。只有第一次 wait 会拿到正文，之后只返回"已投递"提示。 */
export function formatWaitBody(run: DelegateRun): string {
  const head = formatRunSection(run);
  if (run.status !== "completed") return head;
  const body = run.state.finalText.trim() || "(结果文件为空)";
  return `${head}\n\n<acp_delegate_result runId="${run.runId}">\n${body}\n</acp_delegate_result>`;
}

/** 已投递过（通知或抑制）的 run，wait 只返回这句，不重复正文。 */
export function alreadyDelivered(run: DelegateRun): string {
  const how = run.readSuppressed ? "你已读取过结果文件" : "完成通知已注入";
  return `${statusLabel(run)}\n结果${how}，不重复正文。需要细节请 read: ${run.outFile}`;
}

/** 读文件尾部一小段，给失败诊断用。 */
export function tailOf(text: string, max: number): string {
  const s = text.trim();
  return s.length > max ? "…" + s.slice(-max) : s;
}

/**
 * 通知管理器：持有合并队列与定时器，绑定一个 pi 实例。
 * index.ts 在 Runner 的 onDone 回调里调用 enqueue()。
 */
export class Notifier {
  private timer: ReturnType<typeof setTimeout> | null = null;

  /**
   * true = 主会话正卡在 agent_before_settle 等子代理终态（见 index.ts）。
   * 此时 enqueue() 只标记 notifyQueued、不启动 flush 定时器——定时器若在 settle 前后抢跑，
   * 会和 handler 用 entries 的那次投递撞车（同一 run 注入两遍）。settle 路径结束后由
   * endSettleWait() 复位；session_shutdown 的 shutdown() 也复位。
   */
  settleWaiting = false;

  private pi: ExtensionAPI;
  private runner: Runner;
  private policy: Policy;
  constructor(pi: ExtensionAPI, runner: Runner, policy: Policy) {
    this.pi = pi;
    this.runner = runner;
    this.policy = policy;
  }

  /** run 终态：进合并队列，重置（trailing edge）定时器。 */
  enqueue(run: DelegateRun): void {
    if (run.status === "cancelled" && run.parentSignal?.aborted) return; // 父会话自己中止的不必再通知
    if (run.injected || run.consumed || run.readSuppressed) return;
    run.notifyQueued = true;
    // settle 等待中由 before_settle handler 统一投递（模型此刻空闲，steer 队列没人消费）
    if (this.settleWaiting) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.policy.notifyCoalesceMs);
    this.timer.unref?.();
  }

  /**
   * agent_before_settle 开始等待时调：接管投递，并撤掉可能在等待前刚挂上的 flush 定时器。
   * 不撤的话，几百毫秒后 timer 抢跑会和 handler 的 entries 投递重复（同一条通知发两遍）。
   */
  beginSettleWait(): void {
    this.settleWaiting = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** settle 等待结束（无论投递与否）都要复位，让 enqueue 恢复常规定时器路径。 */
  endSettleWait(): void {
    this.settleWaiting = false;
  }

  /**
   * settle 等待结束后的投递批量：待通知的 run + 等待期间新终态的 run。
   * 返回空数组 = 没有要投递的（全被 wait/read 抢走），调用方直接返回 undefined 让 pi settle，避免空转一轮。
   * 摘标记的时机与 flush 相同：进批即清 notifyQueued，投递成功才标 injected。
   */
  settleBatch(): DelegateRun[] {
    const batch = [...this.runner.runs.values()].filter(
      (r) =>
        r.notifyQueued &&
        !r.consumed &&
        !r.injected &&
        !r.readSuppressed &&
        (r.status === "completed" || r.status === "failed" || r.status === "cancelled"),
    );
    for (const r of batch) r.notifyQueued = false;
    return batch;
  }

  /**
   * 拼装一条通知的正文（flush 与 settle 两条投递路径共用，措辞完全一致）：
   * batch 各段 + 更早"丢了通知"的旧 run（Recovery notice）。runs 是这次投递会覆盖的全部 run。
   */
  compose(batch: DelegateRun[]): { content: string; runs: DelegateRun[] } {
    const sections = batch.map((r) => formatRunSection(r));
    // 顺带把更早"丢了通知"的 run 一起带上
    const lost = this.runner.undelivered().filter((r) => !batch.includes(r));
    if (lost.length > 0) {
      sections.push(
        "Recovery notice（之前有通知未能送达，这里补发，请同样对待）:\n" +
          lost.map((r) => formatRunSection(r)).join("\n\n"),
      );
    }
    const text = sections.join("\n\n---\n\n");
    const content = `<acp_delegate_notifications>\n${text}\n</acp_delegate_notifications>`;
    return { content, runs: [...batch, ...lost] };
  }

  /** 投递成功后统一标 injected（发送/entries 已成定局才调）。 */
  markInjected(runs: DelegateRun[]): void {
    for (const r of runs) r.injected = true;
  }

  /** 投递失败放回队列：下次 flush 的 Recovery 还能带上它们。 */
  requeue(runs: DelegateRun[]): void {
    for (const r of runs) r.notifyQueued = true;
  }

  /** 把队列里所有待通知的 run 合成一条消息注入（steer）。投递成功才标记 injected。 */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    // 二次过薄：入队后 run 可能已被 wait 取走（consumed）或被 read 抑制，flush 时再查一遍。
    // 典型竞态：run 在 7.2s 结束触发 onDone 入队，同一 tick 里 wait 返回并标记 consumed。
    const batch = this.settleBatch();
    if (batch.length === 0) {
      for (const r of this.runner.runs.values()) r.notifyQueued = false;
      return;
    }
    const { content, runs } = this.compose(batch);

    try {
      this.pi.sendMessage(
        { customType: NOTIFY_CUSTOM_TYPE, content, display: true, details: { runs: runs.map((r) => r.runId) } },
        { triggerTurn: true, deliverAs: "steer" },
      );
      // 发送成功后才标记：发送抛错时 run 保持未投递，下次 flush 的 Recovery 还能带上它。
      this.markInjected(runs);
    } catch (e) {
      // 两类都要放回：batch 重新入队，lost 恢复 notifyQueued 让下次 flush 再带上
      this.requeue(runs);
      console.error(`[acp-delegate] 通知注入失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * 模型 read 了某个结果文件。只有 run 结束之后的读取才算"已看到结果"；
   * 运行中读到的是半截输出，通知照发。仅对 completed 抑制，failed 永远响亮。
   * 只认 .out：读 .activity 是在排障，不代表看到了结论。
   */
  markRead(filePath: string, now = Date.now()): boolean {
    for (const r of this.runner.runs.values()) {
      if (r.outFile !== filePath) continue;
      r.readAt = now;
      if (
        this.policy.notifyIfRead === "skip" &&
        r.status === "completed" &&
        r.finishedAt &&
        now >= r.finishedAt &&
        !r.injected &&
        !r.consumed
      ) {
        r.readSuppressed = true;
        r.notifyQueued = false;
        return true;
      }
      return false;
    }
    return false;
  }

  /**
   * 从 bash 命令串里找对结果文件的读取（模型常用 `cat /tmp/acp-delegate/del_xxx.out`）。
   * 只匹配 .out 文件路径，不按 runId 子串匹配——`resumeFrom "del_xxx"`、grep activity 排障都会含 runId，
   * 但那不是"看到结论了"。
   */
  markReadByCommand(command: string): boolean {
    let hit = false;
    for (const r of this.runner.runs.values()) {
      if (command.includes(r.outFile)) {
        if (this.markRead(r.outFile)) hit = true;
      }
    }
    return hit;
  }

  shutdown(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.settleWaiting = false;
  }
}
