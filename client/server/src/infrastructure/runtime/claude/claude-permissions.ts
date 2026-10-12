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
}

/**
 * SuDuo 审批档 → Claude Code 的权限参数（ADR-0014 第 5 条、技术设计 2.4）。SuDuo 工具服务整个放行：
 * 只读工具不该每次问；发评论有 SuDuo 自己的确认卡（与 Codex 配 default_tools_approval_mode = approve 同理）。
 * 令牌只授予这个会话该有的工具，只读档拿到的清单里本来就没有写工具。
 */
export function claudePermissionOptions(mode: RuntimeApprovalMode): ClaudePermissionOptions {
  const suDuoTools = "mcp__" + SUDUO_MCP_SERVER_NAME;
  if (mode === "readonly") {
    return {
      permissionMode: "dontAsk",
      settingSources: ["user"],
      settings: { disableAllHooks: true },
      tools: [...CLAUDE_READ_ONLY_TOOLS],
      strictMcpConfig: true,
      env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
      allowedTools: [...CLAUDE_READ_ONLY_TOOLS, suDuoTools],
      disallowedTools: [...CLAUDE_WRITE_TOOLS],
    };
  }
  const common = { settingSources: ["user", "project", "local"] as Array<"user" | "project" | "local">, strictMcpConfig: false, allowedTools: [suDuoTools], disallowedTools: [] };
  switch (mode) {
    case "ask":
      return { ...common, permissionMode: "default" };
    case "auto":
      return { ...common, permissionMode: "acceptEdits" };
    case "full":
      return { ...common, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true };
  }
}

/**
 * 档位之间能不能在同一条查询里切换。只读的启动参数不同；完全访问要在启动时就允许跳过权限检查
 * （实测：没带 allowDangerouslySkipPermissions 启动的查询切不到 bypassPermissions）。这两种都要重启查询
 * （续接，历史不丢）；询问与自动之间直接切换。
 */
export function sameQueryShape(a: RuntimeApprovalMode, b: RuntimeApprovalMode): boolean {
  return queryShape(a) === queryShape(b);
}

function queryShape(mode: RuntimeApprovalMode): "readonly" | "bypass" | "normal" {
  return mode === "readonly" ? "readonly" : mode === "full" ? "bypass" : "normal";
}
