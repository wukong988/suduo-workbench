import { infiniteQueryOptions, queryOptions, type QueryClient } from "@tanstack/react-query";
import type { OpsAccountDto, ProjectRole, RequirementsEventDto } from "@suduo/cloud-contracts";
import { api } from "../../api/client.js";
import { isRemoteRouteMissing } from "../project-members/access.js";

/**
 * 运维账号的查询（团队运维账号 4.1–4.5，技术设计 4.5、4.7）。键不挂在需求下：需求变化时不必重取。
 * 账号列表与使用记录都在 `["ops-accounts", 项目]` 下，`ops_accounts.changed` 到来时整组重取。
 */
export const opsAccountKeys = {
  all: ["ops-accounts"] as const,
  project: (projectId: string) => ["ops-accounts", projectId] as const,
  /**
   * 列表的形状随角色变（管理员带分配与统计、成员只有分配给自己的）：角色进键，升降角色后不会拿旧形状的数据当新角色用。
   */
  list: (projectId: string, role: ProjectRole | undefined) => ["ops-accounts", projectId, "list", role ?? "legacy"] as const,
  usageAll: (projectId: string) => ["ops-accounts", projectId, "usage"] as const,
  usage: (projectId: string, filters: OpsUsageFilters) => ["ops-accounts", projectId, "usage", filters.accountId ?? "", filters.userId ?? ""] as const,
  transport: ["ops-transport"] as const,
};

export interface OpsUsageFilters {
  accountId?: string;
  userId?: string;
}

/** 账号列表；较早的云端没有这个接口时为 `legacy`。 */
export type OpsAccountsData = { legacy: true } | { legacy: false; items: OpsAccountDto[] };

export function opsAccountsQuery(projectId: string, role: ProjectRole | undefined) {
  return queryOptions({
    queryKey: opsAccountKeys.list(projectId, role),
    queryFn: async (): Promise<OpsAccountsData> => {
      try {
        return { legacy: false, items: (await api.listOpsAccounts(projectId)).items };
      } catch (cause) {
        if (isRemoteRouteMissing(cause)) return { legacy: true };
        throw cause;
      }
    },
    staleTime: 30_000,
  });
}

/**
 * 云端看到的链路（K13）。还没取到、取不到时凭据字段一律置灰（不知道是不是加密链路就不让填、不发凭据），取不到时给「重试」。
 */
export const opsTransportQuery = queryOptions({
  queryKey: opsAccountKeys.transport,
  queryFn: () => api.getOpsTransport(),
  staleTime: 60_000,
  // 取不到时界面给「重试」，不自动重试（免得凭据字段长时间停在「正在确认」）。
  retry: false,
});

const USAGE_PAGE_SIZE = 30;

/** 使用记录：新的在前，游标翻页；成员只拿得到自己的（云端过滤）。 */
export function opsUsageQuery(projectId: string, filters: OpsUsageFilters) {
  return infiniteQueryOptions({
    queryKey: opsAccountKeys.usage(projectId, filters),
    queryFn: ({ pageParam }) =>
      api.listOpsUsage(projectId, {
        limit: USAGE_PAGE_SIZE,
        ...(pageParam === null ? {} : { cursor: pageParam }),
        ...(filters.accountId === undefined ? {} : { accountId: filters.accountId }),
        ...(filters.userId === undefined ? {} : { userId: filters.userId }),
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    staleTime: 10_000,
  });
}

/**
 * 推来 `ops_accounts.changed`（账号、分配、改密码、删除；含移出成员时自动取消的分配）或成员变动：这个项目的账号列表与使用记录重取。
 * 自己查看密码、测试连接后由调用方重取（那两种不推事件）。
 */
export function onOpsAccountsChanged(queryClient: QueryClient, event: Pick<RequirementsEventDto, "projectId">): void {
  void queryClient.invalidateQueries({ queryKey: opsAccountKeys.project(event.projectId) });
}
