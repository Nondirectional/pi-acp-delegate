/**
 * subagent-models — 自定义 acp_delegate 角色与 Trellis 子代理使用的模型
 *
 * 命令
 *   /submodel                              交互式：选目标 → 选模型 → 选 thinking
 *   /submodel show                         打印当前配置表（别名 list / status）
 *   /submodel set <target> <model> [thinking]
 *   /submodel reset <target>
 *
 * target 取值
 *   bc:reviewer | bc:researcher | bc:worker | bc:planner | bc:oracle
 *       acp_delegate 子代理角色 → ~/.pi/agent/agents/<role>.md 的 frontmatter model: / thinking:
 *       （自 2026-12-07 起由自研扩展 acp-delegate 提供工具；bc 已卸载。目标名沿用 bc:* 是为了
 *         命令习惯不变）
 *   bc:thinking
 *       批量给 5 个角色文件写 thinking:（逐角色覆盖仍用 bc:<role>）
 *   trellis:research | trellis:implement | trellis:check
 *       Trellis(Pi) 子代理 → <root>/.pi/agents/trellis-<role>.md 的 frontmatter model: / thinking:
 *       （扩展每次调用时读取，下次 trellis_subagent 调用即生效）
 *   trellis-claude:research | trellis-claude:implement | trellis-claude:check
 *       Trellis(Claude Code) 子代理 → <root>/.claude/agents/trellis-<role>.md 的 frontmatter model:
 *       （下次 Claude Code 会话生效）
 *
 * model 格式：provider/id（例如 magpie/auto/deepseek-v4.1-flash）；
 * 支持 thinking 的目标可写成 provider/id:high，等价于额外传 thinking=high。
 *
 * 另注册工具 subagent_models(action=list|set|reset)，便于用自然语言让模型代为修改。
 */

import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { execSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// ---------------------------------------------------------------------------
// 常量与类型
// ---------------------------------------------------------------------------

const BC_ROLES = ["reviewer", "researcher", "worker", "planner", "oracle"] as const;
type BcRole = (typeof BC_ROLES)[number];

const TRELLIS_ROLES = ["research", "implement", "check"] as const;
type TrellisRole = (typeof TRELLIS_ROLES)[number];

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const BC_GROUP = "acp_delegate 角色 (~/.pi/agent/agents/*.md)";
const TRELLIS_PI_GROUP = "Trellis · Pi (.pi/agents)";
const TRELLIS_CC_GROUP = "Trellis · Claude Code (.claude/agents)";

type TargetKind = "bc" | "bc-thinking" | "trellis-pi" | "trellis-claude";

interface Target {
	id: string;
	kind: TargetKind;
	group: string;
	/** 显示用短名，例如 bc:reviewer */
	short: string;
	supportsThinking: boolean;
	role?: BcRole | TrellisRole;
	/** 目标文件（bc 为配置文件路径） */
	file: string;
}

/** undefined = 不改；null = 清除；string = 设置 */
interface Change {
	model?: string | null;
	thinking?: string | null;
}

interface ApplyResult {
	ok: boolean;
	summary: string;
	effect?: string;
	warning?: string;
	error?: string;
}

interface CtxLike {
	cwd: string;
	model?: { provider: string; id: string } | undefined;
	modelRegistry: { find(provider: string, id: string): unknown; getAvailable(): unknown[]; getAll(): unknown[] };
	hasUI: boolean;
}

type ChatModel = { provider: string; id: string; name?: string; type?: string };

// ---------------------------------------------------------------------------
// 文件工具
// ---------------------------------------------------------------------------

function atomicWrite(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, path);
}

function readText(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch (e) {
		// 文件不存在（bc 已卸载、角色文件还没装）时返回空串，让调用方按"未设置"处理，
		// 不要让 /submodel 整个崩掉
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw e;
	}
}

function readJsonObject(path: string): Record<string, any> {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (e: any) {
		if (e?.code === "ENOENT") return {};
		throw e;
	}
	if (!text.trim()) return {};
	const parsed = JSON.parse(text);
	return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

function asObject(v: unknown): Record<string, any> {
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {};
}

// ---------------------------------------------------------------------------
// Markdown frontmatter（.pi/agents/*.md、.claude/agents/*.md）
// ---------------------------------------------------------------------------

interface Frontmatter {
	has: boolean;
	lines: string[];
	body: string;
}

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

function splitFrontmatter(src: string): Frontmatter {
	const m = FM_RE.exec(src);
	if (!m) return { has: false, lines: [], body: src };
	return { has: true, lines: m[1].split(/\r?\n/), body: src.slice(m[0].length) };
}

function joinFrontmatter(fm: Frontmatter): string {
	if (!fm.has && fm.lines.length === 0) return fm.body;
	return `---\n${fm.lines.join("\n")}\n---\n${fm.body}`;
}

function fieldRe(key: string): RegExp {
	return new RegExp(`^${key}\\s*:(.*)$`);
}

function getFrontmatterField(src: string, key: string): string | undefined {
	const re = fieldRe(key);
	for (const line of splitFrontmatter(src).lines) {
		const m = re.exec(line);
		if (m) {
			const v = m[1].trim().replace(/^["']|["']$/g, "");
			return v || undefined;
		}
	}
	return undefined;
}

function setFrontmatterField(src: string, key: string, value: string | null): string {
	const fm = splitFrontmatter(src);
	const re = fieldRe(key);
	const idx = fm.lines.findIndex((l) => re.test(l));
	if (value === null) {
		if (idx >= 0) fm.lines.splice(idx, 1);
		if (fm.lines.length === 0) return fm.body; // frontmatter 空了就整段移除
	} else if (idx >= 0) {
		fm.lines[idx] = `${key}: ${value}`;
	} else {
		fm.lines.push(`${key}: ${value}`);
	}
	return joinFrontmatter(fm);
}

// ---------------------------------------------------------------------------
// 目标发现
// ---------------------------------------------------------------------------

/** 向上查找 .trellis 所在目录；找不到则退回 git 顶层目录 / cwd */
function findProjectRoot(cwd: string): string {
	let dir = resolve(cwd);
	for (let i = 0; i < 16; i++) {
		if (existsSync(join(dir, ".trellis"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	try {
		const out = execSync("git rev-parse --show-toplevel", { cwd, stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).toString().trim();
		if (out) return out;
	} catch {
		/* 非 git 仓库 */
	}
	return resolve(cwd);
}

/** 角色文件目录：acp-delegate 扩展与 pi 官方子代理示例共用 ~/.pi/agent/agents */
function userAgentsDir(): string {
	return join(homedir(), ".pi", "agent", "agents");
}

/**
 * 角色文件路径。文件不存在时也返回"应有"的路径（而不是退回别处）：
 * bc:* 目标永远只认这个位置，读的时候按"未设置"处理，写的时候报错指路——
 * 不往别的地方写孤儿数据。
 */
function roleFile(role: BcRole): string {
	return join(userAgentsDir(), `${role}.md`);
}

function bcTargets(): Target[] {
	return [
		...BC_ROLES.map(
			(role): Target => ({ id: `bc:${role}`, kind: "bc", group: BC_GROUP, short: `bc:${role}`, supportsThinking: true, role, file: roleFile(role) }),
		),
		{ id: "bc:thinking", kind: "bc-thinking", group: BC_GROUP, short: "bc:thinking", supportsThinking: false, file: userAgentsDir() },
	];
}

function trellisTargets(root: string): Target[] {
	const out: Target[] = [];
	for (const role of TRELLIS_ROLES) {
		const piFile = join(root, ".pi", "agents", `trellis-${role}.md`);
		if (existsSync(piFile)) {
			out.push({ id: `trellis:${role}`, kind: "trellis-pi", group: TRELLIS_PI_GROUP, short: `trellis:${role}`, supportsThinking: true, role, file: piFile });
		}
		const ccFile = join(root, ".claude", "agents", `trellis-${role}.md`);
		if (existsSync(ccFile)) {
			out.push({ id: `trellis-claude:${role}`, kind: "trellis-claude", group: TRELLIS_CC_GROUP, short: `trellis-claude:${role}`, supportsThinking: false, role, file: ccFile });
		}
	}
	return out;
}

function allTargets(cwd: string): Target[] {
	return [...bcTargets(), ...trellisTargets(findProjectRoot(cwd))];
}

function findTarget(cwd: string, id: string): Target | undefined {
	const wanted = id.trim().toLowerCase();
	return allTargets(cwd).find((t) => t.id === wanted || t.short === wanted);
}

/** 即便文件尚未生成，也允许按 id 操作 trellis 目标（用于提示） */
function trellisMissingHint(cwd: string): string[] {
	const root = findProjectRoot(cwd);
	const hints: string[] = [];
	if (!existsSync(join(root, ".pi", "agents"))) hints.push(`未检测到 ${root}/.pi/agents — 本项目尚未启用 Pi 集成（trellis init --pi 或 trellis update）`);
	if (!existsSync(join(root, ".claude", "agents"))) hints.push(`未检测到 ${root}/.claude/agents — 本项目尚未启用 Claude Code 集成（trellis init --claude）`);
	return hints;
}

// ---------------------------------------------------------------------------
// 读取当前值 / 模型列表
// ---------------------------------------------------------------------------

function sessionModelRef(ctx: CtxLike): string | undefined {
	return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
}

function describeCurrent(t: Target, ctx: CtxLike): string {
	const inherited = `继承主会话${sessionModelRef(ctx) ? ` (${sessionModelRef(ctx)})` : ""}`;
	switch (t.kind) {
		case "bc": {
			if (!existsSync(t.file)) return `默认 → ${inherited}（角色文件未安装：${t.file}）`;
			const src = readText(t.file);
			const m = getFrontmatterField(src, "model");
			const th = getFrontmatterField(src, "thinking");
			if (!m && !th) return `默认 → ${inherited}`;
			return [m ?? `(model 默认 → ${inherited})`, th ? `thinking=${th}` : undefined].filter(Boolean).join(" · ");
		}
		case "bc-thinking": {
			// 汇总 5 个角色文件各自的 thinking；不一致时逐个列出
			const levels = BC_ROLES.map((role) => ({ role, th: getFrontmatterField(readText(roleFile(role)), "thinking") }));
			const distinct = new Set(levels.map((l) => l.th ?? "(未设)"));
			if (distinct.size === 1) return `thinking=${[...distinct][0]}` + ([...distinct][0] === "(未设)" ? " → pi 默认" : "");
			return levels.map((l) => `${l.role}=${l.th ?? "(未设)"}`).join(" · ");
		}
		case "trellis-pi": {
			const src = readText(t.file);
			const m = getFrontmatterField(src, "model");
			const th = getFrontmatterField(src, "thinking");
			if (!m && !th) return `默认 → ${inherited}`;
			return [m ?? `(model 默认 → ${inherited})`, th ? `thinking=${th}` : undefined].filter(Boolean).join(" · ");
		}
		case "trellis-claude": {
			const m = getFrontmatterField(readText(t.file), "model");
			return m ?? "默认 → Claude Code 继承 (inherit)";
		}
	}
}

function listModels(ctx: CtxLike): Array<{ value: string; label: string }> {
	let models: unknown[] = [];
	try {
		models = ctx.modelRegistry.getAvailable() ?? [];
	} catch {
		models = [];
	}
	if (models.length === 0) {
		try {
			models = ctx.modelRegistry.getAll() ?? [];
		} catch {
			models = [];
		}
	}
	const seen = new Set<string>();
	const out: Array<{ value: string; label: string }> = [];
	for (const raw of models) {
		const m = raw as ChatModel;
		if (!m || typeof m.provider !== "string" || typeof m.id !== "string") continue;
		if (m.type !== undefined && m.type !== "chat") continue;
		const value = `${m.provider}/${m.id}`;
		if (seen.has(value)) continue;
		seen.add(value);
		const name = m.name && m.name !== m.id ? ` · ${m.name}` : "";
		out.push({ value, label: `${m.provider}${name}   [${value}]` });
	}
	return out.sort((a, b) => a.label.localeCompare(b.label));
}

// ---------------------------------------------------------------------------
// 解析与写入
// ---------------------------------------------------------------------------

function isThinkingLevel(v: string): v is ThinkingLevel {
	return (THINKING_LEVELS as readonly string[]).includes(v);
}

/** 解析 "provider/id[:thinking]" + 可选 thinking 参数 */
function parseModelSpec(spec: string, thinking: string | undefined, target: Target): Change | { error: string } {
	let model = spec.trim();
	let suffix: string | undefined;
	const colon = model.lastIndexOf(":");
	if (colon > model.indexOf("/") && colon > 0) {
		const cand = model.slice(colon + 1);
		if (isThinkingLevel(cand)) {
			suffix = cand;
			model = model.slice(0, colon);
		}
	}
	if (!model) return { error: "model 不能为空" };
	const th = thinking?.trim() || suffix;
	if (th !== undefined && !isThinkingLevel(th)) return { error: `无效 thinking "${th}"，可选：${THINKING_LEVELS.join(" | ")}` };
	if (th !== undefined && !target.supportsThinking) return { error: `${target.short} 不支持 thinking（Claude Code 代理仅有 model 字段）` };
	if (target.kind !== "trellis-claude" && !/^[^\s/]+\/\S+$/.test(model)) {
		return { error: `model 需为 provider/id 格式，收到 "${model}"` };
	}
	return th !== undefined ? { model, thinking: th } : { model };
}

/** bc:thinking 目标：第二个参数即 thinking 等级 */
function parseThinkingSpec(spec: string | undefined): Change | { error: string } {
	const level = spec?.trim();
	if (!level) return { error: `需要 thinking 等级，可选：${THINKING_LEVELS.join(" | ")}` };
	if (!isThinkingLevel(level)) return { error: `无效 thinking "${level}"，可选：${THINKING_LEVELS.join(" | ")}` };
	return { thinking: level };
}

function applyChange(t: Target, change: Change, ctx: CtxLike): ApplyResult {
	if (change.thinking !== undefined && change.thinking !== null && !isThinkingLevel(change.thinking)) {
		return { ok: false, error: `无效 thinking "${change.thinking}"，可选：${THINKING_LEVELS.join(" | ")}` };
	}
	if (change.thinking !== undefined && t.kind === "trellis-claude") {
		return { ok: false, error: `${t.short} 不支持 thinking` };
	}

	// 对 pi 子进程目标做模型注册表校验（仅警告，不阻断：可能是 Claude Code 侧模型或刚加的模型）
	let warning: string | undefined;
	if ((t.kind === "bc" || t.kind === "trellis-pi") && change.model) {
		const slash = change.model.indexOf("/");
		const provider = slash > 0 ? change.model.slice(0, slash) : "";
		const id = slash > 0 ? change.model.slice(slash + 1) : "";
		if (provider && id) {
			try {
				if (!ctx.modelRegistry.find(provider, id)) warning = `模型 ${change.model} 不在当前 pi 模型注册表中，子进程 pi 可能无法启动，请检查 ~/.pi/agent/models.json / 凭据`;
			} catch {
				/* 注册表不可用时跳过校验 */
			}
		}
	}

	switch (t.kind) {
		case "bc": {
			// 角色文件只认 ~/.pi/agent/agents/<role>.md；没装就报错指路，不往别处写
			if (!existsSync(t.file)) {
				return {
					ok: false,
					error: `角色文件 ${t.file} 不存在。请重启 pi（acp-delegate 扩展启动时会安装内置角色），或手动创建该文件。`,
				};
			}
			let src = readText(t.file);
			if (change.model !== undefined) src = setFrontmatterField(src, "model", change.model);
			if (change.thinking !== undefined) src = setFrontmatterField(src, "thinking", change.thinking);
			atomicWrite(t.file, src);
			return {
				ok: true,
				summary: `${t.short} → ${describeCurrent(t, ctx)}\n文件：${t.file}`,
				// 角色文件是每次 acp_delegate 调用时现读的，所以下一次派发即生效，不必新开会话
				effect: "下次 acp_delegate 派发即生效（角色文件每次调用时读取）",
				warning,
			};
		}
		case "bc-thinking": {
			if (change.thinking === undefined) return { ok: false, error: "未提供 thinking 等级" };
			const files: string[] = [];
			const missing: string[] = [];
			for (const role of BC_ROLES) {
				const f = roleFile(role);
				if (!existsSync(f)) {
					missing.push(f);
					continue;
				}
				atomicWrite(f, setFrontmatterField(readText(f), "thinking", change.thinking!));
				files.push(f);
			}
			return {
				ok: true,
				summary: `${t.short} → ${describeCurrent(t, ctx)}\n已写入 ${files.length} 个角色文件${missing.length ? `；未安装跳过 ${missing.length} 个` : ""}`,
				effect: "下次 acp_delegate 派发即生效",
				warning,
			};
		}
		case "trellis-pi": {
			let src = readText(t.file);
			if (change.model !== undefined) src = setFrontmatterField(src, "model", change.model);
			if (change.thinking !== undefined) src = setFrontmatterField(src, "thinking", change.thinking);
			atomicWrite(t.file, src);
			return {
				ok: true,
				summary: `${t.short} → ${describeCurrent(t, ctx)}\n文件：${t.file}`,
				effect: "trellis_subagent 每次调用都会重新读取 .pi/agents/*.md，下次调用即生效",
				warning,
			};
		}
		case "trellis-claude": {
			if (change.model === undefined) return { ok: false, error: `${t.short} 仅支持 model 字段` };
			const src = setFrontmatterField(readText(t.file), "model", change.model);
			atomicWrite(t.file, src);
			return {
				ok: true,
				summary: `${t.short} → ${describeCurrent(t, ctx)}\n文件：${t.file}`,
				effect: "下次 Claude Code 会话生效（model 可为 sonnet | opus | haiku | inherit | 完整模型 ID）",
				warning,
			};
		}
	}
}

function resetTarget(t: Target, ctx: CtxLike): ApplyResult {
	if (t.kind === "bc-thinking") return applyChange(t, { thinking: null }, ctx);
	if (t.kind === "trellis-claude") return applyChange(t, { model: null }, ctx);
	return applyChange(t, { model: null, thinking: null }, ctx);
}

function formatResult(r: ApplyResult): string {
	if (!r.ok) return `❌ ${r.error}`;
	return [`✅ ${r.summary}`, r.effect, r.warning ? `⚠ ${r.warning}` : undefined].filter(Boolean).join("\n");
}

// ---------------------------------------------------------------------------
// 展示
// ---------------------------------------------------------------------------

function buildTable(cwd: string, ctx: CtxLike): string {
	const targets = allTargets(cwd);
	const lines: string[] = ["子代理模型配置", ""];
	let group = "";
	for (const t of targets) {
		if (t.group !== group) {
			group = t.group;
			lines.push(`▸ ${group}`);
		}
		lines.push(`  ${t.short.padEnd(24)} ${describeCurrent(t, ctx)}`);
		if (t.group === BC_GROUP && t.id === "bc:thinking") lines.push(`  文件：${t.file}`);
	}
	if (!targets.some((t) => t.group === TRELLIS_PI_GROUP) || !targets.some((t) => t.group === TRELLIS_CC_GROUP)) {
		lines.push("", "▸ Trellis");
		for (const h of trellisMissingHint(cwd)) lines.push(`  ${h}`);
	}
	lines.push(
		"",
		"生效说明：acp_delegate 角色下次派发即生效；Trellis(Pi) 下次 trellis_subagent 调用生效；Claude Code 下次会话生效。",
		"修改：/submodel（交互）· /submodel set <target> <provider/id[:thinking]> · /submodel reset <target>",
	);
	return lines.join("\n");
}

function notify(ctx: { ui: { notify(msg: string, type?: "info" | "warning" | "error"): void } }, msg: string, type: "info" | "warning" | "error" = "info"): void {
	ctx.ui.notify(msg, type);
}

// ---------------------------------------------------------------------------
// 交互流程
// ---------------------------------------------------------------------------

const INHERIT = "⟲ 清除自定义 → 使用默认（继承主会话模型）";
const MANUAL = "⌨ 手动输入 provider/id …";
const KEEP = "（保持不变）";
const CLEAR = "（清除）";

async function interactive(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
	if (!ctx.hasUI) {
		pi.sendMessage({ customType: "submodel-status", content: buildTable(ctx.cwd, ctx), display: true });
		return;
	}

	const targets = allTargets(ctx.cwd);
	const byLabel = new Map<string, Target>();
	const items: string[] = [];
	let group = "";
	for (const t of targets) {
		if (t.group !== group) {
			group = t.group;
			items.push(`--- ${group} ---`);
		}
		const label = `${t.short.padEnd(24)} ${describeCurrent(t, ctx)}`;
		byLabel.set(label, t);
		items.push(label);
	}
	for (const h of trellisMissingHint(ctx.cwd)) {
		if (!items.some((i) => i.startsWith("--- Trellis ---"))) items.push("--- Trellis ---");
		items.push(`  ${h}`);
	}

	const picked = await ctx.ui.select("子代理模型：选择要配置的目标（Esc 取消）", items);
	if (!picked || picked.startsWith("---") || picked.startsWith("  ")) return;
	const target = byLabel.get(picked);
	if (!target) return;

	const change: Change = {};
	if (target.kind === "bc-thinking") {
		const v = await ctx.ui.select(`${target.short}：全局 thinking level`, [CLEAR, ...THINKING_LEVELS]);
		if (!v) return;
		change.thinking = v === CLEAR ? null : v;
	} else {
		const models = listModels(ctx);
		const choice = await ctx.ui.select(`${target.short}：选择模型`, [INHERIT, MANUAL, ...models.map((m) => m.label)]);
		if (!choice) return;
		if (choice === INHERIT) {
			change.model = null;
			if (target.supportsThinking) change.thinking = null;
		} else if (choice === MANUAL) {
			const v = await ctx.ui.input(`${target.short}：输入模型 provider/id（可带 :thinking 后缀）`, "magpie/auto/deepseek-v4.1-flash:high");
			if (v === undefined) return;
			const spec = parseModelSpec(v, undefined, target);
			if ("error" in spec) return notify(ctx, `❌ ${spec.error}`, "error");
			Object.assign(change, spec);
		} else {
			change.model = models.find((m) => m.label === choice)?.value;
			if (!change.model) return;
		}
		if (target.supportsThinking && change.model !== null) {
			const tv = await ctx.ui.select(`${target.short}：thinking level`, [KEEP, CLEAR, ...THINKING_LEVELS]);
			if (!tv) return;
			change.thinking = tv === KEEP ? undefined : tv === CLEAR ? null : tv;
		}
	}

	const result = target.kind === "bc-thinking" && change.thinking === null ? resetTarget(target, ctx) : applyChange(target, change, ctx);
	notify(ctx, formatResult(result), result.ok ? "info" : "error");
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

export default function subagentModels(pi: ExtensionAPI): void {
	pi.registerCommand("submodel", {
		description: "查看/修改 acp_delegate 角色与 Trellis 子代理使用的模型（无参数进入交互）",
		getArgumentCompletions: (prefix) => {
			const parts = prefix.split(/\s+/);
			if (parts.length <= 1) {
				const subs = ["show", "list", "set", "reset"];
				const hit = subs.filter((s) => s.startsWith(prefix));
				return hit.length ? hit.map((s) => ({ value: s, label: s })) : null;
			}
			if (parts.length === 2 && (parts[0] === "set" || parts[0] === "reset")) {
				const ids = [
					...BC_ROLES.map((r) => `bc:${r}`),
					"bc:thinking",
					...TRELLIS_ROLES.map((r) => `trellis:${r}`),
					...TRELLIS_ROLES.map((r) => `trellis-claude:${r}`),
				].filter((id) => id.startsWith(parts[1]));
				return ids.length ? ids.map((id) => ({ value: `${parts[0]} ${id}`, label: id })) : null;
			}
			return null;
		},
		handler: async (args, ctx) => {
			const raw = args.trim();
			if (!raw) return interactive(pi, ctx);

			const [sub, ...rest] = raw.split(/\s+/);
			if (sub === "show" || sub === "list" || sub === "status") {
				pi.sendMessage({ customType: "submodel-status", content: buildTable(ctx.cwd, ctx), display: true });
				return;
			}

			if (sub === "set" || sub === "reset") {
				const [targetId, modelSpec, thinkingArg] = rest;
				if (!targetId) return notify(ctx, `用法：/submodel ${sub} <target>${sub === "set" ? " <provider/id[:thinking]> [thinking]" : ""}`, "warning");
				const target = findTarget(ctx.cwd, targetId);
				if (!target) {
					const hints = trellisMissingHint(ctx.cwd).join("\n");
					return notify(
						ctx,
						`未知 target "${targetId}"。可用：${allTargets(ctx.cwd).map((t) => t.short).join(", ")}${hints ? `\n${hints}` : ""}`,
						"warning",
					);
				}
				if (sub === "reset") {
					const r = resetTarget(target, ctx);
					return notify(ctx, formatResult(r), r.ok ? "info" : "error");
				}
				if (!modelSpec) return notify(ctx, `用法：/submodel set ${target.short} ${target.kind === "bc-thinking" ? "<off|minimal|low|medium|high|xhigh|max>" : "<provider/id[:thinking]> [thinking]"}`, "warning");
				const spec = target.kind === "bc-thinking" ? parseThinkingSpec(modelSpec) : parseModelSpec(modelSpec, thinkingArg, target);
				if ("error" in spec) return notify(ctx, `❌ ${spec.error}`, "error");
				const r = applyChange(target, spec, ctx);
				return notify(ctx, formatResult(r), r.ok ? "info" : "error");
			}

			notify(ctx, `未知子命令 "${sub}"。可用：/submodel · show · set · reset`, "warning");
		},
	});

	pi.registerTool(
		defineTool({
			name: "subagent_models",
			label: "子代理模型配置",
			description:
				"查看或修改 acp_delegate 角色(reviewer/researcher/worker/planner/oracle，定义在 ~/.pi/agent/agents/*.md) 与 Trellis(trellis-research/implement/check) 子代理使用的模型。" +
				"action=list 返回配置表与可用 target；action=set 需 target + model(provider/id，可带 :thinking 后缀)，可选 thinking；action=reset 只需 target。" +
				"acp_delegate 角色改动下次派发即生效；Trellis(Pi) 下次 trellis_subagent 调用生效。修改前先向用户复述目标与动作。",
			parameters: Type.Object({
				action: Type.Union([Type.Literal("list"), Type.Literal("set"), Type.Literal("reset")]),
				target: Type.Optional(
					Type.String({
						description:
							"bc:reviewer | bc:researcher | bc:worker | bc:planner | bc:oracle | bc:thinking | trellis:research | trellis:implement | trellis:check | trellis-claude:research | trellis-claude:implement | trellis-claude:check",
					}),
				),
				model: Type.Optional(Type.String({ description: "provider/id，例如 magpie/auto/deepseek-v4.1-flash；支持 thinking 的目标可带 :level 后缀" })),
				thinking: Type.Optional(Type.String({ description: `off | minimal | low | medium | high | xhigh | max（可选）` })),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: { action: params.action, target: params.target } });
				if (params.action === "list") return text(buildTable(ctx.cwd, ctx));

				if (!params.target) return text(`需要 target。可用：${allTargets(ctx.cwd).map((t) => t.short).join(", ")}`);
				const target = findTarget(ctx.cwd, params.target);
				if (!target) {
					const hints = trellisMissingHint(ctx.cwd).join("\n");
					return text(`未知 target "${params.target}"。可用：${allTargets(ctx.cwd).map((t) => t.short).join(", ")}${hints ? `\n${hints}` : ""}`);
				}
				if (params.action === "reset") return text(formatResult(resetTarget(target, ctx)));

				const spec = target.kind === "bc-thinking" ? parseThinkingSpec(params.thinking ?? params.model) : (() => {
					if (!params.model) return { error: `set 需要 model 参数，例如 ${target.short} magpie/auto/deepseek-v4.1-flash` };
					return parseModelSpec(params.model, params.thinking, target);
				})();
				if ("error" in spec) return text(`❌ ${spec.error}`);
				return text(formatResult(applyChange(target, spec, ctx)));
			},
		}),
	);
}
