import { useSearch } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { RouteLoading } from "../../../app/pages/BootScreens.js";
import { RequirementsPage, type RequirementsSearch } from "../../requirements/RequirementsPage.js";
import { LarkRequirementsPage } from "./LarkRequirementsPage.js";
import { boardParamFromSearch, readBoardChoice, writeBoardChoice, type BoardSource, type LarkBoardSearch } from "./model.js";
import { useBoardSource } from "./queries.js";

/**
 * 需求页按看板来源选页面（需求 4.3、D3）：项目接了 Lark 看板、且地址或本机记住的是 Lark 看板时显示 Lark 看板，否则是 SuDuo 看板（行为不变）。
 * 想看 Lark 看板但还不知道项目有没有接时先显示加载，免得先闪一下 SuDuo 看板。
 * 地址上带了来源（从详情页的面包屑 / Esc、链接进来）且与本机记住的不同：照地址显示，并记下来——讨论列表、会话列表、悬浮入口
 * 都按记住的那个筛，不记的话页面是 Lark 看板、列表却按 SuDuo 筛（X7 复核 M1）。
 * 只在地址上的来源「新到」时记一次（X7 复核 H1）：点切换时先记下新选择、地址稍后才变，那一刻地址上还是旧的来源，不能拿它写回去；
 * 别的标签页改了记住的选择也不写回（否则两个标签页互相改写停不下来）。
 */
export function RequirementsBoardRoute({ projectId }: { projectId: string }) {
  const search = useSearch({ strict: false }) as RequirementsSearch & LarkBoardSearch;
  const param = boardParamFromSearch(search as Record<string, unknown>);
  const source = useBoardSource(projectId, param);
  const { available, pending } = source;
  /** 已经按它记过的地址来源；地址上没有来源时清掉，下次带着来源回来再记。 */
  const adopted = useRef<BoardSource | undefined>(undefined);
  useEffect(() => {
    if (param === undefined) {
      adopted.current = undefined;
      return;
    }
    if (pending || !available || adopted.current === param) return;
    adopted.current = param;
    if (readBoardChoice(projectId) !== param) writeBoardChoice(projectId, param);
  }, [param, pending, available, projectId]);
  if (source.pending) return <RouteLoading />;
  if (source.source === "lark" && source.board !== null) return <LarkRequirementsPage projectId={projectId} config={source.board} />;
  return <RequirementsPage projectId={projectId} />;
}
