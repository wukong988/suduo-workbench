import type { AgentChannel, RuntimeApprovalMode } from "@suduo/client-contracts";
import { knownAgentName } from "../agents/known-agents.js";

/**
 * 四种确认方式在各家 Agent 上的实际效果（需求 4.3「权限」、4.7「执行权限」，R9）。
 * Agent 详情页的权限表与「执行与安全」的按 Agent 分列表共用这一份：结构在这里，文字在字典
 * `settingsAgent.permissions`（按 Agent 写实，不写死某一家）。改了某家的权限换算，要同步这里对应的说明：
 * - codex：Codex 的沙箱与审批组合（contracts `RUNTIME_APPROVAL_MODE_POLICIES`）；
 * - claude：Claude Code 的权限模式（server `runtime/claude/claude-permissions.ts`）；
 * - agy：Antigravity CLI 的 `--sandbox` 与只读 `research` 模式组合（server `runtime/acp/acp-profiles.ts`）；
 * - opencode：SuDuo 启动 OpenCode 时注入的权限规则（server `runtime/acp/acp-profiles.ts`）；
 * - acp：其他 ACP Agent，按它自己的模式名换算（同一文件的通用模式名偏好），只给通用说明。
 */

/** 从严到宽，与会话里的确认方式同序。 */
export const PERMISSION_MODES = ["readonly", "ask", "auto", "full"] as const satisfies readonly RuntimeApprovalMode[];

/** 写实说明的三个方面。 */
export const PERMISSION_ASPECTS = ["files", "commands", "network"] as const;

export type PermissionProfile = "codex" | "claude" | "agy" | "opencode" | "acp";

/** 有逐项写实说明的四家；「执行与安全」按这个顺序分列，其余 Agent 只给通用说明。 */
export const DETAILED_PROFILES = ["codex", "claude", "agy", "opencode"] as const;

export type DetailedProfile = (typeof DETAILED_PROFILES)[number];

/** 四套逐项说明各自对应的 Agent。 */
const PROFILE_AGENT_IDS: Readonly<Record<DetailedProfile, string>> = {
  codex: "codex",
  claude: "claude-code",
  agy: "agy",
  opencode: "opencode",
};

/** 分列表的列头：对应 Agent 的名字（产品名，不翻译；名字只在 known-agents 里写一份）。 */
export function profileName(profile: DetailedProfile): string {
  const agentId = PROFILE_AGENT_IDS[profile];
  return knownAgentName(agentId) ?? agentId;
}

export function isDetailedProfile(profile: PermissionProfile): profile is DetailedProfile {
  return (DETAILED_PROFILES as readonly string[]).includes(profile);
}

/** 这家 Agent 的权限效果按哪一套说明。 */
export function permissionProfileOf(agent: { id: string; channel?: AgentChannel | null }): PermissionProfile {
  if (agent.id === "codex" || agent.channel === "codex-app-server") return "codex";
  if (agent.id === "claude-code" || agent.channel === "claude-sdk") return "claude";
  if (agent.id === "agy") return "agy";
  if (agent.id === "opencode") return "opencode";
  return "acp";
}
