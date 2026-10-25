// @vitest-environment jsdom

import type { SessionListItemDto } from "@suduo/client-contracts";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { SessionList } from "../src/features/sessions/SessionList.js";
import { applyLocalePreference } from "../src/i18n/locale.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** 会话列表里「已不在的项目」入口（项目成员与角色 4.6，复核中 2）。 */

const NOW = Date.parse("2026-10-25T10:00:00.000Z");

function item(id: string, remoteProjectId = "p1"): SessionListItemDto {
  return {
    id,
    projectId: "local-1",
    title: `会话 ${id}`,
    state: "active",
    purpose: "general",
    approvalMode: "ask",
    model: null,
    reasoningEffort: null,
    createdAt: NOW,
    updatedAt: NOW,
    lastActivityAt: NOW,
    version: 1,
    threads: [],
    project: { id: "local-1", name: "商城", rootPath: "/code/shop", state: "active", remoteProjectId },
    requirement: null,
    preview: null,
    runStatus: { running: false, pendingApprovals: 0, lastTurnOutcome: null },
  } as SessionListItemDto;
}

const noop = () => undefined;
const baseProps = {
  loading: false,
  error: null,
  hasMore: false,
  loadingMore: false,
  activeSessionId: null,
  live: null,
  keyword: "",
  canCreate: true,
  createDisabledReason: "",
  onKeywordChange: noop,
  onLoadMore: noop,
  onOpen: noop,
  onCreate: noop,
  onRename: noop,
  onArchive: noop,
  onDelete: noop,
};

let root: Root | null = null;
async function render(element: ReactElement): Promise<void> {
  if (root !== null) await act(async () => root?.unmount());
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root?.render(<TooltipProvider>{element}</TooltipProvider>));
}

beforeEach(() => applyLocalePreference("zh-CN"));
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  applyLocalePreference("system");
});

const $ = (testid: string) => document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);

describe("已不在的项目", () => {
  it("有这类会话时显示入口，点开切到 left-projects；没有时不显示", async () => {
    const onFilterChange = vi.fn();
    await render(<SessionList {...baseProps} items={[item("a")]} filter="all" leftProjectCount={2} onFilterChange={onFilterChange} />);
    expect($("session-list-left-projects")?.textContent).toBe("已不在的项目 · 2 个会话");
    expect($("session-list-left-projects")?.getAttribute("aria-pressed")).toBe("false");
    await act(async () => $("session-list-left-projects")?.click());
    expect(onFilterChange).toHaveBeenCalledWith("left-projects");

    await render(<SessionList {...baseProps} items={[item("a")]} filter="all" onFilterChange={onFilterChange} />);
    expect($("session-list-left-projects")).toBeNull();
  });

  it("left-projects：平铺列出、行上标「已不在项目里」、没有来源切换；入口变成「返回」", async () => {
    const onFilterChange = vi.fn();
    await render(
      <SessionList
        {...baseProps}
        items={[item("gone-1", "p-gone")]}
        filter="left-projects"
        leftProjectCount={1}
        leftProject={(row) => row.project.remoteProjectId === "p-gone"}
        source="all"
        onSourceChange={noop}
        onFilterChange={onFilterChange}
      />,
    );
    expect([...document.querySelectorAll('[data-testid="session-row"]')].map((row) => row.getAttribute("data-session-id"))).toEqual(["gone-1"]);
    expect($("session-row-left-project")?.textContent).toBe("已不在项目里");
    expect(document.querySelectorAll('[data-testid="session-group"]')).toHaveLength(0);
    expect($("session-list-source")).toBeNull();
    expect($("session-list-left-projects")?.textContent).toBe("返回当前项目的会话");
    expect($("session-list-left-projects")?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => $("session-list-left-projects")?.click());
    expect(onFilterChange).toHaveBeenLastCalledWith("all");
  });

  it("left-projects 下没有会话时说明", async () => {
    await render(<SessionList {...baseProps} items={[]} filter="left-projects" onFilterChange={noop} />);
    expect(document.body.textContent).toContain("没有已不在项目里的会话");
  });
});
