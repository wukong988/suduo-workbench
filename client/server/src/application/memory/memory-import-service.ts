import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  MEMORY_IMPORT_LIMITS,
  PROJECT_MEMORY_LIMITS,
  normalizeRequirementKey,
  type Locale,
  type MemoryImportCandidateDto,
  type MemoryImportDestination,
  type MemoryImportPreviewResponse,
  type MemoryImportReason,
  type MemoryImportResponse,
  type MemoryImportResultDto,
} from "@suduo/client-contracts";
import { messagesFor } from "../../i18n/messages/index.js";
import { memoryNameKey } from "../../infrastructure/db/repositories/project-memory-repository.js";
import { ApiError } from "../api-error.js";
import type { ProjectKnowledgeService } from "../knowledge/project-knowledge-service.js";
import { readNotes, resolveNotesDir, saveNotes } from "../session-tools/requirement-dir.js";
import {
  CLAUDE_SLUG_LIMIT,
  claudeMemoryDirectories,
  claudeProjectSlug,
  claudeProjectsDirectory,
  detectRequirementKey,
  gitRootsOf,
  readClaudeMemories,
  type ClaudeMemoryFile,
} from "./claude-memory-source.js";
import type { ProjectMemoryService } from "./project-memory-service.js";

/** 来源 Agent 的种类（记在导入的记忆上）。 */
const SOURCE_AGENT = "claude-code";
/** 看板用的需求编号前缀（SuDuo 需求、Lark 行）；知识库需求文档里出现过的另加。 */
const BOARD_PREFIXES = ["REQ", "LK"];
/** 结论笔记里导入标记的开头。 */
const MARKER_START = "<!-- suduo-import:";

/** 一条记忆整理成 SuDuo 记忆要的样子（名字、说明截到上限；被截短的原文放在正文开头，不丢）。 */
interface PreparedMemory {
  name: string;
  description: string;
  content: string;
}

/**
 * 从 Claude Code 自带的项目记忆导入（需求「项目记忆、知识库与工作方式」K2-3，KI1–KI9）。由人触发：预览给建议，人定每条的去向
 * （项目记忆 / 某条需求的结论笔记 / 不导入）。只读来源，不改、不删它的文件；位置由 SuDuo 算，不接受外面给的路径（KI2）。
 * 没有拒绝式守卫：重复导入不产生重复（记忆同名即更新、笔记认导入标记），一条失败不影响其余（KI8、KI9）。
 */
export class MemoryImportService {
  constructor(
    private readonly deps: {
      memory: Pick<ProjectMemoryService, "compareByName" | "importByName">;
      /** 远程项目关联的本机目录；没关联为 null。 */
      rootOf(remoteProjectId: string): string | null;
      /** 知识库需求文档里出现过的需求编号前缀（认需求编号用）；不传时只认看板的前缀。 */
      knowledge?: Pick<ProjectKnowledgeService, "requirementPrefixes">;
      env?: Readonly<Record<string, string | undefined>>;
      homeDir?: string;
    },
  ) {}

  /** 预览：找到来源文件夹，逐条给出建议的去向与原因。 */
  async preview(projectId: string): Promise<MemoryImportPreviewResponse> {
    const base = { source: SOURCE_AGENT, items: [] as MemoryImportCandidateDto[], truncated: false } as const;
    const root = this.deps.rootOf(projectId);
    if (root === null) return { ...base, state: "unmapped", directory: null, searched: [] };
    const located = await this.locate(root);
    if (located.directory === null) return { ...base, state: "missing", directory: null, searched: located.searched };
    const { files, truncated } = await readClaudeMemories(located.directory);
    const prefixes = await this.prefixes(projectId);
    const notesSeen = new Map<string, string | null>();
    // 同一批里名字相同的（只差大小写、截短后相同）：都进记忆时后一条会盖掉前一条，标出来。
    const names = new Map<string, string>();
    const items: MemoryImportCandidateDto[] = [];
    for (const memory of files) {
      const importable = memory.hasFrontmatter && !memory.unreadable;
      const requirementKey = importable ? detectRequirementKey(memory, prefixes) : null;
      const prepared = prepare(memory);
      const empty = importable && prepared.content.trim() === "";
      const fitsMemory = importable && !empty && length(prepared.content) <= PROJECT_MEMORY_LIMITS.content;
      const { suggested, reason } = suggest(memory, requirementKey, empty, fitsMemory);
      let alreadyInNotes = false;
      if (requirementKey !== null) {
        if (!notesSeen.has(requirementKey)) notesSeen.set(requirementKey, await this.notesContent(root, requirementKey));
        alreadyInNotes = hasMarker(notesSeen.get(requirementKey) ?? null, memory.file);
      }
      const state = fitsMemory ? this.compare(projectId, prepared, memory) : "new";
      const key = importable ? memoryNameKey(prepared.name) : null;
      const duplicateOf = key === null ? null : (names.get(key) ?? null);
      if (key !== null && duplicateOf === null) names.set(key, memory.file);
      items.push({
        file: memory.file,
        name: prepared.name,
        description: prepared.description,
        type: memory.type,
        chars: memory.unreadable ? 0 : length(prepared.content),
        requirementKey,
        suggested,
        reason,
        fitsMemory,
        existing: state !== "new",
        existingDiffers: state === "different",
        duplicateOf,
        alreadyInNotes,
      });
    }
    return { source: SOURCE_AGENT, state: "ready", directory: located.directory, searched: located.searched, items, truncated };
  }

  /**
   * 按人定的去向导入。一条失败给原因、其余照常（KI9）。进项目记忆的逐条写；进结论笔记的按需求合在一起，每条需求只追加一次
   * （旧笔记只存档一次，不会一条一个存档）。结果按请求的顺序回。只读请求里点到的那几个文件。
   */
  async run(projectId: string, body: unknown, locale: Locale): Promise<MemoryImportResponse> {
    const requested = parseRequest(body);
    const t = messagesFor(locale);
    const text = t.memory.import;
    const root = this.deps.rootOf(projectId);
    const located = root === null ? null : await this.locate(root);
    if (root === null || located === null || located.directory === null) throw new ApiError(404, "NOT_FOUND", (messages) => messages.memory.import.sourceMissing);
    const wanted = new Set(requested.filter((item) => item.destination !== "skip").map((item) => item.file));
    const files = new Map((wanted.size === 0 ? [] : (await readClaudeMemories(located.directory, { only: wanted })).files).map((memory) => [memory.file, memory]));
    const results = new Map<string, MemoryImportResultDto>();
    // SuDuo 自己的报错按语言渲染；别的（磁盘、数据库）只给错误码，不把带绝对路径的英文原文交给界面。
    const reasonOf = (error: unknown): string =>
      error instanceof ApiError ? error.render(t) : text.failed(String((error as NodeJS.ErrnoException | null)?.code ?? (error instanceof Error ? error.name : "unknown")));
    const toNotes = new Map<string, ClaudeMemoryFile[]>();
    for (const item of requested) {
      const fail = (reason: string): void => {
        results.set(item.file, { file: item.file, destination: item.destination, outcome: "failed", target: null, reason });
      };
      if (item.destination === "skip") {
        results.set(item.file, { file: item.file, destination: "skip", outcome: "skipped", target: null, reason: null });
        continue;
      }
      const memory = files.get(item.file);
      if (memory === undefined) {
        fail(text.fileMissing);
        continue;
      }
      if (memory.unreadable) {
        fail(text.unreadable);
        continue;
      }
      if (!memory.hasFrontmatter) {
        fail(text.noFrontmatter);
        continue;
      }
      const given = typeof item.requirementKey === "string" && item.requirementKey.trim() !== "" ? item.requirementKey : null;
      const requirementKey = given === null ? null : normalizeRequirementKey(given);
      if (given !== null && requirementKey === null) {
        fail(t.memory.validation.requirementInvalid);
        continue;
      }
      if (item.destination === "notes") {
        if (requirementKey === null) fail(text.requirementRequired);
        else toNotes.set(requirementKey, [...(toNotes.get(requirementKey) ?? []), memory]);
        continue;
      }
      try {
        // 没给需求编号就不带这个字段：已有同名记忆上人加的标签留着，不被这次导入清掉。
        const saved = this.deps.memory.importByName(projectId, { ...prepare(memory), type: memory.type, ...(requirementKey === null ? {} : { requirementKey }) }, SOURCE_AGENT);
        results.set(item.file, {
          file: item.file,
          destination: "memory",
          outcome: saved.previous === null ? "created" : saved.changed ? "updated" : "unchanged",
          target: saved.item.name,
          reason: null,
        });
      } catch (error) {
        fail(reasonOf(error));
      }
    }
    for (const [requirementKey, memories] of toNotes) {
      try {
        const appended = await this.appendToNotes(root, requirementKey, memories);
        for (const memory of memories) {
          const already = appended.already.has(memory.file);
          results.set(memory.file, {
            file: memory.file,
            destination: "notes",
            outcome: already ? "already" : "appended",
            target: appended.path,
            // 追加的那一刻笔记刚被别处改过：照常写了，告诉人被盖掉的那一版在哪（只告知，ADR-0004）。
            reason: !already && appended.changedMeanwhile ? text.notesChangedMeanwhile : null,
          });
        }
      } catch (error) {
        for (const memory of memories) results.set(memory.file, { file: memory.file, destination: "notes", outcome: "failed", target: null, reason: reasonOf(error) });
      }
    }
    return { results: requested.map((item) => results.get(item.file)!) };
  }

  /**
   * 来源文件夹：按项目的本机目录算出可能的位置，取第一个存在的。Claude Code 按 git 仓库的根给文件夹命名，所以除了目录本身
   * （登记的路径、解析符号链接后的路径），还试它所在仓库的根与主工作树；名字太长被 Claude 截断过的按前缀找。
   */
  private async locate(projectRoot: string): Promise<{ directory: string | null; searched: string[] }> {
    const real = await realpath(projectRoot).catch(() => null);
    const roots = [projectRoot];
    for (const root of [...(real === null ? [] : [real]), ...(await gitRootsOf(real ?? projectRoot))]) {
      if (!roots.includes(root)) roots.push(root);
    }
    const env = this.deps.env ?? process.env;
    const home = this.deps.homeDir ?? homedir();
    const searched = claudeMemoryDirectories(roots, env, home);
    const isDirectory = async (directory: string): Promise<boolean> => (await stat(directory).catch(() => null))?.isDirectory() === true;
    for (const directory of searched) {
      if (await isDirectory(directory)) return { directory, searched };
    }
    const projects = claudeProjectsDirectory(env, home);
    for (const root of roots) {
      const slug = claudeProjectSlug(root);
      if (slug.length <= CLAUDE_SLUG_LIMIT) continue;
      const prefix = slug.slice(0, CLAUDE_SLUG_LIMIT);
      searched.push(join(projects, `${prefix}…`, "memory"));
      for (const name of await readdir(projects).catch(() => [] as string[])) {
        if (!name.startsWith(prefix)) continue;
        const directory = join(projects, name, "memory");
        if (await isDirectory(directory)) return { directory, searched };
      }
    }
    return { directory: null, searched };
  }

  /** 认需求编号用的前缀：看板的，加上知识库里需求文档自己的编号用到的（读不出来就只用看板的）。 */
  private async prefixes(projectId: string): Promise<string[]> {
    const fromDocs = (await this.deps.knowledge?.requirementPrefixes(projectId).catch(() => [])) ?? [];
    return [...new Set([...BOARD_PREFIXES, ...fromDocs])];
  }

  /** SuDuo 里有没有同名的在用记忆、内容一不一样；这一条的字段不合格（会导入失败）时按没有算。 */
  private compare(projectId: string, prepared: PreparedMemory, memory: ClaudeMemoryFile): "new" | "same" | "different" {
    try {
      return this.deps.memory.compareByName(projectId, { ...prepared, type: memory.type });
    } catch {
      return "new";
    }
  }

  /** 这条需求在本机的结论笔记全文；没有（或读不了）为 null。 */
  private async notesContent(projectRoot: string, requirementKey: string): Promise<string | null> {
    try {
      const dir = await resolveNotesDir({ projectRoot }, notesTarget(requirementKey), { create: false });
      return (await readNotes(dir)).content;
    } catch {
      return null;
    }
  }

  /**
   * 把几条记忆追加到这条需求的结论笔记末尾（KI7）：一条一节，标题是记忆的名字，带导入标记；已经追加过的那几份不再追加
   * （`already`）。几条合成一次写入，追加前旧笔记照常存档一次（saveNotes）。这条需求在本机还没有文件夹时按编号新建。
   */
  private async appendToNotes(projectRoot: string, requirementKey: string, memories: readonly ClaudeMemoryFile[]): Promise<{ path: string; already: Set<string>; changedMeanwhile: boolean }> {
    const target = notesTarget(requirementKey);
    const existing = await readNotes(await resolveNotesDir({ projectRoot }, target, { create: false }));
    const already = new Set(memories.filter((memory) => hasMarker(existing.content, memory.file)).map((memory) => memory.file));
    const fresh = memories.filter((memory) => !already.has(memory.file));
    // 都追加过了：不写、也不为它新建文件夹。
    if (fresh.length === 0) return { path: existing.path, already, changedMeanwhile: false };
    const sections = fresh.map((memory) =>
      [
        `## ${neutral(memory.name.replace(/\s+/gu, " "))}`,
        "",
        importMarker(memory.file),
        "",
        ...(memory.description === "" ? [] : [`> ${neutral(memory.description.replace(/\s+/gu, " "))}`, ""]),
        neutral(memory.body),
      ].join("\n"),
    );
    const before = existing.content === null ? "" : existing.content.trimEnd();
    const dir = await resolveNotesDir({ projectRoot }, target);
    const saved = await saveNotes(dir, `${[...(before === "" ? [] : [before]), ...sections].join("\n\n")}\n`, existing.sha256);
    return { path: saved.path, already, changedMeanwhile: saved.changedSinceRead };
  }
}

/**
 * 结论笔记里的导入标记：认「这份文件已经追加过」。文件名按百分号转义写进去（连字符也转），不同的文件名不会撞成同一个标记，
 * 也拼不出 `-->` 提前关上注释。
 */
function importMarker(file: string): string {
  return `${MARKER_START} ${SOURCE_AGENT}/${encodeURIComponent(file).replace(/-/gu, "%2D")} -->`;
}

/** 这份文件的标记在不在笔记里：只认独占一行的（正文里提到这个标记的写法不算）。 */
function hasMarker(content: string | null, file: string): boolean {
  if (content === null) return false;
  const marker = importMarker(file);
  let at = content.indexOf(marker);
  while (at !== -1) {
    const lineStart = content.lastIndexOf("\n", at - 1) + 1;
    const lineEnd = content.indexOf("\n", at);
    const line = content.slice(lineStart, lineEnd === -1 ? content.length : lineEnd);
    if (line.trim() === marker) return true;
    at = content.indexOf(marker, at + marker.length);
  }
  return false;
}

/** 写进笔记的名字、说明、正文里本来就有同样写法的标记：改一个字，免得被当成真的标记。 */
function neutral(text: string): string {
  return text.includes(MARKER_START) ? text.replaceAll(MARKER_START, "<!-- (suduo-import):") : text;
}

/** 需求文件夹按编号找（`LK-12`、`REQ-3`）；没有标题时文件夹名就是编号。 */
function notesTarget(requirementKey: string): { number: number; title: string; code: string } {
  return { number: Number(requirementKey.split("-")[1]), title: "", code: requirementKey };
}

function length(value: string): number {
  return Array.from(value).length;
}

function clip(value: string, limit: number): string {
  const characters = Array.from(value);
  return characters.length <= limit ? value : characters.slice(0, limit - 1).join("") + "…";
}

/**
 * 整理成 SuDuo 记忆的字段：名字、说明压成一行并截到上限。被截短的（名字、说明）把完整的原文放在正文开头的引用块里，
 * 不丢内容；没有说明时用正文的第一行。
 */
function prepare(memory: ClaudeMemoryFile): PreparedMemory {
  const oneLine = (value: string) => value.replace(/[\p{Cc}\s]+/gu, " ").trim();
  const fullName = oneLine(memory.name);
  const fullDescription = oneLine(memory.description);
  const firstLine = oneLine(memory.body.split("\n", 50).find((line) => line.trim() !== "") ?? "").replace(/^#+\s*/u, "");
  const name = clip(fullName, PROJECT_MEMORY_LIMITS.name);
  const description = clip(fullDescription === "" ? firstLine : fullDescription, PROJECT_MEMORY_LIMITS.description);
  const kept = [...(name === fullName ? [] : [`> ${fullName}`]), ...(fullDescription === "" || description === fullDescription ? [] : [`> ${fullDescription}`])];
  return { name, description, content: kept.length === 0 ? memory.body : `${kept.join("\n>\n")}\n\n${memory.body}` };
}

/** 建议的去向（KI4）。 */
function suggest(memory: ClaudeMemoryFile, requirementKey: string | null, empty: boolean, fitsMemory: boolean): { suggested: MemoryImportDestination; reason: MemoryImportReason } {
  if (memory.unreadable) return { suggested: "skip", reason: "unreadable" };
  if (!memory.hasFrontmatter) return { suggested: "skip", reason: "no_frontmatter" };
  if (empty) return { suggested: "skip", reason: "empty" };
  if (memory.garbled) return { suggested: "skip", reason: "not_utf8" };
  if (memory.type === "project" && requirementKey !== null) return { suggested: "notes", reason: "progress" };
  if (!fitsMemory) return requirementKey !== null ? { suggested: "notes", reason: "too_long_requirement" } : { suggested: "skip", reason: "too_long" };
  return { suggested: "memory", reason: "general" };
}

interface RequestedImport {
  file: string;
  destination: MemoryImportDestination;
  requirementKey: string | null | undefined;
}

/**
 * 请求体：`{ items: [{ file, destination, requirementKey? }] }`。文件名只用来在来源文件夹的清单里查（从不拼成路径，KI2），
 * 所以不校验它的样子——查不到的在那一条的结果里说「来源里没有这个文件」，不让整批失败（KI9）。
 */
function parseRequest(body: unknown): RequestedImport[] {
  const invalid = () => new ApiError(400, "VALIDATION_ERROR", (t) => t.memory.import.requestInvalid);
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw invalid();
  const items = (body as Record<string, unknown>)["items"];
  if (!Array.isArray(items) || items.length > MEMORY_IMPORT_LIMITS.files) throw invalid();
  const seen = new Set<string>();
  return items.map((entry) => {
    if (typeof entry !== "object" || entry === null) throw invalid();
    const { file, destination, requirementKey } = entry as Record<string, unknown>;
    if (typeof file !== "string" || file === "" || file.length > 1000 || seen.has(file)) throw invalid();
    if (destination !== "memory" && destination !== "notes" && destination !== "skip") throw invalid();
    if (requirementKey !== undefined && requirementKey !== null && typeof requirementKey !== "string") throw invalid();
    seen.add(file);
    return { file, destination, requirementKey };
  });
}
