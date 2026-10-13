import type { JsonValue } from "./events.js";

/**
 * 会话里的 SuDuo 工具（ADR-0008）：本机服务通过 Codex 的 dynamicTools 挂到会话线程上，
 * 模型调用时由本机服务执行。这里是前后端共用的名字、展示文案与确认卡载荷。
 */

export const SUDUO_TOOL_NAMES = [
  "suduo_requirement_get",
  "suduo_requirement_comments",
  "suduo_requirement_attachments",
  "suduo_attachment_view",
  "suduo_artifact_versions",
  "suduo_artifact_fetch",
  "suduo_notes_read",
  "suduo_notes_save",
  "suduo_comment_submit",
  "suduo_artifact_publish",
] as const;

export type SuDuoToolName = (typeof SUDUO_TOOL_NAMES)[number];

export function isSuDuoToolName(value: unknown): value is SuDuoToolName {
  return typeof value === "string" && (SUDUO_TOOL_NAMES as readonly string[]).includes(value);
}

/**
 * 已撤下的工具：确认版停用（需求附件评论文件与优先级）。名字仍留在 SUDUO_TOOL_NAMES 里——
 * 旧会话的时间线要显示它们的标题；新会话不再挂它们。Codex 续接旧线程时不会重新领取工具清单，
 * 模型仍可能调用，本机服务对它们统一回复「已停用」。
 */
export const RETIRED_SUDUO_TOOL_NAMES = [
  "suduo_artifact_versions",
  "suduo_artifact_fetch",
  "suduo_artifact_publish",
] as const satisfies readonly SuDuoToolName[];

export type RetiredSuDuoToolName = (typeof RETIRED_SUDUO_TOOL_NAMES)[number];

/** 新会话实际挂的 SuDuo 工具。 */
export type ActiveSuDuoToolName = Exclude<SuDuoToolName, RetiredSuDuoToolName>;

/**
 * SuDuo 自带工具里的对外写工具（能力层一期 C1-2，D-T11「固定清单」）：调用前要确认，其余按只读。
 * 运行时没接调用前确认的闸门时也据此判断。
 */
export const SUDUO_WRITE_TOOL_NAMES = ["suduo_comment_submit"] as const satisfies readonly ActiveSuDuoToolName[];

export function isRetiredSuDuoToolName(value: string): value is RetiredSuDuoToolName {
  return (RETIRED_SUDUO_TOOL_NAMES as readonly string[]).includes(value);
}

/**
 * 品牌更名（ADR-0010）前的旧前缀。更名前建的 Codex 线程把工具清单存在线程里，续接后模型仍按旧名调用；
 * 旧会话的事件记录里也是旧名。执行与时间线都先过 currentSuDuoToolName 按新名认——唯一保留的旧品牌兼容。
 */
const LEGACY_TOOL_PREFIX = "zjwork_"; // eslint-disable-line no-restricted-syntax -- ADR-0010 唯一保留的旧名兼容

/** 旧前缀的工具名换成新名；其它原样返回。 */
export function currentSuDuoToolName(tool: string): string {
  return tool.startsWith(LEGACY_TOOL_PREFIX) ? `suduo_${tool.slice(LEGACY_TOOL_PREFIX.length)}` : tool;
}

/** 审批表里工具确认卡的原生方法名（`ApprovalDto.request.nativeMethod`）。 */
export const SUDUO_TOOL_NATIVE_METHOD = "item/tool/call";

/**
 * 经 SuDuo 本机 MCP 工具服务（ADR-0015）发起的确认卡的连接 id：它不属于任何运行时连接，
 * Agent 断开或超时都不作废（等不到确认时转为待发出草稿，由用户决定发出或丢弃）。
 */
export const SUDUO_MCP_CONNECTION_ID = "suduo-mcp";

/** SuDuo 工具服务在各家 Agent 的 MCP 配置里的服务名（Agent 记录的工具调用是 服务 suduo + 工具名）。 */
export const SUDUO_MCP_SERVER_NAME = "suduo";

/** 给 Agent 配的 SuDuo MCP 工具超时（秒）；写工具在它到达前 30 秒转草稿（S0：Codex 超时既不断开也不取消）。 */
export const SUDUO_MCP_TOOL_TIMEOUT_SEC = 600;

/**
 * 对外写工具的确认卡内容（`ApprovalDto.request.suDuoTool`）。
 * 界面逐字展示，用户确认后本机服务才执行（ADR-0004「不可逆对外副作用」红线）。
 */
export interface SuDuoToolConfirmationDto {
  /** `artifact_publish` 只出现在确认版停用前的旧记录里，时间线据此显示历史；不会再新建。 */
  tool: "comment_submit" | "artifact_publish";
  requirement: {
    id: string;
    projectId: string;
    number: number | null;
    title: string | null;
  };
  comment?: { body: string };
  publish?: {
    files: Array<{
      name: string;
      sizeBytes: number | null;
      /** path = 项目里的文件，确认后先上传为附件；attachment = 需求已有附件。 */
      source: "path" | "attachment";
      /** source=path 时为项目内相对路径；source=attachment 时为附件 ID。 */
      ref: string;
    }>;
    note: string | null;
  };
  /**
   * 本会话里已发过（或还有一张待确认的）相同内容时的提示（只告知，不拒绝；ADR-0004）。
   * pending=true 表示那张卡还没决定。
   */
  duplicateOf: { at: number; pending?: boolean } | null;
}

/**
 * 工具调用前确认（能力层一期 C1-2，ADR-0020）：SuDuo 工具服务里的写工具（SuDuo 自带的写工具与「我的 MCP」的写工具）
 * 在调用之前弹的确认卡。三条通道（Codex 的征求同意、Claude 的权限回调、ACP 的权限请求）与工具服务的兜底共用这一种卡，
 * 放在审批载荷顶层的 `toolCall`。决定只有三种：同意（只放行这一次）、完全同意（本会话之后的全部写操作不再询问，
 * SuDuo 自己记住，ADR-0020 第 3 条）、拒绝。
 */
export interface ToolCallConfirmationDto {
  /** 交给 Agent 的工具名（SuDuo 工具服务里的名字，不带 suduo 前缀；我的 MCP 为 `<短名>__<工具名>`）。认不出时为空串。 */
  tool: string;
  /** 我的 MCP：上游服务里的原名；SuDuo 自带工具为 null。 */
  upstreamTool: string | null;
  source: ToolCallSourceDto;
  /** 一期只有写操作要确认。 */
  risk: "write";
  /** 调用参数（原样；太大时为截断后的 JSON 文本）。 */
  arguments: JsonValue;
  /** 哪家 Agent 想调用（显示「Claude Code 想调用 …」）。 */
  agentId: string | null;
  agentName: string | null;
  /** agent = Agent 调用前来问（征求同意 / 权限回调 / 权限请求）；fallback = Agent 不会来问，工具服务挂起这次调用来问。 */
  channel: "agent" | "fallback";
  /** fallback：到这个时刻还没决定就按「未同意」返回（R10）。 */
  expiresAt: number | null;
  /**
   * 发评论（SuDuo 自带的对外写工具）的卡另带要发到哪条需求、本会话是否发过相同内容（只告知，不拒绝；ADR-0004）。
   * 本机服务在入账前补上；其他工具没有。
   */
  comment?: {
    requirement: { number: number | null; title: string | null } | null;
    duplicateOf: { at: number; pending?: boolean } | null;
  };
}

/** 工具来源：SuDuo 自带，或成员在 SuDuo 里添加的「我的 MCP」（显示「我的 MCP <名>」）。 */
export type ToolCallSourceDto = { kind: "suduo" } | { kind: "capability"; capabilityId: string; name: string };

/** 工具服务兜底挂起的确认卡在审批表里的原生方法名（Agent 来问的卡用各家自己的方法名）。 */
export const SUDUO_TOOL_CONFIRM_METHOD = "suduo/tool-confirm";

/**
 * 兜底确认卡的连接 id：不属于任何运行时连接；与发评论的草稿卡（`SUDUO_MCP_CONNECTION_ID`）不同，本机服务重启时作废
 * （调用已经不在了，没有草稿语义，R10）。
 */
export const SUDUO_TOOL_CONFIRM_CONNECTION_ID = "suduo-tool-confirm";

/** 工具调用前确认卡的三个选项（ADR-0020 第 3 条）。 */
export const TOOL_CALL_CONFIRM_OPTIONS = [
  { id: "accept", decision: "accept" },
  { id: "acceptForSession", decision: "acceptForSession" },
  { id: "decline", decision: "decline" },
] as const;

/** 调用参数存进确认卡的上限（JSON 字符数）；超过就存截断后的 JSON 文本。 */
const TOOL_CALL_ARGUMENTS_LIMIT = 16_000;

/** 确认卡里放的参数：原样，太大时截成 JSON 文本。 */
export function toolCallArguments(args: unknown): JsonValue {
  let text: string;
  try {
    text = JSON.stringify(args ?? null);
  } catch {
    return null;
  }
  if (text.length <= TOOL_CALL_ARGUMENTS_LIMIT) return (args ?? null) as JsonValue;
  return text.slice(0, TOOL_CALL_ARGUMENTS_LIMIT) + "…";
}

/** 从审批载荷里认出工具调用前确认卡；形状对不上返回 null。 */
export function toolCallConfirmationOf(payload: unknown): ToolCallConfirmationDto | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const raw = (payload as Record<string, unknown>)["toolCall"];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const card = raw as Record<string, unknown>;
  if (typeof card["tool"] !== "string" || card["risk"] !== "write") return null;
  return {
    tool: card["tool"],
    upstreamTool: typeof card["upstreamTool"] === "string" ? card["upstreamTool"] : null,
    source: toolCallSourceOf(card["source"]) ?? { kind: "suduo" },
    risk: "write",
    arguments: (card["arguments"] ?? null) as JsonValue,
    agentId: typeof card["agentId"] === "string" ? card["agentId"] : null,
    agentName: typeof card["agentName"] === "string" ? card["agentName"] : null,
    channel: card["channel"] === "fallback" ? "fallback" : "agent",
    expiresAt: typeof card["expiresAt"] === "number" ? card["expiresAt"] : null,
    ...commentOf(card["comment"]),
  };
}

function commentOf(value: unknown): Pick<ToolCallConfirmationDto, "comment"> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const comment = value as Record<string, unknown>;
  const requirement = comment["requirement"] as Record<string, unknown> | null | undefined;
  const duplicate = comment["duplicateOf"] as Record<string, unknown> | null | undefined;
  return {
    comment: {
      requirement:
        requirement !== null && typeof requirement === "object"
          ? { number: typeof requirement["number"] === "number" ? requirement["number"] : null, title: typeof requirement["title"] === "string" ? requirement["title"] : null }
          : null,
      duplicateOf:
        duplicate !== null && typeof duplicate === "object" && typeof duplicate["at"] === "number"
          ? { at: duplicate["at"], ...(duplicate["pending"] === true ? { pending: true } : {}) }
          : null,
    },
  };
}

/** 认出工具来源（账本里的 `source`）；不是「我的 MCP」的写法返回 null（= SuDuo 自带）。 */
export function toolCallSourceOf(value: unknown): ToolCallSourceDto | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  if (source["kind"] === "capability" && typeof source["capabilityId"] === "string" && typeof source["name"] === "string") {
    return { kind: "capability", capabilityId: source["capabilityId"], name: source["name"] };
  }
  return source["kind"] === "suduo" ? { kind: "suduo" } : null;
}

/**
 * 账本里 SuDuo 工具调用（`dynamicToolCall`）的附加字段（C1-2，需求 4.4）：本机服务在入账前补上，时间线据此显示来源
 * 与「已按完全同意放行」。`source` 缺省 = SuDuo 自带。
 */
export interface SuDuoToolItemExtras {
  source?: ToolCallSourceDto;
  /** full = 这次写调用是按本会话的「完全同意」放行的（没再问）。 */
  consent?: "full";
}

/** `GET /api/v1/sessions/:id/context`：会话关联的 SuDuo 上下文。 */
export interface SessionContextDto {
  sessionId: string;
  /** requirement = 从需求创建；project = 项目会话（建时记下了所属项目）；none = 不属于任何项目。 */
  kind: "requirement" | "project" | "none";
  /** tools = 新版（挂 suduo_* 工具）；legacy = 旧版（快照与现状文件，已不再刷新）；none 时为 null。 */
  contextMode: "tools" | "legacy" | null;
  remoteProjectId: string | null;
  requirement: {
    remoteRequirementId: string;
    number: number | null;
    title: string | null;
    /** 开工时的需求版本。 */
    startVersion: number;
    /** 开工时刻（毫秒）。 */
    startedAt: number;
  } | null;
}
