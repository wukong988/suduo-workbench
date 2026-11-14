// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KnowledgeDocDto, KnowledgeHealthResponse, KnowledgeSyncDto, ProjectKnowledgeResponse, SessionContextDto } from "@suduo/client-contracts";

const apiMocks = vi.hoisted(() => ({
  getProjectKnowledge: vi.fn(),
  updateProjectKnowledgeSettings: vi.fn(),
  getKnowledgeDoc: vi.fn(),
  getKnowledgeHealth: vi.fn(),
  getKnowledgeSync: vi.fn(),
  getKnowledgePendingWrapUp: vi.fn(),
  getPlaybookInfo: vi.fn(),
  planKnowledgeScaffold: vi.fn(),
  applyKnowledgeScaffold: vi.fn(),
  updateRequirementsProject: vi.fn(),
  fetchKnowledgeRemote: vi.fn(),
}));
const toastMocks = vi.hoisted(() => ({ toast: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }));

vi.mock("../src/api/client.js", () => {
  class ApiClientError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
      readonly details?: Record<string, unknown>,
    ) {
      super(message);
    }
  }
  return { api: apiMocks, ApiClientError };
});
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, params, children, ...rest }: { to: string; params?: Record<string, string>; children?: ReactNode } & Record<string, unknown>) => {
    const href = Object.entries(params ?? {}).reduce((path, [key, value]) => path.replace(`$${key}`, value), to);
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));
vi.mock("sonner", () => ({
  toast: Object.assign(toastMocks.toast, { success: toastMocks.success, error: toastMocks.error, warning: toastMocks.warning, info: toastMocks.info }),
  Toaster: () => null,
}));
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { dynamicToolTitle } from "../src/event-projection/suduo-tools.js";
import {
  docAbsolutePath,
  docsForRequirement,
  groupDocsByRequirement,
  groupDocsByType,
  parseRequirementField,
  sessionRequirementTarget,
  stripFrontmatter,
  summarizeKnowledge,
} from "../src/features/project-knowledge/logic.js";
import { ProjectKnowledgeSetting } from "../src/features/project-knowledge/ProjectKnowledgeSetting.js";
import { KnowledgeCard } from "../src/features/project-knowledge/KnowledgeCard.js";
import { ProjectPlaybookSetting } from "../src/features/project-knowledge/ProjectPlaybookSetting.js";
import { ScaffoldDialog } from "../src/features/project-knowledge/ScaffoldDialog.js";
import { RelatedDocs } from "../src/features/project-knowledge/RelatedDocs.js";
import { applyLocalePreference } from "../src/i18n/locale.js";
import { messagesFor } from "../src/i18n/messages/index.js";

/**
 * 项目设置「知识库」与会话右栏「相关文档」（需求「项目记忆、知识库与工作方式」K2-1）：概览与分组的纯函数、
 * 页签的几种状态、预览、改位置、相关文档。
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const zh = messagesFor("zh-CN").projectKnowledge;
const NOW = Date.now();

function doc(path: string, overrides: Partial<KnowledgeDocDto> = {}): KnowledgeDocDto {
  return {
    path,
    title: path.split("/").at(-1)!.replace(/\.md$/u, ""),
    docType: "other",
    typeInferred: false,
    lifecycle: "other",
    status: null,
    ended: false,
    requirementKey: null,
    chars: 1_000,
    lines: 20,
    modifiedAt: NOW - 3_600_000,
    hasFrontmatter: true,
    ...overrides,
  };
}

const DOCS: KnowledgeDocDto[] = [
  doc("docs/00_项目总览.md", { title: "项目总览", docType: "project_overview", lifecycle: "evergreen", chars: 6_000 }),
  doc("docs/01_架构设计/总架构.md", { title: "系统总架构", docType: "architecture", lifecycle: "evergreen", chars: 26_000, modifiedAt: NOW - 86_400_000 * 20 }),
  doc("docs/02_需求设计/LK-12-接口安全.md", { title: "接口安全收敛", docType: "requirement", lifecycle: "process", status: "delivering", requirementKey: "LK-12", chars: 23_000 }),
  doc("docs/03_开发计划/LK-12-接口安全-技术设计.md", { title: "接口安全收敛 技术设计", docType: "technical_design", lifecycle: "process", requirementKey: "LK-12", chars: 118_000, modifiedAt: NOW - 60_000 }),
  doc("docs/02_需求设计/LK-12-汇报版.md", { title: "接口安全排查结果", docType: "report", lifecycle: "process", requirementKey: "LK-12", chars: 9_000 }),
  doc("docs/02_需求设计/LK-1-发信.md", { title: "发信机制加固", docType: "requirement", lifecycle: "process", status: "delivered", ended: true, requirementKey: "LK-1", chars: 8_000 }),
  doc("docs/03_开发计划/LK-1-发信-技术设计.md", { title: "发信机制加固 技术设计", docType: "technical_design", lifecycle: "process", ended: true, requirementKey: "LK-1", chars: 12_000 }),
  doc("docs/03_开发计划/接手工作安排.md", { title: "接手工作安排", docType: "plan", lifecycle: "process", typeInferred: true, hasFrontmatter: false, chars: 4_000 }),
  doc("docs/00_文档地图.md", { title: "文档地图", typeInferred: true, hasFrontmatter: false, chars: 9_000 }),
  doc("docs/99_归档/旧总览.md", { title: "旧总览", docType: "project_overview", lifecycle: "archived", chars: 1_500 }),
  doc("docs/02_需求设计/_模板_需求.md", { title: "模板", docType: "requirement", lifecycle: "template", status: "drafting", chars: 3_000 }),
];

function overview(overrides: Partial<ProjectKnowledgeResponse> = {}): ProjectKnowledgeResponse {
  return {
    settings: { enabled: true, docsPath: "docs" },
    location: { state: "ready", projectRoot: "/Users/me/code/shop", versionControlled: true },
    docs: DOCS,
    truncated: false,
    ...overrides,
  };
}

let root: Root | null = null;
let node: HTMLElement | null = null;
let queryClient: QueryClient | null = null;

beforeEach(() => {
  applyLocalePreference("zh-CN");
  for (const mock of [...Object.values(apiMocks), ...Object.values(toastMocks)]) mock.mockReset();
  // 同步状态另有一组用例；别的用例里按「不在仓库里」算（同步块不显示）。
  apiMocks.getKnowledgeSync.mockResolvedValue(syncOf({ state: "untracked" }));
});

function syncOf(overrides: Partial<KnowledgeSyncDto> = {}): KnowledgeSyncDto {
  return { state: "ready", branch: "main", upstream: "origin/main", uncommitted: 0, ignoredDocs: 0, unpushed: 0, behind: 0, checkedAt: new Date(Date.now() - 5 * 60_000).toISOString(), ...overrides };
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  node?.remove();
  node = null;
  queryClient?.clear();
  document.body.innerHTML = "";
});

async function flush(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(element: ReactNode): Promise<void> {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <QueryClientProvider client={queryClient!}>
        <TooltipProvider>{element}</TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await flush();
}

const $ = (testid: string, scope: ParentNode = document) => scope.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
const $$ = (testid: string, scope: ParentNode = document) => Array.from(scope.querySelectorAll<HTMLElement>(`[data-testid="${testid}"]`));

async function click(element: Element | null | undefined): Promise<void> {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
  await flush();
}

async function typeInto(element: HTMLElement | null, value: string): Promise<void> {
  expect(element).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush(2);
}

describe("概览与分组（纯函数）", () => {
  it("三类各多少；过程文档进行中 / 已结束；需要留意的；最大的几篇不含归档与模板", () => {
    const summary = summarizeKnowledge(DOCS, 2);
    expect(summary.total).toEqual({ count: 10, chars: 216_500 });
    expect(summary.evergreen).toEqual({ count: 2, chars: 32_000 });
    expect(summary.process).toEqual({ count: 6, chars: 174_000, active: 4, ended: 2 });
    expect(summary.archived.count).toBe(1);
    expect(summary.other.count).toBe(1);
    expect(summary.templates).toBe(1);
    expect(summary.typeInferred.map((item) => item.title)).toEqual(["接手工作安排", "文档地图"]);
    // 没写状态、也没跟着需求算已结束的过程文档。
    expect(summary.noStatus.map((item) => item.title)).toEqual(["接口安全收敛 技术设计", "接口安全排查结果", "接手工作安排"]);
    expect(summary.unlinked.map((item) => item.title)).toEqual(["接手工作安排"]);
    expect(summary.largest.map((item) => item.title)).toEqual(["接口安全收敛 技术设计", "系统总架构"]);
  });

  it("按类型：常青在前、过程在后、其他最后；不含归档与模板；组内最近改的在前", () => {
    const groups = groupDocsByType(DOCS);
    expect(groups.map((group) => [group.type, group.docs.length])).toEqual([
      ["project_overview", 1],
      ["architecture", 1],
      ["requirement", 2],
      ["technical_design", 2],
      ["plan", 1],
      ["report", 1],
      ["other", 1],
    ]);
    expect(groups.find((group) => group.type === "technical_design")?.docs[0]?.title).toBe("接口安全收敛 技术设计");
    expect(groups.find((group) => group.type === "technical_design")?.totals).toEqual({ count: 2, chars: 130_000 });
  });

  it("按需求：进行中的在前；组里需求文档、技术设计、汇报依次；没关联的过程文档另列", () => {
    const { groups, unlinked } = groupDocsByRequirement(DOCS);
    expect(groups.map((group) => [group.key, group.title, group.ended, group.docs.map((item) => item.docType)])).toEqual([
      ["LK-12", "接口安全收敛", false, ["requirement", "technical_design", "report"]],
      ["LK-1", "发信机制加固", true, ["requirement", "technical_design"]],
    ]);
    expect(groups[0]?.totals).toEqual({ count: 3, chars: 150_000 });
    expect(unlinked.map((item) => item.title)).toEqual(["接手工作安排"]);
    expect(docsForRequirement(DOCS, "LK-12").map((item) => item.title)).toEqual(["接口安全收敛", "接口安全收敛 技术设计", "接口安全排查结果"]);
    expect(docsForRequirement(DOCS, "LK-99")).toEqual([]);
    expect(docsForRequirement(DOCS, null)).toEqual([]);
  });

  it("会话所属需求的编号；绝对路径；去掉文档头部；字数的说法；记忆的需求标签", () => {
    const base: SessionContextDto = { sessionId: "s1", kind: "requirement", contextMode: "tools", remoteProjectId: "p1", requirement: null };
    expect(sessionRequirementTarget({ ...base, requirement: { remoteRequirementId: "r1", number: 3, title: "x", startVersion: 1, startedAt: 1 } })).toEqual({ projectId: "p1", key: "REQ-3" });
    expect(
      sessionRequirementTarget({ ...base, kind: "external", externalItem: { externalItemId: "e1", number: 12, title: "x", site: "feishu", baseToken: "b", tableId: "t", recordId: "r" } }),
    ).toEqual({ projectId: "p1", key: "LK-12" });
    expect(sessionRequirementTarget({ ...base, kind: "project" })).toBeNull();
    expect(sessionRequirementTarget({ ...base, remoteProjectId: null })).toBeNull();
    expect(docAbsolutePath("/Users/me/shop/", "docs/02_需求设计/a.md")).toBe("/Users/me/shop/docs/02_需求设计/a.md");
    expect(docAbsolutePath("C:\\code\\shop", "docs/a.md")).toBe("C:\\code\\shop\\docs\\a.md");
    expect(stripFrontmatter("---\ntitle: A\n---\n\n# 正文\n")).toBe("\n# 正文\n");
    expect(stripFrontmatter("# 没有头部\n---\n")).toBe("# 没有头部\n---\n");
    expect(stripFrontmatter("---\n---\n正文")).toBe("正文");
    expect([680, 12_000, 1_680_000].map((chars) => zh.size(chars))).toEqual(["680 字", "1.2 万字", "168 万字"]);
    expect([680, 12_000, 1_680_000].map((chars) => messagesFor("en").projectKnowledge.size(chars))).toEqual(["680 chars", "12k chars", "1680k chars"]);
    expect([parseRequirementField(""), parseRequirementField(" lk-12 "), parseRequirementField("十二")]).toEqual([null, "LK-12", undefined]);
  });
});

describe("时间线上的动作名", () => {
  it("知识库工具：搜索接关键字，看大纲 / 读文档接文件名与章节", () => {
    const t = messagesFor("zh-CN");
    expect(dynamicToolTitle("suduo_docs_search", t, undefined, { query: " 告警  阈值 ", limit: 5 })).toBe("搜知识库 · 告警 阈值");
    expect(dynamicToolTitle("suduo_docs_outline", t, undefined, { path: "docs/01_架构设计/总架构.md" })).toBe("看文档大纲 · 总架构.md");
    expect(dynamicToolTitle("suduo_docs_read", t, undefined, { path: "docs/01_架构设计/总架构.md", section: 12 })).toBe("读文档 · 总架构.md §12");
    expect(dynamicToolTitle("suduo_docs_read", t, undefined, { path: "docs/a.md", section: "二、部署" })).toBe("读文档 · a.md §二、部署");
    expect(dynamicToolTitle("suduo_docs_search", t, undefined, {})).toBe("搜知识库");
    expect(dynamicToolTitle("suduo_docs_search", messagesFor("en"), undefined, { query: "nginx" })).toBe("Search the knowledge base · nginx");
    expect(dynamicToolTitle("suduo_docs_check", t, undefined, {})).toBe("知识库体检");
    expect(dynamicToolTitle("suduo_docs_check", messagesFor("en"), undefined, {})).toBe("Check the knowledge base");
  });
});

describe("项目设置 › 知识库", () => {
  it("没关联本机目录、目录里没有知识库：给说明；读不出来时说明", async () => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview({ location: { state: "unmapped", projectRoot: null, versionControlled: null }, docs: [] }));
    await render(<ProjectKnowledgeSetting projectId="p1" />);
    expect($("project-knowledge-unmapped")?.textContent).toBe(zh.location.unmapped);
    expect($("project-knowledge-location")).toBeNull();
    // 开关不看目录找没找到：没关联、没找到时也看得到、能改。
    expect($("project-knowledge-enabled")?.getAttribute("aria-checked")).toBe("true");
    await act(async () => root?.unmount());

    apiMocks.getProjectKnowledge.mockResolvedValue(overview({ location: { state: "missing", projectRoot: "/Users/me/code/shop", versionControlled: null }, docs: [] }));
    await render(<ProjectKnowledgeSetting projectId="p1" />);
    expect($("project-knowledge-missing")?.textContent).toBe(zh.location.missing("docs"));
    // 没找到目录时照样可以改位置、改开关。
    expect($("project-knowledge-change")).toBeTruthy();
    expect($("project-knowledge-enabled")).toBeTruthy();
    await act(async () => root?.unmount());

    apiMocks.getProjectKnowledge.mockRejectedValue(new Error("boom"));
    await render(<ProjectKnowledgeSetting projectId="p1" />);
    expect($("inline-error")?.textContent).toContain("知识库读不出来");
  });

  it("概览、不在版本管理里的提醒、按类型 / 按需求两种列表", async () => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview({ location: { state: "ready", projectRoot: "/Users/me/code/shop", versionControlled: false } }));
    await render(<ProjectKnowledgeSetting projectId="p1" />);
    expect($("project-knowledge-not-versioned")?.textContent).toContain("不在任何 git 仓库里");
    expect($("project-knowledge-path")?.textContent).toBe("docs");
    const tiles = Object.fromEntries($$("project-knowledge-tile").map((tile) => [tile.dataset["kind"], tile.textContent]));
    expect(tiles["evergreen"]).toContain("2 篇 · 3.2 万字");
    expect(tiles["process"]).toContain("6 篇 · 17.4 万字");
    expect(tiles["process"]).toContain("进行中 4 · 已结束 2");
    expect(tiles["rest"]).toContain("归档 1 · 其他 1 · 模板 1");

    await click($("project-knowledge-attention-toggle"));
    const attention = $("project-knowledge-attention")?.textContent ?? "";
    expect(attention).toContain(zh.attention.typeInferred(2));
    expect(attention).toContain(zh.attention.noStatus(3));
    expect(attention).toContain(zh.attention.unlinked(1));
    expect(attention).toContain("接口安全收敛 技术设计");
    // 每一类都列出是哪几篇（点开可以看），不只给个数。
    const lists = Object.fromEntries($$("project-knowledge-attention-list").map((list) => [list.dataset["kind"], Array.from(list.querySelectorAll("button")).map((button) => button.textContent)]));
    expect(lists["type-inferred"]).toEqual(["接手工作安排", "文档地图"]);
    expect(lists["unlinked"]).toEqual(["接手工作安排"]);
    expect(lists["no-status"]).toEqual(["接口安全收敛 技术设计", "接口安全排查结果", "接手工作安排"]);
    expect(lists["largest"]?.[0]).toBe("接口安全收敛 技术设计");

    expect($("project-knowledge-list")?.dataset["view"]).toBe("type");
    expect($$("project-knowledge-type-group").map((group) => group.dataset["type"])).toEqual(["project_overview", "architecture", "requirement", "technical_design", "plan", "report", "other"]);
    // 归档与模板不在列表里。
    expect($$("project-knowledge-doc").map((row) => row.dataset["path"])).not.toContain("docs/99_归档/旧总览.md");
    expect($$("project-knowledge-doc")).toHaveLength(9);

    const byRequirement = Array.from($("project-knowledge-view")?.querySelectorAll("button") ?? []).find((button) => button.textContent === zh.view.byRequirement);
    await click(byRequirement);
    expect($$("project-knowledge-requirement-group").map((group) => group.dataset["key"])).toEqual(["LK-12", "LK-1"]);
    const groups = $$("project-knowledge-group").map((header) => header.textContent);
    expect(groups[0]).toContain("LK-12 · 接口安全收敛");
    expect(groups[0]).toContain("进行中");
    expect(groups[1]).toContain("已结束");
    expect($("project-knowledge-unlinked-group")?.textContent).toContain("接手工作安排");
  });

  it("点一篇只读预览：渲染正文，不显示文档头部；太长时说明", async () => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview());
    apiMocks.getKnowledgeDoc.mockResolvedValue({ path: "docs/00_项目总览.md", content: "---\ntitle: 项目总览\ndoc_type: project_overview\n---\n\n# 一句话\n\n这是一个商城。\n", truncated: true });
    await render(<ProjectKnowledgeSetting projectId="p1" />);
    await click($$("project-knowledge-doc").find((row) => row.dataset["path"] === "docs/00_项目总览.md"));
    expect(apiMocks.getKnowledgeDoc).toHaveBeenCalledWith("p1", "docs/00_项目总览.md", expect.anything());
    const content = $("knowledge-doc-content");
    expect(content?.querySelector("h1")?.textContent).toBe("一句话");
    expect(content?.textContent).toContain("这是一个商城。");
    expect(content?.textContent).not.toContain("doc_type");
    expect($("knowledge-doc-preview")?.textContent).toContain(zh.preview.truncated);
  });

  it("开关：在这个项目的会话里使用知识库", async () => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview());
    apiMocks.updateProjectKnowledgeSettings.mockResolvedValue({ enabled: false, docsPath: "docs" });
    await render(<ProjectKnowledgeSetting projectId="p1" />);
    expect($("project-knowledge-enabled")?.getAttribute("aria-checked")).toBe("true");
    await click($("project-knowledge-enabled"));
    expect(apiMocks.updateProjectKnowledgeSettings).toHaveBeenCalledWith("p1", { enabled: false });
    expect(apiMocks.getProjectKnowledge).toHaveBeenCalledTimes(2);
  });

  it("改知识库位置：保存后重新清点；没改就不发请求", async () => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview());
    apiMocks.updateProjectKnowledgeSettings.mockResolvedValue({ enabled: true, docsPath: "kb" });
    await render(<ProjectKnowledgeSetting projectId="p1" />);
    await click($("project-knowledge-change"));
    await click($("project-knowledge-path-save"));
    expect(apiMocks.updateProjectKnowledgeSettings).not.toHaveBeenCalled();
    await click($("project-knowledge-change"));
    await typeInto($("project-knowledge-path-input"), "kb");
    await click($("project-knowledge-path-save"));
    expect(apiMocks.updateProjectKnowledgeSettings).toHaveBeenCalledWith("p1", { docsPath: "kb" });
    expect(apiMocks.getProjectKnowledge).toHaveBeenCalledTimes(2);
    expect($("project-knowledge-path-input")).toBeNull();
  });
});

describe("会话右栏的相关文档", () => {
  it("列出关联到这条需求的文档；点开时把绝对路径交给会话的文件预览", async () => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview());
    const onOpenDoc = vi.fn();
    await render(<RelatedDocs projectId="p1" requirementKey="LK-12" onOpenDoc={onOpenDoc} />);
    const rows = $$("requirement-related-doc");
    expect(rows.map((row) => row.dataset["path"])).toEqual(["docs/02_需求设计/LK-12-接口安全.md", "docs/03_开发计划/LK-12-接口安全-技术设计.md", "docs/02_需求设计/LK-12-汇报版.md"]);
    expect(rows[1]?.textContent).toContain("技术设计");
    expect(rows[1]?.textContent).toContain("11.8 万字");
    await click(rows[1]);
    expect(onOpenDoc).toHaveBeenCalledWith("/Users/me/code/shop/docs/03_开发计划/LK-12-接口安全-技术设计.md");
  });

  it("没有关联文档、没有需求编号：整段不显示；知识库读不出来：说原因并给重试", async () => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview());
    await render(<RelatedDocs projectId="p1" requirementKey="LK-99" />);
    expect($("requirement-related-docs")).toBeNull();
    await act(async () => root?.unmount());
    await render(<RelatedDocs projectId="p1" requirementKey={null} />);
    expect($("requirement-related-docs")).toBeNull();
    expect(apiMocks.getProjectKnowledge).toHaveBeenCalledTimes(1);
    await act(async () => root?.unmount());
    apiMocks.getProjectKnowledge.mockRejectedValueOnce(new Error("boom"));
    await render(<RelatedDocs projectId="p1" requirementKey="LK-12" />);
    expect($("requirement-related-docs")?.dataset["state"]).toBe("error");
    expect($("requirement-related-docs")?.textContent).toContain("相关文档查不到");
    // 重试后读到了：照常列出。
    apiMocks.getProjectKnowledge.mockResolvedValue(overview());
    await click($("requirement-related-docs-retry"));
    expect($$("requirement-related-doc")).toHaveLength(3);
  });

  it("没有会话的文件预览时用自带的只读预览", async () => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview());
    apiMocks.getKnowledgeDoc.mockResolvedValue({ path: "docs/02_需求设计/LK-1-发信.md", content: "# 发信\n", truncated: false });
    await render(<RelatedDocs projectId="p1" requirementKey="LK-1" />);
    await click($$("requirement-related-doc")[0]);
    expect($("knowledge-doc-content")?.querySelector("h1")?.textContent).toBe("发信");
  });
});

function health(overrides: Partial<KnowledgeHealthResponse> = {}): KnowledgeHealthResponse {
  return {
    state: "ready",
    checkedAt: NOW,
    docs: 9,
    board: "checked",
    statusMismatches: [],
    statusMismatchMore: 0,
    statusCompared: 0,
    larkSkipped: 0,
    statusUncomparable: 0,
    stale: [],
    staleMore: 0,
    staleUndated: 0,
    brokenLinks: [],
    brokenLinkTotal: 0,
    brokenLinkDocs: 0,
    linksChecked: 0,
    linksTruncated: false,
    scanTruncated: false,
    unreadable: 0,
    ...overrides,
  };
}

describe("项目设置 › 知识库 › 体检（K2-4）", () => {
  it("点了才跑；三类发现分组列出，点文档名打开预览；没比的 Lark 行写明", async () => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview());
    apiMocks.getKnowledgeHealth.mockResolvedValue(
      health({
        statusMismatches: [
          { path: "docs/02_需求设计/REQ-4-报表.md", title: "报表", requirementKey: "REQ-4", docStatus: "delivering", boardStatus: "completed", kind: "board_completed" },
          { path: "docs/02_需求设计/REQ-3-登录.md", title: "登录", requirementKey: "REQ-3", docStatus: "delivered", boardStatus: "in_development", kind: "doc_ended" },
        ],
        larkSkipped: 2,
        stale: [{ path: "docs/00_项目总览.md", title: "项目总览", docType: "project_overview", updatedAt: new Date(2026, 0, 1).getTime(), declared: true, endedAfter: 3, referencedBy: 1 }],
        brokenLinks: [{ path: "docs/01_架构设计/总架构.md", title: "系统总架构", line: 12, target: "../旧架构.md" }],
        brokenLinkTotal: 7,
        brokenLinkDocs: 2,
      }),
    );
    apiMocks.getKnowledgeDoc.mockResolvedValue({ path: "docs/00_项目总览.md", content: "# 总览\n", truncated: false });
    await render(<ProjectKnowledgeSetting projectId="p1" />);
    expect($("project-knowledge-health")?.textContent).toContain(zh.health.hint);
    expect(apiMocks.getKnowledgeHealth).not.toHaveBeenCalled();
    await click($("project-knowledge-health-run"));
    expect(apiMocks.getKnowledgeHealth).toHaveBeenCalledWith("p1");
    const groups = $$("project-knowledge-health-group");
    expect(groups.map((group) => group.dataset["kind"])).toEqual(["status", "stale", "links"]);
    expect(groups[0]?.textContent).toContain(zh.health.status.title(2));
    expect(groups[0]?.textContent).toContain(zh.health.status.boardCompleted("REQ-4", "delivering"));
    expect(groups[0]?.textContent).toContain(zh.health.status.docEnded("REQ-3", "delivered", "开发中"));
    expect(groups[1]?.textContent).toContain("上次更新");
    expect(groups[1]?.textContent).toContain("之后结束了 3 条需求，其中 1 条的文档引用过它");
    expect(groups[2]?.textContent).toContain(zh.health.links.title(7, 2));
    expect(groups[2]?.textContent).toContain(zh.health.links.item(12, "../旧架构.md"));
    // 只列了一处，还有 6 处。
    expect(groups[2]?.textContent).toContain(zh.health.more(6));
    expect($("project-knowledge-health-lark-skipped")?.dataset["reason"]).toBe("unavailable");
    expect($("project-knowledge-health-result")?.textContent).toContain(zh.health.status.larkUnavailable(2));
    // 有发现时不说「没有发现问题」。
    expect($("project-knowledge-health-clean")).toBeNull();
    // 点文档名：打开这一篇的只读预览。
    await click($$("project-knowledge-health-item").find((item) => item.dataset["path"] === "docs/00_项目总览.md")?.querySelector("button"));
    expect(apiMocks.getKnowledgeDoc).toHaveBeenCalledWith("p1", "docs/00_项目总览.md", expect.anything());
  });

  it("没问题就说没问题；看板读不到写明没查（不显示成没问题）；没查全的各说各的；体检没做成说明原因", async () => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview());
    apiMocks.getKnowledgeHealth.mockResolvedValueOnce(health());
    await render(<ProjectKnowledgeSetting projectId="p1" />);
    await click($("project-knowledge-health-run"));
    expect($("project-knowledge-health-clean")?.textContent).toBe(zh.health.clean);
    expect($("project-knowledge-health")?.textContent).toContain(zh.health.checked(9));

    apiMocks.getKnowledgeHealth.mockResolvedValueOnce(health({ board: "unavailable", scanTruncated: true, unreadable: 2, linksTruncated: true }));
    await click($("project-knowledge-health-run"));
    expect($("project-knowledge-health-board-unavailable")?.textContent).toBe(zh.health.status.unavailable);
    // 没查、没查全时不说成没问题：只说查到的部分。
    expect($("project-knowledge-health-clean")?.textContent).toBe(zh.health.cleanPartial);
    const result = $("project-knowledge-health-result")?.textContent ?? "";
    expect(result).toContain(zh.health.scanTruncated);
    expect(result).toContain(zh.health.unreadable(2));
    expect(result).toContain(zh.health.linksTruncated);

    // 有需求文档认不出编号所以没比、有需求没写日期所以没算：各说各的，同样不说成没问题；日期来自文件修改时间的标出来。
    apiMocks.getKnowledgeHealth.mockResolvedValueOnce(
      health({
        statusUncomparable: 44,
        staleUndated: 3,
        stale: [{ path: "docs/00_项目总览.md", title: "项目总览", docType: "project_overview", updatedAt: new Date(2026, 0, 1).getTime(), declared: false, endedAfter: 4, referencedBy: 0 }],
      }),
    );
    await click($("project-knowledge-health-run"));
    const partial = $("project-knowledge-health-result")?.textContent ?? "";
    expect(partial).toContain(zh.health.status.uncomparable(44));
    expect(partial).toContain(zh.health.stale.undated(3));
    expect(partial).toContain("文件修改于");
    expect($("project-knowledge-health-clean")).toBeNull();

    // 点的那一刻知识库目录找不到了：说这个原因，不显示成「查了 0 篇、读不到看板」。
    apiMocks.getKnowledgeHealth.mockResolvedValueOnce(health({ state: "missing", docs: 0, board: "unavailable" }));
    await click($("project-knowledge-health-run"));
    expect($("project-knowledge-health-not-ready")?.textContent).toBe(zh.health.notReady);
    expect($("project-knowledge-health-result")).toBeNull();

    apiMocks.getKnowledgeHealth.mockRejectedValueOnce(new Error("boom"));
    await click($("project-knowledge-health-run"));
    expect($("inline-error")?.textContent).toContain("体检没有做成");
  });
});

describe("会话右栏的相关文档 › 交付收尾（K2-4）", () => {
  it("有知识库时给入口，点了交给会话去发；需求已完成而文档还没收尾时提示", async () => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview());
    const onRequest = vi.fn();
    await render(<RelatedDocs projectId="p1" requirementKey="LK-12" wrapUp={{ completed: true, onRequest }} />);
    expect($("requirement-wrap-up")?.textContent).toBe(zh.wrapUp.action);
    // LK-12 的文档还在进行中，看板却已完成：提示。
    expect($("requirement-wrap-up-pending")?.textContent).toBe(zh.wrapUp.pending);
    await click($("requirement-wrap-up"));
    expect(onRequest).toHaveBeenCalledTimes(1);
    await act(async () => root?.unmount());

    // 看板没完成、或不知道（Lark 行）：入口照给，不提示。文档都已结束的也不提示。
    await render(<RelatedDocs projectId="p1" requirementKey="LK-12" wrapUp={{ completed: null, onRequest }} />);
    expect($("requirement-wrap-up")).toBeTruthy();
    expect($("requirement-wrap-up-pending")).toBeNull();
    await act(async () => root?.unmount());
    await render(<RelatedDocs projectId="p1" requirementKey="LK-1" wrapUp={{ completed: true, onRequest }} />);
    expect($("requirement-wrap-up")).toBeTruthy();
    expect($("requirement-wrap-up-pending")).toBeNull();
    await act(async () => root?.unmount());

    // 过程文档都已交付，只是还关联着一篇决策记录（它没有「已交付」这回事）：不提示（独立复核 M4）。
    queryClient?.clear();
    apiMocks.getProjectKnowledge.mockResolvedValue(
      overview({ docs: [...DOCS, doc("docs/06_决策记录/ADR-0007-发信改用队列.md", { title: "发信改用队列", docType: "adr", lifecycle: "evergreen", status: "accepted", requirementKey: "LK-1" })] }),
    );
    await render(<RelatedDocs projectId="p1" requirementKey="LK-1" wrapUp={{ completed: true, onRequest }} />);
    expect($$("requirement-related-doc")).toHaveLength(3);
    expect($("requirement-wrap-up-pending")).toBeNull();
  });

  it("这条需求还没有文档也给入口；没给 wrapUp、知识库关着或没找到时不给", async () => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview());
    await render(<RelatedDocs projectId="p1" requirementKey="LK-99" wrapUp={{ completed: false, onRequest: vi.fn() }} />);
    expect($("requirement-wrap-up")).toBeTruthy();
    expect($("requirement-related-docs")?.textContent).toContain(zh.related.none);
    await act(async () => root?.unmount());

    await render(<RelatedDocs projectId="p1" requirementKey="LK-12" />);
    expect($("requirement-related-docs")).toBeTruthy();
    expect($("requirement-wrap-up")).toBeNull();
    await act(async () => root?.unmount());

    // 开关关着：相关文档照常列，不给收尾的入口。
    queryClient?.clear();
    apiMocks.getProjectKnowledge.mockResolvedValue(overview({ settings: { enabled: false, docsPath: "docs" } }));
    await render(<RelatedDocs projectId="p1" requirementKey="LK-12" wrapUp={{ completed: true, onRequest: vi.fn() }} />);
    expect($$("requirement-related-doc").length).toBeGreaterThan(0);
    expect($("requirement-wrap-up")).toBeNull();
    await act(async () => root?.unmount());

    apiMocks.getProjectKnowledge.mockResolvedValue(overview({ location: { state: "missing", projectRoot: "/Users/me/code/shop", versionControlled: null }, docs: [] }));
    await render(<RelatedDocs projectId="p1" requirementKey="LK-12" wrapUp={{ completed: true, onRequest: vi.fn() }} />);
    expect($("requirement-related-docs")).toBeNull();
  });

  it("发给 Agent 的话：四件事、先列后做，不写工具名；中英都有", () => {
    for (const locale of ["zh-CN", "en"] as const) {
      const message = messagesFor(locale).projectKnowledge.wrapUp.message;
      expect(message.split("\n")).toHaveLength(7);
      expect(message).not.toMatch(/suduo_|docs_search|memory_list/u);
    }
    expect(zh.wrapUp.message).toContain("等我逐项确认后再动手");
  });
});


describe("项目设置 › 知识库 › 同步（K2-5）", () => {
  const ready = () => apiMocks.getProjectKnowledge.mockResolvedValue(overview({ location: { state: "ready", projectRoot: "/Users/me/code/shop", versionControlled: true } }));
  const differs = () => Array.from($("project-knowledge-sync-differs")?.querySelectorAll("li") ?? []).map((item) => [item.dataset["kind"], item.textContent]);

  it("和远端有出入：落后、没提交、没推送各说各的，带分支与上次核对的时间", async () => {
    ready();
    apiMocks.getKnowledgeSync.mockResolvedValue(syncOf({ behind: 2, uncommitted: 3, unpushed: 1 }));
    await render(<ProjectKnowledgeSetting projectId="p1" />);
    const block = $("project-knowledge-sync");
    expect(block?.dataset["state"]).toBe("ready");
    expect(block?.textContent).toContain(zh.sync.where("main", "origin/main"));
    expect(differs()).toEqual([
      ["behind", "落后远端 2 个提交"],
      ["uncommitted", "3 个文件改了没提交"],
      ["unpushed", "1 个提交没推送"],
    ]);
    expect($("project-knowledge-sync-checked")?.dataset["known"]).toBe("true");
    expect($("project-knowledge-sync-checked")?.textContent).toContain("上次和远端核对：5 分钟前");
    expect($("project-knowledge-sync-same")).toBeNull();
  });

  it("「和远端一致」只在都数得出来、都是 0、知道上次什么时候核对时才说（KG3）", async () => {
    ready();
    apiMocks.getKnowledgeSync.mockResolvedValue(syncOf());
    await render(<ProjectKnowledgeSetting projectId="p1" />);
    expect($("project-knowledge-sync-same")?.textContent).toBe(zh.sync.same);

    apiMocks.getKnowledgeSync.mockResolvedValue(syncOf({ checkedAt: null }));
    await click($("project-knowledge-refresh"));
    expect($("project-knowledge-sync-same")).toBeNull();
    expect($("project-knowledge-sync-local-clean")?.textContent).toBe(zh.sync.localClean);
    expect($("project-knowledge-sync-checked")?.dataset["known"]).toBe("false");
    expect($("project-knowledge-sync-checked")?.textContent).toBe(zh.sync.neverChecked);

    apiMocks.getKnowledgeSync.mockResolvedValue(syncOf({ branch: "feature", upstream: null, unpushed: null, behind: null, checkedAt: null }));
    await click($("project-knowledge-refresh"));
    expect($("project-knowledge-sync-same")).toBeNull();
    expect($("project-knowledge-sync-no-upstream")?.textContent).toBe(zh.sync.noUpstream);
    expect($("project-knowledge-sync-checked")).toBeNull();
  });

  it("核对远端：核对上了数字更新；没核对上只说原因，本机的数字照常显示（KG4）", async () => {
    ready();
    apiMocks.getKnowledgeSync.mockResolvedValue(syncOf());
    apiMocks.fetchKnowledgeRemote.mockResolvedValueOnce({ sync: syncOf({ behind: 4 }), failure: null, detail: null });
    await render(<ProjectKnowledgeSetting projectId="p1" />);
    await click($("project-knowledge-sync-fetch"));
    expect(apiMocks.fetchKnowledgeRemote).toHaveBeenCalledWith("p1");
    expect(differs()).toEqual([["behind", "落后远端 4 个提交"]]);
    // 核对上了也有一句（没有对应的远端分支时数字不会变，不说就像没反应）。
    expect($("project-knowledge-sync-notice")?.dataset["tone"]).toBe("info");
    expect($("project-knowledge-sync-notice")?.textContent).toBe(zh.sync.fetched);

    apiMocks.fetchKnowledgeRemote.mockResolvedValueOnce({ sync: syncOf({ uncommitted: 1 }), failure: "failed", detail: "fatal: Could not resolve host" });
    await click($("project-knowledge-sync-fetch"));
    expect($("project-knowledge-sync-notice")?.textContent).toBe("没核对上：fatal: Could not resolve host");
    expect(differs()).toEqual([["uncommitted", "1 个文件改了没提交"]]);

    apiMocks.fetchKnowledgeRemote.mockResolvedValueOnce({ sync: syncOf(), failure: "timeout", detail: null });
    await click($("project-knowledge-sync-fetch"));
    expect($("project-knowledge-sync-notice")?.textContent).toBe(zh.sync.fetchTimeout);

    apiMocks.fetchKnowledgeRemote.mockRejectedValueOnce(new Error("boom"));
    await click($("project-knowledge-sync-fetch"));
    expect($("project-knowledge-sync-notice")?.textContent).toContain("没核对上");
    expect($("project-knowledge-sync-notice")?.dataset["tone"]).toBe("warning");

    // 之后点刷新重读：上一次核对的那句话不再留着。
    await click($("project-knowledge-refresh"));
    expect($("project-knowledge-sync-notice")).toBeNull();
  });

  it.each([
    ["no_git", zh.sync.noGit],
    ["ignored", zh.sync.ignored],
    ["unknown", zh.sync.unknown],
  ] as const)("比不了的各说各的，没有核对按钮：%s", async (state, expected) => {
    ready();
    apiMocks.getKnowledgeSync.mockResolvedValue(syncOf({ state, branch: null, upstream: null, uncommitted: null, unpushed: null, behind: null, checkedAt: null }));
    await render(<ProjectKnowledgeSetting projectId="p1" />);
    expect($("project-knowledge-sync")?.dataset["state"]).toBe(state);
    expect($("project-knowledge-sync-unavailable")?.textContent).toBe(expected);
    expect($("project-knowledge-sync-fetch")).toBeNull();
  });

  it("数不出来的、很久以前核对的、有文档被忽略的：都不显示成「和远端一致」（KG3，复核 M3、L2）", async () => {
    ready();
    apiMocks.getKnowledgeSync.mockResolvedValue(syncOf({ behind: null, unpushed: null }));
    await render(<ProjectKnowledgeSetting projectId="p1" />);
    expect($("project-knowledge-sync-same")).toBeNull();
    expect($("project-knowledge-sync-uncounted")?.textContent).toBe(zh.sync.uncounted);

    apiMocks.getKnowledgeSync.mockResolvedValue(syncOf({ checkedAt: new Date(Date.now() - 10 * 86_400_000).toISOString() }));
    await click($("project-knowledge-refresh"));
    expect($("project-knowledge-sync-same")).toBeNull();
    expect($("project-knowledge-sync-uncounted")).toBeNull();
    expect($("project-knowledge-sync-checked")?.dataset["known"]).toBe("stale");
    expect($("project-knowledge-sync-checked")?.textContent).toContain("已经过了很久");

    apiMocks.getKnowledgeSync.mockResolvedValue(syncOf({ ignoredDocs: 2 }));
    await click($("project-knowledge-refresh"));
    expect($("project-knowledge-sync-same")).toBeNull();
    expect($("project-knowledge-sync-ignored-docs")?.textContent).toBe(zh.sync.ignoredDocs(2));
  });

  it("不在仓库里的由原有的提醒说，同步块不重复", async () => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview({ location: { state: "ready", projectRoot: "/Users/me/code/shop", versionControlled: false } }));
    await render(<ProjectKnowledgeSetting projectId="p1" />);
    expect($("project-knowledge-not-versioned")).not.toBeNull();
    expect($("project-knowledge-sync")).toBeNull();
  });

  it("交付收尾的预置话提醒提交推送，并说明 Agent 不自己提交推送（KG5）", () => {
    expect(zh.wrapUp.message).toContain("提醒我把知识库的改动提交并推送");
    expect(zh.wrapUp.message).toContain("你不要自己提交、推送");
    expect(messagesFor("en").projectKnowledge.wrapUp.message).toContain("don't commit or push yourself");
  });
});

describe("项目设置 › 知识库 › 体检：Lark 行也认看板（K4）", () => {
  const mismatch = (overrides: Partial<KnowledgeHealthResponse["statusMismatches"][number]>): KnowledgeHealthResponse["statusMismatches"][number] => ({
    path: "docs/02_需求设计/LK-12-接口安全.md",
    title: "接口安全收敛",
    requirementKey: "LK-12",
    docStatus: "delivering",
    boardStatus: "已上线",
    managedBy: "lark",
    kind: "board_completed",
    ...overrides,
  });
  const run = async (overrides: Partial<KnowledgeHealthResponse>) => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview());
    apiMocks.getKnowledgeHealth.mockResolvedValue(health(overrides));
    await render(<ProjectKnowledgeSetting projectId="p1" />);
    await click($("project-knowledge-health-run"));
    return $("project-knowledge-health-result")?.textContent ?? "";
  };

  it("Lark 行的发现按列名说；认出了哪几列算结束写明；SuDuo 看板读不到时 Lark 行的发现照样列", async () => {
    const result = await run({
      board: "unavailable",
      lark: "checked",
      larkEndedColumns: ["已上线", "已取消"],
      larkCompared: 2,
      statusMismatches: [mismatch({}), mismatch({ path: "docs/02_需求设计/LK-1-发信.md", title: "发信机制加固", requirementKey: "LK-1", docStatus: "delivered", boardStatus: "开发中", kind: "doc_ended" })],
    });
    expect(result).toContain(zh.health.status.larkEnded("LK-12", "已上线", "delivering"));
    expect(result).toContain(zh.health.status.larkOpen("LK-1", "delivered", "开发中"));
    expect($("project-knowledge-health-lark-columns")?.textContent).toBe(zh.health.status.larkColumns(["已上线", "已取消"]));
    expect($("project-knowledge-health-board-unavailable")).not.toBeNull();
    expect($("project-knowledge-health-lark-skipped")).toBeNull();
  });

  it.each([
    ["unrecognized", zh.health.status.larkUnrecognized(3, "guessed")],
    ["unavailable", zh.health.status.larkUnavailable(3)],
    ["checked", zh.health.status.larkRowMissing(3)],
  ] as const)("没比的按原因说，不显示成没问题：%s", async (lark, expected) => {
    await run({ lark, larkSkipped: 3 });
    expect($("project-knowledge-health-lark-skipped")?.dataset["reason"]).toBe(lark);
    expect($("project-knowledge-health-lark-skipped")?.textContent).toBe(expected);
    expect($("project-knowledge-health-clean")?.dataset["complete"]).toBe("false");
  });

  it("只认出取消、归档这类的列：写明另一向没比，不说成没问题（复核 B-中2）", async () => {
    const result = await run({ lark: "checked", larkEndedColumns: ["已取消"], larkDoneRecognized: false });
    expect($("project-knowledge-health-lark-one-way")?.textContent).toBe(zh.health.status.larkDoneUnrecognized(false));
    expect(result).toContain(zh.health.status.larkColumns(["已取消"]));
    expect($("project-knowledge-health-clean")?.dataset["complete"]).toBe("false");
  });

  it("团队指定的结束列在表里找不到了：单独写明、结果算不全；团队指定过时不说「从列名认不出」（第四轮复核 中 2）", async () => {
    await run({ lark: "checked", larkEndedColumns: ["已取消"], larkEndedConfigured: true, larkEndedMissing: ["已验收"], larkDoneRecognized: false });
    expect($("project-knowledge-health-lark-missing")?.textContent).toBe(zh.health.status.larkEndedMissing(["已验收"]));
    expect($("project-knowledge-health-lark-missing")?.textContent).toContain("「已验收」在 Lark 表里找不到了");
    expect($("project-knowledge-health-lark-one-way")?.textContent).toBe(zh.health.status.larkDoneUnrecognized(true));
    expect($("project-knowledge-health-clean")?.dataset["complete"]).toBe("false");
    await act(async () => root?.unmount());
    root = null;

    // 只有「找不到」这一条、别的都比了：也不能说成没问题。
    await run({ lark: "checked", larkEndedColumns: ["已上线"], larkEndedConfigured: true, larkEndedMissing: ["已归档"] });
    expect($("project-knowledge-health-clean")?.dataset["complete"]).toBe("false");
    await act(async () => root?.unmount());
    root = null;

    // 一列都对不上：指定的找不到了 / 团队指定了一列都不算，各说各的。
    await run({ lark: "unrecognized", larkSkipped: 2, larkEndedConfigured: true, larkEndedMissing: ["已验收"] });
    expect($("project-knowledge-health-lark-skipped")?.textContent).toBe(zh.health.status.larkUnrecognized(2, "missing"));
    await act(async () => root?.unmount());
    root = null;
    await run({ lark: "unrecognized", larkSkipped: 2, larkEndedConfigured: true, larkEndedMissing: [] });
    expect($("project-knowledge-health-lark-skipped")?.textContent).toBe(zh.health.status.larkUnrecognized(2, "none"));
    expect($("project-knowledge-health-lark-skipped")?.textContent).toContain("团队指定了 Lark 表里没有哪一列算结束");
    expect($("project-knowledge-health-lark-missing")).toBeNull();
  });

  it("Lark 表没读全：写明可能不全，「没有发现问题」降成「查到的部分」", async () => {
    const result = await run({ lark: "partial", larkEndedColumns: ["已上线"] });
    expect(result).toContain(zh.health.status.larkPartial);
    expect($("project-knowledge-health-clean")?.dataset["complete"]).toBe("false");
  });
});

describe("概览页的知识库卡片（KV3）", () => {
  const card = () => $("overview-knowledge-card");
  const pendingKeys = () => $$("overview-knowledge-pending-key").map((item) => item.textContent);

  it("有多少文档、和远端差多少、哪些需求该收尾；SuDuo 需求的编号点了去那条需求，Lark 行的只显示", async () => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview({ location: { state: "ready", projectRoot: "/Users/me/code/shop", versionControlled: true } }));
    apiMocks.getKnowledgeSync.mockResolvedValue(syncOf({ behind: 2, uncommitted: 1 }));
    apiMocks.getKnowledgePendingWrapUp.mockResolvedValue({ state: "ready", keys: ["LK-12", "REQ-4"], more: 0, incomplete: false, uncomparable: 0 });
    await render(<KnowledgeCard projectId="p1" />);
    expect($("overview-knowledge-docs")?.textContent).toBe(zh.card.docs(2, 4, 2, 1));
    expect($("overview-knowledge-sync")?.dataset["warn"]).toBe("true");
    expect($("overview-knowledge-sync")?.textContent).toBe("和远端有出入：落后远端 2 个提交，1 个文件改了没提交。");
    expect($("overview-knowledge-pending")?.dataset["state"]).toBe("pending");
    expect($("overview-knowledge-pending")?.textContent).toContain(zh.card.pending(2));
    expect(pendingKeys()).toEqual(["LK-12", "REQ-4"]);
    const links = $$("overview-knowledge-pending-key").map((item) => item.querySelector("a")?.getAttribute("href") ?? null);
    expect(links[0]).toBeNull();
    expect(links[1]).toContain("/requirements/4");
  });

  it("确实一致才说一致、确实没有才说没有；说不准的照实说（没核对过远端、看板没读全）", async () => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview({ location: { state: "ready", projectRoot: "/Users/me/code/shop", versionControlled: true } }));
    apiMocks.getKnowledgeSync.mockResolvedValue(syncOf());
    apiMocks.getKnowledgePendingWrapUp.mockResolvedValue({ state: "ready", keys: [], more: 0, incomplete: false, uncomparable: 0 });
    await render(<KnowledgeCard projectId="p1" />);
    expect($("overview-knowledge-sync")?.textContent).toBe(zh.sync.same);
    expect($("overview-knowledge-sync")?.dataset["warn"]).toBe("false");
    expect($("overview-knowledge-pending")?.dataset["state"]).toBe("none");
    expect($("overview-knowledge-pending")?.textContent).toBe(zh.card.pendingNone);
    await act(async () => root?.unmount());
    node?.remove();

    apiMocks.getKnowledgeSync.mockResolvedValue(syncOf({ checkedAt: null }));
    apiMocks.getKnowledgePendingWrapUp.mockResolvedValue({ state: "ready", keys: [], more: 0, incomplete: true, uncomparable: 0 });
    await render(<KnowledgeCard projectId="p1" />);
    expect($("overview-knowledge-sync")?.textContent).toBe(zh.card.syncUnsure);
    expect($("overview-knowledge-pending")?.dataset["state"]).toBe("unsure");
    expect($("overview-knowledge-pending")?.textContent).toBe(zh.card.pendingUnsure);
    await act(async () => root?.unmount());
    node?.remove();

    // 需求文档认不出编号、一条都没比（复核 2.1）：不写「没有」，写明没法和看板比。
    apiMocks.getKnowledgePendingWrapUp.mockResolvedValue({ state: "ready", keys: [], more: 0, incomplete: false, uncomparable: 2 });
    await render(<KnowledgeCard projectId="p1" />);
    expect($("overview-knowledge-pending")?.dataset["state"]).toBe("uncomparable");
    expect($("overview-knowledge-pending")?.textContent).toBe(zh.card.pendingUncomparable(2));
    await act(async () => root?.unmount());
    node?.remove();

    // 目录里有文档被忽略：是确定的问题，用警示色说出来（和知识库页签一致），不归到「说不准」。
    apiMocks.getKnowledgeSync.mockResolvedValue(syncOf({ ignoredDocs: 3 }));
    await render(<KnowledgeCard projectId="p1" />);
    expect($("overview-knowledge-sync")?.textContent).toBe(zh.sync.ignoredDocs(3));
    expect($("overview-knowledge-sync")?.dataset["warn"]).toBe("true");
    await act(async () => root?.unmount());
    node?.remove();

    // 两次读取之间知识库目录找不到了：不知道，不写成没有。
    apiMocks.getKnowledgePendingWrapUp.mockResolvedValue({ state: "missing", keys: [], more: 0, incomplete: false, uncomparable: 0 });
    await render(<KnowledgeCard projectId="p1" />);
    expect($("overview-knowledge-pending")?.dataset["state"]).toBe("unsure");
  });

  it("不在版本管理里的写明同事拿不到；该收尾的太多时只列前几条；查不出来时说查不出来", async () => {
    apiMocks.getProjectKnowledge.mockResolvedValue(overview({ location: { state: "ready", projectRoot: "/Users/me/code/shop", versionControlled: false } }));
    apiMocks.getKnowledgePendingWrapUp.mockResolvedValue({ state: "ready", keys: Array.from({ length: 9 }, (_, index) => `REQ-${String(index + 1)}`), more: 3, incomplete: true, uncomparable: 0 });
    await render(<KnowledgeCard projectId="p1" />);
    expect($("overview-knowledge-sync")?.textContent).toBe(zh.card.notVersioned);
    expect($("overview-knowledge-pending")?.textContent).toContain(zh.card.pendingPartial(12));
    expect(pendingKeys()).toHaveLength(6);
    expect($("overview-knowledge-pending")?.textContent).toContain(zh.card.pendingMore(6));
    await act(async () => root?.unmount());
    node?.remove();

    apiMocks.getKnowledgePendingWrapUp.mockRejectedValue(new Error("boom"));
    await render(<KnowledgeCard projectId="p1" />);
    expect($("overview-knowledge-pending")?.dataset["state"]).toBe("failed");
  });

  it("项目没关联本机目录、没有知识库、里面没有文档：卡片不显示，也不去问同步与看板", async () => {
    for (const data of [
      overview({ location: { state: "unmapped", projectRoot: null, versionControlled: null }, docs: [] }),
      overview({ location: { state: "missing", projectRoot: "/Users/me/code/shop", versionControlled: null }, docs: [] }),
      overview({ location: { state: "ready", projectRoot: "/Users/me/code/shop", versionControlled: true }, docs: [] }),
    ]) {
      apiMocks.getProjectKnowledge.mockResolvedValue(data);
      await render(<KnowledgeCard projectId="p1" />);
      expect(card()).toBeNull();
      await act(async () => root?.unmount());
      node?.remove();
    }
    expect(apiMocks.getKnowledgePendingWrapUp).not.toHaveBeenCalled();
  });
});

describe("项目设置 › 工作方式（K3）", () => {
  const project = (overrides: Record<string, unknown> = {}) =>
    ({
      id: "p1",
      name: "电商后台",
      isArchived: false,
      createdBy: { id: "u1", displayName: "小苏" },
      updatedBy: { id: "u1", displayName: "小苏" },
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
      version: 1,
      myRole: "admin",
      playbook: "light",
      ...overrides,
    }) as Parameters<typeof ProjectPlaybookSetting>[0]["project"];
  // 分段选择的一项：按显示的文字找（禁用的也找得到，点了不该有反应）。
  const choice = (value: "light" | "docs") =>
    Array.from($("project-playbook-choice")?.querySelectorAll("button") ?? []).find((button) => button.textContent === (value === "docs" ? zh.playbook.docs : zh.playbook.light));
  const info = {
    rules: ["先分级", "先澄清", "文档放哪", "做完要验证", "提交先问", "做完提醒收尾"],
    skills: [
      { name: "写需求文档", description: "把一件需求写成文档" },
      { name: "写技术方案", description: "复杂需求的技术设计" },
      { name: "写决策记录", description: "把决定写下来" },
      { name: "交付收尾", description: "把文档收尾" },
    ],
  };
  beforeEach(() => {
    apiMocks.getPlaybookInfo.mockResolvedValue(info);
  });

  it("管理员能改：点「文档驱动」保存到团队服务器；规则全文与四个内置 Skill 点开能看", async () => {
    apiMocks.updateRequirementsProject.mockResolvedValue(project({ playbook: "docs" }));
    await render(<ProjectPlaybookSetting project={project()} canManage />);
    expect($("project-playbook")?.dataset["value"]).toBe("light");
    expect($("project-playbook-current")?.textContent).toBe(zh.playbook.lightHint);
    await click(choice("docs"));
    expect(apiMocks.updateRequirementsProject).toHaveBeenCalledWith("p1", { playbook: "docs" });
    expect($$("project-playbook-rule").map((item) => item.textContent)).toEqual(info.rules);
    expect($$("project-playbook-skill")).toHaveLength(4);
    expect($("project-playbook-rules")?.textContent).toContain(zh.playbook.rulesNote);
  });

  it("成员不能改（写明只有管理员能改）；团队服务器比较早、没有这一项时不给改并提示升级", async () => {
    await render(<ProjectPlaybookSetting project={project({ playbook: "docs" })} canManage={false} />);
    expect($("project-playbook-current")?.textContent).toBe(zh.playbook.docsHint);
    expect($("project-playbook-admin-only")).not.toBeNull();
    await click(choice("light"));
    expect(apiMocks.updateRequirementsProject).not.toHaveBeenCalled();
    await act(async () => root?.unmount());
    node?.remove();

    const old = project();
    delete (old as { playbook?: string }).playbook;
    await render(<ProjectPlaybookSetting project={old} canManage />);
    expect($("project-playbook")?.dataset["value"]).toBe("light");
    expect($("project-playbook-unsupported")?.textContent).toBe(zh.playbook.unsupported);
    await click(choice("docs"));
    expect(apiMocks.updateRequirementsProject).not.toHaveBeenCalled();
  });

  it("没改成：说明原因，不显示成已保存", async () => {
    apiMocks.updateRequirementsProject.mockRejectedValue(new Error("boom"));
    await render(<ProjectPlaybookSetting project={project()} canManage />);
    await click(choice("docs"));
    expect($("inline-error")).not.toBeNull();
    expect(toastMocks.success).not.toHaveBeenCalled();
  });
});

describe("项目设置 › 知识库 › 生成文档结构（K3，4.3.3）", () => {
  const item = (path: string, exists = false, kind: "directory" | "file" = path.endsWith(".md") ? "file" : "directory") => ({ path, kind, exists });
  const core = [item("docs/00_项目总览.md", true), item("docs/01_需求设计"), item("docs/01_需求设计/_模板_需求.md"), item("docs/99_归档")];
  const items = () => $$("knowledge-scaffold-item").map((node) => [node.textContent, node.dataset["exists"]]);
  const optionalBox = (section: string) => document.querySelector<HTMLElement>(`[data-testid="knowledge-scaffold-optional"][data-section="${section}"]`);

  it("先看要建什么：已经有的标出来、不会动；勾了别的目录重新看；确认后才生成，结果里说建了几项", async () => {
    apiMocks.planKnowledgeScaffold.mockImplementation(async (_projectId: string, body: { optional: string[] }) => ({
      state: "ready",
      docsPath: "docs",
      items: body.optional.includes("api") ? [...core, item("docs/02_接口文档")] : core,
    }));
    apiMocks.applyKnowledgeScaffold.mockResolvedValue({ state: "ready", created: ["docs/01_需求设计", "docs/01_需求设计/_模板_需求.md", "docs/99_归档", "docs/02_接口文档"], skipped: ["docs/00_项目总览.md"], failed: [] });
    const onDone = vi.fn();
    await render(<ScaffoldDialog projectId="p1" open onOpenChange={() => undefined} onDone={onDone} />);
    expect(apiMocks.planKnowledgeScaffold).toHaveBeenLastCalledWith("p1", { locale: "zh-CN", optional: [] });
    expect(items()).toEqual([
      ["docs/00_项目总览.md" + zh.scaffold.exists, "true"],
      ["docs/01_需求设计/" + zh.scaffold.willCreate, "false"],
      ["docs/01_需求设计/_模板_需求.md" + zh.scaffold.willCreate, "false"],
      ["docs/99_归档/" + zh.scaffold.willCreate, "false"],
    ]);
    expect($("knowledge-scaffold-summary")?.textContent).toBe(zh.scaffold.summary(3, 1));
    expect(apiMocks.applyKnowledgeScaffold).not.toHaveBeenCalled();

    await click(optionalBox("api"));
    expect(apiMocks.planKnowledgeScaffold).toHaveBeenLastCalledWith("p1", { locale: "zh-CN", optional: ["api"] });
    expect(items()).toHaveLength(5);
    expect($("knowledge-scaffold-apply")?.textContent).toBe(zh.scaffold.apply(4));

    await click($("knowledge-scaffold-apply"));
    expect(apiMocks.applyKnowledgeScaffold).toHaveBeenCalledWith("p1", { locale: "zh-CN", optional: ["api"] });
    expect($("knowledge-scaffold-result")?.textContent).toContain(zh.scaffold.done(4, 1));
    expect($("knowledge-scaffold-failed")).toBeNull();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("先看的时候就把建不了的标出来（位置被文件占着、指到了项目目录之外）：不算进会新建、也不算已有（第五轮复核 低 8）", async () => {
    apiMocks.planKnowledgeScaffold.mockResolvedValue({
      state: "ready",
      docsPath: "docs",
      items: [
        item("docs/00_项目总览.md", true),
        { ...item("docs/01_需求设计", true), blocked: "not_directory" },
        { ...item("docs/01_需求设计/_模板_需求.md"), blocked: "not_directory" },
        { ...item("docs/02_开发计划", true), blocked: "outside_project" },
        item("docs/99_归档"),
      ],
    });
    await render(<ScaffoldDialog projectId="p1" open onOpenChange={() => undefined} onDone={() => undefined} />);
    expect($("knowledge-scaffold-summary")?.textContent).toBe(zh.scaffold.summary(1, 1));
    expect($("knowledge-scaffold-blocked")?.textContent).toBe(zh.scaffold.blockedSummary(3));
    expect($$("knowledge-scaffold-item").map((entry) => entry.dataset["blocked"])).toEqual(["", "not_directory", "not_directory", "outside_project", ""]);
    expect($$("knowledge-scaffold-item")[1]?.textContent).toContain(zh.scaffold.blockedNotDirectory);
    expect($$("knowledge-scaffold-item")[3]?.textContent).toContain(zh.scaffold.blockedOutside);
    expect($("knowledge-scaffold-apply")?.textContent).toBe(zh.scaffold.apply(1));
  });

  it("都已经有了：说明没有要建的，不给生成；项目没关联本机目录：说明没处可建", async () => {
    apiMocks.planKnowledgeScaffold.mockResolvedValue({ state: "ready", docsPath: "docs", items: core.map((entry) => ({ ...entry, exists: true })) });
    await render(<ScaffoldDialog projectId="p1" open onOpenChange={() => undefined} onDone={() => undefined} />);
    expect($("knowledge-scaffold-summary")?.textContent).toBe(zh.scaffold.nothingNew);
    expect(($("knowledge-scaffold-apply") as HTMLButtonElement | null)?.disabled).toBe(true);
    await act(async () => root?.unmount());
    node?.remove();

    apiMocks.planKnowledgeScaffold.mockResolvedValue({ state: "unmapped", docsPath: "docs", items: [] });
    await render(<ScaffoldDialog projectId="p1" open onOpenChange={() => undefined} onDone={() => undefined} />);
    expect($("knowledge-scaffold-unmapped")?.textContent).toBe(zh.scaffold.unmapped);
    expect(($("knowledge-scaffold-apply") as HTMLButtonElement | null)?.disabled).toBe(true);
  });

  it("有几项没建成：逐项说明原因；生成的请求本身失败：说明没有生成，还停在预览上", async () => {
    apiMocks.planKnowledgeScaffold.mockResolvedValue({ state: "ready", docsPath: "docs", items: core });
    apiMocks.applyKnowledgeScaffold.mockResolvedValueOnce({
      state: "ready",
      created: ["docs/99_归档"],
      skipped: ["docs/00_项目总览.md"],
      failed: [
        { path: "docs/01_需求设计", reason: "outside_project" },
        { path: "docs/01_需求设计/_模板_需求.md", reason: "write_failed" },
      ],
    });
    await render(<ScaffoldDialog projectId="p1" open onOpenChange={() => undefined} onDone={() => undefined} />);
    await click($("knowledge-scaffold-apply"));
    const failed = $("knowledge-scaffold-failed")?.textContent ?? "";
    expect(failed).toContain(zh.scaffold.failedTitle(2));
    expect(failed).toContain(zh.scaffold.reasons.outsideProject);
    expect(failed).toContain(zh.scaffold.reasons.writeFailed);
    await act(async () => root?.unmount());
    node?.remove();

    apiMocks.applyKnowledgeScaffold.mockRejectedValueOnce(new Error("boom"));
    await render(<ScaffoldDialog projectId="p1" open onOpenChange={() => undefined} onDone={() => undefined} />);
    await click($("knowledge-scaffold-apply"));
    expect($("knowledge-scaffold-result")).toBeNull();
    expect($("inline-error")?.textContent).toContain("没有生成");
    expect($("knowledge-scaffold-plan")).not.toBeNull();
  });
});
