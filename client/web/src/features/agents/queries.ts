import { queryOptions, type QueryClient } from "@tanstack/react-query";
import type { AgentDto, AgentListDto, AgentStatus } from "@suduo/client-contracts";
import { api } from "../../api/client.js";

export const localAgentsKey = ["local-agents"] as const;

/**
 * 本机 AI Agent 的列表与状态（多 Agent，ADR-0014）。服务端不等检测、先回「检测中」，
 * 这里在还有没检测完的 Agent 时每秒轮询一次，把状态补上。
 */
export const localAgentsQuery = queryOptions({
  queryKey: localAgentsKey,
  queryFn: () => api.listLocalAgents(),
  staleTime: 30_000,
  refetchInterval: (query) => (query.state.data?.agents.some((agent) => agent.status === "checking") === true ? 1_000 : false),
});

/** 一家 Agent 有了新的检测结果（提示卡、详情页的自动检测）：写回列表缓存，各处的状态跟着变。 */
export function putLocalAgent(queryClient: QueryClient, agent: AgentDto): void {
  queryClient.setQueryData<AgentListDto>(localAgentsKey, (list) =>
    list === undefined ? list : { ...list, agents: list.agents.map((item) => (item.id === agent.id ? agent : item)) },
  );
}

export const agentModelsQuery = (agentId: string) =>
  queryOptions({
    queryKey: ["agent-models", agentId] as const,
    queryFn: () => api.agentModels(agentId),
    staleTime: 5 * 60_000,
  });

/**
 * 跑不起来的状态（A3，D4 / R6）：没装、版本过低。只有这两种不能开工；「需要登录」「检测出错」「已安装」照样能开工
 * （开工处给提示卡与「仍然开工」，第一个回合认证失败时再引导，ADR-0004）。还在检测的先等检测完。
 */
const BLOCKED: ReadonlySet<AgentStatus> = new Set(["not_installed", "version_unsupported", "checking"]);

/** 能开工：接上了、没停用、不是跑不起来的状态（还在检测的除外）。 */
export function isUsable(agent: AgentDto): boolean {
  return agent.runtimeAvailable && agent.enabled && !BLOCKED.has(agent.status);
}

/** 开工前要提示的状态（A3，需求 4.5）：没装、版本过低、需要登录、检测出错。就绪、已安装（ACP 开工前只知道这一步）不提示。 */
const ATTENTION: ReadonlySet<AgentStatus> = new Set(["not_installed", "version_unsupported", "auth_required", "error"]);

export function needsAttention(agent: AgentDto): boolean {
  return ATTENTION.has(agent.status);
}

/** 能「仍然开工」：要提示但不是跑不起来的那两种（没装、版本过低时没有「仍然开工」）。 */
export function canStartAnyway(agent: AgentDto): boolean {
  return needsAttention(agent) && isUsable(agent);
}

/**
 * 开工时默认选哪家（R10，用户已确认）：设置里的默认 Agent；它不能开工（没装、版本过低、停用）时选第一家就绪的，
 * 没有就绪的再选第一家能开工的。对话框里改选只作用于这一次，不记「上次用的」。
 */
export function preferredAgent(agents: readonly AgentDto[], defaultAgentId: string): AgentDto | null {
  const usable = agents.filter(isUsable);
  return usable.find((agent) => agent.id === defaultAgentId) ?? usable.find((agent) => agent.status === "ready") ?? usable[0] ?? null;
}
