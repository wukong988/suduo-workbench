import { SUDUO_MCP_SERVER_NAME, type RuntimeApprovalMode } from "@suduo/client-contracts";

/** 只读档放行的 Claude 内置工具（技术设计 2.4，S0 实测）。 */
export const CLAUDE_READ_ONLY_TOOLS = ["Read", "Grep", "Glob", "LS", "WebSearch", "WebFetch", "TodoWrite", "ToolSearch"] as const;

/**
 * 只读档明确禁用的写入与执行类工具（`tools` 已把内置工具限定在只读集合，这里再兜一层）：
 * 改文件、跑命令（含 Windows 的 PowerShell、后台 Monitor）、worktree、定时任务、子代理与工作流、技能。
 */
export const CLAUDE_WRITE_TOOLS = [
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "Bash",
  "BashOutput",
  "KillShell",
  "KillBash",
  "PowerShell",
  "Monitor",
  "EnterWorktree",
  "ExitWorktree",
  "CronCreate",
  "CronDelete",
  "Workflow",
  "Agent",
  "Task",
  "Skill",
] as const;

/** Claude 接入用的 Key 所在的环境变量：自动档的沙箱里对命令隐藏（ADR-0031）。 */
export const CLAUDE_KEY_ENV_VARS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;

/** 一条查询启动时定下的权限相关参数（只读档的几项改了要重启查询）。 */
export interface ClaudePermissionOptions {
  permissionMode: "default" | "acceptEdits" | "bypassPermissions" | "dontAsk";
  allowDangerouslySkipPermissions?: true;
  /**
   * 只读档只加载用户级设置：拿到用户自己配的 Key / 网关 / apiKeyHelper（否则评审、讨论会报「Not logged in」）；
   * 不加载项目设置（项目的 .claude/settings.json 可带 env、apiKeyHelper，而只读档也跑别人触发的房间任务）。
   * 用户设置里的 allow 规则放不出写工具：写工具在 disallowedTools 里，拒绝优先（技术设计 D-T4，2026-10-11 实测）。
   */
  settingSources: Array<"user" | "project" | "local">;
  /** 只读档关掉 hooks：用户级设置里的 hooks 不在只读会话里执行。 */
  settings?: { disableAllHooks: true };
  /**
   * 只读档把内置工具限定在只读集合：用户级设置里攒下的放行规则（如 `PowerShell(npm install:*)`）
   * 找不到工具，执行不了（独立复核指出只靠 disallowedTools 清单会漏）。不影响 MCP 工具。
   */
  tools?: string[];
  /** 只读档只用 SuDuo 传入的 MCP（S0：不加这个仍会挂上 claude.ai 账号的连接器）。 */
  strictMcpConfig: boolean;
  /** 只读档另外关掉 claude.ai 账号的连接器（2026-10-08 实测：只靠上一项挡不住）。 */
  env?: Record<string, string>;
  allowedTools: string[];
  disallowedTools: string[];
  /**
   * 自动档在沙箱里跑命令（ADR-0031）：沙箱里的命令不再逐条问人，写只能落在会话目录里，联网、要出沙箱的命令照旧来问。
   * 平台不支持或缺依赖时不报错、照没有沙箱的样子跑——那时命令仍然逐条问（autoAllowBashIfSandboxed 只在真进了沙箱时生效）。
   * 拒读 / 拒写的目录另外配在这里：实测只靠 disallowedTools 里的 Read / Edit 规则，沙箱里的 `cat`、`echo >` 挡不住。
   */
  sandbox?: {
    enabled: true;
    autoAllowBashIfSandboxed: true;
    failIfUnavailable: false;
    allowUnsandboxedCommands: true;
    filesystem: { denyRead: string[]; denyWrite: string[] };
    /** 沙箱里的命令看不到接入用的 Key（用 SuDuo 保管的 Key 时它在 Claude 进程的环境里；原来 `env` 这类命令要逐条确认）。 */
    credentials: { envVars: Array<{ name: string; mode: "deny" }> };
  };
}

/**
 * SuDuo 审批档 → Claude Code 的权限参数（ADR-0014 第 5 条、技术设计 2.4）。
 *
 * SuDuo 工具服务（C1-2，ADR-0020）：询问 / 自动 / 完全访问档不再整体放行 `mcp__suduo`，由 canUseTool 按 SuDuo 的
 * 只读 / 写判定（只读放行、写弹确认卡）；完全访问档 canUseTool 不调，由 PreToolUse 钩子把写工具转回 canUseTool
 * （见 suDuoHookDecision）。只读档仍整体放行 SuDuo 工具（只读工具不问），写工具由钩子拒掉（与 Codex 只读档自动拒写一致）。
 */
export function claudePermissionOptions(
  mode: RuntimeApprovalMode,
  protectedPaths: readonly string[] | { dirs: readonly string[]; files: readonly string[] } = [],
  /** 所有档位都拒写的目录（SuDuo 能力库的 Skill 与 Claude 插件目录）：自动档的沙箱里也要挡住命令行去写。 */
  writeProtectedDirs: readonly string[] = [],
): ClaudePermissionOptions {
  const suDuoTools = "mcp__" + SUDUO_MCP_SERVER_NAME;
  const protectedDirs = "dirs" in protectedPaths ? protectedPaths.dirs : protectedPaths;
  const protectedFiles = "dirs" in protectedPaths ? protectedPaths.files : [];
  // 所有档位都拒读 SuDuo 的密钥目录与云端登录令牌（A2 复核、ADR-0026；房间任务由调用方扩到整个数据目录）：拒绝规则在完全访问档也生效；
  // Read 规则 Claude 也套到 Grep、Glob 上（2026-10-12 实测）。
  const protectedRules = [
    ...protectedDirs.map((dir) => claudeAbsolutePathRule("Read", dir)),
    ...protectedFiles.map((file) => claudeAbsoluteFileRule("Read", file)),
  ];
  if (mode === "readonly") {
    return {
      permissionMode: "dontAsk",
      settingSources: ["user"],
      settings: { disableAllHooks: true },
      tools: [...CLAUDE_READ_ONLY_TOOLS],
      strictMcpConfig: true,
      env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
      allowedTools: [...CLAUDE_READ_ONLY_TOOLS, suDuoTools],
      disallowedTools: [...CLAUDE_WRITE_TOOLS, ...protectedRules],
    };
  }
  const common = {
    settingSources: ["user", "project", "local"] as Array<"user" | "project" | "local">,
    strictMcpConfig: false,
    allowedTools: [] as string[],
    disallowedTools: protectedRules,
  };
  switch (mode) {
    case "ask":
      return { ...common, permissionMode: "default" };
    case "auto":
      // 改文件不问（acceptEdits），命令在沙箱里跑、不再逐条问（与 Codex 的自动档对齐，ADR-0031）。
      return {
        ...common,
        permissionMode: "acceptEdits",
        sandbox: {
          enabled: true,
          autoAllowBashIfSandboxed: true,
          failIfUnavailable: false,
          allowUnsandboxedCommands: true,
          filesystem: { denyRead: [...protectedDirs, ...protectedFiles].map(sandboxPath), denyWrite: writeProtectedDirs.map(sandboxPath) },
          credentials: { envVars: CLAUDE_KEY_ENV_VARS.map((name) => ({ name, mode: "deny" as const })) },
        },
      };
    case "full":
      return { ...common, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true };
  }
}

/** PreToolUse 钩子只看 SuDuo 工具服务的工具（SDK 的 matcher 按正则匹配工具名）。 */
export const SUDUO_TOOL_HOOK_MATCHER = "^mcp__" + SUDUO_MCP_SERVER_NAME + "__";

/**
 * SuDuo 工具的 PreToolUse 钩子决定（C1-2，2026-10-12 实测）：写工具在只读档拒掉；其余档回 "ask"——完全访问档里
 * canUseTool 本来不调，"ask" 把它转进 canUseTool 弹 SuDuo 的确认卡（询问 / 自动档本来就进 canUseTool，结果一样）。
 * 只读工具不表态（null），按各档原样处理。
 */
export function suDuoHookDecision(mode: RuntimeApprovalMode, risk: "read" | "write", readonlyAllowed = false): "ask" | "deny" | null {
  if (risk === "read") return null;
  // 只读档里也能调用的（MySQL 查询，团队运维账号 K17）：不表态，交给 SuDuo 工具服务按参数决定（生产首次使用照样出卡）。
  if (mode === "readonly") return readonlyAllowed ? null : "deny";
  return "ask";
}

/**
 * 绝对路径下整个目录的权限规则。Claude 的规则里绝对路径要以 `//` 开头（单斜杠开头按项目目录算，2026-10-12 实测不生效）；
 * Windows 的 `C:\x\y` 按 Claude 的写法换成 `//c/x/y`（未实测；`\\?\` 长路径前缀与 UNC 路径也未实测）。
 * 路径里的通配与特殊字符（`[ ] { } ( ) * ? ! #`）各换成单字符通配 `?`：规则按 glob 匹配，`data [1]` 原样写会失效、
 * 读得到密钥；反斜杠转义也不可靠（`\?`、`[1]` 与 `*` 混在一起时失效）；换成 `?` 在各种组合下都挡得住（2026-10-12 实测），
 * 代价是同一位置换了别的字符的兄弟目录也一并拒读，只多挡、不少挡。
 */
export function claudeAbsolutePathRule(tool: "Read" | ClaudeFileWriteTool, dir: string): string {
  return `${tool}(//${claudeRulePath(dir)}/**)`;
}

/** 绝对路径的单个文件的规则（写法同 claudeAbsolutePathRule，不带 `/**`）。 */
export function claudeAbsoluteFileRule(tool: "Read" | ClaudeFileWriteTool, file: string): string {
  return `${tool}(//${claudeRulePath(file)})`;
}

/**
 * 沙箱拒读 / 拒写清单里的路径：沙箱按通配解释，路径里的 `[ ] { } ( ) * ? ! #` 换成 `?`（各匹配一个字符）。
 * 实测（2026-11-18）：数据目录叫 `data [1]` 时原样传进去拒读不生效，换成 `data ?1?` 才挡得住——和上面 Read 规则是同一个坑。
 */
function sandboxPath(target: string): string {
  return target.replace(/[[\]{}()*?!#]/g, "?");
}

function claudeRulePath(target: string): string {
  const posix = target.replace(/\\/g, "/").replace(/\/+$/, "");
  const drive = /^([A-Za-z]):\//.exec(posix);
  const path = drive === null ? posix.replace(/^\/+/, "") : `${drive[1]!.toLowerCase()}/${posix.slice(3)}`;
  return path.replace(/[[\]{}()*?!#]/g, "?");
}

/**
 * 档位之间能不能在同一条查询里切换。只读的启动参数不同；完全访问要在启动时就允许跳过权限检查
 * （实测：没带 allowDangerouslySkipPermissions 启动的查询切不到 bypassPermissions）。这两种都要重启查询
 * （续接，历史不丢）。自动档的沙箱也是启动时定的（ADR-0031），所以询问与自动之间也要重启查询。
 */
export function sameQueryShape(a: RuntimeApprovalMode, b: RuntimeApprovalMode): boolean {
  return queryShape(a) === queryShape(b);
}

function queryShape(mode: RuntimeApprovalMode): "readonly" | "bypass" | "sandboxed" | "normal" {
  return mode === "readonly" ? "readonly" : mode === "full" ? "bypass" : mode === "auto" ? "sandboxed" : "normal";
}

/** 改文件的内置工具（拒写规则用）。 */
export const CLAUDE_FILE_WRITE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"] as const;
export type ClaudeFileWriteTool = (typeof CLAUDE_FILE_WRITE_TOOLS)[number];

/**
 * 所有档位都拒写的目录（能力层 C1-3，用户 2026-10-12 定：SuDuo 能力库的 Skill 与 Claude 插件目录）：每个目录给改文件的
 * 四个工具各一条拒绝规则，写法同拒读密钥目录（`//` 绝对路径、glob 特殊字符换成 `?`）。读照常；完全访问档里 Bash 仍能改（已知限制）。
 */
export function claudeWriteProtectRules(dirs: readonly string[]): string[] {
  return dirs.flatMap((dir) => CLAUDE_FILE_WRITE_TOOLS.map((tool) => claudeAbsolutePathRule(tool, dir)));
}
