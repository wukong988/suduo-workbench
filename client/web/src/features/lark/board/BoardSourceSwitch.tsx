import { useNavigate, useSearch } from "@tanstack/react-router";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { cn } from "@/lib/utils";
import { useT } from "../../../i18n/provider.js";
import type { RequirementsSearch } from "../../requirements/RequirementsPage.js";
import { boardParamFromSearch, type BoardSource, type LarkBoardSearch } from "./model.js";
import { useBoardSource } from "./queries.js";

/**
 * 需求页顶部「SuDuo 看板 ｜ Lark 看板」切换（需求 4.3、D3、R2）：只在云端支持外部看板、且项目接了 Lark 看板时出现。
 * 切换是个人的视图选择：写进地址（Lark 看板时 `board=lark`）并按项目记在本机，同事看哪个互不影响。
 * 切换时只保留「看板 / 列表」视图，两个看板各自的筛选与速览不带过去。
 */
export function BoardSourceSwitch({ projectId, className }: { projectId: string; className?: string }) {
  const t = useT();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as RequirementsSearch & LarkBoardSearch;
  const source = useBoardSource(projectId, boardParamFromSearch(search as Record<string, unknown>));
  if (!source.available) return null;
  const change = (next: BoardSource) => {
    // 地址与本机记住的不一致时（地址上带了来源），点当前显示的那个也照样记下、写进地址（X7 复核 M1），不是点了没反应。
    if (next === source.source && next === source.remembered) return;
    source.remember(next);
    void navigate({
      to: "/p/$projectId/requirements",
      params: { projectId },
      search: (previous: RequirementsSearch & LarkBoardSearch) =>
        ({
          ...(previous.view === undefined ? {} : { view: previous.view }),
          ...(next === "lark" ? { board: "lark" } : {}),
        }) as RequirementsSearch & LarkBoardSearch,
    });
  };
  return (
    <SegmentedControl<BoardSource>
      className={cn("shrink-0", className)}
      size="sm"
      aria-label={t.larkBoard.source.label}
      data-testid="board-source-switch"
      value={source.source}
      onValueChange={change}
      options={[
        { value: "suduo", label: t.larkBoard.source.suduo },
        { value: "lark", label: t.larkBoard.source.lark },
      ]}
    />
  );
}
