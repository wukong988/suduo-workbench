// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KnowledgeDocDto, KnowledgeHealthResponse, ProjectKnowledgeResponse, SessionContextDto } from "@suduo/client-contracts";

const apiMocks = vi.hoisted(() => ({
  getProjectKnowledge: vi.fn(),
  updateProjectKnowledgeSettings: vi.fn(),
  getKnowledgeDoc: vi.fn(),
  getKnowledgeHealth: vi.fn(),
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
});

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
    expect($("project-knowledge-health-result")?.textContent).toContain(zh.health.status.larkSkipped(2));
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
      expect(message.split("\n")).toHaveLength(6);
      expect(message).not.toMatch(/suduo_|docs_search|memory_list/u);
    }
    expect(zh.wrapUp.message).toContain("等我逐项确认后再动手");
  });
});

