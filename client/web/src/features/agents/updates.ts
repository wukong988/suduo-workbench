import { queryOptions, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { AgentUpdateDto, AgentUpdatesDto } from "@suduo/client-contracts";
import { useEffect, useRef } from "react";
import { api } from "../../api/client.js";
import { agentModelsQuery, localAgentsKey } from "./queries.js";

export const agentUpdatesKey = ["agent-updates"] as const;

/**
 * 各家 Agent 的版本与升级状态（需求「Agent 版本检查与一键升级」，ADR-0035）。
 * refresh：打开设置页时让本机服务在后台重查最新版本；那次先回缓存，所以还没查过的（latestCheckedAt 为 null）每 2 秒再取一次。
 * 有在升级的每秒取一次（看输出与结果）。
 */
export const agentUpdatesQuery = (refresh = false) =>
  queryOptions({
    queryKey: agentUpdatesKey,
    queryFn: () => api.agentUpdates(refresh),
    staleTime: 60_000,
    refetchInterval: (query) => {
      const agents = query.state.data?.agents ?? [];
      if (agents.some((agent) => agent.job?.state === "running")) return 1_000;
      if (refresh && agents.some((agent) => agent.latestKnownSource && agent.latestCheckedAt === null)) return 2_000;
      return false;
    },
  });

/** 写回列表缓存里的一家。 */
export function putAgentUpdate(queryClient: QueryClient, update: AgentUpdateDto): void {
  queryClient.setQueryData<AgentUpdatesDto>(agentUpdatesKey, (list) => {
    if (list === undefined) return { agents: [update] };
    const exists = list.agents.some((item) => item.agentId === update.agentId);
    return { agents: exists ? list.agents.map((item) => (item.agentId === update.agentId ? update : item)) : [...list.agents, update] };
  });
}

/** 一家的版本与升级状态；不能升级、没装的为 null。 */
export function useAgentUpdate(agentId: string, refresh = false): AgentUpdateDto | null {
  const updates = useQuery(agentUpdatesQuery(refresh));
  return updates.data?.agents.find((item) => item.agentId === agentId) ?? null;
}

export function useUpgradeAgent() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (agentId: string) => api.upgradeAgent(agentId),
    onSuccess: (update) => {
      putAgentUpdate(queryClient, update);
      void queryClient.invalidateQueries({ queryKey: agentUpdatesKey });
    },
  });
}

/**
 * 升级结束时（running → 结束）：重取 Agent 列表（版本变了）与这家的模型列表（Claude 升级后服务端已刷新，需求 R12），
 * 并回调一次（详情页提示「已升级」）。
 */
export function useUpgradeFinished(update: AgentUpdateDto | null, onFinished: (update: AgentUpdateDto) => void): void {
  const queryClient = useQueryClient();
  const previous = useRef<string | null>(null);
  const callback = useRef(onFinished);
  useEffect(() => {
    callback.current = onFinished;
  });
  const state = update?.job === null || update === null ? null : `${update.job.id}:${update.job.state}`;
  useEffect(() => {
    const before = previous.current;
    previous.current = state;
    if (update === null || update.job === null || before === null || state === null) return;
    if (!before.endsWith(":running") || before.split(":")[0] !== update.job.id || update.job.state === "running") return;
    void queryClient.invalidateQueries({ queryKey: localAgentsKey });
    void queryClient.invalidateQueries({ queryKey: agentModelsQuery(update.agentId).queryKey });
    callback.current(update);
  }, [queryClient, state, update]);
}
