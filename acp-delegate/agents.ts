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
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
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
  /** 系统提示词正文。 */
  systemPrompt: string;
  source: "user" | "project";
  filePath: string;
}

/** frontmatter 的 tools 两种合法写法：`tools: read, bash` 或 `tools: [read, bash]`。 */
function parseToolList(value: unknown): string[] | undefined {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const tools = raw
    .filter((t): t is string => typeof t === "string")
    .map((t) => t.trim())
    .filter(Boolean);
  return tools.length > 0 ? tools : undefined;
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
    const agent: AgentConfig = {
      name: frontmatter.name.trim(),
      description: frontmatter.description.trim(),
      systemPrompt: body.trim(),
      source,
      filePath,
    };
    const tools = parseToolList(frontmatter.tools);
    if (tools) agent.tools = tools;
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
