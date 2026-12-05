import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { useLayoutTier } from "../ui/layout-tier.js";

/**
 * 选区浮动工具栏（讨论与会话互通 A3 / S3 共用）：
 * 在指定容器内选中文字后，在选区附近浮出一排操作按钮（或一行提示）；
 * 选区移出容器、变为空或按 Esc 时收起；按钮可聚焦、支持左右方向键与回车触发。
 */

export interface SelectionSnapshot {
  /** 选中的文字（保留原有换行）。 */
  text: string;
  /** 选区对应的 Range 副本（用于判定落点、所属消息等）。 */
  range: Range;
  /** 选区在视口里的包围盒。 */
  rect: DOMRect;
}

export interface SelectionToolbarAction {
  id: string;
  label: string;
  icon?: ReactNode;
  onSelect(selection: SelectionSnapshot): void;
}

export interface SelectionToolbarResolution {
  /** 要展示的操作按钮；为空且没有 notice 时工具栏不出现。 */
  actions?: readonly SelectionToolbarAction[];
  /** 替代按钮显示的一行提示（例如跨消息选区时「只能在一条消息里选」）。 */
  notice?: string | null;
}

export interface SelectionToolbarProps {
  /** 监听选区的容器；选区起止都在该容器内时才浮出工具栏。 */
  containerRef: RefObject<HTMLElement | null>;
  /** 固定按钮列表（不需要按选区动态切换时直接传入）。 */
  actions?: readonly SelectionToolbarAction[];
  /** 按选区动态决定按钮或提示（返回 null 时收起）。 */
  resolve?: (selection: SelectionSnapshot) => SelectionToolbarResolution | null;
  /** 工具栏读屏标签。 */
  ariaLabel: string;
  /** 禁用时始终收起。 */
  disabled?: boolean;
}

interface ToolbarState {
  snapshot: SelectionSnapshot;
  actions: readonly SelectionToolbarAction[];
  notice: string | null;
  top: number;
  left: number;
  placement: "above" | "below";
}

const VIEWPORT_MARGIN_PX = 12;
const VERTICAL_OFFSET_PX = 8;
const ABOVE_THRESHOLD_PX = 48;

function isInsideEditable(node: Node | null): boolean {
  const element = node instanceof Element ? node : node?.parentElement ?? null;
  return element?.closest("input, textarea, [contenteditable='true']") !== null;
}

export function SelectionToolbar({
  containerRef,
  actions,
  resolve,
  ariaLabel,
  disabled = false,
}: SelectionToolbarProps) {
  const phone = useLayoutTier() === "phone";
  const [state, setState] = useState<ToolbarState | null>(null);
  const actionsRef = useRef(actions);
  const resolveRef = useRef(resolve);
  const toolbarRef = useRef<HTMLDivElement>(null);
  /** 手指 / 指针正按在浮条上：触屏点按钮时选区会先收起，这期间保留浮条与快照，点击才落得到按钮上。 */
  const pressingRef = useRef(false);
  actionsRef.current = actions;
  resolveRef.current = resolve;

  const syncSelection = useCallback(() => {
    if (disabled) {
      setState(null);
      return;
    }
    const container = containerRef.current;
    if (container === null) {
      setState(null);
      return;
    }
    const selection = window.getSelection();
    if (selection === null || selection.isCollapsed || selection.rangeCount === 0) {
      // 键盘 Tab 聚焦到工具栏按钮时，部分环境会收起原文本选区：焦点仍在工具栏内时保留工具栏与快照。
      if (toolbarRef.current !== null && toolbarRef.current.contains(document.activeElement)) {
        return;
      }
      if (pressingRef.current) return;
      setState(null);
      return;
    }
    const text = selection.toString();
    if (text.trim() === "") {
      setState(null);
      return;
    }
    const range = selection.getRangeAt(0);
    if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
      setState(null);
      return;
    }
    if (isInsideEditable(range.startContainer) || isInsideEditable(range.endContainer)) {
      setState(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    const snapshot: SelectionSnapshot = { text, range: range.cloneRange(), rect };
    const resolved =
      resolveRef.current !== undefined
        ? resolveRef.current(snapshot)
        : actionsRef.current !== undefined && actionsRef.current.length > 0
          ? { actions: actionsRef.current }
          : null;
    if (resolved === null) {
      setState(null);
      return;
    }
    const notice = typeof resolved.notice === "string" && resolved.notice.trim() !== "" ? resolved.notice.trim() : null;
    const list = notice === null ? (resolved.actions ?? []) : [];
    if (notice === null && list.length === 0) {
      setState(null);
      return;
    }
    const centerX = rect.left + rect.width / 2;
    const maxX = Math.max(VIEWPORT_MARGIN_PX, window.innerWidth - VIEWPORT_MARGIN_PX);
    const left = Math.min(Math.max(centerX, VIEWPORT_MARGIN_PX), maxX);
    const above = rect.top >= ABOVE_THRESHOLD_PX;
    const top = above ? rect.top - VERTICAL_OFFSET_PX : rect.bottom + VERTICAL_OFFSET_PX;
    setState({ snapshot, actions: list, notice, top, left, placement: above ? "above" : "below" });
  }, [containerRef, disabled]);

  useEffect(() => {
    if (disabled) {
      setState(null);
      return undefined;
    }
    document.addEventListener("selectionchange", syncSelection);
    return () => {
      document.removeEventListener("selectionchange", syncSelection);
    };
  }, [disabled, syncSelection]);

  useEffect(() => {
    if (state === null) return undefined;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setState(null);
      }
    };
    const onViewportChange = () => syncSelection();
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onViewportChange, true);
    window.addEventListener("resize", onViewportChange);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onViewportChange, true);
      window.removeEventListener("resize", onViewportChange);
    };
  }, [state !== null, syncSelection]);

  if (state === null || typeof document === "undefined") return null;

  const onToolbarKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      setState(null);
      return;
    }
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    const buttons = [...(toolbarRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    if (buttons.length <= 1) return;
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (currentIndex === -1) return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" ? 1 : -1;
    buttons[(currentIndex + delta + buttons.length) % buttons.length]?.focus();
  };

  return createPortal(
    <div
      ref={toolbarRef}
      role={state.notice !== null ? "status" : "toolbar"}
      aria-label={ariaLabel}
      data-testid="selection-toolbar"
      data-mode={state.notice !== null ? "notice" : "actions"}
      data-placement={phone ? "bottom" : state.placement}
      style={
        phone
          ? { bottom: "calc(var(--keyboard-inset, 0px) + var(--safe-bottom, 0px) + 12px)" }
          : { top: state.top, left: state.left }
      }
      onKeyDown={onToolbarKeyDown}
      onPointerDown={() => {
        pressingRef.current = true;
        const release = () => {
          window.removeEventListener("pointerup", release, true);
          window.removeEventListener("pointercancel", release, true);
          // 等这次点按的 click 处理完再放开。
          window.setTimeout(() => {
            pressingRef.current = false;
          }, 0);
        };
        window.addEventListener("pointerup", release, true);
        window.addEventListener("pointercancel", release, true);
      }}
      onBlur={(event) => {
        if (toolbarRef.current?.contains(event.relatedTarget as Node | null)) return;
        const selection = window.getSelection();
        if (selection === null || selection.isCollapsed || selection.toString().trim() === "") {
          setState(null);
        }
      }}
      className={cn(
        phone
          ? "fixed inset-x-3 z-[70] flex items-center gap-2 rounded-xl border border-border bg-popover p-1.5 shadow-3"
          : "fixed z-[70] flex -translate-x-1/2 items-center gap-1 rounded-md border border-border bg-popover p-1 shadow-3",
        !phone && state.placement === "above" && "-translate-y-full",
      )}
    >
      {state.notice !== null ? (
        <span
          className={cn("px-2 py-0.5 text-caption text-muted-foreground", phone && "w-full py-2 text-center text-small")}
          data-testid="selection-toolbar-notice"
        >
          {state.notice}
        </span>
      ) : (
        state.actions.map((action) => (
          <button
            key={action.id}
            type="button"
            data-testid="selection-toolbar-action"
            data-action-id={action.id}
            className={cn(
              phone
                ? "inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-lg bg-muted px-3 text-small font-medium text-foreground outline-none active:bg-popover-hover focus-visible:ring-2 focus-visible:ring-ring"
                : "inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-caption font-medium text-foreground outline-none hover:bg-popover-hover focus-visible:ring-2 focus-visible:ring-ring",
            )}
            onMouseDown={(event) => event.preventDefault()}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              const snapshot = state.snapshot;
              setState(null);
              window.getSelection()?.removeAllRanges();
              action.onSelect(snapshot);
            }}
          >
            {action.icon}
            <span>{action.label}</span>
          </button>
        ))
      )}
    </div>,
    document.body,
  );
}
