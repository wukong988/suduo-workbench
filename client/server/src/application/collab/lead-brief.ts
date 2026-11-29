import type { Locale } from "@suduo/client-contracts";
import { messagesFor } from "../../i18n/messages/index.js";
import { AGENT_CATALOG } from "../agents/catalog.js";

/**
 * 分工「主理 + 执行」（主理与执行 4.12 / 4.13，技术设计 4.6）：会话记着执行 Agent；主理说明进线程的开场说明
 * （建线程与重建线程时），中途切换时附在下一条消息后面（只给 Agent）。画像摘要不写进说明——它会变，
 * 主理 Agent 派工前调 `suduo_agent_list` 拿最新的。
 */

/** 认得的、不是主理自己的执行 Agent（去重，保持顺序）；一个都没有 = 单独做。 */
export function leadWorkers(input: { workMode?: unknown; workerAgentIds?: unknown }, leadAgentId: string): string[] {
  if (input.workMode !== "lead" || !Array.isArray(input.workerAgentIds)) return [];
  const known = new Set(AGENT_CATALOG.map((agent) => agent.id));
  return [...new Set(input.workerAgentIds.filter((id): id is string => typeof id === "string" && id !== leadAgentId && known.has(id)))];
}

/** 主理说明（内置，按会话的语言）。 */
export function leadBrief(locale: Locale, workerAgentIds: readonly string[]): string {
  const lead = messagesFor(locale).acceptance.lead;
  return lead.brief(
    workerAgentIds.map((agentId) => {
      const agent = AGENT_CATALOG.find((item) => item.id === agentId);
      return agent === undefined ? agentId : lead.worker(agent.displayName, agentId);
    }),
  );
}

/** 关掉分工后附给 Agent 的一句。 */
export function leadOffNote(locale: Locale): string {
  return messagesFor(locale).acceptance.lead.off;
}

/** 执行 Agent 的显示名（配置表里没有的用 id）。 */
export function leadWorkerNames(workerAgentIds: readonly string[]): string[] {
  return workerAgentIds.map((agentId) => AGENT_CATALOG.find((item) => item.id === agentId)?.displayName ?? agentId);
}

/**
 * 主理 + 执行的会话第一条消息后面附的一行（分工优先级与零派工提醒 4.2）：开场说明里已有主理说明，这一行只是把分工再说一遍，
 * 和仓库里 CLAUDE.md 等文件的指令离得近，不容易被盖过。只给 Agent，账本里的消息照原样。
 */
export function leadFirstTurnNote(locale: Locale, workerAgentIds: readonly string[]): string {
  return messagesFor(locale).acceptance.lead.firstTurnNote(leadWorkerNames(workerAgentIds));
}

/** 开场说明后面附上主理说明。 */
export function withLeadBrief<T extends { developerInstructions?: string }>(setup: T, locale: Locale, workerAgentIds: readonly string[]): T {
  if (workerAgentIds.length === 0) return setup;
  return { ...setup, developerInstructions: [setup.developerInstructions ?? "", leadBrief(locale, workerAgentIds)].filter((text) => text !== "").join("\n\n") };
}
