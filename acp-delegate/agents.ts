/**
 * agents.ts — 角色（agent）发现与解析
 *
 * 什么是"角色"：一个 markdown 文件 = 一个子代理的岗位说明书。
 *   frontmatter 写岗位属性（名字、一句话描述、能用哪些工具、默认用哪个模型/思考等级），
 *   正文写系统提示词（职责、不能做的事、工作方法、输出格式）。
 *
 * 查找顺序与覆盖关系：
 *   用户级  ~/.pi/agent/agents/*.md            —— 所有项目可用
 *   项目级  <从 cwd 向上最近的>/.pi/agents/*.md —— 同名覆盖用户级
 * 这样既能全局共享一套角色，又允许某个项目（比如 biohub）覆盖 researcher 的提示词。
 *
 * 内置的 5 个角色（reviewer / researcher / worker / planner / oracle）随扩展一起发布在
 * extensions/acp-delegate/agents/ 下；首次加载时**复制**到用户级目录（已存在则不覆盖，
 * 用户可能已经按自己习惯改过）。
 *
 * include（提示词分层 L2）：frontmatter 可写 `include: [片段名, …]`，把共享守则片段拼进
 * 系统提示词（拼在角色书正文**之前**——角色书更具体，离 task 更近）。片段按名字依次在
 * 两处找：角色文件所在目录的 `_shared/<名字>.md`（项目级/用户级可覆盖包内默认），
 * 找不到再找包内的 `agents/_shared/<名字>.md`；都没有就告警并跳过，不抛错。
 * 片段放在 `_shared/` 子目录而不是顶层：角色发现只扫顶层 `.md`，`_shared/` 天然不会被
 * 误当成角色；安装时由 installSharedFragments 单独同步（内容不同才写，始终以包内为准）。
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG_DIR_NAME,
  getAgentDir,
  parseFrontmatter,
} from "@earendil-works/pi-coding-agent";

import { normalizeThinking } from "./config.ts";

export interface AgentConfig {
  name: string;
  description: string;
  /** 工具白名单；undefined = 不限制（用 pi 默认全集）。 */
  tools?: string[];
  /** 默认模型 `provider/id`，可带 `:<thinking>` 后缀。 */
  model?: string;
  /** 默认思考等级。 */
  thinking?: string;
  /** frontmatter 声明引入的共享片段名（提示词分层 L2），自检断言用；undefined = 没写 include。 */
  include?: string[];
  /** 系统提示词正文。 */
  systemPrompt: string;
  source: "user" | "project";
  filePath: string;
}

/**
 * frontmatter 名单的两种合法写法：`tools: read, bash` / `include: [a, b]` 或 `include: a`。
 * tools 和 include 的格式要求相同，共用这一个解析器。
 */
function parseNameList(value: unknown): string[] | undefined {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const names = raw
    .filter((t): t is string => typeof t === "string")
    .map((t) => t.trim())
    .filter(Boolean);
  return names.length > 0 ? names : undefined;
}

/**
 * 把 include 名单展开成拼好的片段文本（提示词分层 L2）。
 * 纯函数、只读：每个名字先找 roleDir/_shared/<名字>.md（用户级/项目级可覆盖包内默认），
 * 再找 pkgAgentsDir/_shared/<名字>.md（包内默认）；取文件全文直接用（片段不是角色，
 * 就算误写了 frontmatter 也无妨，反正不会被当角色解析）。多个片段按 include 顺序用空行拼。
 * 找不到的名字：warn 一次并跳过，不抛错——片段缺失不该让角色整个不可用。
 */
export function resolveIncludes(
  names: string[],
  roleDir: string,
  pkgAgentsDir: string,
  warn: (msg: string) => void,
): string {
  const parts: string[] = [];
  for (const n of names) {
    const candidates = [join(roleDir, "_shared", `${n}.md`), join(pkgAgentsDir, "_shared", `${n}.md`)];
    const hit = candidates.find(existsSync);
    if (!hit) {
      warn(`[acp-delegate] 角色 include "${n}" 未找到：已查找 ${candidates.join("、")}`);
      continue;
    }
    try {
      parts.push(readFileSync(hit, "utf-8"));
    } catch (e) {
      warn(`[acp-delegate] 读取 include "${n}"（${hit}）失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return parts.join("\n\n");
}

function loadAgentsFromDir(dir: string, source: "user" | "project"): AgentConfig[] {
  const out: AgentConfig[] = [];
  if (!existsSync(dir)) return out;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries.sort()) {
    if (!name.endsWith(".md")) continue;
    const filePath = join(dir, name);
    let raw: string;
    try {
      if (!statSync(filePath).isFile()) continue;
      raw = readFileSync(filePath, "utf-8");
    } catch {
      continue; // 单个坏文件不能拖垮整个目录
    }
    const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(raw);
    // name 和 description 是硬性要求：缺了模型就无法在工具列表里正确选角色，直接跳过。
    if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") {
      console.error(`[acp-delegate] 跳过角色文件 ${filePath}：frontmatter 缺 name 或 description`);
      continue;
    }
    const tools = parseNameList(frontmatter.tools);
    const include = parseNameList(frontmatter.include);
    const agent: AgentConfig = {
      name: frontmatter.name.trim(),
      description: frontmatter.description.trim(),
      // include 片段拼在角色书正文之前（守则是通用底座，角色书更具体、离 task 更近）
      systemPrompt: [resolveIncludes(include ?? [], dir, join(extensionDir(), "agents"), console.error), body.trim()]
        .filter(Boolean)
        .join("\n\n"),
      source,
      filePath,
    };
    if (tools) agent.tools = tools;
    if (include) agent.include = include;
    if (typeof frontmatter.model === "string" && frontmatter.model.trim()) agent.model = frontmatter.model.trim();
    if (typeof frontmatter.thinking === "string") {
      const t = normalizeThinking(frontmatter.thinking);
      if (t) agent.thinking = t;
      else console.error(`[acp-delegate] ${filePath} 的 thinking=${JSON.stringify(frontmatter.thinking)} 不是合法等级，忽略`);
    }
    out.push(agent);
  }
  return out;
}

/**
 * 只读扩展自带的内置角色模板（不掺用户/项目级覆盖）。自检用它断言"随包发布的默认值"，
 * 与用户机器上已被定制过的 ~/.pi/agent/agents/ 解耦。
 */
export function builtinAgentTemplates(): AgentConfig[] {
  return loadAgentsFromDir(join(extensionDir(), "agents"), "user");
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 从 cwd 一直往上找最近的 `.pi/agents` 目录（项目级角色）。 */
function findNearestProjectAgentsDir(cwd: string): string | null {
  let cur = cwd;
  for (;;) {
    const candidate = join(cur, CONFIG_DIR_NAME, "agents");
    if (isDir(candidate)) return candidate;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/** 发现当前可用的全部角色：用户级打底，项目级同名覆盖。 */
export function discoverAgents(cwd: string): AgentConfig[] {
  const map = new Map<string, AgentConfig>();
  for (const a of loadAgentsFromDir(join(getAgentDir(), "agents"), "user")) map.set(a.name, a);
  const projectDir = findNearestProjectAgentsDir(cwd);
  if (projectDir) for (const a of loadAgentsFromDir(projectDir, "project")) map.set(a.name, a);
  return [...map.values()];
}

export function findAgent(agents: AgentConfig[], name: string): AgentConfig | undefined {
  const n = name.trim().toLowerCase();
  return agents.find((a) => a.name.toLowerCase() === n);
}

/** 给模型看的角色清单，拼进工具描述里。 */
export function formatAgentList(agents: AgentConfig[]): string {
  if (agents.length === 0) return "（没有找到任何角色文件）";
  return agents
    .map((a) => `- ${a.name} (${a.source}): ${a.description}${a.tools ? ` [工具: ${a.tools.join(",")}]` : " [工具: 全集]"}`)
    .join("\n");
}

/** 本扩展自身的安装目录（extensions/acp-delegate/）。 */
export function extensionDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

/**
 * 包根目录（含 package.json）。本包把两个扩展放在 <root>/acp-delegate 与 <root>/subagent-models，
 * 所以包根就是 extensionDir() 的上一级；裸目录安装（没有 package.json）时也这么返回，
 * 调用方（runner.packageExtensionEntries）读不到清单会自己兑底。
 */
export function packageDir(): string {
  return dirname(extensionDir());
}

/**
 * 把随扩展发布的内置角色安装到用户级目录。
 * 已存在的文件不动——那是用户的定制，宁可让新版本的默认提示词"失效"，也不能覆盖用户改动。
 * 返回本次实际复制的文件名，便于启动时打一条日志。
 */
export function installBuiltinAgents(): string[] {
  const src = join(extensionDir(), "agents");
  const dst = join(getAgentDir(), "agents");
  const installed: string[] = [];
  if (!isDir(src)) return installed;
  try {
    mkdirSync(dst, { recursive: true });
  } catch {
    return installed;
  }
  for (const name of readdirSync(src).sort()) {
    if (!name.endsWith(".md")) continue;
    const target = join(dst, name);
    if (existsSync(target)) continue;
    try {
      copyFileSync(join(src, name), target);
      installed.push(name);
    } catch (e) {
      console.error(`[acp-delegate] 复制内置角色 ${name} 失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return installed;
}

/**
 * 把包内共享片段（agents/_shared/*.md）同步到用户级目录（默认 ~/.pi/agent/agents/_shared/）。
 *
 * 策略与角色文件（installBuiltinAgents）不同：片段是扩展的内部实现细节，用户没有理由改它，
 * 所以**始终以包内为准**——但只在内容不同（Buffer 逐字节比较）时才写，避免每次启动都动文件
 * （启动日志里只出现真正写了的文件，而不是每天都刷一条“已同步”）。
 * dstDir 供自检传入临时目录，不碰真实的 ~/.pi。
 */
export function installSharedFragments(dstDir: string = join(getAgentDir(), "agents", "_shared")): string[] {
  const src = join(extensionDir(), "agents", "_shared");
  const written: string[] = [];
  if (!isDir(src)) return written;
  try {
    mkdirSync(dstDir, { recursive: true });
  } catch {
    return written;
  }
  for (const name of readdirSync(src).sort()) {
    if (!name.endsWith(".md")) continue;
    const target = join(dstDir, name);
    try {
      const pkg = readFileSync(join(src, name));
      // 内容相同就跳过：返回值只含真正写了的文件，启动日志才有意义
      if (existsSync(target) && pkg.equals(readFileSync(target))) continue;
      writeFileSync(target, pkg);
      written.push(name);
    } catch (e) {
      console.error(`[acp-delegate] 同步共享片段 ${name} 失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return written;
}
