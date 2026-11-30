// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangesPanel, SIDE_PANEL_TABS, shownSidePanelTab } from "../src/components/ChangesPanel.js";
import { applyLocalePreference } from "../src/i18n/locale.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function render(node: ReactNode) {
  applyLocalePreference("zh-CN");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(node));
  return container;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("shownSidePanelTab：成员标签默认规则", () => {
  it("SIDE_PANEL_TABS 把 members 排在第一位", () => {
    expect(SIDE_PANEL_TABS[0]).toBe("members");
  });

  it("组内会话且未点过别的标签时，无论浏览器记的是什么都默认显示 members", () => {
    expect(shownSidePanelTab("changes", false, true)).toBe("members");
    expect(shownSidePanelTab("requirement", true, true)).toBe("members");
    expect(shownSidePanelTab("env", null, true)).toBe("members");
    expect(shownSidePanelTab("members", false, true)).toBe("members");
  });

  it("不是组内会话时，记下的 members 退回 changes；其余标签保持既有规则", () => {
    expect(shownSidePanelTab("members", false, false)).toBe("changes");
    expect(shownSidePanelTab("members", true, false)).toBe("changes");
    expect(shownSidePanelTab("members", null)).toBe("changes");
    expect(shownSidePanelTab("requirement", false, false)).toBe("changes");
    expect(shownSidePanelTab("requirement", true, false)).toBe("requirement");
    expect(shownSidePanelTab("env", false, false)).toBe("env");
  });
});

describe("ChangesPanel：成员标签渲染位置与成员数", () => {
  const baseProps = {
    changes: [],
    additions: 0,
    deletions: 0,
    projectId: "p-1",
    projectRoot: "/repo",
    running: false,
    openTargets: [] as const,
    onOpen: vi.fn(),
    onCollapse: vi.fn(),
    onSystemOpen: vi.fn(),
    onError: vi.fn(),
  };

  it("未传 membersPanel 时不渲染「成员」标签", async () => {
    const el = await render(<ChangesPanel {...baseProps} openTargets={[]} />);
    expect(el.querySelector('[data-testid="side-tab-members"]')).toBeNull();
    expect(el.querySelector('[data-testid="side-tab-changes"]')).not.toBeNull();
  });

  it("传入 membersPanel 时「成员」标签排在第一位并显示成员数", async () => {
    const el = await render(
      <ChangesPanel
        {...baseProps}
        openTargets={[]}
        tab="members"
        membersCount={3}
        membersPanel={<div data-testid="mock-members">成员内容</div>}
      />,
    );
    const tabs = [...el.querySelectorAll<HTMLElement>('[role="tab"]')];
    expect(tabs[0]?.getAttribute("data-testid")).toBe("side-tab-members");
    expect(tabs[1]?.getAttribute("data-testid")).toBe("side-tab-changes");
    expect(el.querySelector('[data-testid="side-tab-members-count"]')?.textContent).toBe("3");
    expect(el.querySelector('[data-testid="mock-members"]')?.textContent).toBe("成员内容");
  });
});
