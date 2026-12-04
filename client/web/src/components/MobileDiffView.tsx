import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownIcon, ArrowUpIcon, WrapTextIcon } from "lucide-react";
import { computeDiff, type DiffRow } from "../ui/diff.js";
import { DiffStat } from "../features/sessions/stream/TurnView.js";
import { useT } from "../i18n/provider.js";
import { cn } from "@/lib/utils";

export type MobileDiffViewProps = (
  | {
      mode: "diff";
      original: string;
      modified: string;
      path: string;
      truncated?: boolean;
    }
  | {
      mode: "patch";
      patch: string;
      path: string;
    }
) & {
  /** 由外层头部接管自动换行开关时传入；不传时由组件自身管理状态并在工具条渲染开关。 */
  wrap?: boolean;
  onWrapChange?: (wrap: boolean) => void;
};

interface DisplayRow {
  kind: "hunk" | "context" | "add" | "del";
  beforeLine: number | null;
  afterLine: number | null;
  text: string;
  /** 所属改动块序号（从 0 开始）；非改动行为 null。 */
  changeIndex: number | null;
}

interface ParsedDiffModel {
  rows: DisplayRow[];
  adds: number;
  dels: number;
  changeCount: number;
  largeFallback: boolean;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/;

/** 解析统一 diff 文本（patch 模式），还原旧 / 新行号、hunk 标题与改动块。 */
export function parseUnifiedPatch(patch: string): ParsedDiffModel {
  if (patch.trim() === "") {
    return { rows: [], adds: 0, dels: 0, changeCount: 0, largeFallback: false };
  }
  const rawLines = patch.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const baseRows: DiffRow[] = [];
  let beforeLine = 1;
  let afterLine = 1;
  let adds = 0;
  let dels = 0;

  for (const line of rawLines) {
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("new file mode ") ||
      line.startsWith("deleted file mode ") ||
      line.startsWith("\\ No newline at end of file")
    ) {
      continue;
    }
    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch !== null) {
      beforeLine = Number(hunkMatch[1]);
      afterLine = Number(hunkMatch[3]);
      baseRows.push({ kind: "hunk", beforeLine: null, afterLine: null, text: line });
      continue;
    }
    if (line.startsWith("+")) {
      adds += 1;
      baseRows.push({ kind: "add", beforeLine: null, afterLine, text: line.slice(1) });
      afterLine += 1;
      continue;
    }
    if (line.startsWith("-")) {
      dels += 1;
      baseRows.push({ kind: "del", beforeLine, afterLine: null, text: line.slice(1) });
      beforeLine += 1;
      continue;
    }
    const text = line.startsWith(" ") ? line.slice(1) : line;
    baseRows.push({ kind: "context", beforeLine, afterLine, text });
    beforeLine += 1;
    afterLine += 1;
  }

  const annotated = annotateChangeGroups(baseRows);
  return {
    rows: annotated.rows,
    adds,
    dels,
    changeCount: annotated.changeCount,
    largeFallback: false,
  };
}

/** 将连续的 add / del 编成改动块，供「上一处 / 下一处」跳转。 */
function annotateChangeGroups(rows: DiffRow[]): { rows: DisplayRow[]; changeCount: number } {
  const result: DisplayRow[] = [];
  let changeIndex = -1;
  let inChange = false;

  for (const row of rows) {
    if (row.kind === "add" || row.kind === "del") {
      if (!inChange) {
        changeIndex += 1;
        inChange = true;
      }
      result.push({ ...row, changeIndex });
    } else {
      inChange = false;
      result.push({ ...row, changeIndex: null });
    }
  }
  return { rows: result, changeCount: changeIndex + 1 };
}

/** 为 computeDiff 的分段补出标准 @@ -a,b +c,d @@ 块头，方便手机端阅读位置。 */
function withHunkHeaders(rows: DiffRow[]): DiffRow[] {
  const sections: DiffRow[][] = [];
  let current: DiffRow[] = [];
  for (const row of rows) {
    if (row.kind === "hunk") {
      if (current.length > 0) {
        sections.push(current);
        current = [];
      }
    } else {
      current.push(row);
    }
  }
  if (current.length > 0) sections.push(current);

  const out: DiffRow[] = [];
  for (const section of sections) {
    const beforeLines = section.map((row) => row.beforeLine).filter((n): n is number => n !== null);
    const afterLines = section.map((row) => row.afterLine).filter((n): n is number => n !== null);
    const oldStart = beforeLines[0] ?? 0;
    const oldCount = beforeLines.length;
    const newStart = afterLines[0] ?? 0;
    const newCount = afterLines.length;
    out.push({
      kind: "hunk",
      beforeLine: null,
      afterLine: null,
      text: `@@ -${String(oldStart)},${String(oldCount)} +${String(newStart)},${String(newCount)} @@`,
    });
    out.push(...section);
  }
  return out;
}

function buildDiffModel(props: MobileDiffViewProps): ParsedDiffModel {
  if (props.mode === "patch") {
    return parseUnifiedPatch(props.patch);
  }
  const computed = computeDiff(props.original, props.modified);
  if (computed.mode === "split") {
    const fallbackRows: DiffRow[] = [
      ...computed.before.map((text, idx): DiffRow => ({ kind: "del", beforeLine: idx + 1, afterLine: null, text })),
      ...computed.after.map((text, idx): DiffRow => ({ kind: "add", beforeLine: null, afterLine: idx + 1, text })),
    ];
    const annotated = annotateChangeGroups(fallbackRows);
    return {
      rows: annotated.rows,
      adds: computed.after.length,
      dels: computed.before.length,
      changeCount: annotated.changeCount,
      largeFallback: true,
    };
  }
  const hasAnyChange = computed.adds > 0 || computed.dels > 0;
  const rowsWithHeaders = hasAnyChange ? withHunkHeaders(computed.rows) : computed.rows;
  const annotated = annotateChangeGroups(rowsWithHeaders);
  return {
    rows: annotated.rows,
    adds: computed.adds,
    dels: computed.dels,
    changeCount: annotated.changeCount,
    largeFallback: false,
  };
}

/**
 * 手机端轻量行内（unified）差异查看器（技术设计 §三、原型 13）：
 * - 基于 `ui/diff.ts` 的 `computeDiff`（diff 模式）或解析统一 diff 文本（patch 模式），不加载 Monaco；
 * - 默认自动换行（`overflow-wrap: anywhere`），支持切换不换行（独立横向滚动）；
 * - 显示旧 / 新行号、语义化增删着色，底部固定「上一处 / 下一处」改动导航。
 */
export function MobileDiffView(props: MobileDiffViewProps) {
  const t = useT();
  const mobile = t.conversation.runtime.mobileViewer;
  const [innerWrap, setInnerWrap] = useState(true);
  const controlledWrap = props.wrap !== undefined && props.onWrapChange !== undefined;
  const wrap = controlledWrap ? props.wrap : innerWrap;
  const toggleWrap = () => {
    if (controlledWrap) {
      props.onWrapChange?.(!wrap);
    } else {
      setInnerWrap((prev) => !prev);
    }
  };

  const model = useMemo(
    () => buildDiffModel(props),
    [
      props.mode,
      props.path,
      props.mode === "diff" ? props.original : null,
      props.mode === "diff" ? props.modified : null,
      props.mode === "patch" ? props.patch : null,
    ],
  );

  const [activeChange, setActiveChange] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const changeFirstRowRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  useEffect(() => {
    setActiveChange(0);
  }, [props.path, props.mode, model.changeCount]);

  const jumpToChange = (delta: -1 | 1) => {
    if (model.changeCount <= 0) return;
    const next = (activeChange + delta + model.changeCount) % model.changeCount;
    setActiveChange(next);
    const target = changeFirstRowRefs.current.get(next);
    target?.scrollIntoView?.({ behavior: "smooth", block: "center" });
  };

  const isEmptyPatch = props.mode === "patch" && model.rows.length === 0;
  const seenChangeAnchor = new Set<number>();

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-code-bg"
      data-testid="mobile-diff-view"
      data-wrap={wrap ? "true" : "false"}
      data-mode={props.mode}
    >
      {/* 视图信息与统计行 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-muted px-3 py-1.5 text-caption text-muted-foreground">
        <span>{mobile.inlineView}</span>
        <div className="flex items-center gap-2">
          <DiffStat additions={model.adds} deletions={model.dels} />
          {!controlledWrap ? (
            <button
              type="button"
              onClick={toggleWrap}
              aria-label={mobile.toggleWrap}
              aria-pressed={wrap}
              data-testid="mobile-diff-wrap-toggle"
              className="inline-flex min-h-11 min-w-11 -my-2.5 -mr-1.5 items-center justify-center"
            >
              <span
                className={cn(
                  "inline-flex h-8 items-center gap-1 rounded-sm border px-2 text-caption font-medium",
                  wrap
                    ? "border-primary bg-primary-soft text-primary-text"
                    : "border-border bg-card text-foreground",
                )}
              >
                <WrapTextIcon className="size-3.5" aria-hidden="true" />
                <span>{wrap ? mobile.wrapOn : mobile.wrapOff}</span>
              </span>
            </button>
          ) : null}
        </div>
      </div>

      {model.largeFallback ? (
        <p className="m-0 shrink-0 border-b border-border bg-warning-soft px-3 py-1.5 text-caption text-foreground">
          {mobile.largeDiffNotice}
        </p>
      ) : null}

      {props.mode === "diff" && props.truncated === true ? (
        <p className="m-0 shrink-0 border-b border-border bg-warning-soft px-3 py-1.5 text-caption text-foreground">
          {t.workbench.viewer.diffSummaryOnly}
        </p>
      ) : null}

      {/* 行内差异主体：独立滚动，不撑破整页宽度 */}
      <div
        ref={scrollRef}
        className={cn(
          "min-h-0 flex-1 overflow-y-auto bg-code-bg font-mono text-caption leading-[20px]",
          wrap ? "overflow-x-hidden" : "overflow-x-auto",
        )}
      >
        {isEmptyPatch ? (
          <p className="m-0 p-4 font-sans text-small text-subtle-foreground">{t.workbench.viewer.noPatch}</p>
        ) : (
          <div className={cn("py-1", !wrap && "min-w-max")}>
            {model.rows.map((row, index) => {
              if (row.kind === "hunk") {
                return (
                  <div
                    key={index}
                    data-testid="mobile-diff-hunk"
                    className="border-y border-border bg-muted px-3 py-1.5 text-caption text-subtle-foreground"
                  >
                    {row.text}
                  </div>
                );
              }
              const isAnchor = row.changeIndex !== null && !seenChangeAnchor.has(row.changeIndex);
              if (isAnchor && row.changeIndex !== null) {
                seenChangeAnchor.add(row.changeIndex);
              }
              const isActive = row.changeIndex !== null && row.changeIndex === activeChange;
              const sign = row.kind === "add" ? "+" : row.kind === "del" ? "−" : " ";
              return (
                <div
                  key={index}
                  ref={
                    isAnchor && row.changeIndex !== null
                      ? (el) => {
                          const idx = row.changeIndex;
                          if (idx === null) return;
                          if (el === null) changeFirstRowRefs.current.delete(idx);
                          else changeFirstRowRefs.current.set(idx, el);
                        }
                      : undefined
                  }
                  data-testid="mobile-diff-row"
                  data-kind={row.kind}
                  data-old-line={row.beforeLine === null ? "" : String(row.beforeLine)}
                  data-new-line={row.afterLine === null ? "" : String(row.afterLine)}
                  data-change-index={row.changeIndex === null ? undefined : String(row.changeIndex)}
                  data-active-change={isActive ? "true" : undefined}
                  className={cn(
                    "flex py-0.5 pr-2.5",
                    row.kind === "add" && "bg-diff-add-bg text-diff-add-fg",
                    row.kind === "del" && "bg-diff-del-bg text-diff-del-fg",
                    row.kind === "context" && "text-foreground",
                    isActive && "shadow-[inset_2px_0_0_var(--primary)]",
                  )}
                >
                  <span className="w-[30px] shrink-0 pr-1 text-right text-subtle-foreground/75 tabular-nums select-none">
                    {row.beforeLine ?? ""}
                  </span>
                  <span className="w-[30px] shrink-0 pr-1.5 text-right text-subtle-foreground/75 tabular-nums select-none">
                    {row.afterLine ?? ""}
                  </span>
                  <span className="w-3.5 shrink-0 text-center select-none">{sign}</span>
                  <span
                    className={cn(
                      "min-w-0 flex-1",
                      wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere] break-normal" : "whitespace-pre",
                    )}
                  >
                    {row.text === "" ? " " : row.text}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 底部「上一处 / 下一处」改动导航栏 */}
      <div className="flex shrink-0 items-center gap-2 border-t border-border bg-card px-3 pt-2 pb-[max(8px,var(--safe-bottom))]">
        <span className="flex-1 font-mono text-caption text-muted-foreground" data-testid="mobile-diff-counter">
          {model.changeCount > 0 ? mobile.changePosition(activeChange + 1, model.changeCount) : mobile.noChanges}
        </span>
        <button
          type="button"
          disabled={model.changeCount === 0}
          onClick={() => jumpToChange(-1)}
          data-testid="mobile-diff-prev"
          className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-sm border border-input bg-card px-3.5 text-body font-medium text-foreground shadow-raised outline-none transition-colors active:bg-muted disabled:opacity-45 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowUpIcon className="size-4" aria-hidden="true" />
          <span>{mobile.prevChange}</span>
        </button>
        <button
          type="button"
          disabled={model.changeCount === 0}
          onClick={() => jumpToChange(1)}
          data-testid="mobile-diff-next"
          className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-sm border border-primary bg-primary px-3.5 text-body font-medium text-primary-foreground shadow-raised outline-none transition-colors active:bg-primary-hover disabled:opacity-45 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowDownIcon className="size-4" aria-hidden="true" />
          <span>{mobile.nextChange}</span>
        </button>
      </div>
    </div>
  );
}
