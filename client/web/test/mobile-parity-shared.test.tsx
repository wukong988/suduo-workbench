// @vitest-environment jsdom

import { QueryClientProvider } from "@tanstack/react-query";
import { act, useRef, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../src/app/queries.js";
import { api } from "../src/api/client.js";
import { LocaleBoundary } from "../src/i18n/provider.js";
import { DESKTOP_QUERY, PHONE_QUERY } from "../src/ui/layout-tier.js";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "../src/components/ui/adaptive-menu.js";
import { BottomSheet, BottomSheetContent, BottomSheetTitle } from "../src/components/ui/bottom-sheet.js";
import { DirectoryPicker } from "../src/features/requirements/components/DirectoryPicker.js";
import { SelectionToolbar } from "../src/components/SelectionToolbar.js";

/**
 * 手机端对等修复 F1（共用件）：手机菜单一律模态、菜单项支持 asChild、面板里再开面板走嵌套层级、
 * 目录选择器触屏能进子目录、触屏点选区浮条时浮条不先消失。
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function stubViewportWidth(width: number): void {
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    matches: query === PHONE_QUERY ? width <= 767 : query === DESKTOP_QUERY ? width >= 1280 : false,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => true,
  }));
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(element: ReactElement): void {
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
}

/** 等到条件成立（查询在负载高时要多几轮事件循环）。 */
async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AdaptiveMenu（手机档）", () => {
  it("调用方传 modal={false} 也渲染成带遮罩的模态面板", () => {
    stubViewportWidth(393);
    mount(
      <AdaptiveMenu open modal={false}>
        <AdaptiveMenuTrigger>open</AdaptiveMenuTrigger>
        <AdaptiveMenuContent>
          <AdaptiveMenuItem>one</AdaptiveMenuItem>
        </AdaptiveMenuContent>
      </AdaptiveMenu>,
    );
    expect(document.querySelector("[data-slot='adaptive-menu-sheet']")).not.toBeNull();
    expect(document.querySelector("[data-vaul-overlay]")).not.toBeNull();
  });

  it("asChild 的菜单项把行渲染到子元素上，不出现 button 套 a", () => {
    stubViewportWidth(393);
    mount(
      <AdaptiveMenu open>
        <AdaptiveMenuTrigger>open</AdaptiveMenuTrigger>
        <AdaptiveMenuContent>
          <AdaptiveMenuItem asChild>
            <a href="/sessions/s1" data-testid="link-item">
              打开会话
            </a>
          </AdaptiveMenuItem>
        </AdaptiveMenuContent>
      </AdaptiveMenu>,
    );
    const link = document.querySelector<HTMLAnchorElement>("[data-testid='link-item']");
    expect(link).not.toBeNull();
    expect(link?.getAttribute("role")).toBe("menuitem");
    expect(link?.getAttribute("data-slot")).toBe("adaptive-menu-item");
    expect(link?.closest("button")).toBeNull();
  });
});

describe("底部面板嵌套", () => {
  it("面板里再开的菜单层级更高（外层 60，里层 70）", () => {
    stubViewportWidth(393);
    mount(
      <BottomSheet open>
        <BottomSheetContent data-testid="outer-sheet">
          <BottomSheetTitle>外层</BottomSheetTitle>
          <AdaptiveMenu open>
            <AdaptiveMenuTrigger>open</AdaptiveMenuTrigger>
            <AdaptiveMenuContent>
              <AdaptiveMenuItem>里层项</AdaptiveMenuItem>
            </AdaptiveMenuContent>
          </AdaptiveMenu>
        </BottomSheetContent>
      </BottomSheet>,
    );
    const outer = document.querySelector<HTMLElement>("[data-testid='outer-sheet']");
    const inner = document.querySelector<HTMLElement>("[data-slot='adaptive-menu-sheet']");
    expect(outer?.style.zIndex ?? "").toBe("");
    expect(inner?.style.zIndex).toBe("70");
  });
});

describe("DirectoryPicker（手机档）", () => {
  it("每行有「进入」按钮，点它进子目录而不是只选中", async () => {
    stubViewportWidth(393);
    const listSpy = vi.spyOn(api, "listLocalDirs").mockImplementation(async (path?: string) => ({
      path: path ?? "/Users/me",
      parent: path === undefined ? null : "/Users/me",
      entries:
        path === undefined
          ? [{ name: "code", path: "/Users/me/code", isGitRepo: false }]
          : [{ name: "app", path: "/Users/me/code/app", isGitRepo: true }],
      truncated: false,
      recent: [],
    }) as Awaited<ReturnType<typeof api.listLocalDirs>>);
    vi.spyOn(api, "inspectLocalDir").mockResolvedValue(undefined as never);
    const onChange = vi.fn();
    mount(<DirectoryPicker value="" onChange={onChange} />);
    await waitFor(() => document.querySelector("[data-testid='directory-picker-enter']") !== null);
    const enter = document.querySelector<HTMLButtonElement>("[data-testid='directory-picker-enter']");
    await act(async () => {
      enter?.click();
    });
    await waitFor(() => listSpy.mock.calls.some((call) => call[0] === "/Users/me/code"));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("电脑档不渲染「进入」按钮", async () => {
    stubViewportWidth(1440);
    vi.spyOn(api, "listLocalDirs").mockResolvedValue({
      path: "/Users/me",
      parent: null,
      entries: [{ name: "code", path: "/Users/me/code", isGitRepo: false }],
      truncated: false,
      recent: [],
    } as Awaited<ReturnType<typeof api.listLocalDirs>>);
    mount(<DirectoryPicker value="" onChange={() => undefined} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.querySelector("[data-testid='directory-picker-enter']")).toBeNull();
  });
});

describe("SelectionToolbar（触屏）", () => {
  it("手指按在浮条上时选区收起，浮条不消失、点击照常生效", () => {
    stubViewportWidth(393);
    const onSelect = vi.fn();
    function Host() {
      const ref = useRef<HTMLDivElement>(null);
      const [mounted] = useState(true);
      return (
        <div>
          <div ref={ref} data-testid="text-host">
            一段可以选中的文字
          </div>
          {mounted ? (
            <SelectionToolbar containerRef={ref} ariaLabel="引用" actions={[{ id: "quote", label: "引用到输入框", onSelect }]} />
          ) : null}
        </div>
      );
    }
    mount(<Host />);
    const host = document.querySelector("[data-testid='text-host']")!;
    const range = document.createRange();
    range.selectNodeContents(host);
    range.getBoundingClientRect = () => ({ top: 200, bottom: 220, left: 10, right: 100, width: 90, height: 20, x: 10, y: 200, toJSON: () => ({}) });
    act(() => {
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    const toolbar = document.querySelector<HTMLElement>("[data-testid='selection-toolbar']");
    expect(toolbar).not.toBeNull();
    act(() => {
      toolbar?.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      window.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    const action = document.querySelector<HTMLButtonElement>("[data-testid='selection-toolbar-action']");
    expect(action).not.toBeNull();
    act(() => action?.click());
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});
