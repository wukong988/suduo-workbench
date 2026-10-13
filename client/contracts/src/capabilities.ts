import type { AgentChannel } from "./agents.js";

/**
 * 能力层一期（需求「能力层与插件」4.1–4.3、R6、R9；技术设计 D-T10 / D-T11 / D-T13 / D-T14）：
 * 成员在 SuDuo 里添加的 MCP 与 Skills（「我的能力」）。SuDuo 托管、开会话时按各家的会话级通道挂载（ADR-0019）；
 * MCP 用到的第三方凭据本机代管，读回接口只给「已填 / 掩码」，从不返回明文（ADR-0018）。
 */

export type CapabilityKind = "mcp" | "skill";

/** 对某家 Agent 的支持程度：native = 原生挂载；degraded = 降级（ACP 各家的 Skill：列出 + 用到时读全文）。 */
export type CapabilitySupportLevel = "native" | "degraded";

/** 工具风险（一期两档，R4 / D-T11）：工具自报只读（`annotations.readOnlyHint === true`）为 read，其余一律 write。 */
export type CapabilityToolRisk = "read" | "write";

export interface CapabilityAgentSupportDto {
  agentId: string;
  level: CapabilitySupportLevel;
}

/** 来源：手工添加（MCP）、本地目录 / zip / git（Skill）。 */
export type CapabilitySourceType = "manual" | "folder" | "zip" | "git";

export interface CapabilitySourceDto {
  type: CapabilitySourceType;
  /** 本地目录的绝对路径、zip 文件名或 git 地址（去掉了地址里的用户名与密码）；手工添加为 null。 */
  location: string | null;
  /** git：克隆的分支或标签；没指定为 null。 */
  ref: string | null;
  /** git：仓库里的子目录；仓库根为 null。 */
  subdir: string | null;
}

/** 按项目启用（R9）：没单独设置的项目一律启用；这里只列单独设置过的。 */
export interface CapabilityProjectOverrideDto {
  /** 本机项目编号。 */
  projectId: string;
  enabled: boolean;
}

export interface CapabilityProjectsDto {
  /** 没有被单独关掉的项目（= 对所有项目启用）。 */
  allProjects: boolean;
  overrides: CapabilityProjectOverrideDto[];
}

/** MCP 的一个环境变量（命令行方式）或请求头（HTTP 方式）。 */
export interface CapabilityFieldDto {
  name: string;
  /** 标为密钥：值存本机密钥文件，读回只有掩码。 */
  secret: boolean;
  /** 非密钥字段的值；密钥字段永远为 null。 */
  value: string | null;
  /** 密钥字段填了值（非密钥字段恒为 true）。 */
  filled: boolean;
  /** 密钥字段已填时的掩码（只露后 4 位）；其余为 null。 */
  masked: string | null;
}

export type McpTransportKind = "stdio" | "http";

/** 最近一次「测试」列出的工具统计。 */
export interface McpToolStatsDto {
  total: number;
  read: number;
  write: number;
  testedAt: number;
}

export interface McpCapabilityDto {
  transport: McpTransportKind;
  /** 命令行方式：命令与参数（参数里的 `${名}` 原样给出，不替换）；HTTP 方式为 null / 空。 */
  command: string | null;
  args: string[];
  env: CapabilityFieldDto[];
  /** HTTP 方式（Streamable HTTP）的地址（`${名}` 原样给出）；命令行方式为 null。 */
  url: string | null;
  headers: CapabilityFieldDto[];
  /** 密钥变量（都是密钥：只有已填 / 掩码）。 */
  secretVars: CapabilityFieldDto[];
  /** 没测过为 null。 */
  tools: McpToolStatsDto | null;
}

export interface SkillCapabilityDto {
  /** SKILL.md frontmatter 里的 name（能力名在同名冲突时可能带了序号，这里是原样）。 */
  skillName: string;
  description: string;
  /** 正文（frontmatter 之后）的前若干行。 */
  preview: string;
  /** 安装目录：`<数据目录>/capabilities/skills/<名>/`。 */
  installDir: string;
  /**
   * 目录里根以外的 SKILL.md（相对路径，C1-3 复核）：各家 Agent 只认根上的，嵌套的不会作为 Skill 生效（Codex 上也按线程关掉）。
   * 安装结果据此提示一句；老记录没有为空。
   */
  nestedSkillFiles?: string[];
}

export interface CapabilityDto {
  id: string;
  kind: CapabilityKind;
  /** 显示名（MCP：添加时填的；Skill：SKILL.md 的 name，同名时加了序号）。 */
  name: string;
  /** 短名：工具命名空间 `<短名>__<工具名>` 用（小写、`[a-z0-9_]`），添加时定下、之后不变。 */
  shortName: string;
  source: CapabilitySourceDto;
  projects: CapabilityProjectsDto;
  /** 对每家已接 Agent 的支持程度（顺序同 CapabilityListDto.agents）。 */
  support: CapabilityAgentSupportDto[];
  mcp: McpCapabilityDto | null;
  skill: SkillCapabilityDto | null;
  createdAt: number;
  updatedAt: number;
}

export interface CapabilityAgentColumnDto {
  id: string;
  displayName: string;
  channel: AgentChannel;
}

/** GET /api/v1/capabilities：我的能力与支持矩阵。 */
export interface CapabilityListDto {
  items: CapabilityDto[];
  /** 支持矩阵的列：SuDuo 已接的 Agent。 */
  agents: CapabilityAgentColumnDto[];
}

/** 添加 / 修改 MCP 时的一个环境变量或请求头。 */
export interface CapabilityFieldInput {
  name: string;
  secret?: boolean;
  /**
   * 非密钥字段：值（没带按空串）。
   * 密钥字段：新填的值；修改时不带 = 保留已存的值，空串 = 清掉。
   */
  value?: string;
}

/**
 * 密钥变量（secretVars）：给不能走环境变量 / 请求头的凭据用——连接串是位置参数、令牌在地址里。值存本机密钥文件，
 * 在 args 与 url 里写 `${名}` 引用（名：字母或下划线开头，字母、数字、下划线），启动进程 / 发请求时才替换；
 * 落盘与读回里只有 `${名}` 与掩码。没定义或没填的引用原样留着。每项一律当密钥（secret 字段忽略），值不能有换行。
 * 注意：替换进命令行参数的值在子进程的命令行里看得见（同一台机器上 ps 可见），能用环境变量的尽量用环境变量。
 */
export type McpCapabilityConfigInput =
  | { transport: "stdio"; command: string; args?: string[]; env?: CapabilityFieldInput[]; secretVars?: CapabilityFieldInput[] }
  | { transport: "http"; url: string; headers?: CapabilityFieldInput[]; secretVars?: CapabilityFieldInput[] };

/** POST /api/v1/capabilities/mcp。 */
export interface CreateMcpCapabilityRequest {
  name: string;
  config: McpCapabilityConfigInput;
}

/** PUT /api/v1/capabilities/mcp/:id：不带的部分不改；短名不变。 */
export interface UpdateMcpCapabilityRequest {
  name?: string;
  config?: McpCapabilityConfigInput;
}

/** POST /api/v1/capabilities/skills。 */
export type InstallSkillCapabilityRequest =
  | { source: "folder"; path: string }
  | { source: "zip"; fileName: string; dataBase64: string }
  | { source: "git"; url: string; ref?: string; subdir?: string };

/**
 * DELETE /api/v1/capabilities/skills/:id 删完但留下了安装目录时的回包（200；目录都删掉了回 204、没有回包）：
 * 目录不在能力库里（记录被改过，不碰库外的文件）或删不掉（被占用、没权限），记录照删，目录请人自己处理。
 */
export interface CapabilityRemoveResultDto {
  id: string;
  /** 留下没删的安装目录；都删掉了为 null。 */
  keptInstallDir: string | null;
}

/** PUT /api/v1/capabilities/:id/projects：整组替换单独设置；空数组 = 回到对所有项目启用。 */
export interface UpdateCapabilityProjectsRequest {
  overrides: CapabilityProjectOverrideDto[];
}

/** 工具参数摘要（inputSchema 的顶层属性）。 */
export interface CapabilityToolParamDto {
  name: string;
  /** JSON Schema 的 type（多个用「|」连）；没写为 null。 */
  type: string | null;
  required: boolean;
}

export interface CapabilityToolDto {
  /** 上游 MCP 里的工具名。 */
  name: string;
  /** 交给 Agent 时的名字：`<短名>__<工具名>`（超过 64 字符截断加 6 位哈希）。 */
  exposedName: string;
  title: string | null;
  description: string;
  risk: CapabilityToolRisk;
  params: CapabilityToolParamDto[];
}

/**
 * 连上游 MCP 的失败原因（如实返回）：spawn_failed = 命令启动不了；exited = 进程退出了；timeout = 超时；
 * aborted = 调用方取消；http_status = HTTP 方式对方回了错误状态码；unreachable = 连不上；
 * protocol = 回的不是能认的 MCP 消息；rpc_error = 对方回了 JSON-RPC 错误。
 */
export type UpstreamMcpErrorCode =
  | "spawn_failed"
  | "exited"
  | "timeout"
  | "aborted"
  | "http_status"
  | "unreachable"
  | "protocol"
  | "rpc_error";

/** POST /api/v1/capabilities/mcp/:id/test 的结果。连不上不算接口错误：ok = false 并带原因。 */
export interface McpCapabilityTestDto {
  ok: boolean;
  durationMs: number;
  server: { name: string; version: string | null } | null;
  tools: CapabilityToolDto[];
  /** 说明里出现的密钥值已换成掩码。 */
  error: { code: UpstreamMcpErrorCode; message: string } | null;
  /** 测试后的能力（成功时带上新的工具统计）。 */
  capability: CapabilityDto;
}

/** 交给 Agent 的工具名上限（D-T10）。 */
export const CAPABILITY_TOOL_NAME_MAX = 64;

/** 命令行方式的上游 MCP 空闲多久停（D-T13）。 */
export const UPSTREAM_MCP_IDLE_MS = 10 * 60_000;

/**
 * 会话里挂了哪些能力（需求 4.4 的数据部分；只有单个会话的详情带）。Skills 由 C1-3 填，我的 MCP 由 C1-5a 填。
 * 挂载按建线程 / 续接时的能力库与项目启用组装，期间改了启用要到下次续接才生效。不含任何凭据。
 */
export interface SessionCapabilitiesDto {
  skills: SessionSkillCapabilityDto[];
  /**
   * room = 房间会话（讨论里 @ 的共享 Agent）不提供能力库（R7），skills 为空；
   * readonly = Claude 只读档禁用了 Skill 工具：Skill 照样挂上，但这一档里模型用不了；
   * null = 正常。
   */
  skillsNote: "room" | "readonly" | null;
  /**
   * 本会话挂的「我的 MCP」（C1-5a）：最近一次建线程 / 续接时实际挂上的（C1-2：按当时本项目启用的；挂了 0 个就是空）。
   * 这次本机服务运行里这个会话还没接上过时，按现在的能力库与项目启用算（下次开回合续接时会挂的），并标 mcpPending。按名称排序。
   */
  mcp: SessionMcpCapabilityDto[];
  /** room = 房间会话不挂我的 MCP（R7），mcp 为空；null = 正常。 */
  mcpNote: "room" | null;
  /** true = mcp 是「下次开回合时会挂的」（这次本机服务运行里还没接上过），不是已经挂上的。 */
  mcpPending: boolean;
}

export interface SessionMcpCapabilityDto {
  capabilityId: string;
  /** 能力的显示名（时间线与确认卡写「我的 MCP <名>」）。 */
  name: string;
  /** 短名：交给 Agent 的工具名是 `<短名>__<工具名>`。 */
  shortName: string;
  /**
   * 工具数：这次本机服务运行里去上游列过的（配置没变）优先，否则取最近一次「测试」的统计；都没有（没测过、也还没连上过）为 null。
   * 三项同为 null 或同为数字，toolCount = readCount + writeCount。
   */
  toolCount: number | null;
  readCount: number | null;
  writeCount: number | null;
}

export interface SessionSkillCapabilityDto {
  capabilityId: string;
  /** 能力名（能力库里的目录名）。 */
  name: string;
  /** SKILL.md 的 name。 */
  skillName: string;
  description: string;
  /** native = Agent 原生加载（Codex 登记目录、Claude 本地插件）；degraded = 经 SuDuo 工具 skill_list / skill_read。 */
  support: CapabilitySupportLevel;
}
