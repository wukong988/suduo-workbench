import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import type { AgentDto, SaveWorkModePresetRequest, WorkModePresetDto } from "@suduo/client-contracts";
import { api } from "../../api/client.js";
import { reportFailure } from "../../feedback/report.js";
import type { Messages } from "../../i18n/messages/index.js";
import { useT } from "../../i18n/provider.js";

/** 本机保存的分工组合与默认分工（分工组合需求 R1）。 */
export const workModePresetsQuery = queryOptions({
  queryKey: ["work-mode-presets"] as const,
  queryFn: () => api.workModePresets(),
  staleTime: 30_000,
  retry: false,
});

/** 能放进组合的：这个版本能驱动、没停用、这台电脑上装了（没就绪的也算）。 */
export function isSelectable(agent: AgentDto): boolean {
  return agent.runtimeAvailable && agent.enabled && agent.status !== "not_installed";
}

/**
 * 能当执行 Agent 的：这个版本能驱动、没停用、不是主理自己、这台电脑上装了。装了但没就绪的（没登录、版本过低、检测出错）
 * 也列出来，旁边写明（需求 4.12）；压根没装的不列，免得一排「没就绪」。
 */
export function workerCandidates(agents: readonly AgentDto[], leadAgentId: string): AgentDto[] {
  return agents.filter((agent) => isSelectable(agent) && agent.id !== leadAgentId);
}

/** 组合里某家 Agent 现在为什么用不了：没装（含列表里没有）、已停用、其他。 */
export function unavailableLabel(
  agentId: string,
  agents: readonly AgentDto[],
  nameOf: (id: string) => string,
  text: Messages["acceptance"]["workMode"]["presets"]["unavailable"],
): string {
  const found = agents.find((agent) => agent.id === agentId);
  const name = nameOf(agentId);
  if (found === undefined || found.status === "not_installed") return text.notInstalled(name);
  if (!found.enabled) return text.disabled(name);
  return text.unavailable(name);
}

/** 组合的显示名：有起名就用起的名字，没有就按主理与执行拼出自动名。 */
export function presetLabel(
  preset: Pick<WorkModePresetDto, "name" | "leadAgentId" | "workerAgentIds">,
  nameOf: (agentId: string) => string,
  t: Messages,
): string {
  const custom = preset.name.trim();
  if (custom !== "") return custom;
  return t.acceptance.workMode.presets.autoName(nameOf(preset.leadAgentId), preset.workerAgentIds.map(nameOf));
}

/** 找主理相同、执行 Agent 作为集合相等（不看顺序）的第一组；没有返回 null。 */
export function matchPreset(
  presets: readonly WorkModePresetDto[],
  leadAgentId: string,
  workerAgentIds: readonly string[],
): WorkModePresetDto | null {
  const target = new Set(workerAgentIds);
  return (
    presets.find((preset) => {
      if (preset.leadAgentId !== leadAgentId) return false;
      const members = new Set(preset.workerAgentIds);
      if (members.size !== target.size) return false;
      for (const id of target) {
        if (!members.has(id)) return false;
      }
      return true;
    }) ?? null
  );
}

/** 组合里各家 Agent 现在能不能用：主理是否能用、能用的执行 Agent（保持组合顺序）与被跳过的执行 Agent。 */
export function presetAvailability(
  preset: Pick<WorkModePresetDto, "leadAgentId" | "workerAgentIds">,
  agents: readonly AgentDto[],
): { leadUsable: boolean; workerAgentIds: string[]; skipped: string[] } {
  const lead = agents.find((agent) => agent.id === preset.leadAgentId);
  const leadUsable = lead !== undefined && isSelectable(lead);
  const usableWorkers = new Set(workerCandidates(agents, preset.leadAgentId).map((agent) => agent.id));
  const workerAgentIds: string[] = [];
  const skipped: string[] = [];
  for (const id of preset.workerAgentIds) {
    if (usableWorkers.has(id)) workerAgentIds.push(id);
    else skipped.push(id);
  }
  return { leadUsable, workerAgentIds, skipped };
}

/** 分工组合的增删改与设默认：成功后直接写回缓存，失败走动作级提示。 */
export function useWorkModePresetMutations() {
  const queryClient = useQueryClient();
  const text = useT().acceptance.workMode.presets;

  const create = useMutation({
    mutationFn: (body: SaveWorkModePresetRequest) => api.createWorkModePreset(body),
    onSuccess: (next) => queryClient.setQueryData(workModePresetsQuery.queryKey, next),
    onError: (cause) => reportFailure(cause, { surface: "action", title: text.saveFailed }),
  });

  const update = useMutation({
    mutationFn: ({ presetId, body }: { presetId: string; body: SaveWorkModePresetRequest }) =>
      api.updateWorkModePreset(presetId, body),
    onSuccess: (next) => queryClient.setQueryData(workModePresetsQuery.queryKey, next),
    onError: (cause) => reportFailure(cause, { surface: "action", title: text.saveFailed }),
  });

  const remove = useMutation({
    mutationFn: (presetId: string) => api.deleteWorkModePreset(presetId),
    onSuccess: (next) => queryClient.setQueryData(workModePresetsQuery.queryKey, next),
    onError: (cause) => reportFailure(cause, { surface: "action", title: text.deleteFailed }),
  });

  const setDefault = useMutation({
    mutationFn: (presetId: string | null) => api.setDefaultWorkMode({ presetId }),
    onSuccess: (next) => queryClient.setQueryData(workModePresetsQuery.queryKey, next),
    onError: (cause) => reportFailure(cause, { surface: "action", title: text.setDefaultFailed }),
  });

  return { create, update, remove, setDefault };
}
