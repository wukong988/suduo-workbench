import { useSearch } from "@tanstack/react-router";
import { useEffect } from "react";
import { RouteLoading } from "../../../app/pages/BootScreens.js";
import { RequirementsPage, type RequirementsSearch } from "../../requirements/RequirementsPage.js";
import { LarkRequirementsPage } from "./LarkRequirementsPage.js";
import { boardParamFromSearch, type LarkBoardSearch } from "./model.js";
import { useBoardSource } from "./queries.js";

/**
 * 需求页按看板来源选页面（需求 4.3、D3）：项目接了 Lark 看板、且地址或本机记住的是 Lark 看板时显示 Lark 看板，否则是 SuDuo 看板（行为不变）。
 * 想看 Lark 看板但还不知道项目有没有接时先显示加载，免得先闪一下 SuDuo 看板。
 * 地址上带了来源（从详情页的面包屑 / Esc、链接进来）且与本机记住的不同：照地址显示，并记下来——讨论列表、会话列表、悬浮入口
 * 都按记住的那个筛，不记的话页面是 Lark 看板、列表却按 SuDuo 筛（X7 复核 M1）。
 */
export function RequirementsBoardRoute({ projectId }: { projectId: string }) {
  const search = useSearch({ strict: false }) as RequirementsSearch & LarkBoardSearch;
  const param = boardParamFromSearch(search as Record<string, unknown>);
  const source = useBoardSource(projectId, param);
  const { available, pending, remembered, remember } = source;
  useEffect(() => {
    if (param === undefined || pending || !available || param === remembered) return;
    remember(param);
  }, [param, pending, available, remembered, remember]);
  if (source.pending) return <RouteLoading />;
  if (source.source === "lark" && source.board !== null) return <LarkRequirementsPage projectId={projectId} config={source.board} />;
  return <RequirementsPage projectId={projectId} />;
}
