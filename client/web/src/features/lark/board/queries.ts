import { infiniteQueryOptions, queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ProjectExternalBoardDto } from "@suduo/cloud-contracts";
import { useCallback, useState, useSyncExternalStore } from "react";
import { api } from "../../../api/client.js";
import { useCloudFeatureState } from "../../requirements/cloud-features.js";
import { readBoardChoice, subscribeBoardChoice, writeBoardChoice, type BoardSource } from "./model.js";

/**
 * Lark 看板的查询（需求看板接入 Lark X3）。键都在 `["lark", "project", projectId, …]` 下：
 * 推送 `external_board.changed` 时整组失效；断线重连后同样整组补拉。与 SuDuo 需求的 `["req", …]` 分开，SuDuo 需求有变化时不连带重读 Lark。
 */
export const larkBoardKeys = {
  projects: ["lark", "project"] as const,
  project: (projectId: string) => ["lark", "project", projectId] as const,
  config: (projectId: string) => ["lark", "project", projectId, "config"] as const,
  board: (projectId: string, view: string | undefined) => ["lark", "project", projectId, "board", view ?? null] as const,
  /** 这个项目各视图的看板数据。 */
  boards: (projectId: string) => ["lark", "project", projectId, "board"] as const,
  /** 这个项目各行（含旧表的行）的详情。 */
  records: (projectId: string) => ["lark", "project", projectId, "record"] as const,
  items: (projectId: string) => ["lark", "project", projectId, "items"] as const,
  record: (projectId: string, recordId: string, baseToken: string | undefined, tableId: string | undefined) =>
    ["lark", "project", projectId, "record", recordId, baseToken ?? null, tableId ?? null] as const,
  /** 一行的 Lark 评论（Lark 行评论需求 4.3）。 */
  comments: (projectId: string, recordId: string, baseToken: string | undefined, tableId: string | undefined) =>
    ["lark", "project", projectId, "comments", recordId, baseToken ?? null, tableId ?? null] as const,
  activity: (externalItemId: string) => ["lark", "item", externalItemId, "activity"] as const,
  /** 这一行上的共享对象与协作记录（AI 协作区，X5）。 */
  sharedItems: (externalItemId: string) => ["lark", "item", externalItemId, "shared-items"] as const,
  aiActivity: (externalItemId: string) => ["lark", "item", externalItemId, "ai-activity"] as const,
  /** 全部锚点的 SuDuo 动态（断线重连后补拉）。 */
  itemActivities: ["lark", "item"] as const,
};

/** 项目的外部看板配置（云端）：没接为 `{ board: null }`。 */
export function externalBoardConfigQuery(projectId: string) {
  return queryOptions({
    queryKey: larkBoardKeys.config(projectId),
    queryFn: () => api.externalBoard(projectId),
    staleTime: 60_000,
    retry: false,
  });
}

/**
 * 看板数据（需求 4.3、技术设计 K6）：打开时读；30 秒内不重读；页面开着且可见时每 60 秒刷新（标签页在后台时停）。
 * 读 Lark 失败不自动重试（限流、没权限、没登录重试也没用），由页面给出说明与动作。
 */
export function larkBoardQuery(projectId: string, view: string | undefined) {
  return queryOptions({
    queryKey: larkBoardKeys.board(projectId, view),
    queryFn: () => api.larkBoard(projectId, view === undefined ? {} : { view }),
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    retry: false,
  });
}

/** 项目的锚点（外部条目）：卡片上的 LK-n。 */
export function externalItemsQuery(projectId: string) {
  return queryOptions({
    queryKey: larkBoardKeys.items(projectId),
    queryFn: () => api.externalItems(projectId),
    staleTime: 30_000,
    retry: false,
  });
}

export function larkRecordQuery(projectId: string, recordId: string, at: { baseToken?: string | undefined; tableId?: string | undefined } = {}) {
  return queryOptions({
    queryKey: larkBoardKeys.record(projectId, recordId, at.baseToken, at.tableId),
    queryFn: () =>
      api.larkRecord(projectId, recordId, {
        ...(at.baseToken === undefined ? {} : { baseToken: at.baseToken }),
        ...(at.tableId === undefined ? {} : { tableId: at.tableId }),
      }),
    staleTime: 30_000,
    retry: false,
  });
}

/**
 * 一行的 Lark 评论（Lark 行评论需求 4.3）：打开时读；30 秒内不重读；页面开着且可见时每 60 秒刷新（同看板）。
 * 读不到不自动重试（没权限、没登录重试也没用），由评论区说明。
 */
export function larkRecordCommentsQuery(projectId: string, recordId: string, at: { baseToken?: string | undefined; tableId?: string | undefined } = {}) {
  return queryOptions({
    queryKey: larkBoardKeys.comments(projectId, recordId, at.baseToken, at.tableId),
    queryFn: () =>
      api.larkRecordComments(projectId, recordId, {
        ...(at.baseToken === undefined ? {} : { baseToken: at.baseToken }),
        ...(at.tableId === undefined ? {} : { tableId: at.tableId }),
      }),
    staleTime: 30_000,
    // 读不到（缺权限、没登录……）时不再定时去碰 Lark，等人刷新或重新登录（独立复核低-11）。
    refetchInterval: (query) => (query.state.status === "error" ? false : 60_000),
    refetchIntervalInBackground: false,
    retry: false,
  });
}

/** SuDuo 动态（审计），最新在前，游标翻页。 */
export function externalItemActivityQuery(externalItemId: string) {
  return infiniteQueryOptions({
    queryKey: larkBoardKeys.activity(externalItemId),
    queryFn: ({ pageParam }) => api.externalItemActivity(externalItemId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    staleTime: 30_000,
  });
}

/** 手动刷新：跳过本机 30 秒缓存，直接以本人身份重读 Lark，结果写回当前视图的查询。 */
export function useRefreshLarkBoard(projectId: string, view: string | undefined) {
  const queryClient = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      // 同一个查询键、换成跳过缓存的读法：成功写回数据，失败落到查询的错误状态，由页面按状态说明。
      await queryClient.fetchQuery({
        ...larkBoardQuery(projectId, view),
        queryFn: () => api.larkBoard(projectId, { refresh: true, ...(view === undefined ? {} : { view }) }),
        staleTime: 0,
      });
    } catch {
      // 错误已在查询状态里。
    } finally {
      setRefreshing(false);
    }
    void queryClient.invalidateQueries({ queryKey: larkBoardKeys.items(projectId) });
  }, [projectId, queryClient, view]);
  return { refresh, refreshing };
}

/**
 * 需求页现在看哪个看板（需求 D3、R2）：云端支持外部看板（`external_board_v1`）且项目接了 Lark 看板时才有得选；
 * 地址上的来源（`boardParamFromSearch`）优先，没有就用本机记住的选择；项目没接 Lark 看板时一律是 SuDuo 看板。
 * `pending`：想看 Lark 看板、但还不知道项目有没有接（避免先闪一下 SuDuo 看板再换）。
 */
export function useBoardSource(projectId: string, param: "lark" | "suduo" | undefined) {
  const feature = useCloudFeatureState("external_board_v1");
  // 还没选项目（projectId 为空串）时不查（会话页在项目载入前也会调用，X5）。
  const config = useQuery({ ...externalBoardConfigQuery(projectId), enabled: feature.supported && projectId !== "" });
  const remembered = useSyncExternalStore(subscribeBoardChoice, () => readBoardChoice(projectId), () => "suduo" as BoardSource);
  const board: ProjectExternalBoardDto | null = feature.supported ? (config.data?.board ?? null) : null;
  const wanted: BoardSource = param ?? remembered;
  const pending = wanted === "lark" && (feature.pending || (feature.supported && config.isPending));
  const remember = useCallback((choice: BoardSource) => writeBoardChoice(projectId, choice), [projectId]);
  return {
    /** 有得选（显示切换）。 */
    available: board !== null,
    source: board === null ? ("suduo" as const) : wanted,
    board,
    pending,
    /** 本机记住的选择（地址上的来源与它不同时，需求页会把地址上的记下来，X7 复核 M1）。 */
    remembered,
    remember,
  };
}
