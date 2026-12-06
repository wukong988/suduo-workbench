/**
 * 多 Agent 接入（ADR-0014）：本机可用的 AI 编码 Agent、它们的状态与设置。
 * 状态与原因只给稳定的代码与参数，界面按语言自己翻译。
 */

/** 接入通道：Codex 官方 app-server、Claude 官方 Agent SDK、开放的 Agent Client Protocol。 */
export type AgentChannel = "codex-app-server" | "claude-sdk" | "acp";

/**
 * 本机状态：
 * - ready：已安装，确认可用（或已确认登录）；
 * - installed：已安装，登录状态要到第一次用时才能确认；
 * - not_installed：找不到可执行文件；
 * - auth_required：已安装但需要登录；
 * - version_unsupported：版本低于最低要求；
 * - error：检测时出错（原因见 reasonCode）。
 */
export type AgentStatus =
  /** 还没检测完（列表先出、状态逐个补上，S5）。 */
  | "checking"
  | "ready"
  | "installed"
  | "not_installed"
  | "auth_required"
  | "version_unsupported"
  | "error";

export type AgentStatusReasonCode =
  | "binary_not_found"
  | "version_unreadable"
  | "version_below_minimum"
  | "auth_check_failed"
  | "not_logged_in"
  | "check_timeout"
  | "check_failed"
  | "disabled";

/** 与 Agent 无关的能力名；界面按它显示或隐藏入口。 */
export type AgentCapability =
  | "image_input"
  | "plan"
  | "reasoning_summary"
  | "token_usage"
  | "skills"
  | "model_switch"
  | "reasoning_effort"
  | "active_turn_guidance"
  | "session_resume"
  | "mcp_http";

/** Agent 卡片上的操作；命令与链接来自 SuDuo 内置的配置表，不接受外部输入。 */
export type AgentActionKind = "copy_install_command" | "open_terminal_login" | "recheck" | "open_homepage";

export interface AgentActionDto {
  kind: AgentActionKind;
  /** copy_install_command / open_terminal_login 用。 */
  command?: string;
  /** open_homepage 用。 */
  url?: string;
}

export interface AgentDto {
  id: string;
  displayName: string;
  vendor: string;
  channel: AgentChannel;
  /** 随 SuDuo 捆绑（目前只有 Codex）。 */
  bundled: boolean;
  /** 这个版本的 SuDuo 能否驱动它开工（接入通道已实现）；为 false 时只显示检测结果。 */
  runtimeAvailable: boolean;
  enabled: boolean;
  status: AgentStatus;
  reasonCode: AgentStatusReasonCode | null;
  /** 原因的补充（如读到的版本号、退出码），不含凭据。 */
  reasonDetail: string | null;
  version: string | null;
  /** 低于它无法使用；null 表示不设门槛。 */
  minVersion: string | null;
  /** SuDuo 实测过的版本（同一大版本、次版本的补丁版本也算），只用于提示（ADR-0004：不拦截）。 */
  verifiedVersions: string[];
  /** 读到的版本在不在验证过的范围里；没读到版本、或这家还没有验证过的版本时为 null。 */
  versionVerified: boolean | null;
  executablePath: string | null;
  actions: AgentActionDto[];
  capabilities: AgentCapability[];
  /** 能做到「只读」（ADR-0014 第 9 条）；做不到的不能被共享进讨论。 */
  readOnlyCapable: boolean;
  /**
   * 能共享进讨论（ADR-0026 R4）：做得到只读，且做得到「讨论里的任务读不到 SuDuo 数据目录、Agent 的登录文件与会话记录」——
   * 按 Agent 白名单（`ROOM_SHAREABLE_AGENT_IDS`）。旧版本机服务没有这个字段。
   */
  roomShareable?: boolean;
  homepageUrl: string;
  /** 该厂商的使用条款（ADR-0016：只提示、不限制）；没有可靠链接时为 null。 */
  termsUrl: string | null;
  /** 最近一次检测时间（毫秒）；从未检测为 null。 */
  checkedAt: number | null;
  /**
   * 当前生效的接入来源（只展示，Agent 接入整合 A2）：选了「SuDuo 保管的 Key」且 Key 在 = suduo_key；
   * 否则按这家 Agent 自己的检测（Claude 的 `claude auth status`、Codex 的 `account/read`）；看不出来为 unknown。
   */
  effectiveSource: AgentEffectiveSource;
}

export interface AgentListDto {
  defaultAgentId: string;
  agents: AgentDto[];
}

export interface AgentSettingDto {
  id: string;
  enabled: boolean;
  /** 可执行文件路径覆盖；null 表示自动查找。 */
  binOverride: string | null;
  /** 接入方式（A2，ADR-0018）；没设为 agent。 */
  access: AgentAccess;
  /** 自定义 API 地址（LLM 网关，可选）；null = 用官方地址。 */
  baseUrl: string | null;
  /** SuDuo 保管的 Key 的掩码（只露后 4 位）；没有 Key 为 null。读回接口从不返回明文。 */
  keyMasked: string | null;
  /** 用 SuDuo 保管的 Key 时的模型名（只有 Codex 用）；null = 跟随 Codex 默认。 */
  model: string | null;
  /** 用 SuDuo 保管的 Key 时的上下文窗口 tokens（只有 Codex 用）；null = 不声明。 */
  contextWindow: number | null;
  /** 开工时预选的模型与推理强度（A4）；旧服务端不返回。 */
  defaults?: AgentModelDefaultsDto;
  /** 自动升级（ADR-0035）；默认关，旧服务端不返回。 */
  autoUpgrade?: boolean;
}

export interface AgentSettingsDto {
  defaultAgentId: string;
  agents: AgentSettingDto[];
}

export interface UpdateAgentSettingsRequest {
  defaultAgentId?: string;
  /** Key 不走这个接口（见 SetAgentKeyRequest）。 */
  agents?: Array<{
    id: string;
    enabled?: boolean;
    binOverride?: string | null;
    access?: AgentAccess;
    baseUrl?: string | null;
    model?: string | null;
    contextWindow?: number | null;
    defaults?: UpdateAgentModelDefaults;
    /** 只有查得到最新版本的 Agent 能打开（Claude Code、Copilot、OpenCode、Qwen Code）。 */
    autoUpgrade?: boolean;
  }>;
}

/**
 * 接入方式（Agent 接入整合 A2，ADR-0018）：
 * - agent：用这家 Agent 自己的登录或配置，SuDuo 不注入任何凭据（默认）；
 * - suduo_key：用成员在 SuDuo 里填的、自己的 Key（可带自定义 API 地址），只注入 SuDuo 启动的会话。
 */
export type AgentAccess = "agent" | "suduo_key";

/** 一期能用「SuDuo 保管的 Key」的 Agent：Codex 与 Claude Code（ACP 各家只给官方说明）。 */
export const SUDUO_KEY_AGENT_IDS: readonly string[] = ["codex", "claude-code"];

/**
 * 能共享进讨论的 Agent（ADR-0026 R4，2026-10-25 复核后定）：Codex（权限配置按路径拒读）与 Claude Code（拒读规则按路径）。
 * OpenCode 只会禁止访问项目以外的目录，项目里指向数据目录的软链接、项目所在的 git 仓库都能绕过，不在里面；不认识的一律不行。
 */
export const ROOM_SHAREABLE_AGENT_IDS: readonly string[] = ["codex", "claude-code"];

/**
 * 当前生效的接入来源（只展示，避免以为在用订阅、实际在花 API 费用）：
 * subscription = 订阅登录（Claude.ai / ChatGPT）；agent_key = Agent 自己配置的 Key 或网关；
 * suduo_key = SuDuo 保管的 Key；unknown = 看不出来。
 */
export type AgentEffectiveSource = "subscription" | "agent_key" | "suduo_key" | "unknown";

/** PUT /api/v1/settings/agents/:id/key：保存 SuDuo 保管的 Key（只写；读回只有 AgentSettingDto.keyMasked）。 */
export interface SetAgentKeyRequest {
  key: string;
}

/**
 * POST /api/v1/settings/agents/:id/check 的结论（用 SuDuo 保管的 Key 时只拉一次模型列表，不发对话请求）：
 * ok = 200；unauthorized = 401 / 403；error = 其他状态码；unreachable = 网络不通；no_key = 选了 SuDuo 保管的 Key 但还没填。
 */
export type AgentAccessCheckResult = "ok" | "unauthorized" | "error" | "unreachable" | "no_key";

export interface AgentAccessCheckDto {
  access: AgentAccess;
  /** 用 Agent 自己的接入时为 null（结论看 agent 的检测状态）。 */
  result: AgentAccessCheckResult | null;
  /** 拉模型列表时对方回的状态码；没连上为 null。 */
  statusCode: number | null;
  /** 请求的目标（只到协议、主机与端口，不带路径与 Key）；没发请求为 null。 */
  targetOrigin: string | null;
  usingProxy: boolean;
  /** 连不上时的网络错误码（ECONNREFUSED 之类）。 */
  networkCode: string | null;
  /** 这家 Agent 当前的检测结果（用 Agent 自己的接入时，就是重新检测的结果）。 */
  agent: AgentDto;
}

/**
 * 每家 Agent 的默认模型与推理强度（Agent 接入整合 A4，需求 D5、4.3「模型」块）：开工对话框按它预选，
 * null = 跟随这家 Agent 自己的默认（Codex：它自己配置里的默认，或「接入」里给 SuDuo 保管的 Key 设的模型名）。
 */
export interface AgentModelDefaultsDto {
  model: string | null;
  effort: string | null;
}

/** 改默认模型 / 推理强度：不带的字段不改，null 清掉（回到跟随这家 Agent 自己的默认）。 */
export interface UpdateAgentModelDefaults {
  model?: string | null;
  effort?: string | null;
}

/** POST /api/v1/agents/:id/login 的结果：桌面环境打开了终端，或者返回命令让用户自己执行。 */
export interface AgentLoginResultDto {
  opened: boolean;
  command: string;
}

/**
 * Agent 版本检查与升级（ADR-0035）：SuDuo 只运行这家 Agent 官方的升级命令，不下载替换、不提权。
 * - exit_nonzero / timeout / spawn_failed：命令跑了但没成功；
 * - needs_elevation：要管理员权限才能升级（如 npm 全局目录不可写），没有运行，给可复制的命令；
 * - unknown_install：看不出是怎么装的（npm 包却不在 npm 的全局目录里），没有运行，给可复制的命令；
 * - not_installed：没找到可执行文件；
 * - not_updated：命令说成功了，但重新检测的版本仍低于查到的最新版本（如被 Homebrew 等管着的安装，命令只给了提示）。
 */
export type AgentUpgradeReasonCode =
  | "exit_nonzero"
  | "timeout"
  | "spawn_failed"
  | "needs_elevation"
  | "unknown_install"
  | "not_installed"
  | "not_updated";

export interface AgentUpgradeJobDto {
  id: string;
  /** user = 用户点的；auto = 自动升级。 */
  origin: "user" | "auto";
  state: "running" | "succeeded" | "failed";
  startedAt: number;
  finishedAt: number | null;
  fromVersion: string | null;
  toVersion: string | null;
  /** 命令输出（stdout 与 stderr 合在一起，只留最后 64 KB）；上次运行留下的结果没有输出。 */
  output: string;
  reasonCode: AgentUpgradeReasonCode | null;
  /** 结束时还在用旧版本的进程数（之后再开的会话才用新版）。 */
  staleProcesses: number;
  /** 没有运行时（needs_elevation / unknown_install）给用户复制到终端的命令。 */
  manualCommand: string | null;
}

export interface AgentUpdateDto {
  agentId: string;
  currentVersion: string | null;
  /** 查到的最新版本；没有公开接口（agy、Cursor）或没查到为 null。 */
  latestVersion: string | null;
  latestCheckedAt: number | null;
  /** 有新版本：true / false；不知道为 null。 */
  updateAvailable: boolean | null;
  /** 能不能查最新版本：决定按钮叫「升级」还是「检查并升级」，以及有没有自动升级开关。 */
  latestKnownSource: boolean;
  /** 升级时运行的命令（展示用）。 */
  command: string;
  autoUpgrade: boolean;
  /** 正在进行或最近一次的升级；从没升级过为 null。 */
  job: AgentUpgradeJobDto | null;
  /** 最近一次升级成功的时间（ACP 的模型列表早于它时标「升级前的列表」）。 */
  lastUpgradedAt: number | null;
}

/** GET /api/v1/agents/updates：已安装、且 SuDuo 能替它升级的 Agent（Codex 随 SuDuo 走，不在里面）。 */
export interface AgentUpdatesDto {
  agents: AgentUpdateDto[];
}

/** 默认 Agent（老会话也视为 Codex）。 */
export const DEFAULT_AGENT_ID = "codex" as const;
