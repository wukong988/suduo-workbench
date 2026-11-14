import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { parseDocMeta } from "../src/application/knowledge/doc-meta.js";
import { applyScaffold, planScaffold, scaffoldEntries } from "../src/application/knowledge/knowledge-scaffold.js";
import { ProjectKnowledgeService } from "../src/application/knowledge/project-knowledge-service.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ProjectKnowledgeSettingsRepository } from "../src/infrastructure/db/repositories/project-knowledge-settings-repository.js";

/** 文档结构脚手架（需求「项目记忆、知识库与工作方式」4.3.3）：只新建、不覆盖；核心目录固定，其余勾选；编号按选中的顺序排。 */

const temporaryPaths: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function temporary(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "suduo-kb-scaffold-")));
  temporaryPaths.push(path);
  return path;
}

describe("要建哪些目录与文件", () => {
  it("只要核心：项目总览、需求设计、开发计划、决策记录、归档；编号按选中的顺序排，归档固定 99", () => {
    const entries = scaffoldEntries("zh-CN", "docs", []);
    expect(entries.map((entry) => `${entry.path}${entry.content === null ? "/" : ""}`)).toEqual([
      "docs/00_项目总览.md",
      "docs/01_需求设计/",
      "docs/01_需求设计/_模板_需求.md",
      "docs/02_开发计划/",
      "docs/02_开发计划/_模板_技术设计.md",
      "docs/03_决策记录/",
      "docs/03_决策记录/_模板_ADR.md",
      "docs/99_归档/",
      "docs/99_归档/README.md",
    ]);
  });

  it("勾上别的目录：按固定的先后插进去，编号跟着排；总览里的目录树与导航行按实际要建的填", () => {
    const entries = scaffoldEntries("zh-CN", "docs", ["lessons", "architecture", "api", "modules"]);
    const directories = entries.filter((entry) => entry.content === null).map((entry) => entry.path);
    expect(directories).toEqual([
      "docs/01_架构设计",
      "docs/02_需求设计",
      "docs/03_开发计划",
      "docs/04_模块规格",
      "docs/05_接口文档",
      "docs/06_经验沉淀",
      "docs/07_决策记录",
      "docs/99_归档",
    ]);
    const overview = entries[0]!.content!;
    expect(overview).not.toContain("{{");
    expect(overview).toContain("├── 05_接口文档/");
    expect(overview).toContain("└── 99_归档/");
    expect(overview).toContain("| 系统全貌 | [01_架构设计/](01_架构设计/) |");
    expect(entries.find((entry) => entry.path === "docs/05_接口文档/_模板_接口文档.md")?.content).toContain("doc_type: interface_doc");

    // 没勾架构设计：总览里不留指向它的那一行，目录树里也没有。
    const core = scaffoldEntries("zh-CN", "docs", [])[0]!.content!;
    expect(core).not.toContain("{{");
    expect(core).not.toContain("架构设计/");
    expect(core).toContain("需求走到哪一步以看板为准");
  });

  it("知识库里已经有同一类的目录（不看编号、中英都认）就沿用，不另建一个；新建的编号接在已有的后面；已有入口文档不另建", () => {
    // 一个已有文档的项目：编号和内置的不一样，还有一个英文名的决策目录、一个认不出的目录。
    const existing = { directories: ["01_架构设计", "02_需求设计", "05_接口文档", "decisions", "08_数据报表", "99_归档"], files: ["00_项目总览.md", "00_文档地图.md"] };
    const entries = scaffoldEntries("zh-CN", "docs", ["architecture", "lessons"], existing);
    expect(entries.map((entry) => `${entry.path}${entry.content === null ? "/" : ""}`)).toEqual([
      "docs/00_项目总览.md",
      "docs/01_架构设计/",
      "docs/01_架构设计/_模板_架构设计.md",
      "docs/02_需求设计/",
      "docs/02_需求设计/_模板_需求.md",
      // 开发计划、经验沉淀原来没有：新建，编号接在已有的最大编号（08）后面。
      "docs/09_开发计划/",
      "docs/09_开发计划/_模板_技术设计.md",
      "docs/10_经验沉淀/",
      "docs/10_经验沉淀/_模板_经验沉淀.md",
      // 决策记录沿用已有的英文目录。
      "docs/decisions/",
      "docs/decisions/_模板_ADR.md",
      "docs/99_归档/",
      "docs/99_归档/README.md",
    ]);

    // 换一组勾选再生成：上一次建出来的目录都认得，不会再冒出一个「决策记录」。
    const first = scaffoldEntries("zh-CN", "docs", ["api"]);
    const made = { directories: first.filter((entry) => entry.content === null).map((entry) => entry.path.slice("docs/".length)), files: ["00_项目总览.md"] };
    const second = scaffoldEntries("zh-CN", "docs", ["api", "lessons"], made);
    const directories = second.filter((entry) => entry.content === null).map((entry) => entry.path);
    expect(directories).toEqual(["docs/01_需求设计", "docs/02_开发计划", "docs/03_接口文档", "docs/05_经验沉淀", "docs/04_决策记录", "docs/99_归档"]);

    // 已有的这几类目录都不带编号：新建的也不带（跟着项目自己的习惯），归档也一样。
    const plain = scaffoldEntries("en", "docs", [], { directories: ["requirements", "adr", "images"], files: [] });
    expect(plain.filter((entry) => entry.content === null).map((entry) => entry.path)).toEqual(["docs/requirements", "docs/plans", "docs/adr", "docs/archive"]);

    // 根下只有 README：它就是入口文档，不另建项目总览。
    expect(scaffoldEntries("en", "docs", [], { directories: [], files: ["README.md"] })[0]!.path).toBe("docs/README.md");
  });

  it("认目录与编号的边角（第五轮复核 低 8）：名字里带「决策」的按决策记录认；留给归档的号跳过去；三位编号跟着已有的", () => {
    const dirsOf = (existing: string[], optional: Parameters<typeof scaffoldEntries>[2] = []) =>
      scaffoldEntries("en", "docs", optional, { directories: existing, files: [] })
        .filter((entry) => entry.content === null)
        .map((entry) => entry.path.slice("docs/".length));
    // `architecture-decisions`、`design-decisions` 同时带两类词：是决策记录，不把架构 / 技术设计的模板放进去，也不另建一个决策目录。
    expect(dirsOf(["architecture-decisions"], ["architecture"])).toEqual(["architecture", "requirements", "plans", "architecture-decisions", "archive"]);
    expect(dirsOf(["design-decisions"])).toEqual(["requirements", "plans", "design-decisions", "archive"]);
    expect(dirsOf(["05_adr"])).toEqual(["06_requirements", "07_plans", "05_adr", "99_archive"]);
    // 已有的编号到了 98：99 留给归档，新建的跳过去，不和归档撞号。
    expect(dirsOf(["97_requirements", "98_misc"])).toEqual(["97_requirements", "100_plans", "101_decisions", "99_archive"]);
    // 已有的是三位编号：新建的也用三位，归档用 999。
    expect(dirsOf(["001_requirements", "002_plans"])).toEqual(["001_requirements", "002_plans", "003_decisions", "999_archive"]);
  });

  it("英文一套；知识库位置是项目目录本身（.）时不带前缀", () => {
    const entries = scaffoldEntries("en", ".", ["architecture"]);
    expect(entries.map((entry) => entry.path)).toEqual([
      "00_overview.md",
      "01_architecture",
      "01_architecture/_template_architecture.md",
      "02_requirements",
      "02_requirements/_template_requirement.md",
      "03_plans",
      "03_plans/_template_technical-design.md",
      "04_decisions",
      "04_decisions/_template_ADR.md",
      "99_archive",
      "99_archive/README.md",
    ]);
    expect(entries[0]!.content).toContain("| The whole system | [01_architecture/](01_architecture/) |");
    expect(entries[0]!.content).not.toMatch(/[一-鿿]/u);
  });

  it("生成出来的目录，清点时认得出类型：模板算模板、归档算归档、各目录的类型对得上", () => {
    for (const locale of ["zh-CN", "en"] as const) {
      const entries = scaffoldEntries(locale, "docs", ["architecture", "modules", "api", "lessons"]);
      const kinds = new Map(
        entries
          .filter((entry) => entry.content !== null)
          .map((entry) => {
            const relative = entry.path.slice("docs/".length);
            const meta = parseDocMeta(relative, entry.content!);
            return [relative.split("/")[0]!.replace(/^\d+_/u, ""), `${meta.docType}/${meta.lifecycle}`] as const;
          }),
      );
      const names = locale === "zh-CN" ? ["架构设计", "需求设计", "开发计划", "模块规格", "接口文档", "经验沉淀", "决策记录", "归档"] : ["architecture", "requirements", "plans", "module-specs", "api", "lessons", "decisions", "archive"];
      expect(names.map((name) => kinds.get(name))).toEqual([
        "architecture/template",
        "requirement/template",
        "technical_design/template",
        "module_spec/template",
        "interface_doc/template",
        "lesson/template",
        "adr/template",
        expect.stringMatching(/\/archived$/u),
      ]);
    }
  });
});

describe("先看、再生成", () => {
  it("先看：已经有的标出来，什么都不写", async () => {
    const root = temporary();
    mkdirSync(join(root, "docs", "01_需求设计"), { recursive: true });
    writeFileSync(join(root, "docs", "00_项目总览.md"), "# 我们自己写的总览\n");
    const entries = scaffoldEntries("zh-CN", "docs", []);
    const plan = await planScaffold(root, entries);
    expect(plan.filter((item) => item.exists).map((item) => item.path)).toEqual(["docs/00_项目总览.md", "docs/01_需求设计"]);
    expect(plan.find((item) => item.path === "docs/99_归档")).toEqual({ path: "docs/99_归档", kind: "directory", exists: false });
    expect(existsSync(join(root, "docs", "99_归档"))).toBe(false);
  });

  it("生成：只新建、不覆盖；再生成一次全是跳过", async () => {
    const root = temporary();
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs", "00_项目总览.md"), "# 我们自己写的总览\n");
    const entries = scaffoldEntries("zh-CN", "docs", ["lessons"]);
    const first = await applyScaffold(root, entries);
    expect(first.failed).toEqual([]);
    expect(first.skipped).toEqual(["docs/00_项目总览.md"]);
    expect(first.created).toHaveLength(entries.length - 1);
    expect(readFileSync(join(root, "docs", "00_项目总览.md"), "utf8")).toBe("# 我们自己写的总览\n");
    expect(readFileSync(join(root, "docs", "03_经验沉淀", "_模板_经验沉淀.md"), "utf8")).toContain("doc_type: lesson");

    const second = await applyScaffold(root, entries);
    expect(second).toEqual({ created: [], skipped: entries.map((entry) => entry.path), failed: [] });
  });

  it("要建目录的位置被一个文件占着：目录和里面的模板都记成没建成（不是目录），不记成「已有」；别的照建（第四轮复核）", async () => {
    const root = temporary();
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs", "01_需求设计"), "我是一个文件\n");
    const result = await applyScaffold(root, scaffoldEntries("zh-CN", "docs", []));
    expect(result.failed).toEqual([
      { path: "docs/01_需求设计", reason: "not_directory" },
      { path: "docs/01_需求设计/_模板_需求.md", reason: "not_directory" },
    ]);
    expect(result.skipped).toEqual([]);
    expect(readFileSync(join(root, "docs", "01_需求设计"), "utf8")).toBe("我是一个文件\n");
    expect(existsSync(join(root, "docs", "02_开发计划", "_模板_技术设计.md"))).toBe(true);

    // 先看的时候就标出来（先看和生成的结果要对得上，第五轮复核 低 8）：被文件占着的目录和它里面的模板都标「不是目录」，别的不标。
    const occupied = temporary();
    mkdirSync(join(occupied, "docs"));
    writeFileSync(join(occupied, "docs", "01_需求设计"), "我是一个文件\n");
    const outside = temporary();
    symlinkSync(outside, join(occupied, "docs", "02_开发计划"));
    const planned = await planScaffold(occupied, scaffoldEntries("zh-CN", "docs", []));
    expect(planned.filter((item) => item.blocked !== undefined).map((item) => [item.path, item.blocked])).toEqual([
      ["docs/01_需求设计", "not_directory"],
      ["docs/01_需求设计/_模板_需求.md", "not_directory"],
      ["docs/02_开发计划", "outside_project"],
      ["docs/02_开发计划/_模板_技术设计.md", "outside_project"],
    ]);
    // 生成时这四项都没建成、原因一样，项目目录之外一个字节都没写。
    const applied = await applyScaffold(occupied, scaffoldEntries("zh-CN", "docs", []));
    expect(applied.failed.map((item) => [item.path, item.reason])).toEqual(planned.filter((item) => item.blocked !== undefined).map((item) => [item.path, item.blocked]));
    expect(readdirSync(outside)).toEqual([]);

    // 项目目录不见了：是写不进去，不说成「指到了项目目录之外」。
    const gone = await applyScaffold(join(root, "nope"), scaffoldEntries("zh-CN", "docs", []));
    expect(gone.created).toEqual([]);
    expect([...new Set(gone.failed.map((item) => item.reason))]).toEqual(["write_failed"]);
  });

  it("模板的头部都是合法的 YAML（标题带引号）；没有留下占位；知识库位置按实际的写；需求模板带 id、技术设计模板带 requirement_id", () => {
    for (const locale of ["zh-CN", "en"] as const) {
      for (const docsPath of ["docs", "."]) {
        for (const entry of scaffoldEntries(locale, docsPath, ["architecture", "modules", "api", "lessons"])) {
          if (entry.content === null) continue;
          expect(entry.content, entry.path).not.toContain("{{");
          if (!entry.content.startsWith("---\n")) continue;
          const head = parseYaml(entry.content.slice(4, entry.content.indexOf("\n---\n", 4))) as Record<string, unknown>;
          expect(typeof head["title"], entry.path).toBe("string");
          expect(typeof head["doc_type"], entry.path).toBe("string");
        }
      }
    }
    const zh = scaffoldEntries("zh-CN", "knowledge/base", []);
    expect(zh[0]!.content).toContain("`knowledge/base/` 里的人读文档");
    expect(zh[0]!.content).toContain("`<需求编号>-<主题>-<文档类型>.md`");
    expect(zh.find((entry) => entry.path.endsWith("_模板_需求.md"))!.content).toContain("\nid: <需求编号>");
    expect(zh.find((entry) => entry.path.endsWith("_模板_技术设计.md"))!.content).toContain("\nrequirement_id: <需求编号>");
    const en = scaffoldEntries("en", ".", []);
    expect(en[0]!.content).toContain("the human-readable docs in `./`");
    expect(en.find((entry) => entry.path.endsWith("_template_requirement.md"))!.content).toContain("\nid: <requirement number>");
    // 没填的占位不算数：模板不会被认成某条需求的文档。
    expect(parseDocMeta("docs/01_需求设计/_模板_需求.md", zh.find((entry) => entry.path.endsWith("_模板_需求.md"))!.content!).requirementKey).toBeNull();
  });

  it("知识库目录还不存在：一起建出来", async () => {
    const root = temporary();
    const result = await applyScaffold(root, scaffoldEntries("en", "knowledge/docs", []));
    expect(result.failed).toEqual([]);
    expect(existsSync(join(root, "knowledge", "docs", "02_plans", "_template_technical-design.md"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("项目里的目录是指到项目外的符号链接：不往外写，记成没建成，别的照常", async () => {
    const root = temporary();
    const outside = temporary();
    mkdirSync(join(root, "docs"), { recursive: true });
    symlinkSync(outside, join(root, "docs", "01_需求设计"));
    const result = await applyScaffold(root, scaffoldEntries("zh-CN", "docs", []));
    // 这个目录解析后在项目外：目录本身和它里面的模板都不写，记成没建成。
    expect(result.failed).toEqual([
      { path: "docs/01_需求设计", reason: "outside_project" },
      { path: "docs/01_需求设计/_模板_需求.md", reason: "outside_project" },
    ]);
    expect(existsSync(join(outside, "_模板_需求.md"))).toBe(false);
    expect(existsSync(join(root, "docs", "02_开发计划", "_模板_技术设计.md"))).toBe(true);
  });
});

describe("项目知识库服务里的脚手架", () => {
  function service(projectRoot: string | null) {
    const database = openBetterSqlite3Database(":memory:");
    closers.push(() => database.close());
    runMigrations(database);
    return new ProjectKnowledgeService({ settings: new ProjectKnowledgeSettingsRepository(database), rootOf: () => projectRoot });
  }

  it("先看、再生成：按知识库位置建；生成之后清点得到这些文档（模板算模板，总览算常青）", async () => {
    const root = temporary();
    const knowledge = service(root);
    knowledge.saveSettings("p1", { docsPath: "knowledge" });
    const plan = await knowledge.scaffoldPlan("p1", { locale: "zh-CN", optional: ["architecture", "architecture"] });
    expect(plan).toMatchObject({ state: "ready", docsPath: "knowledge" });
    expect(plan.items.every((item) => !item.exists && item.path.startsWith("knowledge/"))).toBe(true);
    expect(plan.items.map((item) => item.path)).toContain("knowledge/01_架构设计/_模板_架构设计.md");
    expect(existsSync(join(root, "knowledge"))).toBe(false);

    const result = await knowledge.scaffoldApply("p1", { locale: "zh-CN", optional: ["architecture"] });
    expect(result).toMatchObject({ state: "ready", skipped: [], failed: [] });
    expect(result.created).toHaveLength(plan.items.length);
    const overview = await knowledge.overview("p1");
    expect(overview.location.state).toBe("ready");
    expect(overview.docs.find((doc) => doc.path === "knowledge/00_项目总览.md")).toMatchObject({ docType: "project_overview", lifecycle: "evergreen" });
    expect(overview.docs.filter((doc) => doc.lifecycle === "template")).toHaveLength(4);
    // 换一组勾选再生成：已有的目录沿用，只多出新勾的那一个，不会冒出重复的目录。
    const more = await knowledge.scaffoldApply("p1", { locale: "zh-CN", optional: ["architecture", "lessons"] });
    expect(more.created).toEqual(["knowledge/05_经验沉淀", "knowledge/05_经验沉淀/_模板_经验沉淀.md"]);
    expect(more.failed).toEqual([]);
    // 再看一次：都已经有了。
    expect((await knowledge.scaffoldPlan("p1", { locale: "zh-CN", optional: ["architecture", "lessons"] })).items.every((item) => item.exists)).toBe(true);
  });

  it("项目没关联本机目录：没处可建，不是错误；请求的样子不对是输入校验", async () => {
    const none = service(null);
    expect(await none.scaffoldPlan("p1", { locale: "en", optional: [] })).toEqual({ state: "unmapped", docsPath: "docs", items: [] });
    expect(await none.scaffoldApply("p1", { locale: "en", optional: [] })).toEqual({ state: "unmapped", created: [], skipped: [], failed: [] });
    const knowledge = service(temporary());
    for (const bad of [null, [], {}, { locale: "fr", optional: [] }, { locale: "en" }, { locale: "en", optional: ["requirements"] }, { locale: "en", optional: "api" }]) {
      await expect(knowledge.scaffoldPlan("p1", bad)).rejects.toMatchObject({ statusCode: 400 });
      await expect(knowledge.scaffoldApply("p1", bad)).rejects.toMatchObject({ statusCode: 400 });
    }
  });
});
