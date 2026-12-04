import { useEffect, useMemo, useRef, useState } from "react";
import { WrapTextIcon } from "lucide-react";
import { useT } from "../i18n/provider.js";
import { cn } from "@/lib/utils";

const FONT_SIZE_KEY = "suduo.mobile.codeFontSize";
const FONT_SIZE_STEPS = [11, 12, 13, 14, 15, 16, 18] as const;
const DEFAULT_FONT_SIZE = 12;

function readStoredFontSize(): number {
  try {
    const raw = window.localStorage.getItem(FONT_SIZE_KEY);
    if (raw === null) return DEFAULT_FONT_SIZE;
    const parsed = Number(raw);
    if (FONT_SIZE_STEPS.includes(parsed as (typeof FONT_SIZE_STEPS)[number])) {
      return parsed;
    }
  } catch {
    // 隐私模式或存储不可用时退回默认字号。
  }
  return DEFAULT_FONT_SIZE;
}

function saveStoredFontSize(size: number): void {
  try {
    window.localStorage.setItem(FONT_SIZE_KEY, String(size));
  } catch {
    // 忽略写入失败。
  }
}

export interface MobileCodeViewProps {
  text: string;
  path: string;
  /** 从回答里的文件链接带来时滚到并高亮这一行（从 1 开始）。 */
  revealLine?: number | null;
  /** 由外层头部接管自动换行开关时传入；不传时由组件自身管理状态并在工具条渲染开关。 */
  wrap?: boolean;
  onWrapChange?: (wrap: boolean) => void;
}

/**
 * 手机端轻量代码只读查看器（技术设计 §三、M1b）：
 * - 行号、默认自动换行（可切换不换行并横向滚动）、字号 A− / A+（记住在 localStorage）；
 * - 带 `revealLine` 时滚动定位并高亮目标行，不加载 Monaco。
 */
export function MobileCodeView({ text, path, revealLine = null, wrap: wrapProp, onWrapChange }: MobileCodeViewProps) {
  const t = useT();
  const mobile = t.conversation.runtime.mobileViewer;
  const [innerWrap, setInnerWrap] = useState(true);
  const controlledWrap = wrapProp !== undefined && onWrapChange !== undefined;
  const wrap = controlledWrap ? wrapProp : innerWrap;
  const toggleWrap = () => {
    if (controlledWrap) {
      onWrapChange?.(!wrap);
    } else {
      setInnerWrap((prev) => !prev);
    }
  };

  const [fontSize, setFontSize] = useState<number>(readStoredFontSize);
  const stepIndex = FONT_SIZE_STEPS.indexOf(fontSize as (typeof FONT_SIZE_STEPS)[number]);
  const currentIndex = stepIndex === -1 ? 1 : stepIndex;
  const canDecrease = currentIndex > 0;
  const canIncrease = currentIndex < FONT_SIZE_STEPS.length - 1;

  const updateFontSize = (delta: -1 | 1) => {
    setFontSize((prev) => {
      const prevIdx = FONT_SIZE_STEPS.indexOf(prev as (typeof FONT_SIZE_STEPS)[number]);
      const safeIdx = prevIdx === -1 ? 1 : prevIdx;
      const nextIndex = Math.max(0, Math.min(FONT_SIZE_STEPS.length - 1, safeIdx + delta));
      const nextSize = FONT_SIZE_STEPS[nextIndex] ?? DEFAULT_FONT_SIZE;
      saveStoredFontSize(nextSize);
      return nextSize;
    });
  };

  const lines = useMemo(() => {
    if (text === "") return [""];
    return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  }, [text]);

  const targetLine =
    revealLine !== null && Number.isFinite(revealLine) && revealLine >= 1
      ? Math.min(Math.floor(revealLine), lines.length)
      : null;

  const targetRowRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (targetLine === null) return;
    targetRowRef.current?.scrollIntoView?.({ block: "center" });
  }, [path, targetLine]);

  const lineHeight = Math.round(fontSize * 1.65);
  const gutterWidthClass = lines.length >= 1000 ? "w-12" : "w-10";

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-code-bg"
      data-testid="mobile-code-view"
      data-wrap={wrap ? "true" : "false"}
      data-font-size={String(fontSize)}
    >
      {/* 顶部工具条：行数 + A− / A+ 字号调节（可选自带换行开关） */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-muted px-3 py-1 text-caption text-muted-foreground">
        <span className="truncate">{mobile.lineCount(lines.length)}</span>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            disabled={!canDecrease}
            onClick={() => updateFontSize(-1)}
            aria-label={mobile.fontSizeDecrease}
            data-testid="mobile-code-font-dec"
            className="inline-flex min-h-11 min-w-11 -my-1.5 items-center justify-center disabled:opacity-40"
          >
            <span className="inline-flex h-8 min-w-9 items-center justify-center rounded-sm border border-border bg-card px-2 font-mono text-caption font-semibold text-foreground">
              A−
            </span>
          </button>
          <span
            className="min-w-8 text-center font-mono text-caption text-muted-foreground tabular-nums"
            data-testid="mobile-code-font-size"
          >
            {fontSize}px
          </span>
          <button
            type="button"
            disabled={!canIncrease}
            onClick={() => updateFontSize(1)}
            aria-label={mobile.fontSizeIncrease}
            data-testid="mobile-code-font-inc"
            className="inline-flex min-h-11 min-w-11 -my-1.5 items-center justify-center disabled:opacity-40"
          >
            <span className="inline-flex h-8 min-w-9 items-center justify-center rounded-sm border border-border bg-card px-2 font-mono text-caption font-semibold text-foreground">
              A+
            </span>
          </button>
          {!controlledWrap ? (
            <button
              type="button"
              onClick={toggleWrap}
              aria-label={mobile.toggleWrap}
              aria-pressed={wrap}
              data-testid="mobile-code-wrap-toggle"
              className="inline-flex min-h-11 min-w-11 -my-1.5 -mr-1 items-center justify-center"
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

      {/* 代码内容区 */}
      <div
        className={cn(
          "min-h-0 flex-1 overflow-y-auto bg-code-bg font-mono text-foreground",
          wrap ? "overflow-x-hidden" : "overflow-x-auto",
        )}
        style={{ fontSize: `${String(fontSize)}px`, lineHeight: `${String(lineHeight)}px` }}
      >
        <div className={cn("py-2", !wrap && "min-w-max")}>
          {lines.map((lineText, index) => {
            const lineNo = index + 1;
            const highlighted = targetLine === lineNo;
            return (
              <div
                key={lineNo}
                ref={highlighted ? targetRowRef : undefined}
                data-testid="mobile-code-line"
                data-line={String(lineNo)}
                data-highlighted={highlighted ? "true" : undefined}
                className={cn(
                  "flex py-0.5 pr-3",
                  highlighted && "bg-primary-soft shadow-[inset_3px_0_0_var(--primary)]",
                )}
              >
                <span
                  className={cn(
                    gutterWidthClass,
                    "shrink-0 pr-3 text-right text-subtle-foreground/75 tabular-nums select-none",
                  )}
                >
                  {lineNo}
                </span>
                <span
                  className={cn(
                    "min-w-0 flex-1",
                    wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere] break-normal" : "whitespace-pre",
                  )}
                >
                  {lineText === "" ? " " : lineText}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
