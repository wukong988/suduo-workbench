import { createHash } from "node:crypto";
import {
  CAPABILITY_TOOL_NAME_MAX,
  type AgentChannel,
  type CapabilityKind,
  type CapabilitySupportLevel,
  type CapabilityToolParamDto,
  type CapabilityToolRisk,
} from "@suduo/client-contracts";

/**
 * 能力层的纯规则（C1-1，供 C1-2 的工具注册表、确认与挂载复用）：只读 / 写判定（D-T11）、
 * 工具名命名空间（D-T10）、短名生成、支持矩阵、inputSchema 摘要。
 */

/** 工具名里短名与上游工具名之间的分隔（短名里不会出现连续的下划线）。 */
export const CAPABILITY_TOOL_SEPARATOR = "__";

/**
 * 只读 / 写（D-T11，R4）：上游工具自报 `annotations.readOnlyHint === true` 才算只读，其余（没标、标 false、
 * 标了别的值）一律按写处理。
 */
export function toolRisk(tool: unknown): CapabilityToolRisk {
  if (tool === null || typeof tool !== "object") return "write";
  const annotations = (tool as { annotations?: unknown }).annotations;
  if (annotations === null || typeof annotations !== "object") return "write";
  return (annotations as { readOnlyHint?: unknown }).readOnlyHint === true ? "read" : "write";
}

/** 短名的最大长度（不含冲突序号），给上游工具名留出位置。 */
const SHORT_NAME_MAX = 32;

/** 不让成员的能力占用的短名（SuDuo 自带工具的前缀）。 */
const RESERVED_SHORT_NAMES = new Set(["suduo"]);

/** 由名称生成短名的基础部分：小写、只留 `[a-z0-9_]`、连续下划线并成一个；生成不出来时用 fallback。 */
export function shortNameBase(name: string, fallback: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+/, "")
    .slice(0, SHORT_NAME_MAX)
    .replace(/_+$/, "");
  return base === "" ? fallback : base;
}

/** 添加时定短名：冲突时加序号（`db_2`、`db_3`……）。taken 由调用方查库。 */
export function uniqueShortName(name: string, fallback: string, taken: (candidate: string) => boolean): string {
  const base = shortNameBase(name, fallback);
  const free = (candidate: string) => !RESERVED_SHORT_NAMES.has(candidate) && !taken(candidate);
  if (free(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}_${String(suffix)}`;
    if (free(candidate)) return candidate;
  }
}

/** 上游工具名里交给 Agent 不安全的字符换成下划线（Agent 的工具名一般只认 `[A-Za-z0-9_-]`）。 */
function safeToolName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_-]/g, "_");
  return cleaned === "" ? "_" : cleaned;
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 6);
}

/**
 * 交给 Agent 的工具名（D-T10）：`<短名>__<工具名>`；超过 64 字符时截断并加 `_` + 6 位哈希（哈希按原始名字算，
 * 截断后撞上的两个名字仍然不同）。
 */
export function namespacedToolName(shortName: string, toolName: string): string {
  const full = shortName + CAPABILITY_TOOL_SEPARATOR + safeToolName(toolName);
  if (full.length <= CAPABILITY_TOOL_NAME_MAX) return full;
  return hashedToolName(shortName, toolName);
}

function hashedToolName(shortName: string, toolName: string): string {
  const full = shortName + CAPABILITY_TOOL_SEPARATOR + safeToolName(toolName);
  const hash = shortHash(shortName + CAPABILITY_TOOL_SEPARATOR + toolName);
  return `${full.slice(0, CAPABILITY_TOOL_NAME_MAX - hash.length - 1)}_${hash}`;
}

/**
 * 一个上游服务的全部工具名 → 交给 Agent 的名字。替换字符或截断后撞名的，后来的那个改用带哈希的写法，
 * 保证同一服务里一一对应（反查用这张表，不靠解析名字）。
 */
export function exposedToolNames(shortName: string, toolNames: readonly string[]): Map<string, string> {
  const result = new Map<string, string>();
  const used = new Set<string>();
  for (const name of toolNames) {
    if (result.has(name)) continue;
    let exposed = namespacedToolName(shortName, name);
    if (used.has(exposed)) exposed = hashedToolName(shortName, name);
    used.add(exposed);
    result.set(name, exposed);
  }
  return result;
}

/**
 * 支持矩阵（需求 D3 / D5）：MCP 经 SuDuo 本机工具服务转发，所有已接 Agent 都是原生；Skill 在 Codex（登记目录）
 * 与 Claude（本地插件目录）原生，ACP 各家降级（列出 + 用到时读全文）。
 */
export function capabilitySupport(kind: CapabilityKind, channel: AgentChannel): CapabilitySupportLevel {
  if (kind === "mcp") return "native";
  return channel === "acp" ? "degraded" : "native";
}

/** inputSchema 的摘要：顶层属性名、类型、是否必填（界面列参数用，不展开嵌套）。 */
export function toolParams(inputSchema: unknown): CapabilityToolParamDto[] {
  if (inputSchema === null || typeof inputSchema !== "object" || Array.isArray(inputSchema)) return [];
  const schema = inputSchema as { properties?: unknown; required?: unknown };
  const properties = schema.properties;
  if (properties === null || typeof properties !== "object" || Array.isArray(properties)) return [];
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === "string") : []);
  return Object.entries(properties as Record<string, unknown>).map(([name, property]) => ({
    name,
    type: schemaType(property),
    required: required.has(name),
  }));
}

function schemaType(property: unknown): string | null {
  if (property === null || typeof property !== "object") return null;
  const type = (property as { type?: unknown }).type;
  if (typeof type === "string") return type;
  if (Array.isArray(type)) {
    const names = type.filter((item): item is string => typeof item === "string");
    return names.length > 0 ? names.join("|") : null;
  }
  return null;
}
