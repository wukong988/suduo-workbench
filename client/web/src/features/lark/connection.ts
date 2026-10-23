import { queryOptions, useQuery, type QueryClient } from "@tanstack/react-query";
import { REQUIRED_LARK_SCOPES, type LarkConnectionDto, type LarkScope, type LarkSite } from "@suduo/client-contracts";
import { api } from "../../api/client.js";
import type { Messages } from "../../i18n/messages/index.js";
import { roomKeys } from "../rooms/keys.js";

/**
 * Lark 连接状态（需求看板接入 Lark X2；需求 11.2）：设置 › Lark、各处就地登录（LarkGate）、侧栏提醒点与一次性提醒共用一份查询。
 * 从浏览器授权回来聚焦窗口时重取（本机请求，很轻）；每 5 分钟兜底刷新一次，续期失败转「需要重新登录」时各处跟上。
 */
export const larkKeys = {
  /** 本机以 Lark 身份读到的一切（连接状态、看板、行详情、锚点、SuDuo 动态……）都在这个前缀下。 */
  all: ["lark"] as const,
  connection: ["lark", "connection"] as const,
};

/**
 * 以谁的 Lark 身份读到的、或 Lark 里的内容可能整体变了（换了账号、退出、改了应用、写了 Lark、接入 / 断开看板；X7 复核 M3）：
 * `["lark", …]` 整组与提案预览（也是以你本人的身份读的）一起重读，免得看板、横幅、提案预览还停在上一个账号或写入前。
 * 只重取正在显示的查询，其余下次用到时再读。
 */
export function invalidateLarkData(queryClient: QueryClient): Promise<void> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: larkKeys.all }),
    queryClient.invalidateQueries({ queryKey: roomKeys.proposalPreviews }),
  ]).then(() => undefined);
}

export const larkConnectionQuery = queryOptions({
  queryKey: larkKeys.connection,
  queryFn: () => api.larkConnection(),
  staleTime: 30_000,
  retry: false,
  refetchInterval: 5 * 60_000,
});

export function useLarkConnection() {
  return useQuery(larkConnectionQuery);
}

/**
 * 设置导航（与侧栏「设置」）上的提醒点（需求 11.2 提醒规则）：应用有问题为 danger；需要重新登录、缺少权限、
 * 讨论里有人 @ 了你的 Agent 而这台电脑读不到那一行（X5）为 warning；「未设置应用」本身不提醒（没打算用 Lark 的人不该被打扰）。
 */
export function larkAlert(connection: LarkConnectionDto | undefined): "danger" | "warning" | null {
  if (connection === undefined) return null;
  if (connection.kind === "app_error") return "danger";
  if (connection.kind === "needs_relogin") return "warning";
  if ((connection.roomTaskNotice ?? null) !== null) return "warning";
  if (connection.kind === "signed_in" && missingRequiredScopes(connection).length > 0) return "warning";
  return null;
}

/**
 * 缺的必需权限（不含可选的评论权限，Lark 行评论需求 D5）：设置导航的提醒点与「已登录」的颜色只看它——
 * 不用评论的团队不该一直看到提醒；可选的缺了在设置的权限清单里逐项列出。
 */
export function missingRequiredScopes(connection: Pick<LarkConnectionDto, "missingScopes">): LarkScope[] {
  return connection.missingScopes.filter((scope) => (REQUIRED_LARK_SCOPES as readonly string[]).includes(scope));
}

/** 权限名清单（复制给管理员用）。 */
export function scopeChecklist(scopes: readonly LarkScope[], t: Messages): string {
  return scopes.map((scope) => `${scope}  ${t.lark.scopes[scope].label}`).join("\n");
}

/** 没有应用时开发者后台的入口（按站点）。 */
export function larkConsoleHome(site: LarkSite): string {
  return site === "feishu" ? "https://open.feishu.cn/app" : "https://open.larksuite.com/app";
}
