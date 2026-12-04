// @vitest-environment jsdom

import { QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../src/app/queries.js";

const sonnerCalls = vi.hoisted(() => [] as Record<string, unknown>[]);

vi.mock("sonner", () => ({
  Toaster: (props: Record<string, unknown>) => {
    sonnerCalls.push(props);
    return <div data-testid="mock-sonner" data-position={String(props["position"] ?? "")} />;
  },
}));

import { LocaleBoundary } from "../src/i18n/provider.js";
import { DESKTOP_QUERY, isPhone, PHONE_QUERY, useLayoutTier } from "../src/ui/layout-tier.js";
import { useLongPress } from "../src/ui/use-long-press.js";
import {
  resetVisualViewportForTest,
  useKeyboardOpen,
  useVisualViewport,
} from "../src/ui/use-visual-viewport.js";
import {
  AdaptiveDialog,
  AdaptiveDialogContent,
  AdaptiveDialogDescription,
  AdaptiveDialogHeader,
  AdaptiveDialogTitle,
} from "../src/components/ui/adaptive-dialog.js";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuSub,
  AdaptiveMenuSubContent,
  AdaptiveMenuSubTrigger,
  AdaptiveMenuTrigger,
} from "../src/components/ui/adaptive-menu.js";
import { Toaster } from "../src/components/ui/toaster.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface StubMatchMediaController {
  setWidth(width: number): void;
}

function stubViewportWidth(initialWidth: number, touch = false): StubMatchMediaController {
  let width = initialWidth;
  const listenersByQuery = new Map<string, Set<() => void>>();

  const evaluate = (query: string): boolean => {
    if (query === PHONE_QUERY) return width <= 767;
    if (query === DESKTOP_QUERY) return width >= 1280;
    if (query === "(hover: none) and (pointer: coarse)") return touch;
    return false;
  };

  vi.stubGlobal("matchMedia", (query: string) => {
    const set = listenersByQuery.get(query) ?? new Set<() => void>();
    listenersByQuery.set(query, set);
    return {
      media: query,
      get matches() {
        return evaluate(query);
      },
      onchange: null,
      addEventListener: (_type: string, listener: () => void) => set.add(listener),
      removeEventListener: (_type: string, listener: () => void) => set.delete(listener),
      addListener: (listener: () => void) => set.add(listener),
      removeListener: (listener: () => void) => set.delete(listener),
      dispatchEvent: () => true,
    };
  });

  return {
    setWidth(next: number) {
      width = next;
      for (const set of listenersByQuery.values()) {
        for (const listener of set) listener();
      }
    },
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(element: React.ReactElement): HTMLDivElement {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <QueryClientProvider client={createQueryClient()}>
        <LocaleBoundary>{element}</LocaleBoundary>
      </QueryClientProvider>,
    );
  });
  return container;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  sonnerCalls.length = 0;
  resetVisualViewportForTest();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("布局档位（useLayoutTier / isPhone）", () => {
  it("按宽度区分 phone / tablet / desktop 并跟随媒体查询变化", () => {
    const media = stubViewportWidth(393);
    expect(isPhone()).toBe(true);

    function Probe() {
      const tier = useLayoutTier();
      return <span data-testid="tier">{tier}</span>;
    }

    const el = mount(<Probe />);
    expect(el.querySelector('[data-testid="tier"]')?.textContent).toBe("phone");

    act(() => media.setWidth(900));
    expect(isPhone()).toBe(false);
    expect(el.querySelector('[data-testid="tier"]')?.textContent).toBe("tablet");

    act(() => media.setWidth(1440));
    expect(el.querySelector('[data-testid="tier"]')?.textContent).toBe("desktop");
  });
});

describe("AdaptiveDialog 与 AdaptiveMenu", () => {
  it("AdaptiveDialog 在手机档渲染底部面板，电脑档渲染原 Radix Dialog", () => {
    stubViewportWidth(393);
    mount(
      <AdaptiveDialog open>
        <AdaptiveDialogContent data-testid="sample-dialog">
          <AdaptiveDialogHeader>
            <AdaptiveDialogTitle>示例标题</AdaptiveDialogTitle>
            <AdaptiveDialogDescription>示例说明</AdaptiveDialogDescription>
          </AdaptiveDialogHeader>
        </AdaptiveDialogContent>
      </AdaptiveDialog>,
    );
    expect(document.querySelector('[data-slot="bottom-sheet-content"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull();

    act(() => root?.unmount());
    container?.remove();
    stubViewportWidth(1440);
    mount(
      <AdaptiveDialog open>
        <AdaptiveDialogContent data-testid="sample-dialog">
          <AdaptiveDialogHeader>
            <AdaptiveDialogTitle>示例标题</AdaptiveDialogTitle>
            <AdaptiveDialogDescription>示例说明</AdaptiveDialogDescription>
          </AdaptiveDialogHeader>
        </AdaptiveDialogContent>
      </AdaptiveDialog>,
    );
    expect(document.querySelector('[data-slot="dialog-content"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="bottom-sheet-content"]')).toBeNull();
  });

  it("AdaptiveMenu 在手机档渲染底部面板且支持 Sub 下一级与返回，电脑档渲染原 DropdownMenu", () => {
    const onSubSelect = vi.fn();
    stubViewportWidth(393);

    function SampleMenu() {
      const [open, setOpen] = useState(true);
      return (
        <AdaptiveMenu open={open} onOpenChange={setOpen}>
          <AdaptiveMenuTrigger asChild>
            <button type="button">打开菜单</button>
          </AdaptiveMenuTrigger>
          <AdaptiveMenuContent title="会话操作">
            <AdaptiveMenuItem onSelect={() => undefined}>置顶</AdaptiveMenuItem>
            <AdaptiveMenuSub>
              <AdaptiveMenuSubTrigger data-testid="sub-trigger">修改状态</AdaptiveMenuSubTrigger>
              <AdaptiveMenuSubContent>
                <AdaptiveMenuItem data-testid="sub-item" onSelect={onSubSelect}>
                  开发中
                </AdaptiveMenuItem>
              </AdaptiveMenuSubContent>
            </AdaptiveMenuSub>
          </AdaptiveMenuContent>
        </AdaptiveMenu>
      );
    }

    mount(<SampleMenu />);
    expect(document.querySelector('[data-slot="adaptive-menu-sheet"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="sub-item"]')).toBeNull();

    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="sub-trigger"]')?.click();
    });
    expect(document.querySelector('[data-testid="sub-item"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="adaptive-menu-sub-back"]')).not.toBeNull();

    // 点返回回到主菜单
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="adaptive-menu-sub-back"]')?.click();
    });
    expect(document.querySelector('[data-testid="sub-item"]')).toBeNull();

    // 再次进入子菜单并选中
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="sub-trigger"]')?.click();
    });
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="sub-item"]')?.click();
    });
    expect(onSubSelect).toHaveBeenCalledTimes(1);

    // 切到电脑档渲染原 Radix DropdownMenu
    act(() => root?.unmount());
    container?.remove();
    stubViewportWidth(1440);
    mount(<SampleMenu />);
    expect(document.querySelector('[data-slot="adaptive-menu-sheet"]')).toBeNull();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
  });
});

describe("useLongPress", () => {
  it("手机档按住 500ms 触发并轻震，移动超过 8px 取消，电脑非触屏档不触发", () => {
    vi.useFakeTimers();
    const vibrate = vi.fn(() => true);
    Object.defineProperty(navigator, "vibrate", { value: vibrate, configurable: true });
    const onLongPress = vi.fn();

    stubViewportWidth(393, true);
    function Target() {
      const handlers = useLongPress({ onLongPress });
      return (
        <button type="button" data-testid="press-target" {...handlers}>
          长按我
        </button>
      );
    }

    const el = mount(<Target />);
    const button = el.querySelector<HTMLButtonElement>('[data-testid="press-target"]')!;

    // 按住并移动超过 8px → 取消，不触发
    act(() => {
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 10, clientY: 10, pointerId: 1 }));
    });
    act(() => {
      button.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 20, clientY: 10, pointerId: 1 }));
      vi.advanceTimersByTime(600);
    });
    expect(onLongPress).not.toHaveBeenCalled();

    // 稳定按住 500ms → 触发并轻震 10ms
    act(() => {
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 10, clientY: 10, pointerId: 2 }));
      vi.advanceTimersByTime(500);
    });
    expect(onLongPress).toHaveBeenCalledTimes(1);
    expect(vibrate).toHaveBeenCalledWith(10);

    // 电脑非触屏档不触发
    act(() => root?.unmount());
    container?.remove();
    onLongPress.mockClear();
    stubViewportWidth(1440, false);
    const elDesktop = mount(<Target />);
    const desktopBtn = elDesktop.querySelector<HTMLButtonElement>('[data-testid="press-target"]')!;
    act(() => {
      desktopBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 10, clientY: 10, pointerId: 3 }));
      vi.advanceTimersByTime(600);
    });
    expect(onLongPress).not.toHaveBeenCalled();
  });
});

describe("useVisualViewport 与键盘 inset 变量", () => {
  it("监听 visualViewport 并将键盘占用高度写入 --keyboard-inset 与 useKeyboardOpen()", () => {
    const vvTarget = new EventTarget();
    let vvHeight = 852;
    Object.defineProperties(vvTarget, {
      height: { get: () => vvHeight, configurable: true },
      offsetTop: { value: 0, configurable: true },
    });
    const vv = vvTarget;
    Object.defineProperty(window, "innerHeight", { value: 852, configurable: true });
    Object.defineProperty(window, "visualViewport", { value: vv, configurable: true });

    function Probe() {
      const state = useVisualViewport();
      const open = useKeyboardOpen();
      return <span data-testid="kb">{`${state.keyboardInset}:${String(open)}`}</span>;
    }

    const el = mount(<Probe />);
    expect(document.documentElement.style.getPropertyValue("--keyboard-inset")).toBe("0px");
    expect(el.querySelector('[data-testid="kb"]')?.textContent).toBe("0:false");

    // 模拟软键盘弹起 320px
    vvHeight = 532;
    act(() => {
      vv.dispatchEvent(new Event("resize"));
    });
    expect(document.documentElement.style.getPropertyValue("--keyboard-inset")).toBe("320px");
    expect(el.querySelector('[data-testid="kb"]')?.textContent).toBe("320:true");

    // 键盘收起
    vvHeight = 852;
    act(() => {
      vv.dispatchEvent(new Event("resize"));
    });
    expect(document.documentElement.style.getPropertyValue("--keyboard-inset")).toBe("0px");
    expect(el.querySelector('[data-testid="kb"]')?.textContent).toBe("0:false");
  });
});

describe("Toaster 位置与条数", () => {
  it("手机档放顶部、整宽、最多 2 条；电脑档保持右下、360px、最多 3 条", () => {
    stubViewportWidth(393);
    mount(<Toaster />);
    const mobileProps = sonnerCalls[sonnerCalls.length - 1]!;
    expect(mobileProps["position"]).toBe("top-center");
    expect(mobileProps["visibleToasts"]).toBe(2);
    expect((mobileProps["toastOptions"] as { classNames: { toast: string } }).classNames.toast).toContain("w-[calc(100vw-24px)]");
    expect((mobileProps["offset"] as { top?: string }).top).toContain("--safe-top");

    act(() => root?.unmount());
    container?.remove();
    sonnerCalls.length = 0;

    stubViewportWidth(1440);
    mount(<Toaster />);
    const desktopProps = sonnerCalls[sonnerCalls.length - 1]!;
    expect(desktopProps["position"]).toBe("bottom-right");
    expect(desktopProps["visibleToasts"]).toBe(3);
    expect((desktopProps["toastOptions"] as { classNames: { toast: string } }).classNames.toast).toContain("w-[360px]");
    expect(desktopProps["offset"]).toBe(20);
  });
});
