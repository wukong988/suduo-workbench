import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import type { AgentListDto, AgentSettingDto, McpServerDto, SettingsDto, UpdateSettingsRequest } from "@suduo/client-contracts";
import { api } from "../../api/client.js";
import { reportFailure } from "../../feedback/report.js";
import { currentLocale } from "../../i18n/locale.js";
import { messagesFor, type Messages } from "../../i18n/messages/index.js";
import { useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import { localAgentsKey } from "../agents/queries.js";

/**
 * 设置页的数据层（技术设计 §9.2：`['settings', section]`）。
 * 各分组共用同一份缓存：进入分组零等待，分组导航的异常红点也读同一份数据。
 * 开关类改动先改界面，失败回滚并提示「未能保存 · 重试」（§6.3）。
 */
export const settingsKeys = {
  local: ["settings", "local"] as const,
  model: ["settings", "model"] as const,
  codexModels: ["settings", "model", "list"] as const,
  codexAccount: ["settings", "model", "account"] as const,
  workspace: ["settings", "workspace"] as const,
  skills: ["settings", "skills"] as const,
  skillCatalog: (localProjectId: string) => ["settings", "skills", "catalog", localProjectId] as const,
  mcp: ["settings", "mcp"] as const,
  /** 我的能力（能力层一期 C1-4）。 */
  capabilities: ["settings", "capabilities"] as const,
  /** 与首启向导的环境检查共用。 */
  doctor: ["doctor"] as const,
  serviceHealth: (baseUrl: string) => ["settings", "diagnostics", "service", baseUrl] as const,
  networkHealth: ["settings", "diagnostics", "network"] as const,
  /** 远程访问（隧道状态与设备/操作记录/访问密钥）。 */
  remoteAccess: ["settings", "remote-access"] as const,
  remoteAccessDevices: ["settings", "remote-access", "devices"] as const,
  remoteAccessKey: ["settings", "remote-access", "key"] as const,
};

/** 本机运行时设置：审批档、自动存档、个人 Skills 目录、出网代理。 */
export const localSettingsQuery = queryOptions({
  queryKey: settingsKeys.local,
  queryFn: () => api.getSettings(),
  staleTime: 30_000,
});

/** 0.11.0 写进 Codex 配置的服务商项（迁移提示）与 Codex 配置里的全局默认模型（A2 起 SuDuo 不再写 Codex 的配置）。 */
export const modelProviderQuery = queryOptions({
  queryKey: settingsKeys.model,
  queryFn: () => api.modelProvider(),
  staleTime: 30_000,
  retry: false,
});

/** Codex 的登录方式（用 ChatGPT 账号登录，桌面应用 D2）。每次起一个临时 Codex 进程读，不频繁刷新。 */
export const codexAccountQuery = queryOptions({
  queryKey: settingsKeys.codexAccount,
  queryFn: () => api.codexAccount(),
  staleTime: 30_000,
  retry: false,
  // 每读一次要起一个 Codex 进程：从浏览器授权回来聚焦窗口时不重取，登录结果由轮询负责。
  refetchOnWindowFocus: false,
});

/** 各家 Agent 的设置（默认 Agent、启用、并发）；与「AI Agent」分组共用缓存。 */
export const agentSettingsQuery = queryOptions({
  queryKey: ["agent-settings"] as const,
  queryFn: () => api.agentSettings(),
  staleTime: 30_000,
  retry: false,
});

/** Codex 官方模型清单；拿得到即说明 Codex 现在的接入能用。 */
/**
 * 用当前接入「检测」一次（A2：用 SuDuo 保管的 Key 时只拉一次模型列表，不发对话请求）。键里带接入方式、掩码与地址，
 * 换了 Key 或地址就是新的一次；Codex「接入」块的状态胶囊在用 SuDuo 保管的 Key 时按它显示。
 */
export function agentAccessCheckQuery(setting: Pick<AgentSettingDto, "id" | "access" | "keyMasked" | "baseUrl">) {
  return queryOptions({
    queryKey: ["agent-access-check", setting.id, setting.access, setting.keyMasked, setting.baseUrl] as const,
    queryFn: () => api.checkAgentAccess(setting.id),
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

export const codexModelsQuery = queryOptions({
  queryKey: settingsKeys.codexModels,
  queryFn: () => api.codexModels(),
  staleTime: 60_000,
  retry: false,
});

/** 代码目录映射（带只读的可用性复验）。 */
export const workspaceMappingsQuery = queryOptions({
  queryKey: settingsKeys.workspace,
  queryFn: async () => (await api.listRequirementsMappingsVerified()).items,
  staleTime: 15_000,
});

export const globalSkillsQuery = queryOptions({
  queryKey: settingsKeys.skills,
  queryFn: () => api.globalSkills(),
  staleTime: 30_000,
  retry: false,
});

export function skillCatalogQuery(localProjectId: string) {
  return queryOptions({
    queryKey: settingsKeys.skillCatalog(localProjectId),
    queryFn: async () => (await api.skillCatalog(localProjectId)).items,
    staleTime: 30_000,
    retry: false,
  });
}

export const mcpServersQuery = queryOptions({
  queryKey: settingsKeys.mcp,
  queryFn: () => api.listMcpServers(),
  staleTime: 15_000,
  retry: false,
});

/** 我的能力（SuDuo 托管的 MCP 与 Skills）与支持矩阵的列。 */
export const capabilitiesQuery = queryOptions({
  queryKey: settingsKeys.capabilities,
  queryFn: () => api.listCapabilities(),
  staleTime: 15_000,
  retry: false,
});

export const doctorQuery = queryOptions({
  queryKey: settingsKeys.doctor,
  queryFn: () => api.runDoctor(),
  staleTime: 60_000,
  retry: false,
});

export function serviceHealthQuery(baseUrl: string) {
  return queryOptions({
    queryKey: settingsKeys.serviceHealth(baseUrl),
    queryFn: () => api.testRequirementsSettings(baseUrl),
    staleTime: 30_000,
    retry: false,
  });
}

/** 用已保存的代理试连模型服务（不带草稿）。 */
export const networkHealthQuery = queryOptions({
  queryKey: settingsKeys.networkHealth,
  queryFn: () => api.testProxySettings({}),
  staleTime: 30_000,
  retry: false,
});

/** 远程访问状态（Cloudflare 隧道与 cloudflared）；由远程访问设置页按状态轮询刷新。 */
export const remoteAccessQuery = queryOptions({
  queryKey: settingsKeys.remoteAccess,
  queryFn: () => api.getRemoteAccess(),
  staleTime: 15_000,
  retry: false,
});

/** 已配对的远程设备与最近操作记录。 */
export const remoteAccessDevicesQuery = queryOptions({
  queryKey: settingsKeys.remoteAccessDevices,
  queryFn: () => api.listRemoteDevices(),
  staleTime: 15_000,
  retry: false,
});

/** 远程访问的 6 位访问密钥与暂停状态。 */
export const remoteAccessKeyQuery = queryOptions({
  queryKey: settingsKeys.remoteAccessKey,
  queryFn: () => api.getRemoteAccessKey(),
  staleTime: 15_000,
  retry: false,
});

type LocalPatch = Pick<UpdateSettingsRequest, "globalSkills" | "gitAutoCheckpointDefault" | "defaultApprovalMode">;

/**
 * 即时生效的本机设置（开关、单选）：先改界面，失败回滚并提示，可一键重试。
 * 代理这类多字段表单走保存条，不用这条。
 */
const LOCAL_UPDATE_KEY = ["settings", "local", "update"] as const;

export function useUpdateLocalSettings() {
  const queryClient = useQueryClient();
  const t = useT();
  // 连着改两项时两次请求并行：先发的那次晚回来（成功或失败）都不能盖掉后一次的结果。
  // 只有「最后一个还在路上的」改动才写缓存 / 回滚；其余的只在失败时重读服务端。
  const isLast = () => queryClient.isMutating({ mutationKey: LOCAL_UPDATE_KEY }) <= 1;
  const mutation = useMutation({
    mutationKey: LOCAL_UPDATE_KEY,
    mutationFn: (patch: LocalPatch) => api.updateSettings(patch),
    onMutate: async (patch) => {
      await queryClient.cancelQueries({ queryKey: settingsKeys.local });
      const before = queryClient.getQueryData<SettingsDto>(settingsKeys.local);
      if (before !== undefined) {
        queryClient.setQueryData<SettingsDto>(settingsKeys.local, { ...before, ...patch });
      }
      return { before };
    },
    onError: (cause, patch, context) => {
      if (!isLast()) void queryClient.invalidateQueries({ queryKey: settingsKeys.local });
      else if (context?.before !== undefined) queryClient.setQueryData(settingsKeys.local, context.before);
      reportFailure(cause, {
        surface: "action",
        id: "settings-local-update",
        title: t.settings.saveFailed,
        retry: () => mutation.mutate(patch),
      });
    },
    onSuccess: (next) => {
      if (isLast()) queryClient.setQueryData(settingsKeys.local, next);
    },
  });
  return mutation;
}

/** MCP 服务的启用开关：同样先改界面，失败回滚。 */
export function useToggleMcpServer() {
  const queryClient = useQueryClient();
  const t = useT();
  type Snapshot = { items: McpServerDto[]; statusAvailable: boolean };
  const mutation = useMutation({
    mutationFn: ({ name, enabled }: { name: string; enabled: boolean }) => api.updateMcpServer(name, { enabled }),
    onMutate: async ({ name, enabled }) => {
      await queryClient.cancelQueries({ queryKey: settingsKeys.mcp });
      const before = queryClient.getQueryData<Snapshot>(settingsKeys.mcp);
      if (before !== undefined) {
        queryClient.setQueryData<Snapshot>(settingsKeys.mcp, {
          ...before,
          items: before.items.map((item) => (item.name === name ? { ...item, enabled } : item)),
        });
      }
      return { before };
    },
    onError: (cause, variables, context) => {
      if (context?.before !== undefined) queryClient.setQueryData(settingsKeys.mcp, context.before);
      reportFailure(cause, {
        surface: "action",
        id: `mcp-toggle-${variables.name}`,
        title: t.settings.saveFailed,
        retry: () => mutation.mutate(variables),
      });
    },
    onSuccess: (result) => reportMcpWrite(result, t),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: settingsKeys.mcp });
    },
  });
  return mutation;
}

/** 列表里某一家的启用状态改成 enabled，其他家不动。 */
function withAgentEnabled(list: AgentListDto | undefined, agentId: string, enabled: boolean): AgentListDto | undefined {
  if (list === undefined) return undefined;
  return { ...list, agents: list.agents.map((agent) => (agent.id === agentId ? { ...agent, enabled } : agent)) };
}

/**
 * 某家 Agent 的启用开关（Agent 接入整合 A1；接口早已有，补上界面）：先改界面，失败回滚并提示。
 * 回滚只退这一家的 enabled（不拿整张列表的快照盖回去）：连续切了两家时，前一家失败不会把后一家也改回去。
 * 服务端改完会丢掉这一家的检测缓存，列表随后重新检测、刷新。
 */
export function useToggleAgentEnabled() {
  const queryClient = useQueryClient();
  const t = useT();
  const mutation = useMutation({
    mutationFn: ({ agentId, enabled }: { agentId: string; enabled: boolean }) =>
      api.updateAgentSettings({ agents: [{ id: agentId, enabled }] }),
    onMutate: async ({ agentId, enabled }) => {
      await queryClient.cancelQueries({ queryKey: localAgentsKey });
      const before = queryClient.getQueryData<AgentListDto>(localAgentsKey)?.agents.find((agent) => agent.id === agentId)?.enabled;
      queryClient.setQueryData<AgentListDto>(localAgentsKey, (list) => withAgentEnabled(list, agentId, enabled));
      return { before };
    },
    onError: (cause, variables, context) => {
      const before = context?.before;
      if (before !== undefined) {
        queryClient.setQueryData<AgentListDto>(localAgentsKey, (list) => withAgentEnabled(list, variables.agentId, before));
      }
      reportFailure(cause, {
        surface: "action",
        id: `agent-enabled-${variables.agentId}`,
        title: t.settings.saveFailed,
        retry: () => mutation.mutate(variables),
      });
    },
    onSuccess: (next) => queryClient.setQueryData(agentSettingsQuery.queryKey, next),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: localAgentsKey });
    },
  });
  return mutation;
}

/**
 * MCP 配置写入的结果告知：官方接口能一次写完时不打扰；
 * 改了连接方式时 Codex 只能分两步替换，需如实告诉用户出问题时怎么恢复。
 */
export function reportMcpWrite(result: { atomic: boolean }, t: Messages = messagesFor(currentLocale())): void {
  if (result.atomic) return;
  showMessage(t.settings.mcpWriteNotAtomic, "warning");
}
