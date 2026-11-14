import { KNOWLEDGE_LIMITS, KNOWLEDGE_SYNC_STALE_DAYS, isKnowledgeDocType, normalizeRequirementKey, type KnowledgeDocDto, type KnowledgeSyncDto } from "@suduo/client-contracts";
import type { RequirementStatus } from "@suduo/cloud-contracts";
import { ApiError } from "../api-error.js";
import type { DocSection } from "../knowledge/doc-sections.js";
import type { ProjectKnowledgeService } from "../knowledge/project-knowledge-service.js";
import { TOOL_TEXT_LIMIT, failure, statusLabel, toolFormat, verbatimResult, type ToolFormat, type ToolResult } from "./format.js";
import type { ToolSessionContext } from "./requirement-tools.js";

/**
 * 会话里的知识库工具（需求「项目记忆、知识库与工作方式」K2-2，KS1–KS9）：搜知识库、看文档大纲、按章节读。
 * 三个都只读、直接执行；只读知识库目录里的 Markdown（路径由 ProjectKnowledgeService 校验）。项目由会话派生，
 * 不接受模型指定别的项目。回包里是用户文档的内容：整段原样交回（verbatim），SuDuo 自己的说明不写工具名。
 */
export class DocsTools {
  constructor(private readonly deps: { knowledge: Pick<ProjectKnowledgeService, "search" | "outline" | "readSection"> & Partial<Pick<ProjectKnowledgeService, "check">> }) {}

  /**
   * 体检（K2-4，KH7）：需求文档的状态和看板对不上的、可能过时的常青文档、失效的相对链接。只读；回的是和界面同一份结果的文字。
   * 没查全、没查到的都单独说（看板读不到、知识库没清点完、有文档读不了）。
   */
  async check(ctx: ToolSessionContext): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    const t = f.t.knowledge;
    const c = t.check;
    return this.guard(f, async () => {
      if (this.deps.knowledge.check === undefined) return failure(t.reply.unavailable);
      const { state, health, sync } = await this.deps.knowledge.check(ctx.remoteProjectId);
      if (state === "disabled") return failure(t.reply.disabled);
      if (health === null) return failure(t.reply.unavailable);
      const statusTotal = health.statusMismatches.length + health.statusMismatchMore;
      const staleTotal = health.stale.length + health.staleMore;
      // Lark 行比了没有（K4）：较早的结果里没有这一项，有没比的就按读不到算。
      const larkState = health.lark ?? (health.larkSkipped > 0 ? "unavailable" : "none");
      const larkColumns = (larkState === "checked" || larkState === "partial") && (health.larkEndedColumns ?? []).length > 0 ? [c.larkColumns(health.larkEndedColumns ?? [], health.larkEndedConfigured === true)] : [];
      // 团队指定过结束列时，说不上「从列名认不出」：要么指定了一列都不算，要么指定的名字在表里找不到了。
      const larkMissing = health.larkEndedMissing ?? [];
      const larkWhy = health.larkEndedConfigured !== true ? "guessed" : larkMissing.length > 0 ? "missing" : "none";
      // 没查、没查全的先说（放在标题后面：回包整体有长度上限，放在最后会被截掉）。没查不等于没问题。
      const notes = [
        ...(health.board === "unavailable" ? [c.statusUnavailable] : []),
        ...(health.board === "partial" ? [c.statusPartial] : []),
        ...(health.statusUncomparable > 0 ? [c.statusUncomparable(health.statusUncomparable)] : []),
        ...(larkState === "partial" ? [c.larkPartial] : []),
        ...(larkMissing.length > 0 ? [c.larkEndedMissing(larkMissing)] : []),
        ...((larkState === "checked" || larkState === "partial") && health.larkDoneRecognized === false ? [c.larkDoneUnrecognized(health.larkEndedConfigured === true)] : []),
        ...(health.larkSkipped > 0
          ? [larkState === "unavailable" ? c.larkUnavailable(health.larkSkipped) : larkState === "unrecognized" ? c.larkUnrecognized(health.larkSkipped, larkWhy) : c.larkRowMissing(health.larkSkipped)]
          : []),
        ...(health.staleUndated > 0 ? [c.staleUndated(health.staleUndated)] : []),
        ...(health.linksTruncated ? [c.linksTruncated] : []),
        ...(health.scanTruncated ? [c.scanTruncated] : []),
        ...(health.unreadable > 0 ? [c.unreadable(health.unreadable)] : []),
      ];
      // 同步情况（KG6）：和「查没查全」无关，单独一组放在说明前面；核对过、数字都是 0 时不占篇幅。
      const lines = [c.header(health.docs), ...syncLines(sync, c), ...larkColumns, ...notes];
      let used = lines.reduce((sum, line) => sum + line.length + 1, 0);
      // 一类发现：标题 + 各条；整体快到上限时这一类只列前面的，写明还有多少。
      const group = (title: string, items: readonly string[], more: number): void => {
        lines.push("", title);
        used += title.length + 2;
        let shown = 0;
        for (const item of items) {
          if (used + item.length + 1 > CHECK_CHARS) break;
          lines.push(item);
          used += item.length + 1;
          shown += 1;
        }
        const hidden = items.length - shown + more;
        if (hidden > 0) {
          const line = c.more(hidden);
          lines.push(line);
          used += line.length + 1;
        }
      };
      if (statusTotal > 0) {
        group(
          c.statusTitle(statusTotal),
          health.statusMismatches.map((item) =>
            item.managedBy === "lark"
              ? item.kind === "board_completed"
                ? c.statusLarkEnded(item.path, item.requirementKey, item.boardStatus, item.docStatus)
                : c.statusLarkOpen(item.path, item.requirementKey, item.docStatus ?? "", item.boardStatus)
              : item.kind === "board_completed"
              ? c.statusBoardCompleted(item.path, item.requirementKey, item.docStatus)
              : c.statusDocEnded(item.path, item.requirementKey, item.docStatus ?? "", statusLabel(item.boardStatus as RequirementStatus, ctx.locale)),
          ),
          health.statusMismatchMore,
        );
      }
      if (staleTotal > 0) {
        group(
          c.staleTitle(staleTotal),
          health.stale.map((item) => c.staleItem(item.path, dayText(item.updatedAt), item.declared, item.endedAfter, item.referencedBy)),
          health.staleMore,
        );
      }
      if (health.brokenLinkTotal > 0) {
        group(
          c.linksTitle(health.brokenLinkTotal, health.brokenLinkDocs),
          health.brokenLinks.map((item) => c.linkItem(item.path, item.line, item.target)),
          health.brokenLinkTotal - health.brokenLinks.length,
        );
      }
      if (statusTotal === 0 && staleTotal === 0 && health.brokenLinkTotal === 0) lines.push("", notes.length === 0 ? c.clean : c.cleanPartial);
      return verbatimResult(lines.join("\n"));
    });
  }

  async search(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    const t = f.t.knowledge;
    return this.guard(f, async () => {
      const query = typeof args["query"] === "string" ? args["query"].trim() : "";
      if (query === "") return failure(t.reply.invalid(t.validation.queryRequired));
      const type = args["type"];
      if (type !== undefined && type !== null && type !== "" && !isKnowledgeDocType(type)) return failure(t.reply.invalid(t.validation.typeInvalid));
      const requirement = args["requirement"];
      const requirementKey = requirement === undefined || requirement === null || requirement === "" ? undefined : normalizeRequirementKey(requirement);
      if (requirementKey === null) return failure(t.reply.invalid(t.validation.requirementInvalid));
      const limit = numberOf(args["limit"]);
      const result = await this.deps.knowledge.search(ctx.remoteProjectId, {
        query,
        scope: args["scope"] === "all" ? "all" : "active",
        ...(isKnowledgeDocType(type) ? { type } : {}),
        ...(requirementKey === undefined ? {} : { requirementKey }),
        ...(limit === null ? {} : { limit }),
        currentKey: ctx.targetKey ?? null,
      });
      if (result.state === "disabled") return failure(t.reply.disabled);
      if (result.state === "unavailable") return failure(t.reply.unavailable);
      // 没搜全的情况单独说（三态表达）：没搜到不代表没有。
      const incomplete = [
        ...(result.scanTruncated ? [t.reply.searchScanTruncated] : []),
        ...(result.unreadable > 0 ? [t.reply.searchUnreadable(result.unreadable)] : []),
        ...(result.clipped > 0 ? [t.reply.searchClipped(result.clipped)] : []),
      ];
      if (result.hits.length === 0) {
        return verbatimResult(
          [t.reply.searchNone(query, result.searched), result.excluded > 0 ? t.reply.searchNoneHint(result.excluded) : t.reply.searchNoneRetry, ...incomplete].join("\n"),
        );
      }
      const lines = [t.reply.searchHeader(query, result.hits.length, result.total)];
      if (result.partial) lines.push(t.reply.searchPartial);
      result.hits.forEach((hit, index) => {
        lines.push(
          t.reply.searchItem(
            index + 1,
            hit.doc.path,
            trailOf(hit.section, t.reply.preamble),
            hit.section.index,
            hit.section.startLine,
            t.size(hit.section.chars),
            tagsOf(f, hit.doc, hit.current),
          ),
        );
        for (const piece of hit.match.snippet) lines.push(`   > ${piece}`);
      });
      if (result.excluded > 0) lines.push(t.reply.searchExcluded(result.excluded));
      lines.push(...incomplete);
      return verbatimResult(lines.join("\n"));
    });
  }

  async outline(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    const t = f.t.knowledge;
    return this.guard(f, async () => {
      const outline = await this.deps.knowledge.outline(ctx.remoteProjectId, args["path"]);
      if (outline.state === "disabled") return failure(t.reply.disabled);
      if (outline.state === "unavailable") return failure(t.reply.unavailable);
      const listed = outlineLines(f, outline.sections);
      const lines = [
        t.reply.outlineHeader(outline.path, outline.doc?.title ?? outline.path, tagsOf(f, outline.doc, false), t.size(outline.chars), outline.totalSections),
        ...listed,
      ];
      if (outline.totalSections === 0) lines.push(t.reply.outlineEmpty);
      if (outline.totalSections > listed.length) lines.push(t.reply.outlineMore(listed.length, outline.totalSections));
      if (outline.truncated) lines.push(t.reply.fileTruncated);
      if (outline.totalSections > 0) lines.push(t.reply.outlineHint);
      return verbatimResult(lines.join("\n"));
    });
  }

  async read(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    const t = f.t.knowledge;
    return this.guard(f, async () => {
      const wanted = args["section"];
      const section = typeof wanted === "number" && Number.isFinite(wanted) ? Math.floor(wanted) : typeof wanted === "string" && wanted.trim() !== "" ? wanted.trim() : undefined;
      const read = await this.deps.knowledge.readSection(ctx.remoteProjectId, args["path"], section);
      if (read.state === "disabled") return failure(t.reply.disabled);
      if (read.state === "unavailable") return failure(t.reply.unavailable);
      const title = read.doc?.title ?? read.path;
      if (read.mode === "whole") {
        return verbatimResult([t.reply.readWhole(read.path, title, t.size(read.text.length)), ...(read.truncated ? [t.reply.fileTruncated] : []), "", read.text].join("\n"));
      }
      if (read.mode === "outline") {
        const listed = outlineLines(f, read.sections);
        const lines = [read.sectionMissing ? t.reply.sectionMissing(String(section ?? "")) : t.reply.readTooLong(t.size(read.chars)), ...listed];
        if (read.totalSections > listed.length) lines.push(t.reply.outlineMore(listed.length, read.totalSections));
        if (read.totalSections === 0) lines.push(t.reply.outlineEmpty);
        // 给了章节却找不到：按失败回（Agent 知道这次没读到内容），大纲照给。
        return read.sectionMissing ? { ...verbatimResult(lines.join("\n")), success: false } : verbatimResult(lines.join("\n"));
      }
      const target = read.section!;
      const lines = [t.reply.readSection(read.path, trailOf(target, t.reply.preamble), target.index, t.size(target.subtreeChars))];
      if (read.cut === "children-omitted") {
        lines.push(t.reply.readChildrenOmitted(t.size(target.subtreeChars)), ...childLines(f, read.children));
      } else if (read.cut === "truncated" && read.lines !== null) {
        lines.push(
          read.lines.partialLine ? t.reply.readTruncatedLine(read.lines.shownEnd, read.lines.end) : t.reply.readTruncated(read.lines.start, read.lines.end, read.lines.shownEnd),
          ...childLines(f, read.children),
        );
      }
      if (read.truncated) lines.push(t.reply.fileTruncated);
      return verbatimResult([...lines, "", read.text].join("\n"));
    });
  }

  /** 路径不对、文档不存在等（服务抛 400 / 404）：回说明；其余出错按「查不到」回。 */
  private async guard(f: ToolFormat, run: () => Promise<ToolResult>): Promise<ToolResult> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof ApiError && (error.statusCode === 400 || error.statusCode === 404)) return failure(f.t.knowledge.reply.invalid(error.render(f.t)));
      return f.unavailable(f.t.knowledge.reply.what, error);
    }
  }
}

/** 章节路径：「方案 › 2.1 数据」；开头没有标题的那一段用占位说法。 */
function trailOf(section: DocSection, preamble: string): string {
  return section.level === 0 ? preamble : [...section.trail, section.title].join(" › ");
}

/** 文档的标签：类型、状态或「已结束」、关联需求、是否当前需求。 */
function tagsOf(f: ToolFormat, doc: KnowledgeDocDto | null, current: boolean): string {
  const t = f.t.knowledge;
  if (doc === null) return t.types.other;
  return [t.types[doc.docType], doc.status ?? (doc.ended ? t.reply.ended : null), doc.requirementKey, current ? t.reply.current : null]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

/** 体检回包里各类发现合计的字数上限（给通用的截断留余量）。 */
const CHECK_CHARS = TOOL_TEXT_LIMIT - 1_000;
/** 大纲与子节清单占的字数上限：回包整体有上限（TOOL_TEXT_LIMIT），清单不能把后面的说明或正文挤掉。 */
const OUTLINE_CHARS = TOOL_TEXT_LIMIT - 1_500;
const CHILDREN_CHARS = TOOL_TEXT_LIMIT - KNOWLEDGE_LIMITS.readChars - 600;

/** 大纲的各行；合计超过字数上限时只列前面的（调用方按返回的行数写「只列出前 N 节」）。 */
function outlineLines(f: ToolFormat, sections: readonly DocSection[]): string[] {
  const t = f.t.knowledge;
  const lines: string[] = [];
  let used = 0;
  for (const section of sections) {
    const line =
      section.level === 0
        ? t.reply.outlineItem(section.index, "", "", t.reply.preamble, section.startLine, t.size(section.chars), null)
        : t.reply.outlineItem(
            section.index,
            "  ".repeat(section.level - 1),
            "#".repeat(section.level),
            section.title,
            section.startLine,
            t.size(section.chars),
            section.subtreeChars > section.chars ? t.size(section.subtreeChars) : null,
          );
    if (lines.length > 0 && used + line.length + 1 > OUTLINE_CHARS) break;
    used += line.length + 1;
    lines.push(line);
  }
  return lines;
}

/** 一节的直接子节清单；太多时只列前面的，写明还有几个。 */
function childLines(f: ToolFormat, children: readonly DocSection[]): string[] {
  const t = f.t.knowledge;
  const lines: string[] = [];
  let used = 0;
  for (const child of children) {
    const line = t.reply.readChild(child.index, child.title, t.size(child.subtreeChars));
    if (used + line.length + 1 > CHILDREN_CHARS) break;
    used += line.length + 1;
    lines.push(line);
  }
  return lines.length < children.length ? [...lines, t.reply.readChildrenMore(children.length - lines.length)] : lines;
}

/**
 * 体检回包里的同步情况（KG6）：落后、没提交、没推送、被忽略的文档各一句；比不了、数不出来的照实说（KG3）。
 * 最近核对过、数字都是 0 时一句都不写。`undefined` = 调用方没给这一项（不写）；`null` = 读同步情况时出错了（写明没查）。
 */
function syncLines(sync: KnowledgeSyncDto | null | undefined, c: ToolFormat["t"]["knowledge"]["check"]): string[] {
  if (sync === undefined) return [];
  if (sync === null) return [c.syncUnknown];
  if (sync.state === "not_ready") return [];
  if (sync.state === "untracked") return [c.syncUntracked];
  if (sync.state === "ignored") return [c.syncIgnored];
  if (sync.state !== "ready") return [c.syncUnknown];
  const checkedOn = sync.checkedAt === null ? null : dayText(Date.parse(sync.checkedAt));
  const stale = sync.checkedAt !== null && Date.now() - Date.parse(sync.checkedAt) > KNOWLEDGE_SYNC_STALE_DAYS * 86_400_000;
  const tracked = sync.upstream !== null;
  return [
    ...(sync.behind !== null && sync.behind > 0 ? [c.syncBehind(sync.behind, checkedOn)] : []),
    ...(sync.uncommitted !== null && sync.uncommitted > 0 ? [c.syncUncommitted(sync.uncommitted)] : []),
    ...(sync.unpushed !== null && sync.unpushed > 0 ? [c.syncUnpushed(sync.unpushed)] : []),
    ...(sync.ignoredDocs !== null && sync.ignoredDocs > 0 ? [c.syncIgnoredDocs(sync.ignoredDocs)] : []),
    ...(sync.uncommitted === null ? [c.syncUncommittedUnknown] : []),
    ...(tracked ? [] : [c.syncNoUpstream]),
    ...(tracked && (sync.behind === null || sync.unpushed === null) ? [c.syncUncounted] : []),
    // 落后是 0 但不知道什么时候核对的、或者核对已经是很久以前：不能当成没落后。
    ...(tracked && sync.behind === 0 && checkedOn === null ? [c.syncNeverChecked] : []),
    ...(tracked && sync.behind === 0 && checkedOn !== null && stale ? [c.syncStale(checkedOn, KNOWLEDGE_SYNC_STALE_DAYS)] : []),
  ];
}

/** 本机时区的「2026-11-13」。 */
function dayText(timestamp: number): string {
  const date = new Date(timestamp);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${String(date.getFullYear())}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

function numberOf(value: unknown): number | null {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  return Number.isFinite(number) ? number : null;
}
