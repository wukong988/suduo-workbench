// @vitest-environment jsdom

import { act, useRef, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SelectionToolbar, type SelectionToolbarAction, type SelectionToolbarResolution } from "../src/components/SelectionToolbar.js";

/** 通用选区浮动工具栏（讨论与会话互通 A3 / S3）：出现、收起、Esc、键盘聚焦、跨区提示与回调。 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof Range !== "undefined" && typeof Range.prototype.getBoundingClientRect !== "function") {
  Range.prototype.getBoundingClientRect = () =>
    ({ top: 120, bottom: 140, left: 100, right: 200, width: 100, height: 20, x: 100, y: 120, toJSON: () => ({}) }) as DOMRect;
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function render(element: ReactElement): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(element));
  return container;
}

afterEach(async () => {
  window.getSelection()?.removeAllRanges();
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.clearAllMocks();
});

async function selectNodes(startNode: Node, startOffset: number, endNode: Node, endOffset: number): Promise<void> {
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  const selection = window.getSelection();
  if (selection === null) throw new Error("window.getSelection unavailable");
  selection.removeAllRanges();
  selection.addRange(range);
  await act(async () => {
    document.dispatchEvent(new Event("selectionchange"));
  });
}

async function clearSelection(): Promise<void> {
  window.getSelection()?.removeAllRanges();
  await act(async () => {
    document.dispatchEvent(new Event("selectionchange"));
  });
}

function Demo({
  actions,
  resolve,
}: {
  actions?: readonly SelectionToolbarAction[];
  resolve?: (selection: { text: string; range: Range; rect: DOMRect }) => SelectionToolbarResolution | null;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  return (
    <div>
      <p id="outside">容器外部文字</p>
      <div ref={boxRef} id="inside">
        <p id="p1">第一段选中文字内容</p>
        <p id="p2">第二段不同内容</p>
        <input id="field" defaultValue="输入框内容" />
      </div>
      <SelectionToolbar
        containerRef={boxRef}
        ariaLabel="选中文字操作"
        {...(actions === undefined ? {} : { actions })}
        {...(resolve === undefined ? {} : { resolve })}
      />
    </div>
  );
}

describe("SelectionToolbar", () => {
  it("容器内选中文字浮出按钮，点击触发回调并收起；清空或选到容器外时收起", async () => {
    const onQuote = vi.fn();
    const node = await render(<Demo actions={[{ id: "quote", label: "引用到会话", onSelect: onQuote }]} />);
    const p1Text = node.querySelector("#p1")!.firstChild!;
    const outsideText = node.querySelector("#outside")!.firstChild!;

    // 容器内选中文字：浮出工具栏
    await selectNodes(p1Text, 0, p1Text, 4);
    const toolbar = document.querySelector<HTMLElement>('[data-testid="selection-toolbar"]');
    expect(toolbar).not.toBeNull();
    expect(toolbar?.getAttribute("role")).toBe("toolbar");
    const button = document.querySelector<HTMLButtonElement>('[data-testid="selection-toolbar-action"][data-action-id="quote"]');
    expect(button?.textContent).toBe("引用到会话");

    // 选区移到容器外：收起
    await selectNodes(outsideText, 0, outsideText, 4);
    expect(document.querySelector('[data-testid="selection-toolbar"]')).toBeNull();

    // 重新选中并清空：收起
    await selectNodes(p1Text, 0, p1Text, 4);
    expect(document.querySelector('[data-testid="selection-toolbar"]')).not.toBeNull();
    await clearSelection();
    expect(document.querySelector('[data-testid="selection-toolbar"]')).toBeNull();

    // 重新选中并点击按钮：回调拿到选中的原文，工具栏收起
    await selectNodes(p1Text, 3, p1Text, 7);
    const activeBtn = document.querySelector<HTMLButtonElement>('[data-testid="selection-toolbar-action"]');
    await act(async () => activeBtn?.click());
    expect(onQuote).toHaveBeenCalledTimes(1);
    expect(onQuote.mock.calls[0]?.[0]?.text).toBe("选中文字");
    expect(document.querySelector('[data-testid="selection-toolbar"]')).toBeNull();
  });

  it("按 Esc 收起；多个按钮可聚焦并支持左右方向键切换", async () => {
    const first = vi.fn();
    const second = vi.fn();
    const node = await render(
      <Demo
        actions={[
          { id: "first", label: "按钮一", onSelect: first },
          { id: "second", label: "按钮二", onSelect: second },
        ]}
      />,
    );
    const p1Text = node.querySelector("#p1")!.firstChild!;
    await selectNodes(p1Text, 0, p1Text, 4);

    const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="selection-toolbar-action"]')];
    expect(buttons).toHaveLength(2);
    buttons[0]?.focus();
    expect(document.activeElement).toBe(buttons[0]);

    await act(async () => {
      buttons[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(buttons[1]);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[data-testid="selection-toolbar"]')).toBeNull();
  });

  it("resolve 返回 notice 时只显示提示，不显示按钮", async () => {
    const node = await render(
      <Demo
        resolve={(snapshot) => {
          const p1 = node.querySelector("#p1")!;
          const p2 = node.querySelector("#p2")!;
          if (p1.contains(snapshot.range.startContainer) && p2.contains(snapshot.range.endContainer)) {
            return { notice: "只能在一条消息里选" };
          }
          return { actions: [{ id: "quote", label: "引用到会话", onSelect: vi.fn() }] };
        }}
      />,
    );
    const p1Text = node.querySelector("#p1")!.firstChild!;
    const p2Text = node.querySelector("#p2")!.firstChild!;

    await selectNodes(p1Text, 0, p2Text, 3);
    const toolbar = document.querySelector<HTMLElement>('[data-testid="selection-toolbar"]');
    expect(toolbar?.getAttribute("data-mode")).toBe("notice");
    expect(document.querySelector('[data-testid="selection-toolbar-notice"]')?.textContent).toBe("只能在一条消息里选");
    expect(document.querySelector('[data-testid="selection-toolbar-action"]')).toBeNull();
  });
});
