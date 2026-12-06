/**
 * SuDuo 认识的本机 Agent（与本机服务的配置表 `server/src/application/agents/catalog.ts` 一一对应，
 * `server/test/agents-catalog.test.ts` 核对两边一致）。只用于不必等检测结果的地方：设置搜索、
 * 详情页在列表还没读到时的标题、「执行与安全」分列表的列头。名字是产品名，不翻译；前端只在这里写一份。
 */
export interface KnownAgent {
  id: string;
  name: string;
}

export const KNOWN_AGENTS: readonly KnownAgent[] = [
  { id: "codex", name: "Codex" },
  { id: "claude-code", name: "Claude Code" },
  { id: "opencode", name: "OpenCode" },
  { id: "agy", name: "Antigravity CLI" },
  { id: "copilot", name: "GitHub Copilot CLI" },
  { id: "cursor", name: "Cursor CLI" },
  { id: "qwen-code", name: "Qwen Code" },
  { id: "kimi-code", name: "Kimi Code" },
];

/** 已从配置表拿掉的 Agent：只为老会话、委派记录显示名字（Gemini CLI 官方停用，2026-12-06 拿掉）。 */
const RETIRED_AGENTS: readonly KnownAgent[] = [{ id: "gemini", name: "Gemini CLI" }];

export function knownAgentName(agentId: string): string | null {
  return (KNOWN_AGENTS.find((agent) => agent.id === agentId) ?? RETIRED_AGENTS.find((agent) => agent.id === agentId))?.name ?? null;
}
