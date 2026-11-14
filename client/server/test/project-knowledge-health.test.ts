import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  KNOWLEDGE_LIMITS,
  SUDUO_DOCS_TOOL_NAMES,
  type AgentRuntime,
  type ApproveResult,
  type KnowledgeHealthResponse,
  type RuntimeEventDraft,
  type StartThreadResult,
  type StartTurnResult,
} from "@suduo/client-contracts";
import type { RequirementStatus } from "@suduo/cloud-contracts";
import { extractLinks, localLinkPath } from "../src/application/knowledge/doc-links.js";
import { declaredDate, isEndedStatus } from "../src/application/knowledge/doc-meta.js";
import { LARK_ROW_READS, larkRowStatusesOf, readLarkRowStatuses, type BoardStatuses, type LarkRowStatuses } from "../src/application/knowledge/knowledge-health.js";
import type { GitRunner } from "../src/application/knowledge/knowledge-sync.js";
import { ProjectKnowledgeService } from "../src/application/knowledge/project-knowledge-service.js";
import { mcpToolSpecsFor, sessionToolSpecs, suDuoToolRisk } from "../src/application/session-tools/catalog.js";
import { DocsTools } from "../src/application/session-tools/docs-tools.js";
import { TOOL_TEXT_LIMIT, limitToolResult, toolFormat } from "../src/application/session-tools/format.js";
import type { ToolSessionContext } from "../src/application/session-tools/requirement-tools.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ProjectKnowledgeSettingsRepository } from "../src/infrastructure/db/repositories/project-knowledge-settings-repository.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/** 知识库体检（需求「项目记忆、知识库与工作方式」K2-4，KH1–KH7）。 */

const PROJECT = "proj-1";
const temporaryPaths: string[] = [];
const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

const doc = (fields: Record<string, string>, body: string) =>
  `---\n${Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n")}\n---\n\n${body}`;

const requirement = (key: string, status: string, updated: string, body = "正文。\n") => doc({ id: key, doc_type: "requirement", status, updated }, `# ${key} 的需求\n\n${body}`);

/** 一个有代表性的知识库：总览与架构是常青文档；五条 SuDuo 需求、一条 Lark 行的需求。 */
const FILES: Record<string, string> = {
  "docs/00_项目总览.md": doc({ doc_type: "project_overview", updated: "2026-01-01" }, "# 总览\n\n见 [架构](01_架构设计/总架构.md) 与 [已经挪走的文档](01_架构设计/旧架构.md)。\n"),
  "docs/01_架构设计/总架构.md": doc({ doc_type: "architecture", updated: "2026-03-01" }, "# 总架构\n\n入口在 [main.ts](../../src/main.ts:12)，官网 [SuDuo](https://suduo.dev)，页内 [小节](#小节)。\n"),
  "docs/01_架构设计/新写的.md": doc({ doc_type: "architecture" }, "# 新写的\n\n没写更新日期，按文件的修改时间算。\n"),
  "docs/02_需求设计/REQ-1-导出.md": requirement("REQ-1", "delivered", "2026-02-01"),
  "docs/02_需求设计/REQ-2-缓存.md": requirement("REQ-2", "delivered", "2026-04-01", "改了 [总架构](../01_架构设计/总架构.md) 里的缓存一节。\n"),
  "docs/02_需求设计/REQ-3-登录.md": requirement("REQ-3", "delivered", "2026-05-01"),
  "docs/02_需求设计/REQ-4-报表.md": requirement("REQ-4", "delivering", "2026-05-02"),
  "docs/02_需求设计/REQ-5-暂缓的.md": requirement("REQ-5", "delivered", "2025-12-01"),
  "docs/02_需求设计/LK-1-首页.md": requirement("LK-1", "delivered", "2025-11-01"),
  "docs/03_开发计划/REQ-2-缓存-技术设计.md": doc({ doc_type: "technical_design", requirement_id: "REQ-2" }, "# 缓存 技术设计\n\n```md\n[代码块里的](不存在.md)\n```\n\n行内代码 `[x](也不存在.md)` 不算；[项目外](../../../outside.md) 不查。\n"),
  "src/main.ts": "export {};\n",
};

const BOARD: Record<number, RequirementStatus> = { 1: "completed", 2: "completed", 3: "in_development", 4: "completed", 5: "on_hold" };

/** 体检的用例不关心同步情况（另有测试）：给一个「在仓库里、和远端一致、核对过」的 git，回包里就没有同步那几句。 */
const syncedGit = (root: string): GitRunner => {
  const fetchHead = join(root, "FETCH_HEAD.fake");
  writeFileSync(fetchHead, "0000000\t\tbranch 'main' of example.invalid:team/repo\n");
  return async (_cwd, args) => {
    const command = args.join(" ");
    const ok = (stdout: string) => ({ ok: true as const, stdout });
    if (command === "rev-parse --show-toplevel") return ok(`${root}\n`);
    if (command.endsWith("FETCH_HEAD")) return ok(`${fetchHead}\n`);
    if (command.startsWith("symbolic-ref")) return ok("main\n");
    if (command.startsWith("status")) return ok("");
    if (command.startsWith("for-each-ref")) return ok("refs/remotes/origin/main\torigin\trefs/heads/main\n");
    if (command.startsWith("rev-parse -q --verify")) return ok("0000000\n");
    if (command === "remote get-url origin") return ok("git@example.invalid:team/repo.git\n");
    if (command.startsWith("rev-list")) return ok("0\n");
    return { ok: false, reason: "failed", exitCode: 1, stderr: "" };
  };
};

function setup(files: Record<string, string> = FILES, board: (() => Promise<BoardStatuses | null>) | null = async () => ({ byNumber: new Map(Object.entries(BOARD).map(([number, status]) => [Number(number), status])), complete: true })) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "suduo-kb-health-")));
  temporaryPaths.push(root);
  const git = syncedGit(root);
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  const database = openBetterSqlite3Database(":memory:");
  closers.push(() => database.close());
  runMigrations(database);
  let asked = 0;
  const knowledge = new ProjectKnowledgeService({
    settings: new ProjectKnowledgeSettingsRepository(database),
    rootOf: (projectId) => (projectId === PROJECT ? root : null),
    git,
    ...(board === null
      ? {}
      : {
          boardStatuses: () => {
            asked += 1;
            return board();
          },
        }),
  });
  const tools = new DocsTools({ knowledge });
  const ctx = (locale: "zh-CN" | "en" = "zh-CN"): ToolSessionContext => ({ sessionId: "s1", locale, projectRoot: root, remoteProjectId: PROJECT, requirement: null, targetKey: null });
  return { root, knowledge, tools, ctx, asked: () => asked };
}

const text = (result: { contentItems: Array<{ type: string; text?: string }> }) => result.contentItems.map((item) => item.text ?? "").join("\n");

describe("找链接", () => {
  it("行内链接、图片、引用写法的定义；带标题、尖括号、成对括号的目标；代码块与行内代码里的不算", () => {
    const lines = [
      "见 [架构](docs/a.md) 和 ![图](img/b.png \"标题\")，还有 [带括号](docs/c(1).md)。",
      "[尖括号](<docs/d e.md>) 与 `[行内代码](x.md)` 之后的 [真的](docs/f.md)。",
      "[ref]: docs/g.md \"标题\"",
      "[^1]: 这是脚注，不是链接",
      "```",
      "[代码块](h.md)",
      "```",
      "没有右括号的 [半截](docs/h.md 之后还有 [完整的](docs/i.md)",
    ];
    expect(extractLinks(lines)).toEqual({
      truncated: false,
      links: [
      { line: 1, target: "docs/a.md" },
      { line: 1, target: "img/b.png" },
      { line: 1, target: "docs/c(1).md" },
      { line: 2, target: "docs/d e.md" },
      { line: 2, target: "docs/f.md" },
      { line: 3, target: "docs/g.md" },
      { line: 8, target: "docs/i.md" },
      ],
    });
    // 有上限；特别长的行不看——两种情况都标成没找全。
    expect(extractLinks(Array.from({ length: 50 }, () => "[a](b.md)"), 7)).toMatchObject({ truncated: true, links: { length: 7 } });
    expect(extractLinks([`${"x".repeat(5000)} [a](b.md)`])).toEqual({ links: [], truncated: true });
    expect(extractLinks([`${"x".repeat(5000)} 没有链接`])).toEqual({ links: [], truncated: false });
  });

  it("目标里指向本机文件的那一段：网址与页内锚点不算；去掉锚点、查询、行号；转义还原", () => {
    expect(["https://suduo.dev/a.md", "mailto:a@b.c", "#小节", "//cdn/x.js", "custom://x", "", "vscode:open"].map((target) => localLinkPath(target))).toEqual([null, null, null, null, null, null, null]);
    expect(localLinkPath("docs/a.md#小节")).toBe("docs/a.md");
    expect(localLinkPath("docs/a.md?raw=1#x")).toBe("docs/a.md");
    expect(localLinkPath("src/main.ts:12")).toBe("src/main.ts");
    expect(localLinkPath("main.ts:12-20")).toBe("main.ts");
    expect(localLinkPath("docs/%E6%9E%B6%E6%9E%84%20v2.md")).toBe("docs/架构 v2.md");
    expect(localLinkPath("docs/100%.md")).toBe("docs/100%.md");
    expect(localLinkPath("/docs/a.md")).toBe("/docs/a.md");
    // 后面不是行号的冒号留着。
    expect(localLinkPath("notes/a:b.md")).toBe("notes/a:b.md");
  });

  it("少误报：不像路径的定义行、双反引号的行内代码、引用块里的代码块、孤立的反引号、带空格的目标（独立复核 L4）", () => {
    const targets = (lines: string[]) => extractLinks(lines).links.map((link) => link.target);
    // 方括号加冒号的正文不是链接定义；像路径的才是。
    expect(targets(["[注意]: 不要改这里", "[TODO]: 以后再补", "[1]: 作者. 书名", "[设计](design.md) 里的 [注意]: 不要改", "[a]: ./x", "[b]: notes.md#top", "[c]: #anchor"])).toEqual([
      "design.md",
      "./x",
      "notes.md#top",
      "#anchor",
    ]);
    // 行内代码：成对的反引号之间（几个反引号都行）不算；孤立的一个反引号只是普通字符。
    expect(targets(["``[x](a.md)`` 和 `[y](b.md)` 之后的 [z](c.md)", "一个孤立的 ` 后面的 [w](d.md)"])).toEqual(["c.md", "d.md"]);
    // 引用块里的代码块同样不算。
    expect(targets(["> ```", "> [代码](x.md)", "> ```", "> [引用里的链接](y.md)"])).toEqual(["y.md"]);
    // 带空格的路径整段当目标；后面跟标题的去掉标题。
    expect(targets(["[a](my file.md) [b](docs/x.md 'title') [c](docs/y.md (title))"])).toEqual(["my file.md", "docs/x.md", "docs/y.md"]);
    // 路径里明摆着在项目之外的、像主机加端口的，不当成项目里的文件；行号带列号的去两段；反斜杠当分隔符。
    expect(["~/notes.md", "C:\\Users\\a\\b.md", "D:/x/y.md", "localhost:8080"].map((target) => localLinkPath(target))).toEqual([null, null, null, null]);
    expect(localLinkPath("../src/main.ts:12:5")).toBe("../src/main.ts");
    expect(localLinkPath("..\\src\\main.ts")).toBe("../src/main.ts");
    expect(localLinkPath("Makefile")).toBe("Makefile");
  });

  it("头部里的更新日期：认 `2026-11-13` 开头的值（分隔符也认 / 与 .），认不出为空", () => {
    const day = (year: number, month: number, date: number) => new Date(year, month - 1, date).getTime();
    expect(declaredDate("2026-11-13")).toBe(day(2026, 11, 13));
    expect(declaredDate("2026-1-3T08:00:00Z")).toBe(day(2026, 1, 3));
    expect(declaredDate("2026/11/13 10:00")).toBe(day(2026, 11, 13));
    expect(declaredDate("2026.11.13")).toBe(day(2026, 11, 13));
    for (const value of [undefined, "", "昨天", "13-11-2026", "2026-13-01", "2026-11-131", "0026-11-13", "2026-02-31"]) expect(declaredDate(value)).toBeNull();
    // 「完成度 80%」「取消中」不是已结束（独立复核）。
    expect(["完成", "已完成", "完成（2026-11）", "取消", "done"].map((status) => isEndedStatus(status))).toEqual([true, true, true, true, true]);
    expect(["完成度 80%", "取消中", "完成一半"].map((status) => isEndedStatus(status))).toEqual([false, false, false]);
  });
});

describe("体检", () => {
  it("三项都给：状态对不上、常青文档可能过时、失效的相对链接（KH3–KH5）", async () => {
    const { knowledge, asked } = setup();
    const health = await knowledge.health(PROJECT);
    expect(health).toMatchObject({ state: "ready", docs: 10, board: "checked", statusCompared: 4, larkSkipped: 1, statusUncomparable: 0, staleUndated: 0, scanTruncated: false, unreadable: 0, linksTruncated: false });
    expect(asked()).toBe(1);
    // 状态：看板已完成而文档还在交付中（REQ-4）；文档写着已交付而看板还在开发中（REQ-3）。暂缓的（REQ-5）不比，Lark 行不比。
    expect(health.statusMismatches.map((item) => [item.requirementKey, item.kind, item.docStatus, item.boardStatus])).toEqual([
      ["REQ-3", "doc_ended", "delivered", "in_development"],
      ["REQ-4", "board_completed", "delivering", "completed"],
    ]);
    // 过时：架构（之后结束了 2 条、其中 1 条的文档引用过它）排在总览（之后结束了 3 条、没有引用）前面；没写日期、刚改过的不列。
    expect(health.stale.map((item) => [item.path, item.declared, item.endedAfter, item.referencedBy])).toEqual([
      ["docs/01_架构设计/总架构.md", true, 2, 1],
      ["docs/00_项目总览.md", true, 3, 0],
    ]);
    // 链接：只有总览里那一处是失效的。带行号的源码路径、网址、页内锚点、代码块与行内代码里的、指到项目外的都不算。
    expect(health.brokenLinks).toEqual([{ path: "docs/00_项目总览.md", title: "总览", line: 8, target: "01_架构设计/旧架构.md" }]);
    expect(health).toMatchObject({ brokenLinkTotal: 1, brokenLinkDocs: 1, linksChecked: 4, statusMismatchMore: 0, staleMore: 0 });
  });

  it("看板读不到：这一项记成没查，别的照常给；没读全时标出来；没有可比的需求文档就不去问看板（KH2）", async () => {
    const failing = setup(FILES, async () => {
      throw new Error("offline");
    });
    const offline = await failing.knowledge.health(PROJECT);
    expect(offline).toMatchObject({ board: "unavailable", statusMismatches: [], brokenLinkTotal: 1 });
    expect(offline.stale).toHaveLength(2);
    expect((await setup(FILES, null).knowledge.health(PROJECT)).board).toBe("unavailable");

    const partial = setup(FILES, async () => ({ byNumber: new Map([[4, "completed" as RequirementStatus]]), complete: false }));
    expect(await partial.knowledge.health(PROJECT)).toMatchObject({ board: "partial", statusMismatches: [{ requirementKey: "REQ-4" }] });

    const nothing = setup({ "docs/01_架构设计/总架构.md": "# 总架构\n", "docs/02_需求设计/LK-1-首页.md": requirement("LK-1", "delivered", "2025-11-01") });
    expect(await nothing.knowledge.health(PROJECT)).toMatchObject({ board: "checked", statusMismatches: [], larkSkipped: 1 });
    expect(nothing.asked()).toBe(0);
  });

  it("没关联本机目录、目录里没有知识库：回状态，什么都不查", async () => {
    const { knowledge, asked } = setup({ "src/main.ts": "" });
    expect(await knowledge.health(PROJECT)).toMatchObject({ state: "missing", docs: 0, statusMismatches: [], stale: [], brokenLinks: [] });
    expect(await knowledge.health("other")).toMatchObject({ state: "unmapped", docs: 0 });
    expect(asked()).toBe(0);
  });

  it("结果有上限：一篇里失效的链接最多列几处，总数照实给（KH6）", async () => {
    const many = Array.from({ length: 9 }, (_, index) => `- [第 ${String(index)} 个](missing-${String(index)}.md)`).join("\n");
    const { knowledge } = setup({ "docs/a.md": `# A\n\n${many}\n`, "docs/b.md": "# B\n\n[坏的](nope.md) 与 [好的](a.md)、[相对项目目录的](docs/a.md)。\n" });
    const health = await knowledge.health(PROJECT);
    expect(health).toMatchObject({ brokenLinkTotal: 10, brokenLinkDocs: 2, linksChecked: 12 });
    expect(health.brokenLinks.filter((link) => link.path === "docs/a.md")).toHaveLength(KNOWLEDGE_LIMITS.healthLinksPerDoc);
    expect(health.brokenLinks.at(-1)).toMatchObject({ path: "docs/b.md", target: "nope.md", line: 3 });
  });

  it("认需求编号用的前缀：只收需求文档自己的编号", async () => {
    const { knowledge } = setup({
      "docs/02_需求设计/TK-7-工单.md": requirement("TK-7", "delivering", "2026-01-01"),
      "docs/03_开发计划/UTF-8-编码-技术设计.md": doc({ doc_type: "technical_design" }, "# 编码\n"),
      "docs/02_需求设计/REQ-1-导出.md": requirement("REQ-1", "delivering", "2026-01-01"),
    });
    expect((await knowledge.requirementPrefixes(PROJECT)).sort()).toEqual(["REQ", "TK"]);
    expect(await knowledge.requirementPrefixes("other")).toEqual([]);
  });
});

describe("体检工具与接口", () => {
  it("回的是同一份结果的文字：三项分组、没比的 Lark 行；整段原样交回、不写工具名（KH7）", async () => {
    const { tools, ctx } = setup();
    const result = await tools.check(ctx());
    expect(result.success).toBe(true);
    expect(result.contentItems[0]).toMatchObject({ verbatim: true });
    expect(text(result).split("\n")).toEqual([
      "知识库体检（查了 10 篇文档）。这只是检查结果，没有改任何东西。",
      "另有 1 篇 Lark 行的需求文档没比：读不到 Lark 表（没登录 Lark、项目没接表、读取失败或太慢）。",
      "",
      "状态对不上（2）：需求文档写的状态和看板上的不一致",
      "- docs/02_需求设计/REQ-3-登录.md：文档写的是 delivered，看板上 REQ-3 还是「开发中」",
      "- docs/02_需求设计/REQ-4-报表.md：看板上 REQ-4 是「已完成」，文档写的是 delivering",
      "",
      "常青文档可能过时（2）：上次更新之后又有需求结束了（按日期估的）",
      "- docs/01_架构设计/总架构.md（上次更新 2026-03-01）：之后结束了 2 条需求，其中 1 条的文档引用过它",
      "- docs/00_项目总览.md（上次更新 2026-01-01）：之后结束了 3 条需求",
      "",
      "失效的相对链接（1 处，在 1 篇里）：目标文件不存在",
      "- docs/00_项目总览.md 第 8 行 → 01_架构设计/旧架构.md",
    ]);
    expect(text(result)).not.toContain("suduo_");
    const english = text(await tools.check(ctx("en")));
    expect(english).toContain("- docs/02_需求设计/REQ-3-登录.md: the document says delivered, but REQ-3 is still In development on the board");
    expect(english).toContain("Broken relative links (1 in 1 document): the target file doesn't exist");
  });

  it("没问题就说没问题；看板读不到写明没查；开关关着、没有知识库各回各的说明", async () => {
    const clean = setup({ "docs/01_架构设计/总架构.md": "# 总架构\n" });
    expect(text(await clean.tools.check(clean.ctx())).split("\n")).toEqual(["知识库体检（查了 1 篇文档）。这只是检查结果，没有改任何东西。", "", "没有发现问题。"]);

    const offline = setup({ "docs/02_需求设计/REQ-1-导出.md": requirement("REQ-1", "delivering", "2026-01-01") }, async () => null);
    const reply = text(await offline.tools.check(offline.ctx()));
    expect(reply.split("\n")).toEqual([
      "知识库体检（查了 1 篇文档）。这只是检查结果，没有改任何东西。",
      "状态对不上：SuDuo 需求（REQ-12 这样的）没查——读不到看板上的需求状态，可能没连上团队服务器。",
      "",
      // 没查的时候不说成没问题：只说查到的部分。
      "查到的部分没有发现问题（没查、没查全的见上）。",
    ]);

    clean.knowledge.saveSettings(PROJECT, { enabled: false });
    const disabled = await clean.tools.check(clean.ctx());
    expect(disabled.success).toBe(false);
    expect(text(disabled)).toContain("知识库已关闭");
    const none = setup({ "src/main.ts": "" });
    expect(text(await none.tools.check(none.ctx()))).toContain("没有可用的知识库");
  });

  it("工具清单里有体检：只读、没有参数；经 MCP 叫 docs_check", () => {
    expect(SUDUO_DOCS_TOOL_NAMES).toContain("suduo_docs_check");
    expect(suDuoToolRisk("suduo_docs_check")).toBe("read");
    const spec = sessionToolSpecs("project", "zh-CN", { docs: true }).find((tool) => tool.name === "suduo_docs_check");
    expect(spec?.inputSchema).toEqual({ type: "object", properties: {}, additionalProperties: false });
    expect(mcpToolSpecsFor(["suduo_docs_check"], "en").map((tool) => tool.name)).toEqual(["docs_check"]);
    expect(sessionToolSpecs("room", "zh-CN", { docs: true }).some((tool) => tool.name === "suduo_docs_check")).toBe(false);
  });

  it("本机接口 GET …/sync 与 POST …/sync/fetch（K2-5）：读同步情况；没核对上回 200 带原因", async () => {
    const { knowledge } = setup();
    const context = createMinimalHttpContext(new IdleRuntime(), { projectKnowledge: knowledge });
    closers.push(() => context.close());
    const headers = { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" };
    const read = await context.server.inject({ method: "GET", url: `/api/v1/project-knowledge/${PROJECT}/sync`, headers });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({ state: "ready", branch: "main", upstream: "origin/main", uncommitted: 0, ignoredDocs: 0, unpushed: 0, behind: 0 });
    // 假 git 不认识 fetch（回失败）：接口照样回 200，原因在 failure 里，本机的数字还在。
    const fetched = await context.server.inject({ method: "POST", url: `/api/v1/project-knowledge/${PROJECT}/sync/fetch`, headers });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json()).toMatchObject({ failure: "failed", sync: { state: "ready", behind: 0 } });
    const missing = await context.server.inject({ method: "GET", url: "/api/v1/project-knowledge/none/sync", headers });
    expect(missing.json()).toMatchObject({ state: "not_ready" });
  });

  it("本机接口 GET /api/v1/playbook：内置工作方式的规则全文与四个内置 Skill 的说明", async () => {
    const { knowledge } = setup();
    const context = createMinimalHttpContext(new IdleRuntime(), { projectKnowledge: knowledge });
    closers.push(() => context.close());
    const response = await context.server.inject({ method: "GET", url: "/api/v1/playbook", headers: { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" } });
    expect(response.statusCode).toBe(200);
    const info = response.json() as { rules: string[]; skills: Array<{ name: string; description: string }> };
    expect(info.rules).toHaveLength(6);
    expect(info.skills).toHaveLength(4);
    expect(info.skills.every((skill) => skill.name !== "" && skill.description !== "")).toBe(true);
  });

  it("本机接口 GET …/pending-wrap-up（概览页的知识库卡片）", async () => {
    const { knowledge } = setup();
    const context = createMinimalHttpContext(new IdleRuntime(), { projectKnowledge: knowledge });
    closers.push(() => context.close());
    const response = await context.server.inject({ method: "GET", url: `/api/v1/project-knowledge/${PROJECT}/pending-wrap-up`, headers: { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" } });
    expect(response.statusCode).toBe(200);
    // 看板上 REQ-4 已完成而文档还在交付中。LK-1 的文档已经标了结束，不可能该收尾，不用为它去读 Lark 表——所以不算没查全。
    expect(response.json()).toEqual({ state: "ready", keys: ["REQ-4"], more: 0, incomplete: false, uncomparable: 0 });
  });

  it("本机接口 GET /api/v1/project-knowledge/:projectId/health", async () => {
    const { knowledge } = setup();
    const context = createMinimalHttpContext(new IdleRuntime(), { projectKnowledge: knowledge });
    closers.push(() => context.close());
    const response = await context.server.inject({ method: "GET", url: `/api/v1/project-knowledge/${PROJECT}/health`, headers: { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" } });
    expect(response.statusCode).toBe(200);
    const health = response.json() as KnowledgeHealthResponse;
    expect(health).toMatchObject({ state: "ready", board: "checked", brokenLinkTotal: 1 });
    expect(health.statusMismatches).toHaveLength(2);
  });
});

describe("体检：独立复核指出的情况", () => {
  it("按需求比：靠文件名认出编号的需求文档也比；同一条需求有两篇时全部已结束才算结束；认不出编号的数出来（复核 M2、L6）", async () => {
    const { knowledge, tools, ctx } = setup(
      {
        // 没写 id，编号在文件名开头。
        "docs/02_需求设计/REQ-1-导出.md": doc({ doc_type: "requirement", status: "delivering" }, "# 导出\n"),
        // 同一条需求两篇：主需求已交付、补充需求还在做——看板开发中，不算对不上。
        "docs/02_需求设计/REQ-2-主需求.md": requirement("REQ-2", "delivered", "2026-01-01"),
        "docs/02_需求设计/REQ-2-补充.md": doc({ id: "REQ-2", doc_type: "requirement", status: "delivering" }, "# 补充\n"),
        // 有「自己的编号就是它」的只看那一篇：它已交付，看板还在开发中 → 对不上。
        "docs/02_需求设计/REQ-3-主需求.md": requirement("REQ-3", "delivered", "2026-01-01"),
        // 认不出 SuDuo 需求编号的。
        "docs/02_需求设计/会话列表分栏-需求.md": doc({ id: "suduo-session-list-001", doc_type: "requirement", status: "delivered" }, "# 分栏\n"),
        "docs/02_需求设计/没有编号-需求.md": doc({ doc_type: "requirement", status: "delivering" }, "# 没有编号\n"),
      },
      async () => ({ byNumber: new Map<number, RequirementStatus>([[1, "completed"], [2, "in_development"], [3, "in_development"]]), complete: true }),
    );
    const health = await knowledge.health(PROJECT);
    expect(health.statusMismatches.map((item) => [item.path, item.kind])).toEqual([
      ["docs/02_需求设计/REQ-1-导出.md", "board_completed"],
      ["docs/02_需求设计/REQ-3-主需求.md", "doc_ended"],
    ]);
    expect(health).toMatchObject({ statusCompared: 3, statusUncomparable: 2, larkSkipped: 0 });
    const reply = text(await tools.check(ctx()));
    expect(reply).toContain("注意：有 2 篇需求文档认不出 SuDuo 需求编号（头部的 id、文件名开头都不是 REQ-12 这样的），它们的状态没和看板比。");
  });

  it("只有认不出编号的需求文档：不去问看板，回包不说成没问题（复核 M2）", async () => {
    const { tools, ctx, asked } = setup({ "docs/02_需求设计/分栏-需求.md": doc({ id: "suduo-x-001", doc_type: "requirement", status: "delivering" }, "# 分栏\n") });
    expect(text(await tools.check(ctx())).split("\n")).toEqual([
      "知识库体检（查了 1 篇文档）。这只是检查结果，没有改任何东西。",
      "注意：有 1 篇需求文档认不出 SuDuo 需求编号（头部的 id、文件名开头都不是 REQ-12 这样的），它们的状态没和看板比。",
      "",
      "查到的部分没有发现问题（没查、没查全的见上）。",
    ]);
    expect(asked()).toBe(0);
  });

  it("过时只在同一种时间之间比：常青文档写了日期、需求文档没写的不比，并说有几条没算；都没写的比文件时间（复核 M3）", async () => {
    const ended = (key: string) => doc({ id: key, doc_type: "requirement", status: "delivered" }, `# ${key}\n`);
    const { knowledge, root, tools, ctx } = setup({
      // 写了日期的常青文档：四条已结束的需求都没写日期（文件时间是现在）——不比，不列。
      "docs/00_项目总览.md": doc({ doc_type: "project_overview", updated: "2020-01-01" }, "# 总览\n"),
      // 没写日期的常青文档：按文件时间比，它比那四条需求的文档旧 → 列，并标明是文件的修改时间。
      "docs/01_架构设计/老架构.md": doc({ doc_type: "architecture" }, "# 老架构\n"),
      "docs/02_需求设计/REQ-1-a.md": ended("REQ-1"),
      "docs/02_需求设计/REQ-2-b.md": ended("REQ-2"),
      "docs/02_需求设计/REQ-3-c.md": ended("REQ-3"),
      "docs/02_需求设计/REQ-4-d.md": ended("REQ-4"),
    }, null);
    const old = new Date(2024, 0, 1);
    utimesSync(join(root, "docs/01_架构设计/老架构.md"), old, old);
    const health = await knowledge.health(PROJECT);
    expect(health.stale.map((item) => [item.path, item.declared, item.endedAfter])).toEqual([["docs/01_架构设计/老架构.md", false, 4]]);
    expect(health.staleUndated).toBe(4);
    const reply = text(await tools.check(ctx()));
    expect(reply).toContain("- docs/01_架构设计/老架构.md（文件修改于 2024-01-01）：之后结束了 4 条需求");
    expect(reply).toContain("注意：有 4 条已结束的需求，它的文档头部没写更新日期（updated），没算进「之后结束」。");
  });

  it("项目里的符号链接指到项目外：不查、不列，结果不透露外面有什么；单篇没查全也标出来（复核 L2、L3）", async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "suduo-kb-outside-")));
    temporaryPaths.push(outside);
    writeFileSync(join(outside, "secret.txt"), "x");
    const { knowledge, root } = setup({
      "docs/a.md": "# A\n\n[有的](out/secret.txt) [没有的](out/nope.txt) [链到外面的文件](hosts-link) [真失效](gone.md)\n",
      "docs/b.md": `# B\n\n${"x".repeat(5000)} [长行里的](gone.md)\n`,
    });
    symlinkSync(outside, join(root, "docs", "out"));
    symlinkSync(join(outside, "secret.txt"), join(root, "docs", "hosts-link"));
    const health = await knowledge.health(PROJECT);
    // 指到外面的三处：有没有都不报；只有项目里真失效的那一处。
    expect(health.brokenLinks.map((link) => link.target)).toEqual(["gone.md"]);
    // b.md 里有一行特别长、没看：标成没查全。
    expect(health.linksTruncated).toBe(true);
  });

  it("发现很多、回包要超过上限时：没查全的说明在最前面留得住，各类只列放得下的并写明还有多少（复核 M1）", async () => {
    const long = (index: number) => `docs/02_需求设计/一个名字相当长的目录/${"很长的文件名".repeat(6)}-${String(index)}.md`;
    const health: KnowledgeHealthResponse = {
      state: "ready",
      checkedAt: Date.now(),
      docs: 900,
      board: "partial",
      statusMismatches: Array.from({ length: 50 }, (_, index) => ({ path: long(index), title: "t", requirementKey: `REQ-${String(index)}`, docStatus: "delivering", boardStatus: "completed", kind: "board_completed" as const })),
      statusMismatchMore: 7,
      statusCompared: 60,
      larkSkipped: 3,
      statusUncomparable: 2,
      stale: Array.from({ length: 10 }, (_, index) => ({ path: long(100 + index), title: "t", docType: "architecture" as const, updatedAt: Date.now(), declared: true, endedAfter: 5, referencedBy: 1 })),
      staleMore: 4,
      staleUndated: 6,
      brokenLinks: Array.from({ length: 50 }, (_, index) => ({ path: long(200 + index), title: "t", line: index + 1, target: `../${"目标".repeat(40)}-${String(index)}.md` })),
      brokenLinkTotal: 72,
      brokenLinkDocs: 30,
      linksChecked: 20_000,
      linksTruncated: true,
      scanTruncated: true,
      unreadable: 4,
    };
    const tools = new DocsTools({
      knowledge: {
        search: async () => { throw new Error("unused"); },
        outline: async () => { throw new Error("unused"); },
        readSection: async () => { throw new Error("unused"); },
        check: async () => ({ state: "ready" as const, health, sync: { state: "not_ready" as const, branch: null, upstream: null, uncommitted: null, ignoredDocs: null, unpushed: null, behind: null, checkedAt: null } }),
      },
    });
    const { ctx } = setup({});
    const result = await tools.check(ctx());
    const raw = text(result);
    expect(raw.length).toBeLessThanOrEqual(TOOL_TEXT_LIMIT);
    // 经过通用的截断之后一个字不少。
    expect(text(limitToolResult(result, toolFormat("zh-CN")))).toBe(raw);
    const lines = raw.split("\n");
    // 没查、没查全的都在标题后面。
    const notes = ["注意：项目的需求太多", "注意：有 2 篇需求文档认不出", "另有 3 篇 Lark 行的需求文档没比", "注意：有 6 条已结束的需求", "注意：链接没查全", "注意：知识库太大", "注意：有 4 篇文档读不了"];
    expect(lines.slice(1, 8).map((line, index) => line.startsWith(notes[index]!))).toEqual(notes.map(() => true));
    expect(lines[8]).toBe("");
    // 三类的标题都在（总数照实给），每类后面写明还有多少没列。
    expect(raw).toContain("状态对不上（57）");
    expect(raw).toContain("常青文档可能过时（14）");
    expect(raw).toContain("失效的相对链接（72 处，在 30 篇里）");
    expect(raw.match(/……还有 \d+ 条没列出。/gu)?.length).toBe(3);
  });
});

class IdleRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  async startThread(): Promise<StartThreadResult> {
    throw new Error("unused");
  }
  async startTurn(): Promise<StartTurnResult> {
    throw new Error("unused");
  }
  async approve(): Promise<ApproveResult> {
    return { acknowledged: true };
  }
  async interrupt(): Promise<void> {
    return undefined;
  }
  async *subscribe(): AsyncIterable<RuntimeEventDraft> {
    yield* [];
  }
}

describe("体检：Lark 行也认看板（K4，KB1、KB3、KB4）", () => {
  const LARK_FILES: Record<string, string> = {
    "docs/02_需求设计/LK-1-首页.md": requirement("LK-1", "delivering", "2026-05-01"),
    "docs/02_需求设计/LK-2-登录.md": requirement("LK-2", "delivered", "2026-05-01"),
    "docs/02_需求设计/LK-3-导出.md": requirement("LK-3", "delivered", "2026-05-01"),
    "docs/02_需求设计/LK-4-报表.md": requirement("LK-4", "delivering", "2026-05-01"),
    "docs/02_需求设计/LK-9-不在看板里.md": requirement("LK-9", "delivering", "2026-05-01"),
  };
  const COLUMNS = ["需求评审", "开发中", "开发完成", "9. 已上线 ✅", "已取消"];
  const rows = (entries: Record<number, string | null>, columns: readonly string[] = COLUMNS, complete = true): LarkRowStatuses => ({
    byNumber: new Map(Object.entries(entries).map(([number, column]) => [Number(number), column])),
    columns,
    complete,
  });

  function larkSetup(lark: (() => Promise<LarkRowStatuses | null>) | null, files: Record<string, string> = LARK_FILES) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "suduo-kb-lark-")));
    temporaryPaths.push(root);
    for (const [path, content] of Object.entries(files)) {
      const target = join(root, ...path.split("/"));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    const database = openBetterSqlite3Database(":memory:");
    closers.push(() => database.close());
    runMigrations(database);
    let asked = 0;
    const knowledge = new ProjectKnowledgeService({
      settings: new ProjectKnowledgeSettingsRepository(database),
      rootOf: (projectId) => (projectId === PROJECT ? root : null),
      git: syncedGit(root),
      ...(lark === null
        ? {}
        : {
            larkStatuses: () => {
              asked += 1;
              return lark();
            },
          }),
    });
    const tools = new DocsTools({ knowledge });
    const ctx = (locale: "zh-CN" | "en" = "zh-CN"): ToolSessionContext => ({ sessionId: "s1", locale, projectRoot: root, remoteProjectId: PROJECT, requirement: null, targetKey: null });
    return { knowledge, tools, ctx, asked: () => asked };
  }

  it("按行所在的列比：列算结束而文档没标结束、文档标了结束而列没结束都列出来；「开发完成」不算结束；不在看板里的行数出来", async () => {
    const { knowledge, tools, ctx } = larkSetup(async () => rows({ 1: "9. 已上线 ✅", 2: "开发完成", 3: "已取消", 4: "开发中" }));
    const health = await knowledge.health(PROJECT);
    expect(health).toMatchObject({ lark: "checked", larkCompared: 4, larkSkipped: 1, larkEndedColumns: ["9. 已上线 ✅", "已取消"], board: "checked", statusCompared: 0 });
    expect(health.statusMismatches).toEqual([
      { path: "docs/02_需求设计/LK-1-首页.md", title: "LK-1 的需求", requirementKey: "LK-1", docStatus: "delivering", boardStatus: "9. 已上线 ✅", managedBy: "lark", kind: "board_completed" },
      { path: "docs/02_需求设计/LK-2-登录.md", title: "LK-2 的需求", requirementKey: "LK-2", docStatus: "delivered", boardStatus: "开发完成", managedBy: "lark", kind: "doc_ended" },
    ]);
    const reply = text(await tools.check(ctx())).split("\n");
    expect(reply).toContain("Lark 表里按列名认这几列算结束：9. 已上线 ✅、已取消。");
    expect(reply).toContain("另有 1 篇 Lark 行的需求文档没比：对应的行不在读到的看板里（不在视图里、已被删、属于换表前的旧表，或表太大没读到）。");
    expect(reply).toContain("- docs/02_需求设计/LK-1-首页.md：Lark 表里 LK-1 在「9. 已上线 ✅」这一列（算结束），文档写的是 delivering");
    expect(reply).toContain("- docs/02_需求设计/LK-2-登录.md：文档写的是 delivered，Lark 表里 LK-2 还在「开发完成」这一列");
    const english = text(await tools.check(ctx("en")));
    expect(english).toContain('LK-1 is in the "9. 已上线 ✅" column of the Lark table (counted as ended)');
    expect(english).toContain("Columns of the Lark table counted as ended (judged by name)");
  });

  it("这一行没有分列值：不算结束；文档标了结束就列出来", async () => {
    const { knowledge } = larkSetup(async () => rows({ 2: null }), { "docs/02_需求设计/LK-2-登录.md": requirement("LK-2", "delivered", "2026-05-01") });
    const health = await knowledge.health(PROJECT);
    expect(health.statusMismatches).toMatchObject([{ requirementKey: "LK-2", boardStatus: "", managedBy: "lark", kind: "doc_ended" }]);
  });

  it("一列都认不出算结束：不比、写明，不把所有行都当成没结束（KB3）", async () => {
    const { knowledge, tools, ctx } = larkSetup(async () => rows({ 1: "阶段三", 2: "阶段一", 3: "阶段三", 4: "阶段二" }, ["阶段一", "阶段二", "阶段三"]));
    const health = await knowledge.health(PROJECT);
    expect(health).toMatchObject({ lark: "unrecognized", larkCompared: 0, larkSkipped: 5, larkEndedColumns: [], statusMismatches: [] });
    const reply = text(await tools.check(ctx())).split("\n");
    expect(reply).toContain("另有 5 篇 Lark 行的需求文档没比：不知道 Lark 表的哪一列算结束（从列名认不出来；项目管理员可以在项目设置的「外部看板」里指定）。");
    expect(reply.at(-1)).toBe("查到的部分没有发现问题（没查、没查全的见上）。");
  });

  it("读不到 Lark 表（抛错、回 null、没接这个能力）：都按没比算；行太多没读全写明可能不全（KB4）", async () => {
    for (const lark of [async () => Promise.reject(new Error("not signed in")), async () => null, null] as const) {
      const { knowledge } = larkSetup(lark);
      expect(await knowledge.health(PROJECT)).toMatchObject({ lark: "unavailable", larkSkipped: 5, larkCompared: 0, statusMismatches: [] });
    }
    const partial = larkSetup(async () => rows({ 1: "已取消" }, COLUMNS, false));
    expect(await partial.knowledge.health(PROJECT)).toMatchObject({ lark: "partial", larkCompared: 1, larkSkipped: 4 });
    expect(text(await partial.tools.check(partial.ctx()))).toContain("注意：Lark 表的行太多没读全，Lark 行的「状态对不上」可能不全。");
  });

  it("只认出取消、归档这类的列，没认出表示做完了的列：只比「表里已结束而文档没结束」这一向，另一向写明没比（复核 B-中2）", async () => {
    // 团队真正的完成列叫「已验收入库」，没被认出；只认出了「已取消」。
    const columns = ["开发中", "已验收入库", "已取消"];
    const { knowledge, tools, ctx } = larkSetup(async () => rows({ 1: "已取消", 2: "已验收入库", 3: "已验收入库", 4: "开发中" }, columns));
    const health = await knowledge.health(PROJECT);
    expect(health).toMatchObject({ lark: "checked", larkDoneRecognized: false, larkEndedColumns: ["已取消"] });
    // LK-2、LK-3 的文档标了已交付、行在没认出的完成列：不列（不然全表已交付的文档都会被列出来）。LK-1 在「已取消」而文档没标结束：照列。
    expect(health.statusMismatches.map((item) => [item.requirementKey, item.kind])).toEqual([["LK-1", "board_completed"]]);
    expect(text(await tools.check(ctx()))).toContain("注意：Lark 表里没认出表示「做完了」的列（只认出了取消、归档这类），「文档标了结束而 Lark 表里还没结束」这一向没比。");
  });

  it("团队在外部看板设置里指定过哪几列算结束（K3）：按指定的算，不再按列名认；回包写明是团队指定的", async () => {
    // 完成列叫「验收OK」（按列名认不出来），团队指定它是做完了；「已取消」这个名字团队没指定，就不算。
    const columns = ["开发中", "验收OK", "已取消"];
    const configured: LarkRowStatuses = { ...rows({ 1: "验收OK", 2: "已取消", 3: "验收OK", 4: "开发中" }, columns), endedColumns: { done: ["验收OK"], cancelled: [] } };
    const { knowledge, tools, ctx } = larkSetup(async () => configured);
    const health = await knowledge.health(PROJECT);
    expect(health).toMatchObject({ lark: "checked", larkEndedColumns: ["验收OK"], larkEndedConfigured: true, larkDoneRecognized: true });
    expect(health.statusMismatches.map((item) => [item.requirementKey, item.kind, item.boardStatus])).toEqual([
      // LK-1 在「验收OK」而文档还在交付中；LK-2 的文档已交付而行在「已取消」（团队没把它算作结束）。
      ["LK-1", "board_completed", "验收OK"],
      ["LK-2", "doc_ended", "已取消"],
    ]);
    expect(text(await tools.check(ctx()))).toContain("Lark 表里团队指定这几列算结束：验收OK。");

    // 看板数据里带着团队指定的：对成各行所在的列时一并带上。
    const board = { columns: [{ key: "opt:验收OK", name: "验收OK" }], records: [], truncated: false, mapping: { endedColumns: { done: ["验收OK"], cancelled: [] } } };
    expect(larkRowStatusesOf(board, []).endedColumns).toEqual({ done: ["验收OK"], cancelled: [] });
    expect(larkRowStatusesOf({ columns: [], records: [], truncated: false }, []).endedColumns).toBeUndefined();
  });

  it("团队指定的结束列在表里找不到了（多半在 Lark 里改了名）：单独带出来、写明；团队指定过时不说「从列名认不出」（第四轮复核 中 2）", async () => {
    // 团队指定「已验收」算做完了、「已取消」算不做了；之后有人在 Lark 里把「已验收」改名成「验收通过」。
    const renamed: LarkRowStatuses = { ...rows({ 1: "验收通过", 2: "已取消", 3: "验收通过", 4: "开发中" }, ["开发中", "验收通过", "已取消"]), endedColumns: { done: ["已验收"], cancelled: ["已取消"] } };
    const one = larkSetup(async () => renamed);
    expect(await one.knowledge.health(PROJECT)).toMatchObject({ lark: "checked", larkEndedColumns: ["已取消"], larkEndedConfigured: true, larkEndedMissing: ["已验收"], larkDoneRecognized: false });
    const reply = text(await one.tools.check(one.ctx()));
    expect(reply).toContain("注意：团队指定的结束列「已验收」在 Lark 表里找不到了（可能在 Lark 里改了名或删了），原来在这些列的行现在按没结束算，「文档标了结束而 Lark 表里还没结束」这一向这次没比。请项目管理员在项目设置的「外部看板」里重新指定。");
    expect(reply).toContain("注意：团队指定的结束列里，现在没有对得上的「做完了」的列");
    expect(reply).not.toContain("没认出表示「做完了」的列");
    expect(text(await one.tools.check(one.ctx("en")))).toContain('these ended columns set by the team can\'t be found in the Lark table any more (they may have been renamed or removed in Lark): "已验收".');
    // 概览页的卡片：有列对不上，说不准。
    expect((await one.knowledge.pendingWrapUp(PROJECT)).incomplete).toBe(true);

    // 「做完了」的列只改名了一部分（另一个还对得上）：改了名的那一列里已交付的需求不能全被报成「表里还没结束」——
    // 有找不到的列时这一向不比，写明没比（第五轮复核 中 1）。
    const partial: LarkRowStatuses = {
      ...rows({ 1: "Done", 2: "已发布", 3: "已发布", 4: "开发中" }, ["开发中", "已发布", "Done"]),
      endedColumns: { done: ["已上线", "Done"], cancelled: [] },
    };
    const half = larkSetup(async () => partial);
    const halfHealth = await half.knowledge.health(PROJECT);
    expect(halfHealth).toMatchObject({ lark: "checked", larkEndedMissing: ["已上线"], larkDoneRecognized: true });
    // LK-1 在「Done」而文档还在交付中：照报。LK-2、LK-3 的文档已交付、行在改了名的「已发布」：不报。
    expect(halfHealth.statusMismatches.map((item) => [item.requirementKey, item.kind])).toEqual([["LK-1", "board_completed"]]);
    expect(text(await half.tools.check(half.ctx()))).toContain("「文档标了结束而 Lark 表里还没结束」这一向这次没比");

    // 指定的全都找不到了：没比，原因是找不到，不是「从列名认不出」。
    const gone: LarkRowStatuses = { ...rows({ 1: "验收通过" }, ["开发中", "验收通过"]), endedColumns: { done: ["已验收"], cancelled: [] } };
    const two = larkSetup(async () => gone);
    expect(await two.knowledge.health(PROJECT)).toMatchObject({ lark: "unrecognized", larkEndedConfigured: true, larkEndedMissing: ["已验收"] });
    const goneReply = text(await two.tools.check(two.ctx()));
    expect(goneReply).toContain("团队指定的结束列在 Lark 表里一列都找不到了。");
    expect(goneReply).not.toContain("从列名认不出来");

    // 团队指定了一列都不算：没比，照实说；没有找不到的名字。
    const none: LarkRowStatuses = { ...rows({ 1: "已上线" }, ["开发中", "已上线"]), endedColumns: { done: [], cancelled: [] } };
    const three = larkSetup(async () => none);
    expect(await three.knowledge.health(PROJECT)).toMatchObject({ lark: "unrecognized", larkEndedConfigured: true, larkEndedMissing: [] });
    const noneReply = text(await three.tools.check(three.ctx()));
    expect(noneReply).toContain("团队指定了 Lark 表里没有哪一列算结束。");
    expect(noneReply).not.toContain("从列名认不出来");

    // 没指定过、按列名认的：没有「找不到」这回事。
    const guessed = larkSetup(async () => rows({ 1: "9. 已上线 ✅" }));
    expect((await guessed.knowledge.health(PROJECT)).larkEndedMissing).toEqual([]);
  });

  it("把读到的看板与外部条目对成各行所在的列：不在读到的看板里的行不放进去；没有分列值的是 null；没读全如实带上", () => {
    const board = {
      columns: [{ key: "opt:开发中", name: "开发中" }, { key: "opt:已上线", name: "已上线" }, { key: "__empty__", name: null }],
      records: [
        { recordId: "rec1", column: "opt:已上线" },
        { recordId: "rec2", column: "__empty__" },
        { recordId: "rec3", column: "opt:开发中" },
      ],
      truncated: true,
    };
    const statuses = larkRowStatusesOf(board, [
      { recordId: "rec1", number: 1 },
      { recordId: "rec2", number: 2 },
      { recordId: "recGone", number: 9 },
    ]);
    expect([...statuses.byNumber]).toEqual([[1, "已上线"], [2, null]]);
    expect(statuses.columns).toEqual(["开发中", "已上线"]);
    expect(statuses.complete).toBe(false);
  });

  it("看板里没有的行批量补读：团队的视图把已完成的行筛掉了也比得到；补读也读不到的留着算没比；不要的行不读（复核 3.1–3.3）", async () => {
    const board = {
      columns: [{ key: "opt:开发中", name: "开发中" }, { key: "opt:已上线", name: "已上线" }],
      records: [{ recordId: "rec1", column: "opt:开发中" }],
      truncated: false,
    };
    // 现在接的这张表上的外部条目（换表前的旧表上的行不在里面：读了也不知道它算不算结束，留着算没比）。
    const items = [
      { recordId: "rec1", number: 1 },
      { recordId: "rec2", number: 2 },
      { recordId: "rec3", number: 3 },
      { recordId: "rec4", number: 4 },
    ];
    const asked: string[][] = [];
    const statuses = await readLarkRowStatuses(
      {
        board: async () => board,
        items: async () => items,
        columns: async (recordIds) => {
          asked.push([...recordIds]);
          // rec3 已被删：不在结果里。
          return new Map([["rec2", "已上线"]]);
        },
      },
      // 要比的是 1、2、3、9：1 在看板上，2、3 不在（一次补读），9 连外部条目都没有（旧表上的或没建过）；4 没人要，不读。
      [1, 2, 3, 9],
    );
    expect([...statuses.byNumber].sort(([left], [right]) => left - right)).toEqual([[1, "开发中"], [2, "已上线"]]);
    expect(asked).toEqual([["rec2", "rec3"]]);

    // 都在看板上：不补读。补读出错：看板上读到的照常给，没补上的算没比。
    let calls = 0;
    const none = await readLarkRowStatuses({ board: async () => board, items: async () => items, columns: async () => ((calls += 1), new Map()) }, [1]);
    expect(calls).toBe(0);
    expect([...none.byNumber]).toEqual([[1, "开发中"]]);
    const failed = await readLarkRowStatuses({ board: async () => board, items: async () => items, columns: async () => Promise.reject(new Error("rate limited")) }, [1, 2]);
    expect([...failed.byNumber]).toEqual([[1, "开发中"]]);

    // 一次最多补读这么多行，按要比的先后（文档还没标结束的排在前面，见下一条）。
    const many = Array.from({ length: LARK_ROW_READS + 10 }, (_, index) => ({ recordId: `r${String(index)}`, number: index + 1 }));
    let requested = 0;
    await readLarkRowStatuses(
      {
        board: async () => ({ columns: [], records: [], truncated: false }),
        items: async () => many,
        columns: async (recordIds) => {
          requested = recordIds.length;
          return new Map();
        },
      },
      many.map((item) => item.number),
    );
    expect(requested).toBe(LARK_ROW_READS);
  });

  it("要比的 Lark 行里，文档还没标结束的排在前面（补读有上限，先读最可能该收尾的）", async () => {
    const wanted: number[][] = [];
    const { knowledge } = larkSetup(async () => rows({}));
    // larkSetup 的假读取不看 wanted：这里直接看服务传给它的顺序。
    const spy = new ProjectKnowledgeService({
      settings: (knowledge as unknown as { deps: { settings: ProjectKnowledgeSettingsRepository } }).deps.settings,
      rootOf: (knowledge as unknown as { deps: { rootOf(projectId: string): string | null } }).deps.rootOf,
      larkStatuses: async (_projectId, numbers) => {
        wanted.push([...numbers]);
        return null;
      },
    });
    await spy.health(PROJECT);
    // LARK_FILES：LK-1、LK-4、LK-9 的文档在交付中，LK-2、LK-3 已交付。
    expect(wanted).toEqual([[1, 4, 9, 2, 3]]);
  });

  it("该收尾的需求（KV3）：看板上已结束而文档没标结束的编号，SuDuo 需求与 Lark 行都算；只为文档没标结束的去问看板；没比上的照实说", async () => {
    const files = {
      ...LARK_FILES,
      "docs/02_需求设计/REQ-2-缓存.md": requirement("REQ-2", "delivered", "2026-04-01"),
      "docs/02_需求设计/REQ-4-报表.md": requirement("REQ-4", "delivering", "2026-05-02"),
      "docs/02_需求设计/REQ-12-搜索.md": requirement("REQ-12", "delivering", "2026-05-02"),
    };
    const asked: { completedOnly: boolean[]; lark: number[][] } = { completedOnly: [], lark: [] };
    const withBoard = (
      lark: LarkRowStatuses | null,
      board: Record<number, RequirementStatus> | null,
      extra: Record<string, string> = {},
      only: string[] | null = null,
    ) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "suduo-kb-pending-")));
      temporaryPaths.push(root);
      const chosen = only === null ? { ...files, ...extra } : Object.fromEntries(Object.entries({ ...files, ...extra }).filter(([path]) => only.some((part) => path.includes(part))));
      for (const [path, content] of Object.entries(chosen)) {
        const target = join(root, ...path.split("/"));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
      }
      const database = openBetterSqlite3Database(":memory:");
      closers.push(() => database.close());
      runMigrations(database);
      return new ProjectKnowledgeService({
        settings: new ProjectKnowledgeSettingsRepository(database),
        rootOf: (projectId) => (projectId === PROJECT ? root : null),
        larkStatuses: async (_projectId, numbers) => {
          asked.lark.push([...numbers]);
          return lark;
        },
        boardStatuses: async (_projectId, options) => {
          asked.completedOnly.push(options?.completedOnly === true);
          if (board === null) throw new Error("offline");
          return { byNumber: new Map(Object.entries(board).map(([number, status]) => [Number(number), status])), complete: true };
        },
      });
    };
    const table = rows({ 1: "9. 已上线 ✅", 4: "开发中", 9: "开发中" });

    // 两边都读到了：REQ-4、REQ-12 看板已完成而文档还在交付中；LK-1 在「已上线」。按编号排（REQ-4 在 REQ-12 前）。
    const all = await withBoard(table, { 4: "completed", 12: "completed" }).pendingWrapUp(PROJECT);
    expect(all).toEqual({ state: "ready", keys: ["LK-1", "REQ-4", "REQ-12"], more: 0, incomplete: false, uncomparable: 0 });
    // 只为文档还没标结束的去问：SuDuo 那边只要已完成的；Lark 只要 LK-1、LK-4、LK-9（LK-2、LK-3 的文档已交付，不可能该收尾）。
    expect(asked.completedOnly).toEqual([true]);
    expect(asked.lark).toEqual([[1, 4, 9]]);

    // Lark 读不到：SuDuo 的照列，标成没查全。SuDuo 看板读不到：Lark 的照列，标成没查全。
    expect(await withBoard(null, { 4: "completed" }).pendingWrapUp(PROJECT)).toMatchObject({ keys: ["REQ-4"], incomplete: true });
    expect(await withBoard(table, null).pendingWrapUp(PROJECT)).toMatchObject({ keys: ["LK-1"], incomplete: true });
    // 有行读不到（LK-9 不在表里）：标成没查全。
    expect(await withBoard(rows({ 1: "开发中", 4: "开发中" }), { 4: "in_development" }).pendingWrapUp(PROJECT)).toMatchObject({ keys: [], incomplete: true });

    // 只认出取消、归档这类的列（真正的完成列没认出）：待在那里的行列不出来——标成没查全，不写「没有」（复核 2.2）。
    const oneWay = rows({ 1: "验收OK", 4: "开发中", 9: "开发中" }, ["开发中", "验收OK", "已取消"]);
    expect(await withBoard(oneWay, { 4: "in_development", 12: "in_development" }).pendingWrapUp(PROJECT)).toEqual({ state: "ready", keys: [], more: 0, incomplete: true, uncomparable: 0 });

    // 需求文档认不出编号（复核 2.1）：还没标结束的数出来；已经标结束的不算（它们不可能该收尾）。两边看板都不用问。
    asked.completedOnly.length = 0;
    asked.lark.length = 0;
    const unnumbered = await withBoard(table, { 4: "completed" }, {
      "docs/02_需求设计/分栏-需求.md": doc({ doc_type: "requirement", status: "delivering" }, "# 分栏\n"),
      "docs/02_需求设计/置顶-需求.md": doc({ doc_type: "requirement", status: "planning" }, "# 置顶\n"),
      "docs/02_需求设计/已做完的-需求.md": doc({ doc_type: "requirement", status: "delivered" }, "# 已做完\n"),
    }, ["分栏", "置顶", "已做完的"]).pendingWrapUp(PROJECT);
    expect(unnumbered).toEqual({ state: "ready", keys: [], more: 0, incomplete: false, uncomparable: 2 });
    expect(asked).toEqual({ completedOnly: [], lark: [] });

    // 没有知识库：不是错误。
    expect(await withBoard(table, null).pendingWrapUp("none")).toEqual({ state: "unmapped", keys: [], more: 0, incomplete: false, uncomparable: 0 });
  });

  it("没有 Lark 行的需求文档：不去读 Lark 表", async () => {
    const { knowledge, asked } = larkSetup(async () => rows({}), { "docs/02_需求设计/REQ-1-导出.md": requirement("REQ-1", "delivered", "2026-02-01") });
    expect(await knowledge.health(PROJECT)).toMatchObject({ lark: "none", larkSkipped: 0 });
    expect(asked()).toBe(0);
  });

  it("两边各问各的：SuDuo 看板读不到不影响 Lark 行的比对", async () => {
    const files = { ...LARK_FILES, "docs/02_需求设计/REQ-1-导出.md": requirement("REQ-1", "delivering", "2026-02-01") };
    const { knowledge } = larkSetup(async () => rows({ 1: "已取消" }), files);
    const health = await knowledge.health(PROJECT);
    expect(health).toMatchObject({ board: "unavailable", lark: "checked", larkCompared: 1 });
    expect(health.statusMismatches).toMatchObject([{ requirementKey: "LK-1", managedBy: "lark", kind: "board_completed" }]);
  });
});
