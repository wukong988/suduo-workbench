import type { OpsAccountKind, OpsEnvironment, RequirementPriority, RequirementStatus } from "@suduo/cloud-contracts";
import type { JsonValue } from "./events.js";

/**
 * 会话里的 SuDuo 工具（ADR-0008）：本机服务通过 Codex 的 dynamicTools 挂到会话线程上，
 * 模型调用时由本机服务执行。这里是前后端共用的名字、展示文案与确认卡载荷。
 */

export const SUDUO_TOOL_NAMES = [
  "suduo_requirement_get",
  "suduo_requirement_list",
  "suduo_requirement_comments",
  "suduo_requirement_attachments",
  "suduo_attachment_view",
  "suduo_artifact_versions",
  "suduo_artifact_fetch",
  "suduo_notes_read",
  "suduo_notes_save",
  "suduo_comment_submit",
  "suduo_artifact_publish",
  "suduo_requirement_create",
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
 * 会话里的 Lark 工具（需求看板接入 Lark X4；需求 4.6、R17；技术设计 K3、K13、七）：SuDuo 自带，只作用于项目接入的那张表。
 * 有 Lark 看板的项目里所有会话都挂（建会话时定下），与登录状态无关；调用时没设置 / 没登录就说明，不弹确认卡（K22）。
 * 名字不在 SuDuoToolName 里（与房间工具一样）。
 */
export const SUDUO_LARK_READ_TOOL_NAMES = ["suduo_lark_record_get", "suduo_lark_record_search", "suduo_lark_fields", "suduo_lark_doc_read", "suduo_lark_comment_list"] as const;

/**
 * Lark 的写工具：改字段、新建行、删除行（调用前确认，ADR-0020；R10）、发评论 / 回复评论（Lark 行评论需求 R3）。
 * 并行试做、评审的会话不挂（R17）。
 */
export const SUDUO_LARK_WRITE_TOOL_NAMES = ["suduo_lark_record_update", "suduo_lark_record_create", "suduo_lark_record_delete", "suduo_lark_comment_create"] as const;

/** 发评论 / 回复评论（Lark 行评论需求 4.1）：写工具里唯一不改行的，确认卡另有样式（larkComment）。 */
export const SUDUO_LARK_COMMENT_CREATE_TOOL_NAME = "suduo_lark_comment_create";

export function isSuDuoLarkCommentCreateToolName(value: string): value is typeof SUDUO_LARK_COMMENT_CREATE_TOOL_NAME {
  return value === SUDUO_LARK_COMMENT_CREATE_TOOL_NAME;
}

/** 改行的 Lark 写工具（改字段、新建行、删除行）：确认卡是「字段 / 当前 / 写入后」（larkChange）。 */
export function isSuDuoLarkRecordWriteToolName(value: string): boolean {
  return isSuDuoLarkWriteToolName(value) && !isSuDuoLarkCommentCreateToolName(value);
}

export const SUDUO_LARK_TOOL_NAMES = [...SUDUO_LARK_READ_TOOL_NAMES, ...SUDUO_LARK_WRITE_TOOL_NAMES] as const;

export type SuDuoLarkToolName = (typeof SUDUO_LARK_TOOL_NAMES)[number];
export type SuDuoLarkWriteToolName = (typeof SUDUO_LARK_WRITE_TOOL_NAMES)[number];

export function isSuDuoLarkToolName(value: string): value is SuDuoLarkToolName {
  return (SUDUO_LARK_TOOL_NAMES as readonly string[]).includes(value);
}

export function isSuDuoLarkWriteToolName(value: string): value is SuDuoLarkWriteToolName {
  return (SUDUO_LARK_WRITE_TOOL_NAMES as readonly string[]).includes(value);
}

/**
 * SuDuo 自带工具里的对外写工具（能力层一期 C1-2，D-T11「固定清单」）：调用前要确认，其余按只读。
 * 运行时没接调用前确认的闸门时也据此判断。X4 起含 Lark 的三个写工具；建需求（会话里查需求与建需求 R1）也是写。
 */
export const SUDUO_WRITE_TOOL_NAMES = ["suduo_comment_submit", "suduo_requirement_create", ...SUDUO_LARK_WRITE_TOOL_NAMES] as const;

/**
 * 每次都要确认、不受「完全同意」覆盖的写工具（技术设计 K11，用户 2026-10-17 确认）：删除 Lark 的行能否恢复未确认，
 * 按不可逆对外副作用处理（ADR-0004 红线）。确认卡只给「同意 / 拒绝」。
 */
export const SUDUO_ALWAYS_ASK_TOOL_NAMES = ["suduo_lark_record_delete"] as const;

export function isAlwaysAskToolName(value: string): boolean {
  return (SUDUO_ALWAYS_ASK_TOOL_NAMES as readonly string[]).includes(value);
}

/**
 * 会话里的运维工具（团队运维账号 4.4，技术设计 K16；ADR-0025）：本会话项目里有分配给我的账号时，需求会话、项目会话、
 * 从 Lark 行开的会话、委派子会话挂上；评审会话（只读档）只挂列账号与查询；讨论里的任务不挂。账号只是参数（账号 id），
 * Agent 看不到密码。名字不在 SuDuoToolName 里（与 Lark 工具一样）。
 */
export const SUDUO_OPS_TOOL_NAMES = ["suduo_ops_accounts", "suduo_mysql_query", "suduo_mysql_execute", "suduo_ssh_exec"] as const;
export type SuDuoOpsToolName = (typeof SUDUO_OPS_TOOL_NAMES)[number];

/**
 * 执行类运维工具（列账号以外的三个）：下发给 Agent 时标「非只读」，让 Agent 调用前来问；SuDuo 按参数里的账号逐次决定
 * 放行、出卡还是直接拒（技术设计 K17）。
 */
export const SUDUO_OPS_EXEC_TOOL_NAMES = ["suduo_mysql_query", "suduo_mysql_execute", "suduo_ssh_exec"] as const;
export type SuDuoOpsExecToolName = (typeof SUDUO_OPS_EXEC_TOOL_NAMES)[number];

/** 写类运维工具（MySQL 执行、SSH 命令）：只读档不执行，评审会话、并行试做不挂。 */
export const SUDUO_OPS_WRITE_TOOL_NAMES = ["suduo_mysql_execute", "suduo_ssh_exec"] as const;

export function isSuDuoOpsToolName(value: string): value is SuDuoOpsToolName {
  return (SUDUO_OPS_TOOL_NAMES as readonly string[]).includes(value);
}

export function isSuDuoOpsExecToolName(value: string): value is SuDuoOpsExecToolName {
  return (SUDUO_OPS_EXEC_TOOL_NAMES as readonly string[]).includes(value);
}

export function isSuDuoOpsWriteToolName(value: string): boolean {
  return (SUDUO_OPS_WRITE_TOOL_NAMES as readonly string[]).includes(value);
}

/**
 * 运维确认卡的种类（团队运维账号 D4，技术设计 K17）：prod_first_use = 本会话第一次用这个生产账号查询（同意 / 拒绝，
 * 之后本会话读不再问）；write = 非生产的写（同意 / 完全同意 / 拒绝）；prod_write = 生产的写（每次都问，同意 / 拒绝）。
 */
export const OPS_CARD_KINDS = ["prod_first_use", "write", "prod_write"] as const;
export type OpsCardKind = (typeof OPS_CARD_KINDS)[number];

/**
 * 运维确认卡上语句或命令最多显示这么多字；再长的只显示开头与结尾各一半、中间写明省略了多少字，并标 statementClipped
 * （执行照完整内容；界面要醒目写明「语句太长，卡上只显示了开头与结尾」，由人决定，ADR-0004 告知代替拒绝）。
 * 头尾都给是因为危险的部分常藏在末尾（例如一长串空格之后的 `; rm -rf …`）。
 */
export const OPS_CARD_STATEMENT_MAX = 16_000;

/**
 * 运维工具的确认卡内容（`ToolCallConfirmationDto.ops`；团队运维账号 4.4「确认卡写：账号名称、类型、环境、主机、库或用户、
 * 完整语句或命令、这个账号的备注」）。本机服务在出卡前按云端的账号元数据补上；没有任何凭据。
 */
export interface OpsToolCallPreviewDto {
  cardKind: OpsCardKind;
  /** 交给 Agent 的工具名（不带 suduo 前缀）。 */
  tool: "mysql_query" | "mysql_execute" | "ssh_exec";
  account: {
    id: string;
    kind: OpsAccountKind;
    name: string;
    /** 管理员写的备注（原样）。 */
    note: string;
    environment: OpsEnvironment;
    /** 只对 MySQL 有意义。 */
    readOnly: boolean;
    host: string;
    port: number;
    username: string;
    /** MySQL 的默认库；SSH 与没设默认库为 null。 */
    database: string | null;
  };
  /**
   * 要执行的完整语句或命令。太长时（statementClipped 为 true）是开头 + `\n…[省略字数]…\n` + 结尾，只为较早的界面兼容保留；
   * 新界面一律用下面三个字段渲染，**不解析这里的省略标记**（语句里本来就可能有长得一样的文字）。
   */
  statement: string;
  statementClipped?: true;
  /** statementClipped 时：卡上显示的开头（按码点切，不拆字）。 */
  statementHead?: string;
  /** statementClipped 时：卡上显示的结尾（危险的部分常藏在末尾）。 */
  statementTail?: string;
  /** statementClipped 时：中间省略了多少个字（码点）。 */
  statementOmittedChars?: number;
  /** 卡上是否提供「完全同意」：只有非生产的写（生产写每次都问、首次使用生产账号只确认这一次，K17）。 */
  fullConsentOffered: boolean;
}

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
  /**
   * Lark 写工具的卡另带「字段 / 当前 / 写入后」与以谁的身份写（技术设计 K10；需求 11.3「会话确认卡」）：本机服务在出卡前
   * 以本人身份读当前值（5 秒为限，读不到就写明），不按版本拒绝（ADR-0004）。其他工具没有。
   */
  larkChange?: LarkChangePreviewDto;
  /**
   * 建需求的卡另带「要建的需求」与项目里标题相同的需求（会话里查需求与建需求 4.3、R7）：本机服务在出卡前补上，
   * 同名只告知、不拒绝（ADR-0004）。其他工具没有。
   */
  requirementCreate?: RequirementCreatePreviewDto;
  /**
   * Lark 发评论 / 回复评论的卡另带哪一行、回复哪条评论、正文与以谁的身份（Lark 行评论需求 4.2）：本机服务在出卡前补上，
   * 读不到被回复的评论时写明，照样可以决定。其他工具没有。
   */
  larkComment?: LarkCommentPreviewDto;
  /**
   * 运维工具（MySQL 查询 / 执行、SSH 命令）的卡另带账号、环境、语句或命令与卡片种类（团队运维账号 4.4，技术设计 4.7）：
   * 本机服务在出卡前补上。其他工具没有。
   */
  ops?: OpsToolCallPreviewDto;
}

/** Lark 发评论的确认卡上正文最多显示这么多字；再长的截断并标 textClipped（发的时候照完整内容）。 */
export const LARK_COMMENT_PREVIEW_TEXT_MAX = 2_000;

/** Lark 发评论 / 回复评论的预览（确认卡用）。 */
export interface LarkCommentPreviewDto {
  /** 哪一行：title 是这一行现在的标题（读不到为空串）；code 是锚点短代号（LK-12），还没有为 null。 */
  record: { recordId: string; title: string; code: string | null };
  /**
   * 回复哪条评论（null = 发一条新评论）：作者（取不到名字为 null）、时间、开头一段；读不到这条评论时 unreadable。
   * location：这条评论不在这一行上（other，otherRecordId 是它所在的行）或认不出在哪一行（unknown）——只告知，照样可以回复（ADR-0004）。
   */
  replyTo: {
    commentId: string;
    author: string | null;
    createdAt: string | null;
    excerpt: string;
    unreadable?: true;
    location?: "other" | "unknown";
    otherRecordId?: string;
  } | null;
  text: string;
  textClipped?: true;
  /** 登录时没授予「添加评论」：同意后多半会失败，卡上提醒（只告知）。 */
  scopeMissing?: true;
  /** 以谁的 Lark 身份发（R5）；没登录为 null。 */
  identity: { name: string } | null;
}

/** 建需求的确认卡上描述最多显示这么多字；再长的截断并标 summaryClipped（建的时候照完整内容）。 */
export const REQUIREMENT_CREATE_PREVIEW_SUMMARY_MAX = 2_000;

/** 建需求的预览（确认卡用）。 */
export interface RequirementCreatePreviewDto {
  /** 建在哪个项目（本机记的项目名）；取不到为 null。 */
  project: { name: string } | null;
  title: string;
  /** 描述（Markdown，可空）；太长时只有前面一部分，summaryClipped 为 true。 */
  summary: string;
  summaryClipped?: true;
  status: RequirementStatus;
  priority: RequirementPriority | null;
  assignee: { name: string } | null;
  /** 以谁的身份建（当前登录的成员）；取不到为 null。 */
  creator: { name: string } | null;
  /** 项目里标题相同的需求（去首尾空格、不分大小写）；只告知，不拒绝（R7）。 */
  sameTitle: Array<{ number: number; title: string }>;
  /** 同名需求没查成或没查全（搜到的太多，只翻了前几页）：卡上写明，照样可以决定。 */
  sameTitleUnchecked?: true;
}

/** Lark 写入的预览（确认卡与改动提案共用，技术设计 K10 / 4.3）。 */
/** Lark 确认卡上当前值、写入后的值最多显示这么多字；再长的截断并标 clipped，卡上写明「只显示前 N 字」（写入照完整内容）。 */
export const LARK_CHANGE_PREVIEW_TEXT_MAX = 2_000;

export interface LarkChangePreviewDto {
  operation: "update" | "create" | "delete";
  /** 写哪一行：新建时 recordId 为 null；title 是这一行现在的标题（读不到为空串）；code 是锚点短代号（LK-12），还没有锚点为 null。 */
  record: { recordId: string | null; title: string; code: string | null };
  /**
   * 改哪些字段：current 是现在的值（新建、读不到为 null），next 是写入后的值；文字追加时 appended 是追加的那段；
   * clipped：当前值或写入后的值太长，只显示了前面一部分（界面写明）。删除时为空。
   */
  fields: Array<{ name: string; current: string | null; next: string; appended?: string; clipped?: true }>;
  /** 以谁的 Lark 身份写（R26）；没登录为 null。 */
  identity: { name: string } | null;
  /** 读不到当前值的原因（timeout = 5 秒内没读到；unreadable = 读取失败）：卡上写明，照样可以决定。 */
  previewError?: "timeout" | "unreadable";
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

/** 每次都要确认的工具（删除 Lark 的行，K11）的卡：没有「完全同意」。 */
export const TOOL_CALL_ALWAYS_ASK_OPTIONS = [
  { id: "accept", decision: "accept" },
  { id: "decline", decision: "decline" },
] as const;

/** 这个工具（交给 Agent 的名字，不带 suduo 前缀）的确认卡用哪组选项。 */
export function toolCallConfirmOptions(mcpTool: string): typeof TOOL_CALL_CONFIRM_OPTIONS | typeof TOOL_CALL_ALWAYS_ASK_OPTIONS {
  // 运维的执行工具：选项按账号与语句定（出卡前的补充给出，只有非生产写有「完全同意」）；补充取不到时按保守的「同意 / 拒绝」。
  return isAlwaysAskToolName("suduo_" + mcpTool) || isSuDuoOpsExecToolName("suduo_" + mcpTool) ? TOOL_CALL_ALWAYS_ASK_OPTIONS : TOOL_CALL_CONFIRM_OPTIONS;
}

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
    ...larkChangeOf(card["larkChange"]),
    ...requirementCreateOf(card["requirementCreate"]),
    ...larkCommentOf(card["larkComment"]),
    ...opsPreviewOf(card["ops"]),
  };
}

function opsPreviewOf(value: unknown): Pick<ToolCallConfirmationDto, "ops"> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const preview = value as Record<string, unknown>;
  const account = preview["account"] as Record<string, unknown> | null | undefined;
  const cardKind = preview["cardKind"];
  const tool = preview["tool"];
  if (!(OPS_CARD_KINDS as readonly unknown[]).includes(cardKind) || (tool !== "mysql_query" && tool !== "mysql_execute" && tool !== "ssh_exec")) return {};
  if (account === null || typeof account !== "object" || typeof account["id"] !== "string" || typeof preview["statement"] !== "string") return {};
  const kind = account["kind"] === "ssh" ? "ssh" : "mysql";
  const environment = account["environment"] === "prod" || account["environment"] === "test" ? account["environment"] : "dev";
  return {
    ops: {
      cardKind: cardKind as OpsCardKind,
      tool,
      account: {
        id: account["id"],
        kind,
        name: typeof account["name"] === "string" ? account["name"] : "",
        note: typeof account["note"] === "string" ? account["note"] : "",
        environment,
        readOnly: account["readOnly"] === true,
        host: typeof account["host"] === "string" ? account["host"] : "",
        port: typeof account["port"] === "number" ? account["port"] : 0,
        username: typeof account["username"] === "string" ? account["username"] : "",
        database: typeof account["database"] === "string" ? account["database"] : null,
      },
      statement: preview["statement"],
      ...(preview["statementClipped"] === true ? { statementClipped: true as const } : {}),
      ...(preview["statementClipped"] === true && typeof preview["statementHead"] === "string" && typeof preview["statementTail"] === "string"
        ? {
            statementHead: preview["statementHead"],
            statementTail: preview["statementTail"],
            ...(typeof preview["statementOmittedChars"] === "number" ? { statementOmittedChars: preview["statementOmittedChars"] } : {}),
          }
        : {}),
      // 认不出时按不提供（少给一个选项，不会多放行）。
      fullConsentOffered: preview["fullConsentOffered"] === true,
    },
  };
}

function larkCommentOf(value: unknown): Pick<ToolCallConfirmationDto, "larkComment"> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const preview = value as Record<string, unknown>;
  const record = preview["record"] as Record<string, unknown> | null | undefined;
  if (record === null || typeof record !== "object" || typeof record["recordId"] !== "string" || typeof preview["text"] !== "string") return {};
  const reply = preview["replyTo"] as Record<string, unknown> | null | undefined;
  const identity = preview["identity"] as Record<string, unknown> | null | undefined;
  return {
    larkComment: {
      record: {
        recordId: record["recordId"],
        title: typeof record["title"] === "string" ? record["title"] : "",
        code: typeof record["code"] === "string" ? record["code"] : null,
      },
      replyTo:
        reply !== null && typeof reply === "object" && typeof reply["commentId"] === "string"
          ? {
              commentId: reply["commentId"],
              author: typeof reply["author"] === "string" ? reply["author"] : null,
              createdAt: typeof reply["createdAt"] === "string" ? reply["createdAt"] : null,
              excerpt: typeof reply["excerpt"] === "string" ? reply["excerpt"] : "",
              ...(reply["unreadable"] === true ? { unreadable: true as const } : {}),
              ...(reply["location"] === "other" || reply["location"] === "unknown" ? { location: reply["location"] } : {}),
              ...(typeof reply["otherRecordId"] === "string" ? { otherRecordId: reply["otherRecordId"] } : {}),
            }
          : null,
      text: preview["text"],
      ...(preview["textClipped"] === true ? { textClipped: true as const } : {}),
      ...(preview["scopeMissing"] === true ? { scopeMissing: true as const } : {}),
      identity: identity !== null && typeof identity === "object" && typeof identity["name"] === "string" ? { name: identity["name"] } : null,
    },
  };
}

function requirementCreateOf(value: unknown): Pick<ToolCallConfirmationDto, "requirementCreate"> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const preview = value as Record<string, unknown>;
  if (typeof preview["title"] !== "string" || typeof preview["status"] !== "string") return {};
  const named = (entry: unknown): { name: string } | null => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
    const name = (entry as Record<string, unknown>)["name"];
    return typeof name === "string" ? { name } : null;
  };
  const sameTitle = Array.isArray(preview["sameTitle"]) ? preview["sameTitle"] : [];
  return {
    requirementCreate: {
      project: named(preview["project"]),
      title: preview["title"],
      summary: typeof preview["summary"] === "string" ? preview["summary"] : "",
      ...(preview["summaryClipped"] === true ? { summaryClipped: true as const } : {}),
      status: preview["status"] as RequirementStatus,
      priority: typeof preview["priority"] === "string" ? (preview["priority"] as RequirementPriority) : null,
      assignee: named(preview["assignee"]),
      creator: named(preview["creator"]),
      sameTitle: sameTitle.flatMap((entry): RequirementCreatePreviewDto["sameTitle"] => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return [];
        const item = entry as Record<string, unknown>;
        return typeof item["number"] === "number" && typeof item["title"] === "string" ? [{ number: item["number"], title: item["title"] }] : [];
      }),
      ...(preview["sameTitleUnchecked"] === true ? { sameTitleUnchecked: true as const } : {}),
    },
  };
}

function larkChangeOf(value: unknown): Pick<ToolCallConfirmationDto, "larkChange"> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const change = value as Record<string, unknown>;
  const operation = change["operation"];
  if (operation !== "update" && operation !== "create" && operation !== "delete") return {};
  const record = (change["record"] ?? {}) as Record<string, unknown>;
  const identity = change["identity"] as Record<string, unknown> | null | undefined;
  const fields = Array.isArray(change["fields"]) ? change["fields"] : [];
  const previewError = change["previewError"];
  return {
    larkChange: {
      operation,
      record: {
        recordId: typeof record["recordId"] === "string" ? record["recordId"] : null,
        title: typeof record["title"] === "string" ? record["title"] : "",
        code: typeof record["code"] === "string" ? record["code"] : null,
      },
      fields: fields.flatMap((entry): LarkChangePreviewDto["fields"] => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return [];
        const field = entry as Record<string, unknown>;
        if (typeof field["name"] !== "string" || typeof field["next"] !== "string") return [];
        return [
          {
            name: field["name"],
            current: typeof field["current"] === "string" ? field["current"] : null,
            next: field["next"],
            ...(typeof field["appended"] === "string" ? { appended: field["appended"] } : {}),
            ...(field["clipped"] === true ? { clipped: true as const } : {}),
          },
        ];
      }),
      identity: identity !== null && typeof identity === "object" && typeof identity["name"] === "string" ? { name: identity["name"] } : null,
      ...(previewError === "timeout" || previewError === "unreadable" ? { previewError } : {}),
    },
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
  /**
   * Lark 工具这次因为本机的 Lark 用不了而没做成（没设置 / 没登录 / 要重新登录 / 应用有问题；需求看板接入 Lark X7 复核 M6）：
   * 会话页据此在顶部提示「Lark 未登录 · 登录」——只在这个会话真用到 Lark 时才提示，没打算用 Lark 的人不被打扰。
   */
  larkUnavailable?: "no_app" | "signed_out" | "needs_relogin" | "app_error";
}

/** 会话挂在外部看板的哪一行（需求看板接入 Lark X4；开会话时记下的快照）。 */
export interface SessionExternalItemDto {
  externalItemId: string;
  /** 短代号的数字（LK-12 的 12）。 */
  number: number | null;
  /** 开会话时的标题快照（可能比 Lark 的旧）。 */
  title: string | null;
  site: "lark" | "feishu";
  baseToken: string;
  tableId: string;
  recordId: string;
}

/** `GET /api/v1/sessions/:id/context`：会话关联的 SuDuo 上下文。 */
export interface SessionContextDto {
  sessionId: string;
  /** requirement = 从需求创建；external = 从外部看板（Lark）的一行创建；project = 项目会话（建时记下了所属项目）；none = 不属于任何项目。 */
  kind: "requirement" | "external" | "project" | "none";
  /** kind 为 external 时是那一行；其余缺省或为 null。 */
  externalItem?: SessionExternalItemDto | null;
  /**
   * 这个会话挂没挂 Lark 工具（建会话时定下，K13）；会话页据此决定要不要提示「Lark 未登录」。不知道（旧会话、没走工具服务的线程）时缺省。
   */
  larkTools?: boolean;
  /**
   * 运维账号（团队运维账号 4.4「会话信息：运维账号 N 个可用」）：这个会话挂了运维工具（建会话时定下）时，本项目现在分配给我的
   * 账号有几个（云端一时查不到为 null）。没挂运维工具、或不知道（旧会话）时缺省。
   */
  opsAccounts?: { available: number | null };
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
