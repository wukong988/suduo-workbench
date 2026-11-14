import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MEMORY_IMPORT_LIMITS,
  PROJECT_MEMORY_LIMITS,
  type AgentRuntime,
  type ApproveResult,
  type MemoryImportPreviewResponse,
  type MemoryImportResponse,
  type RuntimeEventDraft,
  type StartThreadResult,
  type StartTurnResult,
} from "@suduo/client-contracts";
import { ApiError } from "../src/application/api-error.js";
import { ProjectKnowledgeService } from "../src/application/knowledge/project-knowledge-service.js";
import { claudeMemoryDirectories, detectRequirementKey, gitRootsOf, parseClaudeMemory, readClaudeMemories } from "../src/application/memory/claude-memory-source.js";
import { MemoryImportService } from "../src/application/memory/memory-import-service.js";
import { ProjectMemoryService } from "../src/application/memory/project-memory-service.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ProjectKnowledgeSettingsRepository } from "../src/infrastructure/db/repositories/project-knowledge-settings-repository.js";
import { ProjectMemoryRepository } from "../src/infrastructure/db/repositories/project-memory-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/** 导入已有的 Agent 记忆（需求「项目记忆、知识库与工作方式」K2-3，KI1–KI9）：Claude Code 自带的项目记忆。 */

const PROJECT = "proj-1";
const temporaryPaths: string[] = [];
const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

const memoryFile = (fields: { name?: string; description?: string; type?: string; nested?: boolean }, body: string) =>
  [
    "---",
    ...(fields.name === undefined ? [] : [`name: ${fields.name}`]),
    ...(fields.description === undefined ? [] : [`description: ${fields.description}`]),
    ...(fields.type === undefined ? [] : fields.nested === true ? ["metadata:", `  type: ${fields.type}`] : [`type: ${fields.type}`]),
    "---",
    "",
    body,
    "",
  ].join("\n");

const LONG = "长".repeat(PROJECT_MEMORY_LIMITS.content + 500);

/** 一份有代表性的 Claude 记忆文件夹。 */
const MEMORIES: Record<string, string> = {
  "MEMORY.md": "- [提交说明](feedback-commit.md) — 中文加前缀\n",
  "feedback-commit.md": memoryFile({ name: "commit-message-style", description: "提交说明用中文，带 feat / fix 前缀", type: "feedback", nested: true }, "提交说明用中文。\n\n**Why:** 团队约定。"),
  "project-lk12-api-scan.md": memoryFile({ name: "lk12-api-scan", description: "接口清点做到第三步", type: "project", nested: true }, "已清点 40 个接口，剩 12 个。"),
  "project-export-progress.md": memoryFile({ name: "export-progress", description: "LK-12 的导出联调卡在权限上", type: "project" }, "等运维开权限。"),
  "reference-prod-server.md": memoryFile({ name: "prod-server", description: "生产服务器的登录方式", type: "reference", nested: true }, LONG),
  "project-req3-long.md": memoryFile({ name: "req3-long", description: "REQ-3 的排查全过程", type: "feedback", nested: true }, LONG),
  "notes-without-frontmatter.md": "# 随手记\n\n没有头部。\n",
  "readme.txt": "不是 Markdown",
};

function setup(memories: Record<string, string> | null = MEMORIES, options: { mapped?: boolean; docs?: Record<string, string> } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "suduo-import-project-")));
  const home = realpathSync(mkdtempSync(join(tmpdir(), "suduo-import-home-")));
  temporaryPaths.push(root, home);
  const directory = join(home, ".claude", "projects", root.replace(/[^A-Za-z0-9]/gu, "-"), "memory");
  if (memories !== null) {
    mkdirSync(directory, { recursive: true });
    for (const [file, content] of Object.entries(memories)) writeFileSync(join(directory, file), content);
  }
  for (const [path, content] of Object.entries(options.docs ?? {})) {
    mkdirSync(join(root, ...path.split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(root, ...path.split("/")), content);
  }
  const database = openBetterSqlite3Database(":memory:");
  closers.push(() => database.close());
  runMigrations(database);
  const memory = new ProjectMemoryService({ memories: new ProjectMemoryRepository(database), sessions: new SessionRepository(database) });
  const rootOf = (projectId: string) => (options.mapped !== false && projectId === PROJECT ? root : null);
  const knowledge = new ProjectKnowledgeService({ settings: new ProjectKnowledgeSettingsRepository(database), rootOf });
  const importer = new MemoryImportService({ memory, rootOf, knowledge, env: {}, homeDir: home });
  const notesPath = (folder: string) => join(root, ".suduo", "requirements", folder, "notes.md");
  /** 来源文件夹的快照（文件名 → 内容）：导入前后比对，确认没动它。 */
  const sourceSnapshot = () => Object.fromEntries(readdirSync(directory).sort().map((file) => [file, readFileSync(join(directory, file), "utf8")]));
  return { root, home, directory, memory, importer, notesPath, sourceSnapshot };
}

const byFile = (preview: MemoryImportPreviewResponse) => Object.fromEntries(preview.items.map((item) => [item.file, item]));
const outcomes = (response: MemoryImportResponse) => response.results.map((result) => [result.file, result.outcome]);

describe("Claude Code 的记忆在哪、长什么样", () => {
  it("位置：配置目录下按项目路径变来的名字；CLAUDE_CONFIG_DIR 优先；两种换法都试、不重复", () => {
    expect(claudeMemoryDirectories(["/Users/me/code/shop"], {}, "/Users/me")).toEqual(["/Users/me/.claude/projects/-Users-me-code-shop/memory"]);
    expect(claudeMemoryDirectories(["/Users/me/code/shop/"], { CLAUDE_CONFIG_DIR: " /data/claude " }, "/Users/me")).toEqual(["/data/claude/projects/-Users-me-code-shop/memory"]);
    // 路径里有点、下划线、中文：一种换法全换成 `-`，一种只换分隔符。
    expect(claudeMemoryDirectories(["/Volumes/SSD/my.app_v2"], {}, "/h")).toEqual(["/h/.claude/projects/-Volumes-SSD-my-app-v2/memory", "/h/.claude/projects/-Volumes-SSD-my.app_v2/memory"]);
    expect(claudeMemoryDirectories(["/a/b", "/a/b"], {}, "/h")).toHaveLength(1);
    expect(claudeMemoryDirectories([], {}, "/h")).toEqual([]);
  });

  it("认头部：顶格的名字与说明；类型顶格或缩进在 metadata 下面；认不出按 project；没有头部的不可导入", () => {
    expect(parseClaudeMemory("a.md", memoryFile({ name: "发版流程", description: "先跑质量门", type: "reference", nested: true }, "正文"))).toEqual({
      file: "a.md",
      name: "发版流程",
      description: "先跑质量门",
      type: "reference",
      body: "正文",
      hasFrontmatter: true,
      unreadable: false,
      garbled: false,
    });
    expect(parseClaudeMemory("a.md", memoryFile({ name: "x", description: "y", type: "user" }, "正文")).type).toBe("user");
    expect(parseClaudeMemory("a.md", memoryFile({ name: "x", description: "y", type: "note", nested: true }, "正文")).type).toBe("project");
    // 只有说明没有名字：名字用文件名；名字说明都没有的当作没有头部。
    expect(parseClaudeMemory("only-description.md", memoryFile({ description: "只有说明" }, "正文"))).toMatchObject({ name: "only-description", hasFrontmatter: true });
    expect(parseClaudeMemory("empty.md", "---\ntype: user\n---\n\n正文\n")).toMatchObject({ name: "empty", hasFrontmatter: false });
    expect(parseClaudeMemory("plain.md", "# 没有头部\n")).toMatchObject({ name: "plain", description: "", hasFrontmatter: false, body: "# 没有头部" });
  });

  it("认需求编号：说明与正文开头里的编号、文件名里的写法；只认已知前缀；边界不乱认", () => {
    const of = (file: string, description: string, body = "") => detectRequirementKey({ file, name: file.replace(/\.md$/u, ""), description, body }, ["REQ", "LK"]);
    expect(of("a.md", "LK-12 的导出联调卡在权限上")).toBe("LK-12");
    expect(of("a.md", "进度", "这是 req-007 的排查记录")).toBe("REQ-7");
    expect(of("a.md", "分支 feat/LK-12-登录改版 上的事")).toBe("LK-12");
    expect(of("project-lk12-api-scan.md", "接口清点")).toBe("LK-12");
    expect(of("project-lk-55-event.md", "事件")).toBe("LK-55");
    expect(of("req3_notes.md", "笔记")).toBe("REQ-3");
    // 不认：没见过的前缀、紧挨着字母数字、`LK-12-3` 这种还带一截数字的、正文靠后的地方。
    expect(of("a.md", "ADR-0005 的背景")).toBeNull();
    expect(of("a.md", "XLK-12 与 LK-12a")).toBeNull();
    expect(of("a.md", "版本 LK-12-3")).toBeNull();
    expect(of("a.md", "进度", `${"前".repeat(700)} LK-9`)).toBeNull();
    expect(of("talk-about-links.md", "和 lk 无关")).toBeNull();
  });

  it("只看这一层的 Markdown：跳过索引、子目录、符号链接、别的类型；太大的文件不读正文", async () => {
    const { directory } = setup();
    mkdirSync(join(directory, "archive"));
    writeFileSync(join(directory, "archive", "old.md"), memoryFile({ name: "old", description: "旧的" }, "x"));
    symlinkSync(join(directory, "feedback-commit.md"), join(directory, "link.md"));
    writeFileSync(join(directory, "huge.md"), memoryFile({ name: "huge", description: "特别大" }, "x".repeat(MEMORY_IMPORT_LIMITS.fileBytes)));
    const { files, truncated } = await readClaudeMemories(directory);
    expect(truncated).toBe(false);
    expect(files.map((file) => file.file)).toEqual([
      "feedback-commit.md",
      "huge.md",
      "notes-without-frontmatter.md",
      "project-export-progress.md",
      "project-lk12-api-scan.md",
      "project-req3-long.md",
      "reference-prod-server.md",
    ]);
    expect(files.find((file) => file.file === "huge.md")).toMatchObject({ hasFrontmatter: false, body: "", unreadable: true });
    // 执行导入时只读点到的那几个。
    expect((await readClaudeMemories(directory, { only: new Set(["feedback-commit.md", "nope.md"]) })).files.map((file) => file.file)).toEqual(["feedback-commit.md"]);
  });
});

describe("导入的预览", () => {
  it("没关联本机目录、没找到这份记忆：各回各的状态，没找到时列出找过哪里", async () => {
    const unmapped = setup(MEMORIES, { mapped: false });
    expect(await unmapped.importer.preview(PROJECT)).toEqual({ source: "claude-code", state: "unmapped", directory: null, searched: [], items: [], truncated: false });
    const missing = setup(null);
    const preview = await missing.importer.preview(PROJECT);
    expect(preview).toMatchObject({ state: "missing", directory: null, items: [] });
    // 路径里有下划线时两种换法得到两个位置，都找过。
    expect(preview.searched).toContain(missing.directory);
  });

  it("逐条给建议的去向与原因（KI4）：进展类带需求编号的进结论笔记；太长的看有没有需求编号；没有头部的不导入；其余进记忆", async () => {
    const { importer, directory } = setup();
    const preview = await importer.preview(PROJECT);
    expect(preview).toMatchObject({ source: "claude-code", state: "ready", directory, truncated: false });
    const items = byFile(preview);
    expect(Object.keys(items)).toHaveLength(6);
    expect(items["feedback-commit.md"]).toEqual({
      file: "feedback-commit.md",
      name: "commit-message-style",
      description: "提交说明用中文，带 feat / fix 前缀",
      type: "feedback",
      chars: 24,
      requirementKey: null,
      suggested: "memory",
      reason: "general",
      fitsMemory: true,
      existing: false,
      existingDiffers: false,
      duplicateOf: null,
      alreadyInNotes: false,
    });
    expect(items["project-lk12-api-scan.md"]).toMatchObject({ requirementKey: "LK-12", suggested: "notes", reason: "progress", fitsMemory: true });
    expect(items["project-export-progress.md"]).toMatchObject({ requirementKey: "LK-12", suggested: "notes", reason: "progress" });
    expect(items["reference-prod-server.md"]).toMatchObject({ requirementKey: null, suggested: "skip", reason: "too_long", fitsMemory: false, chars: LONG.length });
    expect(items["project-req3-long.md"]).toMatchObject({ requirementKey: "REQ-3", suggested: "notes", reason: "too_long_requirement", fitsMemory: false });
    expect(items["notes-without-frontmatter.md"]).toMatchObject({ suggested: "skip", reason: "no_frontmatter", fitsMemory: false, requirementKey: null });
  });

  it("认需求编号也用知识库文档里出现过的前缀；说明太长截短（全文导入时放进正文）；已有同名记忆、已进过笔记的标出来", async () => {
    const { importer, memory, root } = setup(
      {
        "project-tk7.md": memoryFile({ name: "tk7-progress", description: "TK-7 的进度", type: "project" }, "做到一半。"),
        "feedback-long-description.md": memoryFile({ name: "long-description", description: "说明".repeat(150), type: "feedback" }, "正文。"),
        "feedback-existing.md": memoryFile({ name: "Existing Rule", description: "已有的", type: "feedback" }, "新的内容。"),
      },
      { docs: { "docs/02_需求设计/TK-7-工单.md": "---\nid: TK-7\ndoc_type: requirement\n---\n\n# 工单\n" } },
    );
    memory.create(PROJECT, { name: "existing rule", description: "原来的", type: "feedback", content: "原来的内容" });
    mkdirSync(join(root, ".suduo", "requirements", "TK-7-工单"), { recursive: true });
    writeFileSync(join(root, ".suduo", "requirements", "TK-7-工单", "notes.md"), "# 笔记\n\n<!-- suduo-import: claude-code/project%2Dtk7.md -->\n");
    const items = byFile(await importer.preview(PROJECT));
    expect(items["project-tk7.md"]).toMatchObject({ requirementKey: "TK-7", suggested: "notes", alreadyInNotes: true });
    expect(items["feedback-long-description.md"]?.description).toHaveLength(PROJECT_MEMORY_LIMITS.description);
    expect(items["feedback-long-description.md"]?.description.endsWith("…")).toBe(true);
    expect(items["feedback-existing.md"]).toMatchObject({ existing: true, existingDiffers: true, suggested: "memory" });
    expect(items["feedback-long-description.md"]).toMatchObject({ existing: false });
  });
});

describe("执行导入", () => {
  it("进项目记忆：来源记成「从 Claude Code 导入」；可带需求标签；再导一次不重复，内容变了算更新、旧内容进历史（KI6、KI8）", async () => {
    const { importer, memory, directory, sourceSnapshot } = setup();
    const before = sourceSnapshot();
    const request = { items: [{ file: "feedback-commit.md", destination: "memory" }, { file: "project-export-progress.md", destination: "memory", requirementKey: "lk-12" }] };
    const first = await importer.run(PROJECT, request, "zh-CN");
    expect(first.results).toEqual([
      { file: "feedback-commit.md", destination: "memory", outcome: "created", target: "commit-message-style", reason: null },
      { file: "project-export-progress.md", destination: "memory", outcome: "created", target: "export-progress", reason: null },
    ]);
    const items = memory.overview(PROJECT).items;
    expect(items.map((item) => [item.name, item.type, item.requirementKey, item.source])).toEqual(
      expect.arrayContaining([
        ["commit-message-style", "feedback", null, { kind: "import", agentId: "claude-code" }],
        ["export-progress", "project", "LK-12", { kind: "import", agentId: "claude-code" }],
      ]),
    );
    expect(items.find((item) => item.name === "commit-message-style")?.content).toBe("提交说明用中文。\n\n**Why:** 团队约定。");

    expect(outcomes(await importer.run(PROJECT, request, "zh-CN"))).toEqual([
      ["feedback-commit.md", "unchanged"],
      ["project-export-progress.md", "unchanged"],
    ]);
    expect(memory.overview(PROJECT).items).toHaveLength(2);

    writeFileSync(join(directory, "feedback-commit.md"), memoryFile({ name: "commit-message-style", description: "提交说明用中文，带前缀", type: "feedback", nested: true }, "改过的正文。"));
    expect(outcomes(await importer.run(PROJECT, { items: [request.items[0]] }, "zh-CN"))).toEqual([["feedback-commit.md", "updated"]]);
    const updated = memory.overview(PROJECT).items.find((item) => item.name === "commit-message-style")!;
    expect(updated.content).toBe("改过的正文。");
    expect(memory.revisions(PROJECT, updated.id).items.map((revision) => revision.content)).toEqual(["提交说明用中文。\n\n**Why:** 团队约定。"]);
    // 只读来源（KI1）：除了测试自己改的那一个，别的文件一个字没动，也没多出文件。
    const after = sourceSnapshot();
    expect(Object.keys(after)).toEqual(Object.keys(before));
    expect({ ...after, "feedback-commit.md": before["feedback-commit.md"] }).toEqual(before);
  });

  it("说明被截短时，完整的说明放在正文开头，不丢（KI6）", async () => {
    const full = "说明".repeat(150);
    const { importer, memory } = setup({ "feedback-long.md": memoryFile({ name: "long", description: full, type: "feedback" }, "正文。") });
    await importer.run(PROJECT, { items: [{ file: "feedback-long.md", destination: "memory" }] }, "zh-CN");
    const [item] = memory.overview(PROJECT).items;
    expect(item?.description).toHaveLength(PROJECT_MEMORY_LIMITS.description);
    expect(item?.content).toBe(`> ${full}\n\n正文。`);
  });

  it("进结论笔记：同一条需求的几条合成一次追加，带导入标记；旧笔记存档一次；再导一次不重复（KI7、KI8）", async () => {
    const { importer, root, notesPath } = setup();
    mkdirSync(join(root, ".suduo", "requirements", "LK-12-接口清点"), { recursive: true });
    writeFileSync(notesPath("LK-12-接口清点"), "# 原来的笔记\n\n已有的结论。\n");
    const request = {
      items: [
        { file: "project-lk12-api-scan.md", destination: "notes", requirementKey: "LK-12" },
        { file: "project-export-progress.md", destination: "notes", requirementKey: "LK-12" },
        { file: "project-req3-long.md", destination: "notes", requirementKey: "REQ-3" },
      ],
    };
    const first = await importer.run(PROJECT, request, "zh-CN");
    expect(first.results).toEqual([
      { file: "project-lk12-api-scan.md", destination: "notes", outcome: "appended", target: ".suduo/requirements/LK-12-接口清点/notes.md", reason: null },
      { file: "project-export-progress.md", destination: "notes", outcome: "appended", target: ".suduo/requirements/LK-12-接口清点/notes.md", reason: null },
      { file: "project-req3-long.md", destination: "notes", outcome: "appended", target: ".suduo/requirements/REQ-3/notes.md", reason: null },
    ]);
    // 按编号找到已有的文件夹接着用（标题不同不另建）；没有文件夹的按编号新建。
    expect(readFileSync(notesPath("LK-12-接口清点"), "utf8")).toBe(
      [
        "# 原来的笔记",
        "",
        "已有的结论。",
        "",
        "## lk12-api-scan",
        "",
        "<!-- suduo-import: claude-code/project%2Dlk12%2Dapi%2Dscan.md -->",
        "",
        "> 接口清点做到第三步",
        "",
        "已清点 40 个接口，剩 12 个。",
        "",
        "## export-progress",
        "",
        "<!-- suduo-import: claude-code/project%2Dexport%2Dprogress.md -->",
        "",
        "> LK-12 的导出联调卡在权限上",
        "",
        "等运维开权限。",
        "",
      ].join("\n"),
    );
    // 太长进不了记忆的，进结论笔记是全文（不截）。
    expect(readFileSync(notesPath("REQ-3"), "utf8")).toContain(LONG);
    // 两条合成一次写入：旧笔记只存档一次，内容是导入之前的。
    const history = readdirSync(join(root, ".suduo", "requirements", "LK-12-接口清点", "notes.history"));
    expect(history).toHaveLength(1);
    expect(readFileSync(join(root, ".suduo", "requirements", "LK-12-接口清点", "notes.history", history[0]!), "utf8")).toBe("# 原来的笔记\n\n已有的结论。\n");
    expect(existsSync(join(root, ".suduo", "requirements", "REQ-3", "notes.history"))).toBe(false);

    const snapshot = readFileSync(notesPath("LK-12-接口清点"), "utf8");
    expect(outcomes(await importer.run(PROJECT, request, "zh-CN"))).toEqual([
      ["project-lk12-api-scan.md", "already"],
      ["project-export-progress.md", "already"],
      ["project-req3-long.md", "already"],
    ]);
    expect(readFileSync(notesPath("LK-12-接口清点"), "utf8")).toBe(snapshot);
    expect(readdirSync(join(root, ".suduo", "requirements", "LK-12-接口清点", "notes.history"))).toHaveLength(1);
    expect((await importer.preview(PROJECT)).items.find((item) => item.file === "project-lk12-api-scan.md")?.alreadyInNotes).toBe(true);
  });

  it("一条失败不影响其余，各给各的原因；结果按请求的顺序；不导入的照实回（KI9）", async () => {
    const { importer, memory, root } = setup();
    const response = await importer.run(
      PROJECT,
      {
        items: [
          { file: "reference-prod-server.md", destination: "memory" },
          { file: "gone.md", destination: "memory" },
          { file: "notes-without-frontmatter.md", destination: "memory" },
          { file: "project-lk12-api-scan.md", destination: "notes" },
          { file: "project-export-progress.md", destination: "notes", requirementKey: "十二" },
          { file: "project-req3-long.md", destination: "skip" },
          { file: "feedback-commit.md", destination: "memory" },
        ],
      },
      "zh-CN",
    );
    expect(response.results.map((result) => [result.file, result.outcome, result.reason])).toEqual([
      ["reference-prod-server.md", "failed", expect.stringContaining(String(PROJECT_MEMORY_LIMITS.content))],
      ["gone.md", "failed", "来源里已经没有这个文件了。"],
      ["notes-without-frontmatter.md", "failed", "这个文件没有头部（名字、说明），不导入。"],
      ["project-lk12-api-scan.md", "failed", "进结论笔记要给出需求编号（如 LK-12）。"],
      ["project-export-progress.md", "failed", expect.stringContaining("需求编号要写成「字母-数字」")],
      ["project-req3-long.md", "skipped", null],
      ["feedback-commit.md", "created", null],
    ]);
    expect(memory.overview(PROJECT).items.map((item) => item.name)).toEqual(["commit-message-style"]);
    // 没成的那几条什么都没写。
    expect(existsSync(join(root, ".suduo"))).toBe(false);
    const english = await importer.run(PROJECT, { items: [{ file: "gone.md", destination: "memory" }] }, "en");
    expect(english.results[0]?.reason).toBe("This file is no longer in the source.");
  });

  it("请求不对回 400；文件名只在来源的清单里查（KI2），查不到的逐条说；没有来源回 404", async () => {
    const { importer } = setup();
    const bad: unknown[] = [
      null,
      {},
      { items: "x" },
      { items: [{ file: "", destination: "memory" }] },
      { items: [{ file: 12, destination: "memory" }] },
      { items: [{ file: "a.md", destination: "elsewhere" }] },
      { items: [{ file: "a.md", destination: "memory", requirementKey: 12 }] },
      { items: [{ file: "a.md", destination: "memory" }, { file: "a.md", destination: "skip" }] },
    ];
    for (const body of bad) {
      await expect(importer.run(PROJECT, body, "zh-CN")).rejects.toMatchObject({ statusCode: 400 });
    }
    const missing = setup(null);
    await expect(missing.importer.run(PROJECT, { items: [] }, "zh-CN")).rejects.toBeInstanceOf(ApiError);
    await expect(missing.importer.run(PROJECT, { items: [] }, "zh-CN")).rejects.toMatchObject({ statusCode: 404 });
    // 文件名只在来源文件夹的清单里查、从不拼成路径：带路径的、清单里没有的，只是那一条回「来源里没有」，不让整批失败。
    const odd = await importer.run(PROJECT, { items: [{ file: "../../etc/passwd.md", destination: "memory" }, { file: "sub/a.md", destination: "notes", requirementKey: "LK-1" }, { file: "feedback-commit.md", destination: "memory" }] }, "zh-CN");
    expect(odd.results.map((result) => [result.outcome, result.reason])).toEqual([
      ["failed", "来源里已经没有这个文件了。"],
      ["failed", "来源里已经没有这个文件了。"],
      ["created", null],
    ]);
    // 空的请求不算错：什么都不导入。
    expect(await importer.run(PROJECT, { items: [] }, "zh-CN")).toEqual({ results: [] });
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

describe("本机接口 /api/v1/project-memory/:projectId/import/claude-code", () => {
  it("预览与执行；报错按请求的语言；没接导入时没有这个接口", async () => {
    const { memory, importer } = setup();
    const context = createMinimalHttpContext(new IdleRuntime(), { projectMemory: memory, memoryImport: importer });
    closers.push(() => context.close());
    const call = (method: "GET" | "POST", body?: unknown, headers: Record<string, string> = {}) =>
      context.server.inject({
        method,
        url: `/api/v1/project-memory/${PROJECT}/import/claude-code`,
        headers: { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787", ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
    const preview = (await call("GET")).json() as MemoryImportPreviewResponse;
    expect(preview.state).toBe("ready");
    expect(preview.items).toHaveLength(6);
    const done = await call("POST", { items: [{ file: "feedback-commit.md", destination: "memory" }] });
    expect(done.statusCode).toBe(200);
    expect((done.json() as MemoryImportResponse).results).toEqual([{ file: "feedback-commit.md", destination: "memory", outcome: "created", target: "commit-message-style", reason: null }]);
    expect(memory.overview(PROJECT).items.map((item) => item.source)).toEqual([{ kind: "import", agentId: "claude-code" }]);

    const invalid = await call("POST", { items: [{ file: "a.md", destination: "elsewhere" }] });
    expect(invalid.statusCode).toBe(400);
    expect(JSON.stringify(invalid.json())).toContain("导入的请求不对");
    const english = await call("POST", { items: [{ file: "gone.md", destination: "memory" }] }, { "x-suduo-locale": "en" });
    expect((english.json() as MemoryImportResponse).results[0]?.reason).toBe("This file is no longer in the source.");

    const plain = createMinimalHttpContext(new IdleRuntime(), { projectMemory: memory });
    closers.push(() => plain.close());
    const absent = await plain.server.inject({ method: "GET", url: `/api/v1/project-memory/${PROJECT}/import/claude-code`, headers: { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" } });
    expect(absent.statusCode).toBe(404);
  });
});

describe("导入：独立复核指出的情况", () => {
  it("名字和说明不丢字：`#` 不当注释、多行写法接上、带引号的去引号、超长的行原样（复核 M1）", async () => {
    const long = `前半句 ${"很长".repeat(1500)} 后半句`;
    const { importer, memory } = setup({
      "feedback-pr.md": "---\nname: 发版 #38 的做法\ndescription: PR #38 已合并，随 v0.10.0 发布 # 这也是说明的一部分\ntype: feedback\n---\n\n正文。\n",
      "feedback-folded.md": "---\nname: folded\ndescription: >\n  第一行\n  第二行\ntype: feedback\n---\n\n正文。\n",
      "feedback-quoted.md": '---\nname: "quoted: 带冒号"\ndescription: \'单引号里的 \'\'引号\'\'\'\ntype: feedback\n---\n\n正文。\n',
      "feedback-long-line.md": `---\nname: long-line\ndescription: ${long}\ntype: feedback\n---\n\n正文。\n`,
    });
    const items = byFile(await importer.preview(PROJECT));
    expect(items["feedback-pr.md"]).toMatchObject({ name: "发版 #38 的做法", description: "PR #38 已合并，随 v0.10.0 发布 # 这也是说明的一部分" });
    expect(items["feedback-folded.md"]?.description).toBe("第一行 第二行");
    expect(items["feedback-quoted.md"]).toMatchObject({ name: "quoted: 带冒号", description: "单引号里的 '引号'" });
    await importer.run(PROJECT, { items: [{ file: "feedback-long-line.md", destination: "memory" }] }, "zh-CN");
    const [saved] = memory.overview(PROJECT).items;
    expect(saved?.description.endsWith("…")).toBe(true);
    // 超长的说明被截短：完整的原文在正文开头。
    expect(saved?.content.startsWith(`> ${long}\n\n`)).toBe(true);
  });

  it("预览列得出来的都导得进去：点开头的文件名也一样（复核 M2）", async () => {
    const { importer } = setup({ ".hidden.md": memoryFile({ name: "hidden", description: "点开头的文件", type: "feedback" }, "正文。") });
    expect((await importer.preview(PROJECT)).items.map((item) => [item.file, item.suggested])).toEqual([[".hidden.md", "memory"]]);
    expect(outcomes(await importer.run(PROJECT, { items: [{ file: ".hidden.md", destination: "memory" }] }, "zh-CN"))).toEqual([[".hidden.md", "created"]]);
  });

  it("来源按 git 仓库的根找：项目目录是仓库里的子目录、是链接的工作树时也找得到；名字太长的按前缀找（复核 M3）", async () => {
    // 子目录：记忆在仓库根名下。
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "suduo-import-repo-")));
    const home = realpathSync(mkdtempSync(join(tmpdir(), "suduo-import-home-")));
    temporaryPaths.push(repo, home);
    mkdirSync(join(repo, ".git"));
    mkdirSync(join(repo, "packages", "web"), { recursive: true });
    expect(await gitRootsOf(join(repo, "packages", "web"))).toEqual([repo]);
    const sourceOf = (root: string) => join(home, ".claude", "projects", root.replace(/[^A-Za-z0-9]/gu, "-"), "memory");
    mkdirSync(sourceOf(repo), { recursive: true });
    writeFileSync(join(sourceOf(repo), "feedback-a.md"), memoryFile({ name: "a", description: "仓库根名下的记忆", type: "feedback" }, "正文。"));
    const database = openBetterSqlite3Database(":memory:");
    closers.push(() => database.close());
    runMigrations(database);
    const memory = new ProjectMemoryService({ memories: new ProjectMemoryRepository(database), sessions: new SessionRepository(database) });
    const subdirectory = new MemoryImportService({ memory, rootOf: () => join(repo, "packages", "web"), env: {}, homeDir: home });
    expect(await subdirectory.preview(PROJECT)).toMatchObject({ state: "ready", directory: sourceOf(repo), items: [{ file: "feedback-a.md" }] });

    // 链接的工作树：`.git` 是文件，指回主工作树。
    const worktree = realpathSync(mkdtempSync(join(tmpdir(), "suduo-import-worktree-")));
    temporaryPaths.push(worktree);
    writeFileSync(join(worktree, ".git"), `gitdir: ${repo}/.git/worktrees/wt-1\n`);
    expect(await gitRootsOf(worktree)).toEqual([worktree, repo]);
    const linked = new MemoryImportService({ memory, rootOf: () => worktree, env: {}, homeDir: home });
    expect((await linked.preview(PROJECT)).directory).toBe(sourceOf(repo));

    // 名字超过 Claude 的长度上限：它截断后加了一段摘要，按前缀找。
    const deep = join(repo, "packages", ...Array.from({ length: 12 }, (_, index) => `a-rather-long-directory-name-${String(index)}`));
    mkdirSync(deep, { recursive: true });
    rmSync(join(repo, ".git"), { recursive: true });
    const slug = deep.replace(/[^A-Za-z0-9]/gu, "-");
    expect(slug.length).toBeGreaterThan(200);
    const truncatedSource = join(home, ".claude", "projects", `${slug.slice(0, 200)}-1a2b3c`, "memory");
    mkdirSync(truncatedSource, { recursive: true });
    writeFileSync(join(truncatedSource, "feedback-b.md"), memoryFile({ name: "b", description: "长路径名下的记忆", type: "feedback" }, "正文。"));
    const long = new MemoryImportService({ memory, rootOf: () => deep, env: {}, homeDir: home });
    expect(await long.preview(PROJECT)).toMatchObject({ state: "ready", directory: truncatedSource, items: [{ file: "feedback-b.md" }] });
  });

  it("再导一次不清掉人加的需求标签；明确填了才改（复核 M4）", async () => {
    const { importer, memory } = setup();
    await importer.run(PROJECT, { items: [{ file: "feedback-commit.md", destination: "memory" }] }, "zh-CN");
    const [created] = memory.overview(PROJECT).items;
    memory.update(PROJECT, created!.id, { name: created!.name, description: created!.description, type: created!.type, content: created!.content, requirementKey: "LK-9" });
    for (const item of [{ file: "feedback-commit.md", destination: "memory" }, { file: "feedback-commit.md", destination: "memory", requirementKey: null }, { file: "feedback-commit.md", destination: "memory", requirementKey: " " }]) {
      await importer.run(PROJECT, { items: [item] }, "zh-CN");
      expect(memory.overview(PROJECT).items[0]?.requirementKey).toBe("LK-9");
    }
    await importer.run(PROJECT, { items: [{ file: "feedback-commit.md", destination: "memory", requirementKey: "lk-3" }] }, "zh-CN");
    expect(memory.overview(PROJECT).items[0]?.requirementKey).toBe("LK-3");
  });

  it("笔记文件或它的存档目录是指到项目外的符号链接：那条需求的没成、给原因，外面什么都没多，别的照常（复核 M5）", async () => {
    const { importer, root, memory } = setup();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "suduo-import-outside-")));
    temporaryPaths.push(outside);
    writeFileSync(join(outside, "secret.md"), "项目外的内容\n");
    // LK-12：存档目录指到外面；REQ-3：笔记文件本身指到外面。
    mkdirSync(join(root, ".suduo", "requirements", "LK-12"), { recursive: true });
    writeFileSync(join(root, ".suduo", "requirements", "LK-12", "notes.md"), "# 原来的笔记\n");
    symlinkSync(outside, join(root, ".suduo", "requirements", "LK-12", "notes.history"));
    mkdirSync(join(root, ".suduo", "requirements", "REQ-3"), { recursive: true });
    symlinkSync(join(outside, "secret.md"), join(root, ".suduo", "requirements", "REQ-3", "notes.md"));
    const response = await importer.run(
      PROJECT,
      {
        items: [
          { file: "project-lk12-api-scan.md", destination: "notes", requirementKey: "LK-12" },
          { file: "project-req3-long.md", destination: "notes", requirementKey: "REQ-3" },
          { file: "feedback-commit.md", destination: "memory" },
        ],
      },
      "zh-CN",
    );
    expect(outcomes(response)).toEqual([
      ["project-lk12-api-scan.md", "failed"],
      ["project-req3-long.md", "failed"],
      ["feedback-commit.md", "created"],
    ]);
    expect(response.results[0]?.reason).toBeTruthy();
    expect(readdirSync(outside)).toEqual(["secret.md"]);
    expect(readFileSync(join(outside, "secret.md"), "utf8")).toBe("项目外的内容\n");
    expect(readFileSync(join(root, ".suduo", "requirements", "LK-12", "notes.md"), "utf8")).toBe("# 原来的笔记\n");
    expect(memory.overview(PROJECT).items).toHaveLength(1);
    // 预览也不把外面的内容读进来判断。
    expect((await importer.preview(PROJECT)).items.find((item) => item.file === "project-req3-long.md")?.alreadyInNotes).toBe(false);
  });

  it("导入标记：文件名相近的不撞车；正文里提到别的文件的标记不算它追加过（复核 L2）", async () => {
    const marker = "<!-- suduo-import: claude-code/c.md -->";
    const { importer, notesPath } = setup({
      "a--b.md": memoryFile({ name: "first", description: "LK-1 的事", type: "project" }, `正文里提到了 ${marker} 这种写法，还有独占一行的：\n\n${marker}\n`),
      "a-b.md": memoryFile({ name: "second", description: "LK-1 的事", type: "project" }, "第二条。"),
      "c.md": memoryFile({ name: "third", description: "LK-1 的事", type: "project" }, "第三条。"),
    });
    const request = (file: string) => ({ items: [{ file, destination: "notes", requirementKey: "LK-1" }] });
    expect(outcomes(await importer.run(PROJECT, request("a--b.md"), "zh-CN"))).toEqual([["a--b.md", "appended"]]);
    expect(outcomes(await importer.run(PROJECT, request("a-b.md"), "zh-CN"))).toEqual([["a-b.md", "appended"]]);
    // 第一条的正文里带着 c.md 的标记的样子：写进笔记时改了一个字，c.md 照常追加。
    expect(outcomes(await importer.run(PROJECT, request("c.md"), "zh-CN"))).toEqual([["c.md", "appended"]]);
    const notes = readFileSync(notesPath("LK-1"), "utf8");
    expect(notes).toContain("<!-- suduo-import: claude-code/a%2D%2Db.md -->");
    expect(notes).toContain("<!-- suduo-import: claude-code/a%2Db.md -->");
    expect(notes).toContain("<!-- (suduo-import): claude-code/c.md -->");
    expect(notes).toContain("第三条。");
    expect(outcomes(await importer.run(PROJECT, { items: ["a--b.md", "a-b.md", "c.md"].map((file) => ({ file, destination: "notes", requirementKey: "LK-1" })) }, "zh-CN")).map(([, outcome]) => outcome)).toEqual(["already", "already", "already"]);
  });

  it("预览标出同一批里重名的、和 SuDuo 里已有的内容一不一样（复核 L3、L4）", async () => {
    const { importer, memory } = setup({
      "feedback-a.md": memoryFile({ name: "Deploy Rule", description: "第一份", type: "feedback" }, "一。"),
      "feedback-b.md": memoryFile({ name: "deploy rule", description: "第二份", type: "feedback" }, "二。"),
      "feedback-same.md": memoryFile({ name: "same-as-suduo", description: "一样的", type: "feedback" }, "内容一样。"),
    });
    memory.create(PROJECT, { name: "same-as-suduo", description: "一样的", type: "feedback", content: "内容一样。" });
    const items = byFile(await importer.preview(PROJECT));
    expect(items["feedback-a.md"]).toMatchObject({ duplicateOf: null, existing: false });
    expect(items["feedback-b.md"]).toMatchObject({ duplicateOf: "feedback-a.md" });
    expect(items["feedback-same.md"]).toMatchObject({ existing: true, existingDiffers: false });
    memory.update(PROJECT, memory.overview(PROJECT).items[0]!.id, { name: "same-as-suduo", description: "一样的", type: "feedback", content: "我在 SuDuo 里改过。" });
    expect(byFile(await importer.preview(PROJECT))["feedback-same.md"]).toMatchObject({ existing: true, existingDiffers: true });
  });

  it("原因说得准：正文是空的、文件太大读不了、不是 UTF-8；磁盘这类失败只给错误码（复核 L6、L8）", async () => {
    const { importer, directory, root } = setup({
      "feedback-empty.md": memoryFile({ name: "empty", description: "只有头部", type: "feedback" }, ""),
      "feedback-huge.md": memoryFile({ name: "huge", description: "特别大", type: "feedback" }, "x".repeat(MEMORY_IMPORT_LIMITS.fileBytes)),
      "project-lk2.md": memoryFile({ name: "lk2", description: "LK-2 的进展", type: "project" }, "进展。"),
    });
    writeFileSync(join(directory, "feedback-gbk.md"), Buffer.concat([Buffer.from("---\nname: gbk\ndescription: "), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from("\ntype: feedback\n---\n\n"), Buffer.from([0xd5, 0xfd, 0xce, 0xc4])]));
    const items = byFile(await importer.preview(PROJECT));
    expect(items["feedback-empty.md"]).toMatchObject({ suggested: "skip", reason: "empty", fitsMemory: false });
    expect(items["feedback-huge.md"]).toMatchObject({ suggested: "skip", reason: "unreadable", fitsMemory: false, chars: 0 });
    expect(items["feedback-gbk.md"]).toMatchObject({ suggested: "skip", reason: "not_utf8" });
    // `.suduo/requirements` 是一个文件：建不了需求文件夹。这一条没成，原因里只有错误码，没有绝对路径。
    mkdirSync(join(root, ".suduo"), { recursive: true });
    writeFileSync(join(root, ".suduo", "requirements"), "不是目录");
    const response = await importer.run(
      PROJECT,
      { items: [{ file: "feedback-huge.md", destination: "memory" }, { file: "project-lk2.md", destination: "notes", requirementKey: "LK-2" }] },
      "zh-CN",
    );
    expect(response.results[0]).toMatchObject({ outcome: "failed", reason: "这个文件太大（超过 1 MB）或读不了，没有导入。" });
    expect(response.results[1]?.outcome).toBe("failed");
    expect(response.results[1]?.reason).toMatch(/^没有写成（[A-Z_]+）。$/u);
    expect(response.results[1]?.reason).not.toContain(root);
    expect(statSync(join(root, ".suduo", "requirements")).isFile()).toBe(true);
  });

  it("认需求编号的前缀只收知识库里需求文档自己的编号，不收别的文档文件名里的（复核 L7）", async () => {
    const { importer } = setup(
      {
        "feedback-utf8.md": memoryFile({ name: "encoding", description: "文件一律按 UTF-8 读写", type: "project" }, "别用 GBK。"),
        "project-tk7.md": memoryFile({ name: "tk7", description: "TK-7 的进度", type: "project" }, "做到一半。"),
      },
      {
        docs: {
          "docs/03_开发计划/UTF-8-编码统一-技术设计.md": "---\ndoc_type: technical_design\n---\n\n# 编码统一\n",
          "docs/02_需求设计/TK-7-工单.md": "---\nid: TK-7\ndoc_type: requirement\n---\n\n# 工单\n",
        },
      },
    );
    const items = byFile(await importer.preview(PROJECT));
    expect(items["feedback-utf8.md"]).toMatchObject({ requirementKey: null, suggested: "memory" });
    expect(items["project-tk7.md"]).toMatchObject({ requirementKey: "TK-7", suggested: "notes" });
  });
});
