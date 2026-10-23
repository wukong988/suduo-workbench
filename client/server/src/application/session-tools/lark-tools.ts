import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import {
  LARK_COMMENT_PREVIEW_TEXT_MAX,
  type LarkChangePreviewDto,
  type LarkCommentAuthorDto,
  type LarkCommentDto,
  type LarkCommentPreviewDto,
  type LarkCommentReplyDto,
  type LarkConnectionDto,
  type LarkFieldDto,
  type LarkRecordDto,
  type LarkSite,
} from "@suduo/client-contracts";
import {
  formatExternalItemNumber,
  type EnsureExternalItemRequest,
  type ExternalFieldMapping,
  type ExternalItemDto,
  type GetProjectExternalBoardResponse,
  type ListExternalItemsQuery,
  type ListExternalItemsResponse,
  type ProjectExternalBoardDto,
  type RecordExternalWriteRequest,
} from "@suduo/cloud-contracts";
import { ApiError } from "../api-error.js";
import { toApiError } from "../lark/lark-board-service.js";
import { commentPlainText, LARK_COMMENT_TEXT_MAX, type LarkCommentService } from "../lark/lark-comment-service.js";
import {
  LarkChangeInputError,
  LarkWriteUnconfirmedError,
  LARK_PREVIEW_TIMEOUT_MS,
  type LarkChange,
  type LarkChangeExecutor,
  type LarkChangeProblem,
  type LarkChangeResult,
} from "../lark/lark-change-executor.js";
import { LarkApiError } from "../../infrastructure/lark/lark-errors.js";
import type { LarkBitable, LarkRecordRaw } from "../../infrastructure/lark/lark-bitable.js";
import { parseLarkLink } from "../../infrastructure/lark/lark-url.js";
import { LARK_FIELD_TYPES, larkCell, larkWritable, type LarkWriteProblem } from "../../infrastructure/lark/lark-values.js";
import { SUDUO_DIR, assertWritableInsideProject, ensureSuDuoDir } from "../../infrastructure/workspace/suduo-dir.js";
import { failure, formatTime, textResult, toolFormat, type ToolFormat, type ToolResult } from "./format.js";
import { materialsDir, resolveRequirementDir } from "./requirement-dir.js";
import type { ToolSessionContext } from "./requirement-tools.js";

/**
 * 会话里的 Lark 工具（需求看板接入 Lark X4；需求 4.6、R10、R16、R17、R20、R26；技术设计 K3、K10、K11、K13、K22、七）：
 * SuDuo 自带，只作用于项目接入的那张表，一律以登录者本人的 Lark 身份。工具在建会话时就挂上，调用时再看登录状态：
 * 没设置、没登录、需要重新登录时直接说明（写工具也不弹确认卡，K22），登录后接着用。
 *
 * 一致性（ADR-0004）：这里没有拒绝式守卫。行不在这张表里、字段不存在、取值转换不了是输入校验（说明怎么改）；
 * 写之前确认卡上显示当前值与写入后的值（检测并告知，不按版本拒绝）；删除每次都问（K11，红线：可能不可逆）。
 */

/** 板子配置的本机缓存（看板配置在云端，改了随下一次读取生效）。 */
const CONFIG_TTL_MS = 30_000;
/** 搜索用的整表缓存（同看板 30 秒）。 */
const ROWS_TTL_MS = 30_000;
const ROWS_LIMIT = 5_000;
const SEARCH_DEFAULT = 20;
const SEARCH_MAX = 50;
/** 需求卡里每段文字、所有段合计的上限（技术设计 4.2）。 */
export const CARD_SECTION_LIMIT = 600;
export const CARD_SECTIONS_TOTAL = 1_200;
/** 读一行时每个字段在回包里的上限。 */
const FIELD_TEXT_LIMIT = 2_000;
/** 文档正文直接返回的上限；更长的存到 materials。 */
const DOC_INLINE_LIMIT = 8_000;
const DOC_PREVIEW = 1_500;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
/** 读评论默认 / 最多列几条（Lark 行评论需求 4.1）。 */
const COMMENT_LIST_DEFAULT = 20;
const COMMENT_LIST_MAX = 50;
/** 确认卡上被回复评论的开头一段。 */
const COMMENT_EXCERPT_MAX = 200;
/** 用户在 Lark 授权页没给的权限 / 应用没开通的权限（评论权限缺了时说清楚怎么办）。 */
const SCOPE_ERROR_CODES = new Set<number | string>([99991672, 99991679]);
/** Lark 评论接口的「评论不存在」。 */
const COMMENT_NOT_FOUND_CODE = 1069307;
/** Lark 文档在本机的落盘位置（不是从 Lark 行开的会话）：`.suduo/lark-docs/`。 */
const LARK_DOCS_DIR = "lark-docs";

/** 外部条目会话的目标行（ToolSessionContext.external）。 */
export interface ExternalToolTarget {
  externalItemId: string;
  number: number | null;
  title: string;
  site: LarkSite;
  baseToken: string;
  tableId: string;
  recordId: string;
}

export interface LarkToolsRemote {
  getExternalBoard(projectId: string): Promise<GetProjectExternalBoardResponse>;
  listExternalItems(projectId: string, query?: ListExternalItemsQuery): Promise<ListExternalItemsResponse>;
  ensureExternalItem(projectId: string, input: EnsureExternalItemRequest): Promise<ExternalItemDto>;
  recordExternalWrite(externalItemId: string, input: RecordExternalWriteRequest): Promise<unknown>;
}

export interface LarkToolsDependencies {
  bitable: Pick<LarkBitable, "fields" | "search" | "wikiNode" | "docRawContent" | "docTitle">;
  /** 读一行（按字段对应整理，顺手更新锚点的标题快照）。 */
  board: { record(projectId: string, recordId: string, options?: { baseToken?: string; tableId?: string }): Promise<LarkRecordDto> };
  executor: Pick<LarkChangeExecutor, "preview" | "apply" | "placeholder">;
  /** 行的评论（Lark 行评论需求 4.1）；不传时评论工具回「不可用」。 */
  comments?: Pick<LarkCommentService, "forRecord" | "find" | "viewFor" | "create">;
  /** 本机的 Lark 连接状态（LarkAuth.connection）。 */
  connection(): LarkConnectionDto;
  remote: LarkToolsRemote;
  /** 写成之后（X7 复核 M3）：本机按项目缓存的看板数据据此丢掉，看板与详情下次读到的是写入后的值。 */
  afterWrite?: (remoteProjectId: string) => void;
  now?: () => number;
  /** 只记事件与结论，不记表的内容。 */
  log?: (line: Record<string, unknown>) => void;
}

/** 写工具调用前准备好的改动（确认卡与执行共用）。 */
export interface PreparedLarkWrite {
  change: LarkChange;
  remoteProjectId: string;
  /** 这一行的锚点短代号（LK-12）；还没有或新建时为 null。 */
  code: string | null;
  config: ProjectExternalBoardDto;
}

/** 发评论调用前准备好的内容（确认卡与执行共用，Lark 行评论需求 4.1、4.2）。 */
export interface PreparedLarkComment {
  remoteProjectId: string;
  baseToken: string;
  tableId: string;
  recordId: string;
  /** 项目接入时选的视图（这一行在现在接入的表里时）；发的时候没有就取表的第一个视图。 */
  viewId: string | null;
  text: string;
  replyTo: string | null;
  /** 锚点短代号与标题（会话自己的行才有标题；别的行预览时再读）。 */
  code: string | null;
  title: string;
  current: boolean;
}

/**
 * 工具回不了结果的说明。kind 决定 Agent 来问时出不出卡（X4 复核）：unavailable = Lark 现在用不了（K22，不出卡）；
 * input = 参数本身不对（换个时候也不对，不出卡）；transient = 云端或网络一时出错（照样出卡，只是没有预览）。
 */
type FailureKind = "unavailable" | "input" | "transient";

class ToolFailure extends Error {
  constructor(
    readonly result: ToolResult,
    readonly kind: FailureKind = "input",
  ) {
    super("tool failure");
  }
}

/** 出卡前的补充整体最多等这么久（技术设计 K10）：含读看板配置、查锚点与读当前值。 */
export const LARK_CARD_PREVIEW_TIMEOUT_MS = 5_000;
/** 锚点清单的本机缓存（查短代号用）。 */
const ITEMS_TTL_MS = 30_000;

export class LarkTools {
  private readonly configs = new Map<string, { at: number; board: ProjectExternalBoardDto | null; knownTables: Array<{ baseToken: string; tableId: string }> }>();
  private readonly rows = new Map<string, { at: number; fields: LarkFieldDto[]; records: LarkRecordRaw[]; truncated: boolean }>();
  private readonly items = new Map<string, { at: number; items: ExternalItemDto[] }>();
  /** 每次丢缓存加 1：丢之前发起、之后才回来的读取不写回缓存（写入前读到的旧值不盖回去，X7 复核）。 */
  private dropped = 0;

  constructor(private readonly deps: LarkToolsDependencies) {}

  /**
   * 这个项目的看板配置变了（接入、改对应、换表、断开；本机改的，或别人改了、云端推来，X7 复核 M3）：丢掉它的配置与锚点清单缓存，
   * 建会话时按新配置决定挂不挂 Lark 工具，工具也按新表读写。整表缓存按表记，一并清掉。
   */
  dropProject(remoteProjectId: string): void {
    this.dropped += 1;
    this.configs.delete(remoteProjectId);
    const prefix = `${remoteProjectId}|`;
    for (const key of [...this.items.keys()]) if (key.startsWith(prefix)) this.items.delete(key);
    this.rows.clear();
  }

  /** 这个项目的表里有人写了（别处写的，云端推来写入记录）：丢掉锚点清单与整表缓存，看板配置不变、留着。 */
  dropData(remoteProjectId: string): void {
    this.dropped += 1;
    const prefix = `${remoteProjectId}|`;
    for (const key of [...this.items.keys()]) if (key.startsWith(prefix)) this.items.delete(key);
    this.rows.clear();
  }

  /** 登录换了人或没了：丢掉全部缓存（下一次调用重读）。 */
  dropAll(): void {
    this.dropped += 1;
    this.configs.clear();
    this.items.clear();
    this.rows.clear();
  }

  /** 本机的 Lark 现在用不了时是哪一种（没设置、没登录、要重新登录、应用有问题）；能用为 null。会话页的横幅据此判断（X7 复核 M6）。 */
  unusableKind(): "no_app" | "signed_out" | "needs_relogin" | "app_error" | null {
    const kind = this.deps.connection().kind;
    return kind === "signed_in" ? null : kind;
  }

  /**
   * Lark 现在能不能用（K22）：不能用时回给 Agent 的说明。讨论（房间任务，X5）里说的是所有者这台电脑的 Lark 状态，
   * 并让 Agent 只依据讨论回答（会话里的「告诉用户去登录」在房间里没有意义）。
   */
  unavailable(f: ToolFormat, ctx?: Pick<ToolSessionContext, "room">): ToolResult | null {
    const connection = this.deps.connection();
    const text = f.t.larkTools.reply;
    if (ctx?.room !== undefined && connection.kind !== "signed_in") {
      if (connection.kind !== "app_error") return failure(text.room.ownerSignedOut);
      const reason = connection.reason as keyof typeof f.t.lark.appError | null;
      return failure(text.room.ownerAppError(reason !== null && reason in f.t.lark.appError ? f.t.lark.appError[reason] : f.t.lark.board.appError));
    }
    switch (connection.kind) {
      case "signed_in":
        return null;
      case "no_app":
        return failure(text.notConfigured);
      case "signed_out":
        return failure(text.notLoggedIn);
      case "needs_relogin":
        return failure(text.needsRelogin);
      case "app_error": {
        const reason = connection.reason as keyof typeof f.t.lark.appError | null;
        return failure(text.appError(reason !== null && reason in f.t.lark.appError ? f.t.lark.appError[reason] : f.t.lark.board.appError));
      }
    }
  }

  // ── 只读工具 ──────────────────────────────────────────────────────────────

  /** suduo_lark_record_get：读本表一行（从 Lark 行开的会话缺省当前行）。 */
  async recordGet(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    return this.guard(f, async () => {
      this.requireReady(f);
      const target = await this.readTarget(ctx, args["record_id"], f);
      return await this.readRecord(ctx, target, f, false);
    });
  }

  /** 需求工具在 Lark 行上（suduo_requirement_get 不带编号）：读当前这一行；读不到就给 SuDuo 记下的标题与原因。 */
  async currentRecord(ctx: ToolSessionContext): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    const external = ctx.external;
    if (external === null || external === undefined) return failure(f.t.larkTools.reply.recordRequired);
    return this.guard(f, async () => {
      const unavailable = this.unavailable(f, ctx);
      if (unavailable !== null) {
        return failure(f.t.larkTools.reply.get.currentUnavailable(textOf(unavailable), external.title, null));
      }
      await this.requireRoomScope(ctx, external, f);
      return await this.readRecord(ctx, { baseToken: external.baseToken, tableId: external.tableId, recordId: external.recordId, current: true }, f, true);
    });
  }

  /** suduo_lark_record_search：按关键字与字段取值在本表里找行（在本机过滤整表，30 秒缓存）。 */
  async recordSearch(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    const text = f.t.larkTools.reply.search;
    return this.guard(f, async () => {
      this.requireReady(f);
      const config = await this.requireConfig(ctx.remoteProjectId, f);
      const query = typeof args["query"] === "string" ? args["query"].trim().toLowerCase() : "";
      const equals = args["field_equals"];
      if (equals !== undefined && equals !== null && (typeof equals !== "object" || Array.isArray(equals))) throw new ToolFailure(failure(text.fieldEqualsInvalid));
      const conditions = Object.entries((equals ?? {}) as Record<string, unknown>).map(([name, value]) => ({ name, value: String(value ?? "").trim().toLowerCase() }));
      const rawLimit = typeof args["limit"] === "number" ? Math.floor(args["limit"]) : SEARCH_DEFAULT;
      const limit = Math.min(Math.max(rawLimit, 1), SEARCH_MAX);
      const table = await this.lark(f, () => this.tableRows(config));
      const byName = new Map(table.fields.map((field) => [field.name, field]));
      for (const condition of conditions) {
        if (!byName.has(condition.name)) throw new ToolFailure(failure(f.t.larkTools.reply.unknownField(condition.name, table.fields.map((field) => field.name).join(", "))));
      }
      const matches = table.records.filter((row) => {
        const cells = table.fields.map((field) => ({ field, cell: larkCell(row.fields[field.name], field) }));
        if (query !== "" && !cells.some(({ cell }) => cell !== null && cell.text.toLowerCase().includes(query))) return false;
        return conditions.every((condition) => {
          const field = byName.get(condition.name)!;
          const cell = larkCell(row.fields[field.name], field);
          if (cell === null) return condition.value === "";
          if (cell.text.trim().toLowerCase() === condition.value) return true;
          return (cell.options ?? []).some((option) => option.name.trim().toLowerCase() === condition.value) || (cell.names ?? []).some((name) => name.trim().toLowerCase() === condition.value);
        });
      });
      if (matches.length === 0) return textResult([text.none, ...(table.truncated ? [text.truncated(ROWS_LIMIT)] : [])].join("\n"));
      const shown = matches.slice(0, limit);
      const lines = [f.t.larkTools.reply.get.readAs(this.who()), text.heading(matches.length, shown.length)];
      if (table.truncated) lines.push(text.truncated(ROWS_LIMIT));
      for (const row of shown) {
        const mapped = mapSummary(row, config.fieldMapping, table.fields);
        lines.push(text.row(row.recordId, mapped.title === "" ? f.t.larkTools.card.noTitle : mapped.title, mapped.details.join(" · ")));
      }
      return textResult([f.evidenceNote, "", ...lines].join("\n"));
    });
  }

  /** suduo_lark_fields：本表字段、类型、选项与在看板上的角色。 */
  async fields(ctx: ToolSessionContext): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    const reply = f.t.larkTools.reply.fields;
    return this.guard(f, async () => {
      this.requireReady(f);
      const config = await this.requireConfig(ctx.remoteProjectId, f);
      const fields = await this.lark(f, () => this.deps.bitable.fields(config.baseToken, config.tableId));
      const roles = roleMap(config.fieldMapping, f);
      const lines = [reply.heading(config.tableName, fields.length)];
      for (const field of fields) {
        const options = field.options.length === 0 ? null : field.options.map((option) => option.name).join(", ");
        lines.push(reply.line(field.name, typeName(field.type, f), roles.get(field.id) ?? null, options, larkWritable(field.type)));
      }
      return textResult(lines.join("\n"));
    });
  }

  /**
   * suduo_lark_doc_read：读 Lark 文档正文（docx，或指向文档的知识库页面）；长的存到 materials 再给路径。
   * 讨论（房间任务，X5）里只能读这一行链接字段里的 Lark 文档（技术设计 K12，ADR-0022 读的有限例外）：先以所有者的身份读这一行，
   * 链接对得上才读；读不到这一行就核对不了，照实说明。
   */
  async docRead(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    const doc = f.t.larkTools.reply.doc;
    return this.guard(f, async () => {
      const url = typeof args["url"] === "string" ? args["url"].trim() : "";
      if (url === "") throw new ToolFailure(failure(doc.urlRequired));
      const link = parseLarkLink(url);
      if (link.site === null || link.kind === "unknown") throw new ToolFailure(failure(doc.notLark));
      this.requireReady(f, ctx);
      if (ctx.room !== undefined) await this.requireRowLink(ctx, link, f);
      const appSite = this.deps.connection().app?.site ?? null;
      if (appSite !== null && link.site !== appSite) throw new ToolFailure(failure(doc.siteMismatch));
      if (link.kind === "base") throw new ToolFailure(failure(doc.notDoc(f.t.larkTools.types.base)));
      let documentId = link.token;
      let title = "";
      if (link.kind === "wiki") {
        const node = await this.lark(f, () => this.deps.bitable.wikiNode(link.token));
        if (node.objType !== "docx" || node.objToken === "") {
          throw new ToolFailure(failure(doc.notDoc(node.objType === "bitable" ? f.t.larkTools.types.base : f.t.larkTools.types.wiki)));
        }
        documentId = node.objToken;
        title = node.title;
      }
      const [content, fetchedTitle] = await Promise.all([
        this.lark(f, () => this.deps.bitable.docRawContent(documentId)),
        title === "" ? this.deps.bitable.docTitle(documentId).catch(() => "") : Promise.resolve(title),
      ]);
      const heading = doc.heading(fetchedTitle === "" ? documentId : fetchedTitle);
      if (content.trim() === "") return textResult([heading, doc.empty].join("\n"));
      if (content.length <= DOC_INLINE_LIMIT) return textResult([doc.evidence, "", heading, "", content].join("\n"));
      const saved = await this.saveDoc(ctx, doc.fileName(documentId), content);
      return textResult([doc.evidence, "", heading, doc.saved(content.length, saved), "", content.slice(0, DOC_PREVIEW), doc.previewEllipsis].join("\n"));
    });
  }

  // ── 写工具 ────────────────────────────────────────────────────────────────

  /**
   * 写之前的准备（确认卡与执行共用）：登录状态（K22，不能用时不出卡）、看板配置、目标行在接入的表里、参数形状。
   * 字段与取值的校验在预览 / 执行时读 Lark 再做。
   */
  async prepareWrite(
    ctx: ToolSessionContext,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: true; prepared: PreparedLarkWrite } | { ok: false; result: ToolResult; kind: FailureKind }> {
    const f = toolFormat(ctx.locale);
    const reply = f.t.larkTools.reply;
    try {
      this.requireReady(f);
      const config = await this.requireConfig(ctx.remoteProjectId, f);
      const operation = tool === "suduo_lark_record_create" ? "create" : tool === "suduo_lark_record_delete" ? "delete" : "update";
      let recordId: string | null = null;
      if (operation !== "create") {
        const raw = args["record_id"];
        if (raw === undefined || raw === null || raw === "") {
          const external = ctx.external;
          if (operation === "delete" || external === null || external === undefined) throw new ToolFailure(failure(reply.recordRequired));
          if (external.baseToken !== config.baseToken || external.tableId !== config.tableId) throw new ToolFailure(failure(reply.oldTableWrite));
          recordId = external.recordId;
        } else {
          if (typeof raw !== "string" || !ID_PATTERN.test(raw)) throw new ToolFailure(failure(reply.recordIdInvalid(String(raw))));
          recordId = raw;
        }
      }
      let fields: Record<string, unknown> = {};
      if (operation !== "delete") {
        const raw = args["fields"];
        if (raw === null || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length === 0) throw new ToolFailure(failure(reply.fieldsRequired));
        fields = raw as Record<string, unknown>;
      }
      const change: LarkChange = { operation, baseToken: config.baseToken, tableId: config.tableId, recordId, fields };
      return { ok: true, prepared: { change, remoteProjectId: ctx.remoteProjectId, code: await this.codeFor(ctx, config, recordId), config } };
    } catch (error) {
      if (error instanceof ToolFailure) return { ok: false, result: error.result, kind: error.kind };
      return { ok: false, result: failure(reply.boardUnavailable(f.reasonOf(error))), kind: "transient" };
    }
  }

  /**
   * 确认卡上的预览（K10）：5 秒内读当前值。输入不对（行不在表里、字段不存在、取值转换不了）返回 problem：调用方不出卡，
   * 把说明交回 Agent。
   */
  async preview(prepared: PreparedLarkWrite, timeoutMs = LARK_PREVIEW_TIMEOUT_MS): Promise<{ ok: true; preview: LarkChangePreviewDto } | { ok: false; problem: LarkChangeProblem }> {
    return this.deps.executor.preview(prepared.change, { code: prepared.code, timeoutMs });
  }

  /** 输入不对的说明（按会话语言）。 */
  problemText(problem: LarkChangeProblem, f: ToolFormat): string {
    const reply = f.t.larkTools.reply;
    switch (problem.kind) {
      case "record_not_found":
        return reply.recordNotInTable(problem.recordId);
      case "fields_required":
        return reply.fieldsRequired;
      case "too_many_fields":
        return reply.fieldsTooMany(problem.limit);
      case "unknown_field":
        return reply.unknownField(problem.name, problem.names.join(", "));
      case "value":
        return valueProblemText(problem.name, problem.field, problem.problem, f);
    }
  }

  /**
   * 确认卡的预览给运行时（Agent 来问时，K10）：整体 5 秒为限（看板配置、锚点、当前值都算在内），超时照样出卡、写明读不到当前值。
   * 只有 Lark 现在用不了（K22）与参数本身不对时不出卡（skip，由工具调用本身说明）；云端或网络一时出错照样出卡，只是没有预览（X4 复核：
   * 一时的错误不能让调用不问就过去）。
   */
  async cardPreview(
    ctx: ToolSessionContext,
    tool: string,
    args: Record<string, unknown>,
    timeoutMs = LARK_CARD_PREVIEW_TIMEOUT_MS,
  ): Promise<{ skip: true } | { skip: false; larkChange: LarkChangePreviewDto }> {
    const started = this.now();
    let timer: NodeJS.Timeout | null = null;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
      timer.unref?.();
    });
    const work = (async (): Promise<{ skip: true } | { skip: false; larkChange: LarkChangePreviewDto }> => {
      const prepared = await this.prepareWrite(ctx, tool, args);
      if (!prepared.ok) {
        if (prepared.kind === "transient") return { skip: false, larkChange: { ...this.placeholderPreview(ctx, tool, args), previewError: "unreadable" } };
        return { skip: true };
      }
      const preview = await this.preview(prepared.prepared, Math.max(0, timeoutMs - (this.now() - started)));
      if (!preview.ok) return { skip: true };
      return { skip: false, larkChange: preview.preview };
    })();
    try {
      const outcome = await Promise.race([work, timeout]);
      if (outcome !== "timeout") return outcome;
      void work.catch(() => undefined);
      return { skip: false, larkChange: { ...this.placeholderPreview(ctx, tool, args), previewError: "timeout" } };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /** 读不到当前值时卡上显示的内容：哪一行（会话自己的行带标题与短代号）、要写的字段与值、以谁的身份。 */
  placeholderPreview(ctx: ToolSessionContext, tool: string, args: Record<string, unknown>): LarkChangePreviewDto {
    const operation = tool === "suduo_lark_record_create" ? "create" : tool === "suduo_lark_record_delete" ? "delete" : "update";
    const external = ctx.external ?? null;
    const raw = args["record_id"];
    const recordId = operation === "create" ? null : typeof raw === "string" && raw !== "" ? raw : operation === "update" ? (external?.recordId ?? null) : null;
    const own = external !== null && recordId !== null && external.recordId === recordId;
    const fields = operation === "delete" || args["fields"] === null || typeof args["fields"] !== "object" || Array.isArray(args["fields"]) ? {} : (args["fields"] as Record<string, unknown>);
    // 字段类型（日期显示成时间等）按表从缓存里取：会话自己的行用它的表，别的行用缓存里的看板配置（不发请求）。
    const board = own ? null : (this.configs.get(ctx.remoteProjectId)?.board ?? null);
    const change: LarkChange = {
      operation,
      baseToken: board?.baseToken ?? external?.baseToken ?? "",
      tableId: board?.tableId ?? external?.tableId ?? "",
      recordId,
      fields,
    };
    return this.deps.executor.placeholder(change, {
      code: own && external.number !== null ? formatExternalItemNumber("lark", external.number) : null,
      title: own ? external.title : "",
    });
  }

  /**
   * 执行（人确认之后，或本会话已完全同意 / Agent 问过）：以登录者本人的身份写，按表串行；写成后在 SuDuo 记一条写入记录
   * （R16：谁、哪个 Lark 账号、哪个会话、哪一行、改了什么），记录失败只进日志。
   */
  async executeWrite(ctx: ToolSessionContext, prepared: PreparedLarkWrite): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    const reply = f.t.larkTools.reply;
    const unavailable = this.unavailable(f);
    if (unavailable !== null) return unavailable;
    let result: LarkChangeResult;
    try {
      result = await this.deps.executor.apply(prepared.change);
    } catch (error) {
      if (error instanceof LarkChangeInputError) return failure(this.problemText(error.problem, f));
      // 下面几种都是真的去写过、写没写进去说不准：照样丢缓存，看板与详情下次重读（X7 复核）。
      this.afterWrite(prepared.remoteProjectId);
      // 新建遇到「重复提交」：前一次可能已经建了，请人去 Lark 里核对，不要直接重试。
      if (error instanceof LarkWriteUnconfirmedError) return failure(reply.write.unconfirmed(f.t.larkTools.reply.write.duplicateSubmit));
      if (error instanceof LarkApiError) {
        const reason = toApiError(error).render(f.t);
        // 连不上、Lark 没回成功之外的状况：写没写进去说不准，提醒核对、不要直接重试。
        return failure(error.kind === "network" ? reply.write.unconfirmed(reason) : reply.write.failed(reason));
      }
      return failure(reply.write.unconfirmed(f.reasonOf(error)));
    }
    this.afterWrite(prepared.remoteProjectId);
    void this.recordWrite(ctx, prepared, result);
    const who = result.identity?.name ?? this.who();
    const label = this.labelOf(prepared.code, result.title, result.recordId, f);
    const summary = result.fields
      .map((field) => (field.appended === undefined ? `${field.name} = ${field.value === "" ? reply.get.empty : f.truncate(field.value, 200)}` : `${field.name} + ${f.truncate(field.appended, 200)}`))
      .join("; ");
    switch (result.operation) {
      case "update":
        return textResult(reply.write.updated(label, summary, who));
      case "create":
        return textResult(reply.write.created(result.recordId, summary, who));
      case "delete":
        return textResult(reply.write.deleted(label, who));
    }
  }

  // ── 评论（Lark 行评论需求 4.1、4.2） ─────────────────────────────────────────

  /**
   * suduo_lark_comment_list：读一行的评论（未解决的在前、各按时间先后；超过条数只列最近的）。
   * 讨论（房间任务）里只读讨论所属这一行（需求 D4，ADR-0022 读的例外）。
   */
  async commentList(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    const text = f.t.larkTools.reply.comments;
    return this.guard(f, async () => {
      const service = this.requireComments(f);
      const target = await this.commentTarget(ctx, args["record_id"], f);
      const includeSolved = args["include_solved"] !== false;
      const rawLimit = typeof args["limit"] === "number" ? Math.floor(args["limit"]) : COMMENT_LIST_DEFAULT;
      const limit = Math.min(Math.max(rawLimit, 1), COMMENT_LIST_MAX);
      const result = await this.commentsLark(f, () => service.forRecord(target.baseToken, target.recordId));
      const lines = [text.evidence, "", text.heading(this.commentLabel(ctx, target, f), this.who())];
      const open = result.comments.filter((comment) => !comment.solved);
      const listed = includeSolved ? result.comments : open;
      // 认不出属于哪一行的评论（Lark 没告诉 SuDuo 挂在哪一行）：不能说成「没有评论」（独立复核中-2）。
      if (result.comments.length === 0 && result.unattributed > 0) lines.push(text.unattributedOnly(result.unattributed));
      else if (result.comments.length === 0) lines.push(text.none);
      else if (listed.length === 0) lines.push(text.noneOpen(result.comments.length - open.length));
      else {
        // 超出条数时只列最近的（按评论时间），列出的仍按未解决在前、时间先后。
        const recent = new Set([...listed].sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt)).slice(0, limit).map((comment) => comment.id));
        const shown = listed.filter((comment) => recent.has(comment.id));
        lines.push(text.summary(result.comments.length, open.length, shown.length));
        for (const comment of shown) {
          const [first, ...replies] = comment.replies;
          lines.push(text.comment(comment.id, this.authorText(comment.author, f), this.timeText(comment.createdAt ?? first?.createdAt ?? null, f), comment.solved));
          if (first !== undefined) lines.push(text.body(this.plain(first, f)));
          for (const reply of replies) lines.push(text.reply(this.authorText(reply.author, f), this.timeText(reply.createdAt, f), this.plain(reply, f)));
        }
      }
      if (result.comments.length > 0 && result.unattributed > 0) lines.push(text.unattributed(result.unattributed));
      if (!result.namesAvailable) lines.push(text.namesUnavailable);
      if (result.truncated) lines.push(text.truncatedBase);
      return textResult(lines.join("\n"));
    });
  }

  /**
   * 发评论之前的准备（确认卡与执行共用）：登录状态（不能用时不出卡，K22）、正文、回复哪条、目标行。
   * 目标行不给就是会话自己的行（可能在换表前的旧表里，评论不依赖字段对应，照样能发）；给了就是现在接入的表里的那一行。
   */
  async prepareComment(
    ctx: ToolSessionContext,
    args: Record<string, unknown>,
  ): Promise<{ ok: true; prepared: PreparedLarkComment } | { ok: false; result: ToolResult; kind: FailureKind }> {
    const f = toolFormat(ctx.locale);
    const reply = f.t.larkTools.reply;
    try {
      this.requireReady(f);
      this.requireComments(f);
      const body = typeof args["text"] === "string" ? args["text"].trim() : "";
      if (body === "") throw new ToolFailure(failure(reply.commentWrite.textRequired));
      if ([...body].length > LARK_COMMENT_TEXT_MAX) throw new ToolFailure(failure(reply.commentWrite.textTooLong(LARK_COMMENT_TEXT_MAX)));
      const rawReply = args["reply_to"];
      let replyTo: string | null = null;
      if (rawReply !== undefined && rawReply !== null && rawReply !== "") {
        if (typeof rawReply !== "string" || !ID_PATTERN.test(rawReply)) throw new ToolFailure(failure(reply.commentWrite.replyToInvalid(String(rawReply))));
        replyTo = rawReply;
      }
      const raw = args["record_id"];
      const external = ctx.external ?? null;
      let target: { baseToken: string; tableId: string; recordId: string; current: boolean };
      let viewId: string | null = null;
      if (raw === undefined || raw === null || raw === "") {
        if (external === null) throw new ToolFailure(failure(reply.recordRequired));
        target = { baseToken: external.baseToken, tableId: external.tableId, recordId: external.recordId, current: true };
        const config = await this.config(ctx.remoteProjectId).catch(() => null);
        if (config !== null && config.baseToken === target.baseToken && config.tableId === target.tableId) viewId = config.viewId;
      } else {
        if (typeof raw !== "string" || !ID_PATTERN.test(raw)) throw new ToolFailure(failure(reply.recordIdInvalid(raw === null ? "" : String(raw))));
        const config = await this.requireConfig(ctx.remoteProjectId, f);
        const current = external !== null && external.recordId === raw && external.baseToken === config.baseToken && external.tableId === config.tableId;
        target = { baseToken: config.baseToken, tableId: config.tableId, recordId: raw, current };
        viewId = config.viewId;
      }
      const code = target.current && external !== null && external.number !== null ? formatExternalItemNumber("lark", external.number) : await this.codeForRecord(ctx, target);
      return {
        ok: true,
        prepared: {
          remoteProjectId: ctx.remoteProjectId,
          ...target,
          viewId,
          text: body,
          replyTo,
          code,
          title: target.current && external !== null ? external.title : "",
        },
      };
    } catch (error) {
      if (error instanceof ToolFailure) return { ok: false, result: error.result, kind: error.kind };
      return { ok: false, result: failure(reply.boardUnavailable(f.reasonOf(error))), kind: "transient" };
    }
  }

  /**
   * 发评论的确认卡内容（需求 4.2）：哪一行（别的行读一下标题）、回复哪条（作者、时间、开头一段）、正文、以谁的身份。
   * 回复的评论找不到、已解决、不在这一行：输入不对，不出卡（ok: false，说明交回 Agent）。读不到那条评论（网络等）照样出卡、写明。
   */
  async previewComment(ctx: ToolSessionContext, prepared: PreparedLarkComment): Promise<{ ok: true; preview: LarkCommentPreviewDto } | { ok: false; result: ToolResult }> {
    const f = toolFormat(ctx.locale);
    const problem = await this.replyProblem(prepared, f);
    if (problem.kind === "invalid") return { ok: false, result: problem.result };
    let title = prepared.title;
    if (title === "") {
      // 别的行：读一下标题，也核对这一行在表里（独立复核低-9；同改行的写工具）。读不到别的原因照样出卡。
      try {
        title = (await this.deps.board.record(ctx.remoteProjectId, prepared.recordId, { baseToken: prepared.baseToken, tableId: prepared.tableId })).title;
      } catch (error) {
        if (error instanceof ApiError && error.code === "LARK_NOT_FOUND") return { ok: false, result: failure(f.t.larkTools.reply.recordNotInTable(prepared.recordId)) };
        title = "";
      }
    }
    return { ok: true, preview: this.commentPreview(prepared, title, problem.kind === "ok" ? problem : null, f) };
  }

  /** 兜底卡出卡前的预览，同样限 5 秒（独立复核低-4）：超时照样出卡，写明读不到被回复的评论、不写别的行的标题。 */
  async previewCommentWithin(
    ctx: ToolSessionContext,
    prepared: PreparedLarkComment,
    timeoutMs = LARK_CARD_PREVIEW_TIMEOUT_MS,
  ): Promise<{ ok: true; preview: LarkCommentPreviewDto } | { ok: false; result: ToolResult }> {
    let timer: NodeJS.Timeout | null = null;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
      timer.unref?.();
    });
    const work = this.previewComment(ctx, prepared);
    try {
      const outcome = await Promise.race([work, timeout]);
      if (outcome !== "timeout") return outcome;
      void work.catch(() => undefined);
      return { ok: true, preview: this.commentPreview(prepared, prepared.title, null, toolFormat(ctx.locale)) };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * Agent 来问时的确认卡补充（同 cardPreview，整体 5 秒）：Lark 用不了、参数不对时不出卡；云端或网络一时出错、超时照样出卡，
   * 只是少了标题或被回复评论的内容。
   */
  async commentCardPreview(
    ctx: ToolSessionContext,
    args: Record<string, unknown>,
    timeoutMs = LARK_CARD_PREVIEW_TIMEOUT_MS,
  ): Promise<{ skip: true } | { skip: false; larkComment: LarkCommentPreviewDto }> {
    let timer: NodeJS.Timeout | null = null;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
      timer.unref?.();
    });
    const f = toolFormat(ctx.locale);
    const work = (async (): Promise<{ skip: true } | { skip: false; larkComment: LarkCommentPreviewDto }> => {
      const prepared = await this.prepareComment(ctx, args);
      if (!prepared.ok) return prepared.kind === "transient" ? { skip: false, larkComment: this.placeholderComment(ctx, args, f) } : { skip: true };
      const preview = await this.previewComment(ctx, prepared.prepared);
      return preview.ok ? { skip: false, larkComment: preview.preview } : { skip: true };
    })();
    try {
      const outcome = await Promise.race([work, timeout]);
      if (outcome !== "timeout") return outcome;
      void work.catch(() => undefined);
      return { skip: false, larkComment: this.placeholderComment(ctx, args, f) };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * 发评论（人确认之后，或本会话已完全同意 / Agent 问过）：以登录者本人的身份。没有视图时取表的第一个视图（Lark 发评论要带）。
   * 不另记写入记录：评论在 Lark 里本来就带作者与时间（需求 D3）。
   */
  async executeComment(ctx: ToolSessionContext, prepared: PreparedLarkComment): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    const reply = f.t.larkTools.reply;
    const unavailable = this.unavailable(f);
    if (unavailable !== null) return unavailable;
    const service = this.deps.comments;
    if (service === undefined) return failure(reply.notConfigured);
    const problem = await this.replyProblem(prepared, f);
    if (problem.kind === "invalid") return problem.result;
    let viewId: string | null;
    try {
      viewId = await service.viewFor(prepared.baseToken, prepared.tableId, prepared.viewId);
    } catch (error) {
      return failure(reply.write.failed(this.commentErrorText(error, f)));
    }
    if (viewId === null) return failure(reply.commentWrite.noView);
    try {
      const created = await service.create({ baseToken: prepared.baseToken, tableId: prepared.tableId, recordId: prepared.recordId, viewId, text: prepared.text, replyTo: prepared.replyTo });
      const label = this.labelOf(prepared.code, prepared.title, prepared.recordId, f);
      this.log({ event: "suduo.lark.comment_posted", sessionId: ctx.sessionId, reply: prepared.replyTo !== null });
      if (prepared.replyTo !== null) {
        const author = problem.kind === "ok" ? this.authorText(problem.target.author, f) : reply.comments.someone;
        return textResult(reply.commentWrite.replied(label, author, this.who()));
      }
      return textResult(reply.commentWrite.created(label, this.who(), created.commentId));
    } catch (error) {
      const reason = this.commentErrorText(error, f);
      // 连不上：发没发出去说不准，提醒去 Lark 核对、不要直接重发。
      return failure(error instanceof LarkApiError && error.kind === "network" ? reply.write.unconfirmed(reason) : reply.write.failed(reason));
    }
  }

  /** 读不到当前内容时卡上显示的：哪一行（会话自己的行带标题与短代号）、正文、以谁的身份；回复的评论写「读不到」。 */
  placeholderComment(ctx: ToolSessionContext, args: Record<string, unknown>, f: ToolFormat): LarkCommentPreviewDto {
    const external = ctx.external ?? null;
    const raw = args["record_id"];
    const recordId = typeof raw === "string" && raw !== "" ? raw : (external?.recordId ?? "");
    const own = external !== null && external.recordId === recordId;
    const replyTo = typeof args["reply_to"] === "string" && args["reply_to"] !== "" ? args["reply_to"] : null;
    const prepared: PreparedLarkComment = {
      remoteProjectId: ctx.remoteProjectId,
      baseToken: external?.baseToken ?? "",
      tableId: external?.tableId ?? "",
      recordId,
      viewId: null,
      text: typeof args["text"] === "string" ? args["text"].trim() : "",
      replyTo,
      code: own && external.number !== null ? formatExternalItemNumber("lark", external.number) : null,
      title: own ? external.title : "",
      current: own,
    };
    return this.commentPreview(prepared, prepared.title, null, f);
  }

  /** 读评论、发评论的目标行：讨论里只认讨论所属这一行；会话里同读一行（不给就是会话自己的行）。 */
  private async commentTarget(ctx: ToolSessionContext, raw: unknown, f: ToolFormat): Promise<{ baseToken: string; tableId: string; recordId: string; current: boolean }> {
    if (ctx.room === undefined) {
      this.requireReady(f);
      return await this.readTarget(ctx, raw, f);
    }
    this.requireReady(f, ctx);
    const room = f.t.larkTools.reply.room;
    const external = ctx.external;
    if (external === null || external === undefined) throw new ToolFailure(failure(room.targetUnknown));
    if (raw !== undefined && raw !== null && raw !== "" && raw !== external.recordId) throw new ToolFailure(failure(room.commentsThisRowOnly));
    await this.requireRoomScope(ctx, external, f);
    return { baseToken: external.baseToken, tableId: external.tableId, recordId: external.recordId, current: true };
  }

  /**
   * 回复的那条评论有没有问题：找不到、已解决算输入不对（Lark 不能回复已解决的）；读不到（网络、评论太多只读了一部分）不挡。
   * 不在这一行上、认不出在哪一行：只在卡上告知，照样可以回复（独立复核低-2，ADR-0004）。
   */
  private async replyProblem(
    prepared: PreparedLarkComment,
    f: ToolFormat,
  ): Promise<
    | { kind: "none" }
    | { kind: "unreadable" }
    | { kind: "ok"; target: LarkCommentDto; location: "this" | "other" | "unknown"; otherRecordId: string | null }
    | { kind: "invalid"; result: ToolResult }
  > {
    if (prepared.replyTo === null) return { kind: "none" };
    const text = f.t.larkTools.reply.commentWrite;
    const service = this.deps.comments;
    if (service === undefined) return { kind: "unreadable" };
    let lookup: Awaited<ReturnType<LarkCommentService["find"]>>;
    try {
      lookup = await service.find(prepared.baseToken, prepared.replyTo);
    } catch {
      return { kind: "unreadable" };
    }
    const found = lookup.found;
    if (found === null) return lookup.truncated ? { kind: "unreadable" } : { kind: "invalid", result: failure(text.replyToMissing(prepared.replyTo)) };
    if (found.comment.solved) return { kind: "invalid", result: failure(text.replyToSolved) };
    const location = found.recordId === null ? "unknown" : found.recordId === prepared.recordId ? "this" : "other";
    return { kind: "ok", target: found.comment, location, otherRecordId: location === "other" ? found.recordId : null };
  }

  private commentPreview(
    prepared: PreparedLarkComment,
    title: string,
    reply: { target: LarkCommentDto; location: "this" | "other" | "unknown"; otherRecordId: string | null } | null,
    f: ToolFormat,
  ): LarkCommentPreviewDto {
    const target = reply?.target ?? null;
    const first = target?.replies[0];
    const chars = [...prepared.text];
    const connection = this.deps.connection();
    return {
      record: { recordId: prepared.recordId, title, code: prepared.code },
      replyTo:
        prepared.replyTo === null
          ? null
          : target === null || reply === null
            ? { commentId: prepared.replyTo, author: null, createdAt: null, excerpt: "", unreadable: true }
            : {
                commentId: prepared.replyTo,
                author: target.author.name,
                createdAt: target.createdAt ?? first?.createdAt ?? null,
                excerpt: first === undefined ? "" : f.truncate(this.plain(first, f), COMMENT_EXCERPT_MAX),
                ...(reply.location === "this" ? {} : { location: reply.location }),
                ...(reply.otherRecordId === null ? {} : { otherRecordId: reply.otherRecordId }),
              },
      text: chars.length > LARK_COMMENT_PREVIEW_TEXT_MAX ? chars.slice(0, LARK_COMMENT_PREVIEW_TEXT_MAX).join("") : prepared.text,
      ...(chars.length > LARK_COMMENT_PREVIEW_TEXT_MAX ? { textClipped: true as const } : {}),
      // 登录时没授予「添加评论」：同意后多半会失败，卡上提醒（只告知，独立复核低-8）。
      ...(connection.kind === "signed_in" && connection.missingScopes.includes("docs:document.comment:create") ? { scopeMissing: true as const } : {}),
      identity: connection.user === null ? null : { name: this.who() },
    };
  }

  private requireComments(f: ToolFormat): Pick<LarkCommentService, "forRecord" | "find" | "viewFor" | "create"> {
    const service = this.deps.comments;
    if (service === undefined) throw new ToolFailure(failure(f.t.larkTools.reply.notConfigured), "unavailable");
    return service;
  }

  /** 读评论失败的说明：缺评论权限时讲清怎么办（需求 D5）。 */
  private async commentsLark<T>(f: ToolFormat, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof LarkApiError) throw new ToolFailure(failure(this.commentErrorText(error, f)));
      throw error;
    }
  }

  private commentErrorText(error: unknown, f: ToolFormat): string {
    if (error instanceof LarkApiError) {
      if (error.kind === "permission" && error.code !== null && SCOPE_ERROR_CODES.has(error.code)) return f.t.larkTools.reply.comments.scopeMissing;
      // 评论不存在（回复的评论刚被删了）：不用看板「表 / 行不存在」的说法（独立复核低-10）。
      if (error.code === COMMENT_NOT_FOUND_CODE) return f.t.larkTools.reply.commentWrite.commentGone;
      return toApiError(error).render(f.t);
    }
    return f.reasonOf(error);
  }

  private commentLabel(ctx: ToolSessionContext, target: { recordId: string; current: boolean }, f: ToolFormat): string {
    const external = ctx.external ?? null;
    if (target.current && external !== null) {
      const code = external.number === null ? "" : formatExternalItemNumber("lark", external.number);
      return f.targetLabel(code, external.title.trim() === "" ? f.t.larkTools.card.noTitle : external.title).trim();
    }
    return target.recordId;
  }

  private authorText(author: LarkCommentAuthorDto | null, f: ToolFormat): string {
    const text = f.t.larkTools.reply.comments;
    const name = author?.name ?? text.someone;
    return author?.isMe === true ? text.me(name) : name;
  }

  private timeText(iso: string | null, f: ToolFormat): string {
    return iso === null ? f.t.larkTools.reply.comments.noTime : formatTime(iso);
  }

  private plain(reply: Pick<LarkCommentReplyDto, "segments" | "hasImages">, f: ToolFormat): string {
    const text = f.t.larkTools.reply.comments;
    return commentPlainText(reply, { someone: text.someone, image: text.image }).replace(/\s*\n\s*/gu, " ");
  }

  /** 别的行的锚点短代号（查不到就没有）。 */
  private async codeForRecord(ctx: ToolSessionContext, target: { baseToken: string; tableId: string; recordId: string }): Promise<string | null> {
    const config = await this.config(ctx.remoteProjectId).catch(() => null);
    if (config === null || config.baseToken !== target.baseToken || config.tableId !== target.tableId) return null;
    return await this.codeFor(ctx, config, target.recordId);
  }

  // ── 内部 ──────────────────────────────────────────────────────────────────

  /** 写过（成了或说不准）：丢掉整表缓存，并通知丢掉这个项目的看板缓存。 */
  private afterWrite(remoteProjectId: string): void {
    this.dropped += 1;
    this.rows.clear();
    this.deps.afterWrite?.(remoteProjectId);
  }

  private async readRecord(ctx: ToolSessionContext, target: { baseToken: string; tableId: string; recordId: string; current: boolean }, f: ToolFormat, asRequirement: boolean): Promise<ToolResult> {
    const reply = f.t.larkTools.reply;
    let record: LarkRecordDto;
    try {
      record = await this.deps.board.record(ctx.remoteProjectId, target.recordId, { baseToken: target.baseToken, tableId: target.tableId });
    } catch (error) {
      if (target.current && ctx.external !== undefined && ctx.external !== null) {
        return failure(reply.get.currentUnavailable(reasonText(error, f), ctx.external.title, null));
      }
      if (error instanceof ApiError && error.code === "LARK_NOT_FOUND") return failure(reply.recordNotInTable(target.recordId));
      throw error;
    }
    const code = record.externalItem === null ? null : formatExternalItemNumber(record.externalItem.source, record.externalItem.number);
    const title = record.title.trim() === "" ? f.t.larkTools.card.noTitle : record.title;
    const roles = record.fromCurrentTable ? await this.rolesFor(ctx.remoteProjectId, f) : new Map<string, string>();
    const lines = [
      f.evidenceNote,
      "",
      reply.get.heading(f.targetLabel(code ?? "", title).trim()),
      reply.get.readAs(this.who()),
      code === null ? reply.get.noAnchor : reply.get.anchor(code),
      f.t.larkTools.card.location(f.t.lark.sites[record.site], record.baseToken, record.tableId, record.recordId),
    ];
    if (!record.fromCurrentTable) lines.push(reply.get.fromOldTable);
    lines.push("", reply.get.fieldsHeading);
    for (const field of record.fields) {
      lines.push(reply.get.fieldLine(field.name, roles.get(field.id) ?? null, f.truncate(field.cell.text, FIELD_TEXT_LIMIT)));
    }
    if (record.sharedUrl !== null) lines.push("", reply.get.openInLark(record.sharedUrl));
    if (asRequirement) lines.push("", f.t.larkTools.reply.elsewhere);
    return textResult(lines.join("\n"));
  }

  /** 读的目标行：给了 record_id 就是接入的表里的那一行；没给时是会话自己的行（可能在换表前的旧表里）。 */
  private async readTarget(ctx: ToolSessionContext, raw: unknown, f: ToolFormat): Promise<{ baseToken: string; tableId: string; recordId: string; current: boolean }> {
    const reply = f.t.larkTools.reply;
    if (raw === undefined || raw === null || raw === "") {
      const external = ctx.external;
      if (external === null || external === undefined) throw new ToolFailure(failure(reply.recordRequired));
      return { baseToken: external.baseToken, tableId: external.tableId, recordId: external.recordId, current: true };
    }
    if (typeof raw !== "string" || !ID_PATTERN.test(raw)) throw new ToolFailure(failure(reply.recordIdInvalid(String(raw))));
    const config = await this.requireConfig(ctx.remoteProjectId, f);
    const external = ctx.external;
    const current = external !== null && external !== undefined && external.recordId === raw && external.baseToken === config.baseToken && external.tableId === config.tableId;
    return { baseToken: config.baseToken, tableId: config.tableId, recordId: raw, current };
  }

  private requireReady(f: ToolFormat, ctx?: Pick<ToolSessionContext, "room">): void {
    const unavailable = this.unavailable(f, ctx);
    if (unavailable !== null) throw new ToolFailure(unavailable, "unavailable");
  }

  /**
   * 讨论里读文档的范围（K12）：这个链接要在讨论所属那一行的链接字段里（按文档 / 知识库的 token 比，不看查询串）。
   * 不是范围外的拒绝式守卫：这是房间凭据边界（ADR-0022）划定的读取范围，不在范围里就说明能读哪些。
   */
  private async requireRowLink(ctx: ToolSessionContext, link: { kind: string; token: string }, f: ToolFormat): Promise<void> {
    const room = f.t.larkTools.reply.room;
    const external = ctx.external;
    if (external === null || external === undefined) throw new ToolFailure(failure(room.targetUnknown));
    await this.requireRoomScope(ctx, external, f);
    let record: LarkRecordDto;
    try {
      record = await this.deps.board.record(ctx.remoteProjectId, external.recordId, { baseToken: external.baseToken, tableId: external.tableId });
    } catch (error) {
      throw new ToolFailure(failure(room.docRowUnreadable(reasonText(error, f))));
    }
    const linked = record.links
      .map((candidate) => ({ candidate, parsed: parseLarkLink(candidate.url) }))
      .filter(({ parsed }) => parsed.kind === "docx" || parsed.kind === "wiki");
    if (linked.some(({ parsed }) => parsed.kind === link.kind && parsed.token === link.token)) return;
    throw new ToolFailure(failure(linked.length === 0 ? room.docNoLinks : room.docNotLinked(linked.map(({ candidate }) => room.docLinkLine(candidate.fieldName, candidate.url)).join("\n"))));
  }

  private async requireConfig(projectId: string, f: ToolFormat): Promise<ProjectExternalBoardDto> {
    const board = await this.config(projectId).catch((error: unknown) => {
      throw new ToolFailure(failure(f.t.larkTools.reply.boardUnavailable(f.reasonOf(error))), "transient");
    });
    if (board === null) throw new ToolFailure(failure(f.t.larkTools.reply.boardMissing));
    return board;
  }

  /** 项目的看板配置（30 秒缓存）。 */
  async config(projectId: string): Promise<ProjectExternalBoardDto | null> {
    return (await this.boardInfo(projectId)).board;
  }

  /**
   * 讨论里读这一行的范围（ADR-0022 读的有限例外，X5 复核 H1）：只读本项目接着的看板上、或本项目接过的表里的行；
   * 项目已断开 Lark 看板时不读。锚点的 base / table 是谁都能建的，不能拿它当范围——否则任何成员都能借所有者的 Lark 身份读别的表。
   * 云端或网络一时出错时按「不在范围里」处理（宁可这次不读）。
   */
  async inRoomScope(projectId: string, baseToken: string, tableId: string): Promise<boolean> {
    const info = await this.boardInfo(projectId).catch(() => null);
    if (info === null || info.board === null) return false;
    if (info.board.baseToken === baseToken && info.board.tableId === tableId) return true;
    return info.knownTables.some((table) => table.baseToken === baseToken && table.tableId === tableId);
  }

  private async boardInfo(projectId: string): Promise<{ board: ProjectExternalBoardDto | null; knownTables: Array<{ baseToken: string; tableId: string }> }> {
    const cached = this.configs.get(projectId);
    if (cached !== undefined && this.now() - cached.at < CONFIG_TTL_MS) return cached;
    const dropped = this.dropped;
    const response = await this.deps.remote.getExternalBoard(projectId);
    const entry = { at: this.now(), board: response.board, knownTables: response.knownTables ?? [] };
    if (dropped === this.dropped) this.configs.set(projectId, entry);
    return entry;
  }

  /** 讨论里这一行不在范围里时回给 Agent 的说明。 */
  private async requireRoomScope(ctx: ToolSessionContext, external: ExternalToolTarget, f: ToolFormat): Promise<void> {
    if (ctx.room === undefined) return;
    if (!(await this.inRoomScope(ctx.remoteProjectId, external.baseToken, external.tableId))) {
      throw new ToolFailure(failure(f.t.larkTools.reply.room.outOfScope));
    }
  }

  private async tableRows(config: ProjectExternalBoardDto): Promise<{ fields: LarkFieldDto[]; records: LarkRecordRaw[]; truncated: boolean }> {
    const key = `${this.deps.connection().user?.openId ?? ""}|${config.baseToken}|${config.tableId}`;
    const cached = this.rows.get(key);
    if (cached !== undefined && this.now() - cached.at < ROWS_TTL_MS) return cached;
    const dropped = this.dropped;
    const [fields, search] = await Promise.all([
      this.deps.bitable.fields(config.baseToken, config.tableId),
      this.deps.bitable.search(config.baseToken, config.tableId, { viewId: null, limit: ROWS_LIMIT }),
    ]);
    const value = { at: this.now(), fields, records: search.records, truncated: search.truncated };
    if (dropped === this.dropped) this.rows.set(key, value);
    return value;
  }

  private async rolesFor(projectId: string, f: ToolFormat): Promise<Map<string, string>> {
    const config = await this.config(projectId).catch(() => null);
    return config === null ? new Map() : roleMap(config.fieldMapping, f);
  }

  /** 这一行的锚点短代号：会话自己的行直接有；别的行查一下已有的锚点（查不到就没有，不影响写）。 */
  private async codeFor(ctx: ToolSessionContext, config: ProjectExternalBoardDto, recordId: string | null): Promise<string | null> {
    if (recordId === null) return null;
    const external = ctx.external;
    if (external !== null && external !== undefined && external.recordId === recordId && external.number !== null) return formatExternalItemNumber("lark", external.number);
    // 锚点清单按（项目、表）缓存 30 秒（出卡前要快，X4 复核）；查不到就不写短代号。
    const key = `${ctx.remoteProjectId}|${config.baseToken}|${config.tableId}`;
    const cached = this.items.get(key);
    let items = cached !== undefined && this.now() - cached.at < ITEMS_TTL_MS ? cached.items : null;
    if (items === null) {
      const dropped = this.dropped;
      items = (await this.deps.remote.listExternalItems(ctx.remoteProjectId, { baseToken: config.baseToken, tableId: config.tableId }).catch(() => null))?.items ?? null;
      if (items !== null && dropped === this.dropped) this.items.set(key, { at: this.now(), items });
    }
    const item = items?.find((candidate) => candidate.recordId === recordId) ?? null;
    return item === null ? null : formatExternalItemNumber(item.source, item.number);
  }

  /** 写入记录（R16）：目标行还没有锚点就先按（base、table、record）合并出一个（技术设计 4.3）。失败只记日志。 */
  private async recordWrite(ctx: ToolSessionContext, prepared: PreparedLarkWrite, result: LarkChangeResult): Promise<void> {
    const identity = result.identity;
    if (identity === null || identity.openId === "") {
      this.log({ event: "suduo.lark.write_record_skipped", sessionId: ctx.sessionId, reason: "no lark identity" });
      return;
    }
    try {
      const external = ctx.external;
      const config = prepared.config;
      // 目标行还没有锚点就先合并出一个（技术设计 4.3）。删除也一样：删掉的行在 SuDuo 留一个短代号与写入记录，事后查得到是谁、
      // 在哪个会话删的（X4 复核定：可追溯比少一个锚点更重要）。
      const itemId =
        external !== null && external !== undefined && external.recordId === result.recordId && external.tableId === config.tableId && external.baseToken === config.baseToken
          ? external.externalItemId
          : (
              await this.deps.remote.ensureExternalItem(prepared.remoteProjectId, {
                source: "lark",
                site: config.site,
                baseToken: config.baseToken,
                tableId: config.tableId,
                recordId: result.recordId,
                url: config.url,
                title: result.title,
              })
            ).id;
      // 可能刚建了锚点：清掉这张表的锚点清单缓存，下一张卡就显示 LK-n。
      this.items.delete(`${prepared.remoteProjectId}|${config.baseToken}|${config.tableId}`);
      await this.deps.remote.recordExternalWrite(itemId, {
        operation: result.operation,
        recordId: result.recordId,
        // 追加只记追加的那段（「+ …」）：整段新值可能很长，云端截到 1000 字后就看不到追加了什么（X4 复核）。
        fields: result.fields.slice(0, 50).map((field) => ({ name: field.name, value: field.appended === undefined ? field.value : `+ ${field.appended}` })),
        larkUser: { openId: identity.openId, name: identity.name },
        origin: { kind: "session", ref: ctx.sessionId },
      });
      this.log({ event: "suduo.lark.write_recorded", sessionId: ctx.sessionId, operation: result.operation });
    } catch (error) {
      this.log({ event: "suduo.lark.write_record_failed", sessionId: ctx.sessionId, reason: error instanceof ApiError ? error.code : error instanceof Error ? error.name : "unknown" });
    }
  }

  /** 交回 Agent 的「以谁的身份」。 */
  private who(): string {
    return this.deps.connection().user?.name ?? "?";
  }

  private labelOf(code: string | null, title: string, recordId: string, f: ToolFormat): string {
    const shown = title.trim() === "" ? recordId : title;
    return f.targetLabel(code ?? "", shown).trim();
  }

  /** Lark 文档存到会话的需求文件夹（从 Lark 行开的会话）或 `.suduo/lark-docs/`；返回相对项目目录的路径。 */
  private async saveDoc(ctx: ToolSessionContext, fileName: string, content: string): Promise<string> {
    const root = ctx.projectRoot;
    const external = ctx.external;
    let absolute: string;
    if (external !== null && external !== undefined && external.number !== null) {
      const dir = materialsDir(await resolveRequirementDir(root, { number: external.number, title: external.title, code: formatExternalItemNumber("lark", external.number) }));
      absolute = dir.absolutePath;
    } else {
      await ensureSuDuoDir(root);
      absolute = join(root, SUDUO_DIR, LARK_DOCS_DIR);
    }
    await assertWritableInsideProject(root, absolute);
    await mkdir(absolute, { recursive: true, mode: 0o700 });
    const target = join(absolute, fileName);
    const staging = `${target}.${randomUUID()}.part`;
    await writeFile(staging, content, { mode: 0o600 });
    await rename(staging, target);
    return relative(root, target);
  }

  private async lark<T>(f: ToolFormat, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof LarkApiError) throw new ToolFailure(failure(toApiError(error).render(f.t)));
      throw error;
    }
  }

  private async guard(f: ToolFormat, work: () => Promise<ToolResult>): Promise<ToolResult> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ToolFailure) return error.result;
      if (error instanceof LarkApiError) return failure(toApiError(error).render(f.t));
      if (error instanceof ApiError) return failure(error.render(f.t));
      return f.unavailable(f.t.toolReply.what.neededInfo, error);
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private log(line: Record<string, unknown>): void {
    this.deps.log?.(line);
  }
}

/** 看板上的角色（字段 id → 角色名）。 */
function roleMap(mapping: ExternalFieldMapping, f: ToolFormat): Map<string, string> {
  const roles = f.t.larkTools.roles;
  const map = new Map<string, string>();
  const add = (id: string | null, role: string) => {
    if (id !== null && id !== "" && !map.has(id)) map.set(id, role);
  };
  add(mapping.title, roles.title);
  add(mapping.column, roles.column);
  add(mapping.priority, roles.priority);
  add(mapping.assignee, roles.assignee);
  for (const id of mapping.tags) add(id, roles.tags);
  for (const id of mapping.links) add(id, roles.links);
  for (const id of mapping.sections) add(id, roles.sections);
  return map;
}

/** 搜索结果一行：标题与分列、优先级、负责人。 */
function mapSummary(row: LarkRecordRaw, mapping: ExternalFieldMapping, fields: readonly LarkFieldDto[]): { title: string; details: string[] } {
  const byId = new Map(fields.map((field) => [field.id, field]));
  const text = (id: string | null) => {
    if (id === null || id === "") return "";
    const field = byId.get(id);
    return field === undefined ? "" : (larkCell(row.fields[field.name], field)?.text ?? "");
  };
  const primary = fields.find((field) => field.isPrimary);
  const title = text(mapping.title) || (primary === undefined ? "" : (larkCell(row.fields[primary.name], primary)?.text ?? ""));
  return { title, details: [text(mapping.column), text(mapping.priority), text(mapping.assignee)].filter((part) => part !== "") };
}

export function typeName(type: number, f: ToolFormat): string {
  const types = f.t.larkTools.types;
  switch (type) {
    case LARK_FIELD_TYPES.text:
      return types.text;
    case LARK_FIELD_TYPES.number:
      return types.number;
    case LARK_FIELD_TYPES.singleSelect:
      return types.singleSelect;
    case LARK_FIELD_TYPES.multiSelect:
      return types.multiSelect;
    case LARK_FIELD_TYPES.dateTime:
      return types.dateTime;
    case LARK_FIELD_TYPES.checkbox:
      return types.checkbox;
    case LARK_FIELD_TYPES.user:
      return types.user;
    case LARK_FIELD_TYPES.phone:
      return types.phone;
    case LARK_FIELD_TYPES.url:
      return types.url;
    case LARK_FIELD_TYPES.attachment:
      return types.attachment;
    case LARK_FIELD_TYPES.singleLink:
    case LARK_FIELD_TYPES.duplexLink:
      return types.link;
    case LARK_FIELD_TYPES.lookup:
      return types.lookup;
    case LARK_FIELD_TYPES.formula:
      return types.formula;
    case LARK_FIELD_TYPES.location:
      return types.location;
    case LARK_FIELD_TYPES.groupChat:
      return types.groupChat;
    case LARK_FIELD_TYPES.createdTime:
    case LARK_FIELD_TYPES.modifiedTime:
    case LARK_FIELD_TYPES.createdUser:
    case LARK_FIELD_TYPES.modifiedUser:
    case LARK_FIELD_TYPES.autoNumber:
      return types.auto;
    default:
      return types.other;
  }
}

function valueProblemText(name: string, field: LarkFieldDto, problem: LarkWriteProblem, f: ToolFormat): string {
  const reply = f.t.larkTools.reply;
  const expected = reply.expected;
  const options = field.options.map((option) => option.name).join(", ");
  switch (problem.kind) {
    case "unsupported":
      return reply.unsupportedType(name, typeName(problem.type, f));
    case "unknownOption":
      return reply.invalidValue(name, expected.unknownOption(problem.value, options));
    case "invalid": {
      const text =
        problem.expected === "singleSelect"
          ? expected.singleSelect(options)
          : problem.expected === "multiSelect"
            ? expected.multiSelect(options)
            : expected[problem.expected];
      return reply.invalidValue(name, text);
    }
  }
}

function timeOf(iso: string | null): number {
  return iso === null ? 0 : Date.parse(iso);
}

function textOf(result: ToolResult): string {
  return result.contentItems.map((item) => (item.type === "inputText" ? item.text : "")).join(" ");
}

function reasonText(error: unknown, f: ToolFormat): string {
  if (error instanceof LarkApiError) return toApiError(error).render(f.t);
  return f.reasonOf(error);
}
