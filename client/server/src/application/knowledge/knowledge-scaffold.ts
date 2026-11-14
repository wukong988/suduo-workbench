/* eslint-disable no-restricted-syntax -- 这个文件里的中文是写进用户仓库的目录名与文档模板（按点按时的界面语言选中英一套），不是界面文字 */
import { lstat, mkdir, open, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { KnowledgeScaffoldFailure, KnowledgeScaffoldItem, KnowledgeScaffoldOptional, KnowledgeScaffoldResult } from "@suduo/client-contracts";
import type { Locale } from "@suduo/cloud-contracts";
import { assertWritableInsideProject } from "../../infrastructure/workspace/suduo-dir.js";
import { ApiError } from "../api-error.js";
import { inferDocType, isArchiveDirectory } from "./doc-meta.js";
import { docScaffold } from "./doc-templates.js";

/**
 * 文档结构脚手架（需求「项目记忆、知识库与工作方式」4.3.3）：人点了才生成；先算出要建的目录与文件给人看，确认后再写。
 * 只新建、不覆盖——已有的文件一律不动（独占方式打开，文件在就跳过）。写之前确认真实路径还在项目目录里。
 *
 * 核心目录固定（需求设计、开发计划、决策记录、归档，加知识库根下的项目总览）；架构设计、模块规格、接口文档、经验沉淀
 * 由人勾选——各项目的目录并不一样。
 *
 * 知识库里已经有同一类的目录（不看编号前缀，中英都认：`02_需求设计`、`requirements`）就沿用它，不另建一个；已经有入口文档
 *（知识库根下的项目总览或 README）也不另建。要新建的目录，编号接在已有的后面（全新的知识库从 01 起，归档固定 99）；
 * 已有的这几类目录都不带编号时，新建的也不带——跟着项目自己的习惯。这样换一组勾选再生成、或在已有文档的项目里生成，
 * 都不会冒出重复的目录。
 */

type Section = "architecture" | "requirements" | "plans" | "modules" | "api" | "lessons" | "decisions";

const ORDER: readonly Section[] = ["architecture", "requirements", "plans", "modules", "api", "lessons", "decisions"];
const CORE: ReadonlySet<Section> = new Set<Section>(["requirements", "plans", "decisions"]);

interface Naming {
  overviewNote: string;
  dirs: Record<Section | "archive", { dir: string; note: string }>;
  /** 总览的导航表里指向架构目录的一行。 */
  architectureRow(dir: string): string;
  api: { file: string; content: string };
  archive: { file: string; content: string };
}

const NAMING: Record<Locale, Naming> = {
  "zh-CN": {
    overviewNote: "本篇，项目门面",
    dirs: {
      architecture: { dir: "架构设计", note: "系统总架构与子系统架构" },
      requirements: { dir: "需求设计", note: "需求文档" },
      plans: { dir: "开发计划", note: "技术设计与任务拆分" },
      modules: { dir: "模块规格", note: "模块级细节规格（常青参考）" },
      api: { dir: "接口文档", note: "对外与模块之间的接口（常青参考）" },
      lessons: { dir: "经验沉淀", note: "踩坑与经验（常青参考）" },
      decisions: { dir: "决策记录", note: "ADR" },
      archive: { dir: "归档", note: "不再适用的文档" },
    },
    architectureRow: (dir) => `| 系统全貌 | [${dir}/](${dir}/) |\n`,
    api: {
      file: "_模板_接口文档.md",
      content: `---
title: "[模块 / 服务名] 接口"
doc_type: interface_doc
updated: YYYY-MM-DD
---

# [模块 / 服务名] 接口

> 常青文档：接口变了就改这里 ｜ 最后更新：YYYY-MM-DD

## 概览

[这组接口给谁用、解决什么问题。两三句话。]

## 接口清单

| 接口 | 用途 | 备注 |
|---|---|---|
| [方法 + 路径，或函数名] | [一句话] | [鉴权、幂等、限流等] |

## 约定

- **鉴权**：[怎么认调用方]
- **出错怎么表达**：[状态码、错误码、消息]
- **兼容**：[改接口时新旧怎么共存、什么时候能删旧的]

## 变更记录

| 日期 | 变了什么 | 相关需求 |
|---|---|---|
| YYYY-MM-DD | [一句话] | [需求编号] |
`,
    },
    archive: {
      file: "README.md",
      content: `# 归档

这里放不再适用的文档：被取代的方案、作废的需求、过期的资料。

挪进来而不是删掉，是为了以后还能查到当时为什么那么做。归档里的文档不再当作现行的知识。
`,
    },
  },
  en: {
    overviewNote: "this page, the project's front door",
    dirs: {
      architecture: { dir: "architecture", note: "system and subsystem architecture" },
      requirements: { dir: "requirements", note: "requirement documents" },
      plans: { dir: "plans", note: "technical designs and task breakdowns" },
      modules: { dir: "module-specs", note: "module-level specs (evergreen reference)" },
      api: { dir: "api", note: "external and inter-module interfaces (evergreen reference)" },
      lessons: { dir: "lessons", note: "pitfalls and lessons learned (evergreen reference)" },
      decisions: { dir: "decisions", note: "ADRs" },
      archive: { dir: "archive", note: "documents that no longer apply" },
    },
    architectureRow: (dir) => `| The whole system | [${dir}/](${dir}/) |\n`,
    api: {
      file: "_template_api.md",
      content: `---
title: "[Module / service] API"
doc_type: interface_doc
updated: YYYY-MM-DD
---

# [Module / service] API

> Evergreen: update this page when the interface changes | Last updated: YYYY-MM-DD

## Overview

[Who uses these interfaces and what they are for. Two or three sentences.]

## Interfaces

| Interface | Purpose | Notes |
|---|---|---|
| [Method + path, or function name] | [One sentence] | [Auth, idempotency, rate limits, etc.] |

## Conventions

- **Authentication**: [how callers are identified]
- **Errors**: [status codes, error codes, messages]
- **Compatibility**: [how old and new coexist when an interface changes, and when the old one can go]

## Change log

| Date | What changed | Related requirement |
|---|---|---|
| YYYY-MM-DD | [One sentence] | [Requirement number] |
`,
    },
    archive: {
      file: "README.md",
      content: `# Archive

Documents that no longer apply go here: superseded designs, dropped requirements, outdated material.

They are moved here instead of deleted so that the reasons behind past choices can still be found. Archived documents are no longer treated as current knowledge.
`,
    },
  },
};

/** 要建的一项：相对项目目录的路径（`/` 分隔）；`content` 为 null 是目录。 */
export interface ScaffoldEntry {
  path: string;
  content: string | null;
}

/** 知识库根下现在有什么（只看这一层）：认已有的目录与入口文档用。 */
export interface ScaffoldExisting {
  directories: readonly string[];
  files: readonly string[];
}

/** 已有的目录属于哪一类：按清点时认目录的同一套规则（中英都认）；认不出为 null。 */
/** 名字里带「决策」的目录：`architecture-decisions`、`design-decisions` 这类同时带两类词的按决策记录认，不把架构、技术设计的模板放进去。 */
const DECISIONS_DIRECTORY = /决策|決策|(^|[^a-z])(decisions?|adrs?)([^a-z]|$)/iu;

function sectionOf(directory: string): Section | "archive" | null {
  if (isArchiveDirectory(directory)) return "archive";
  if (DECISIONS_DIRECTORY.test(directory)) return "decisions";
  switch (inferDocType([directory], "x.md")) {
    case "architecture":
      return "architecture";
    case "requirement":
      return "requirements";
    case "technical_design":
    case "plan":
    case "dev_task":
      return "plans";
    case "module_spec":
      return "modules";
    case "interface_doc":
      return "api";
    case "lesson":
      return "lessons";
    case "adr":
      return "decisions";
    default:
      return null;
  }
}

/**
 * 按语言与勾选的目录算出要建的全部目录与文件（不碰磁盘）。`docsPath` 是知识库位置（相对项目目录，`.` 表示就是项目目录）；
 * `existing` 是知识库根下现在有的目录与文件——同一类的目录沿用，入口文档不另建。
 */
export function scaffoldEntries(
  locale: Locale,
  docsPath: string,
  optional: readonly KnowledgeScaffoldOptional[],
  existing: ScaffoldExisting = { directories: [], files: [] },
): ScaffoldEntry[] {
  const naming = NAMING[locale];
  const templates = docScaffold(locale).files;
  const prefix = docsPath === "." ? "" : `${docsPath}/`;
  const chosen = ORDER.filter((section) => CORE.has(section) || (optional as readonly string[]).includes(section));
  // 已有的目录各属于哪一类（同一类有几个时用排在前面的那个）。
  const known = new Map<Section | "archive", string>();
  for (const directory of [...existing.directories].sort()) {
    const section = sectionOf(directory);
    if (section !== null && !known.has(section)) known.set(section, directory);
  }
  // 新建的目录，编号接在已有的后面（最后一个号留给归档）；已有的这几类目录都不带编号时，新建的也不带。
  // 编号的位数跟着已有的（`01_` 还是 `001_`）。
  const numberOf = (directory: string): { value: number; width: number } | null => {
    const matched = /^(\d{1,3})[-_.\s]/u.exec(directory);
    return matched === null ? null : { value: Number(matched[1]), width: matched[1]!.length };
  };
  const knownNumbers = [...known.values()].flatMap((directory) => numberOf(directory) ?? []);
  const numbered = known.size === 0 || knownNumbers.length > 0;
  const digits = knownNumbers.length === 0 ? 2 : Math.max(...knownNumbers.map((item) => item.width));
  const last = Number("9".repeat(digits));
  let next = existing.directories.reduce((max, directory) => {
    const number = numberOf(directory)?.value ?? 0;
    return number < last && number > max ? number : max;
  }, 0);
  const named = (section: Section): string => {
    if (!numbered) return naming.dirs[section].dir;
    next += 1;
    // 留给归档的那个号跳过去。
    if (next === last) next += 1;
    return `${String(next).padStart(digits, "0")}_${naming.dirs[section].dir}`;
  };
  const dirs = chosen.map((section) => ({ section, dir: known.get(section) ?? named(section), note: naming.dirs[section].note }));
  const archiveDir = known.get("archive") ?? (numbered ? `${String(last)}_${naming.dirs.archive.dir}` : naming.dirs.archive.dir);
  const template = templates.find((candidate) => candidate.section === "overview")!;
  // 已经有入口文档（知识库根下的项目总览或 README）：不另建一篇。
  const entry = [...existing.files].sort().find((file) => inferDocType([], file) === "project_overview");
  const overview = { file: entry ?? template.file, content: template.content };

  // 总览里的目录树与导航行按这次实际要建的目录填。
  const rows = [
    { name: overview.file, note: naming.overviewNote },
    ...dirs.map((item) => ({ name: `${item.dir}/`, note: item.note })),
    { name: `${archiveDir}/`, note: naming.dirs.archive.note },
  ];
  const width = Math.max(...rows.map((row) => row.name.length)) + 4;
  const docsRoot = `${docsPath === "." ? "." : docsPath}/`;
  const tree = [docsRoot, ...rows.map((row, index) => `${index === rows.length - 1 ? "└──" : "├──"} ${row.name.padEnd(width)}${row.note}`)].join("\n");
  const architecture = dirs.find((item) => item.section === "architecture");
  // 用函数给替换内容：目录名里有 `$&` 这类写法时不会被当成替换记号。
  const overviewContent = overview.content
    .replace("{{TREE}}", () => tree)
    .replace("{{DOCS}}", () => docsRoot)
    .replace("{{ARCHITECTURE_ROW}}", () => (architecture === undefined ? "" : naming.architectureRow(architecture.dir)));

  const entries: ScaffoldEntry[] = [{ path: `${prefix}${overview.file}`, content: overviewContent }];
  for (const item of dirs) {
    entries.push({ path: `${prefix}${item.dir}`, content: null });
    const template = item.section === "api" ? naming.api : templates.find((candidate) => candidate.section === item.section);
    if (template !== undefined) entries.push({ path: `${prefix}${item.dir}/${template.file}`, content: template.content });
  }
  entries.push({ path: `${prefix}${archiveDir}`, content: null }, { path: `${prefix}${archiveDir}/${naming.archive.file}`, content: naming.archive.content });
  return entries;
}

const absolute = (projectRoot: string, path: string): string => join(projectRoot, ...path.split("/"));

/**
 * 这一项照现在的样子建不了的原因——和生成时判的是同一回事，先看的时候就标出来（先看和生成的结果要对得上）。
 * 建得了、或已经有了为 null。
 */
async function blockedReason(projectRoot: string, target: string, directory: boolean): Promise<"outside_project" | "not_directory" | null> {
  try {
    await assertWritableInsideProject(projectRoot, target);
  } catch (error) {
    return error instanceof ApiError ? "outside_project" : null;
  }
  // 目录：这个位置已经有东西、却不是目录。文件：它的上一级位置被文件（或悬空的符号链接）占着。
  const place = directory ? target : dirname(target);
  const there = await lstat(place).then(
    () => true,
    () => false,
  );
  if (!there) return null;
  return (await stat(place).catch(() => null))?.isDirectory() === true ? null : "not_directory";
}

/** 哪些已经有了（有的不会动）、哪些照现在的样子建不了。符号链接本身也算「有」。 */
export async function planScaffold(projectRoot: string, entries: readonly ScaffoldEntry[]): Promise<KnowledgeScaffoldItem[]> {
  return Promise.all(
    entries.map(async (entry) => {
      const target = absolute(projectRoot, entry.path);
      const blocked = await blockedReason(projectRoot, target, entry.content === null);
      return {
        path: entry.path,
        kind: entry.content === null ? ("directory" as const) : ("file" as const),
        exists: await lstat(target).then(
          () => true,
          () => false,
        ),
        ...(blocked === null ? {} : { blocked }),
      };
    }),
  );
}

/** 生成：只新建、不覆盖。一项没建成不影响其余（记在 `failed` 里）。 */
export async function applyScaffold(projectRoot: string, entries: readonly ScaffoldEntry[]): Promise<Omit<KnowledgeScaffoldResult, "state">> {
  const created: string[] = [];
  const skipped: string[] = [];
  const failed: Array<{ path: string; reason: KnowledgeScaffoldFailure }> = [];
  for (const entry of entries) {
    const target = absolute(projectRoot, entry.path);
    try {
      // 项目里的目录可能是指到项目外的符号链接：解析后落在外面的不写。
      await assertWritableInsideProject(projectRoot, target);
    } catch (error) {
      // 只有它自己判定「落在项目目录之外」才是这个原因；别的（项目目录不见了、读不了）按写不进去算。
      failed.push({ path: entry.path, reason: error instanceof ApiError ? "outside_project" : "write_failed" });
      continue;
    }
    try {
      if (entry.content === null) {
        const existed = await lstat(target).then(
          () => true,
          () => false,
        );
        if (!existed) {
          await mkdir(target, { recursive: true });
          created.push(entry.path);
        } else if ((await stat(target).catch(() => null))?.isDirectory() === true) {
          skipped.push(entry.path);
        } else {
          // 这个位置是一个文件（或悬空的符号链接）：目录建不了，照实说，不记成「已有」。
          failed.push({ path: entry.path, reason: "not_directory" });
        }
        continue;
      }
      try {
        await mkdir(dirname(target), { recursive: true });
      } catch (error) {
        // 上一级位置被一个文件占着：文件放不进去——不能和下面「文件已经在」混在一起记成跳过。
        const code = (error as NodeJS.ErrnoException).code;
        failed.push({ path: entry.path, reason: code === "EEXIST" || code === "ENOTDIR" ? "not_directory" : "write_failed" });
        continue;
      }
      // 独占方式打开：文件已经在就失败（EEXIST），不覆盖。
      const handle = await open(target, "wx");
      try {
        await handle.writeFile(entry.content, "utf8");
      } finally {
        await handle.close();
      }
      created.push(entry.path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") skipped.push(entry.path);
      else failed.push({ path: entry.path, reason: code === "ENOTDIR" ? "not_directory" : "write_failed" });
    }
  }
  return { created, skipped, failed };
}
