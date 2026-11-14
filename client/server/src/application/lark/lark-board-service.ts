import {
  LARK_BOARD_MAX_RECORDS,
  type LarkBoardColumnDto,
  type LarkBoardDto,
  type LarkAssigneeKind,
  type LarkBoardRecordDto,
  type LarkCellDto,
  type LarkFieldDto,
  type LarkInspectDto,
  type LarkMappingIssueDto,
  type LarkOptionValueDto,
  type LarkRecordDto,
  type LarkRecordLinkDto,
  type LarkRecordSectionDto,
  type LarkSite,
  type LarkTableDto,
  type LarkViewDto,
  type LarkRecordCells,
  type LarkReloginReason,
  type LarkAppErrorReason,
} from "@suduo/client-contracts";
import {
  EXTERNAL_ITEM_TITLE_MAX,
  type ExternalFieldMapping,
  type ExternalItemDto,
  type GetProjectExternalBoardResponse,
  type ListExternalItemsQuery,
  type ListExternalItemsResponse,
  type ProjectExternalBoardDto,
} from "@suduo/cloud-contracts";
import { ApiError, type ErrorText } from "../api-error.js";
import { LarkApiError } from "../../infrastructure/lark/lark-errors.js";
import type { LarkBitable, LarkRecordRaw } from "../../infrastructure/lark/lark-bitable.js";
import { larkLinkTarget, parseLarkLink } from "../../infrastructure/lark/lark-url.js";
import { cellNames, cellOptions, LARK_FIELD_TYPES, larkCell } from "../../infrastructure/lark/lark-values.js";

/** 看板与字段的本机缓存（技术设计 K6：打开时读 + 手动刷新 + 页面可见时每 60 秒，本机缓存 30 秒）。 */
const CACHE_TTL_MS = 30_000;
/** 接入时预览几行（需求 4.2）。 */
const PREVIEW_ROWS = 3;
/** 读一次看板最多更新这么多条锚点的标题快照。 */
const ANCHOR_SYNC_MAX = 50;
/** 卡片摘要的长度。 */
const SUMMARY_MAX = 160;
/** 字段 id、表 id、视图 id、行 id、base token 的格式（与云端 EXTERNAL_TOKEN_PATTERN 一致）。 */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
/** 用户在 Lark 授权页没给的权限（不是这张表的权限问题）：说明里讲「缺少 Lark 权限」。 */
const SCOPE_CODES = new Set<number | string>([99991672, 99991679]);

export interface LarkBoardRemote {
  getExternalBoard(projectId: string): Promise<GetProjectExternalBoardResponse>;
  listExternalItems(projectId: string, query?: ListExternalItemsQuery): Promise<ListExternalItemsResponse>;
  updateExternalItemTitle(externalItemId: string, title: string): Promise<ExternalItemDto>;
}

export interface LarkBoardServiceDependencies {
  bitable: Pick<LarkBitable, "appName" | "tables" | "fields" | "views" | "search" | "batchGet" | "wikiNode">;
  remote: LarkBoardRemote;
  /** 设置里应用的站点；没设置应用为 null。 */
  appSite(): LarkSite | null;
  /** 当前登录的 Lark 账号（open_id）：换账号后不用上一个人的缓存。 */
  larkUserKey(): string;
  now?: () => number;
  /** 只记事件与结论，不记表的内容。 */
  log?: (line: Record<string, unknown>) => void;
}

interface CacheEntry<T> {
  at: number;
  value: T;
  /** 第几次读 Lark 得到的（看板缓存用：旧结果不覆盖新结果）。 */
  sequence?: number;
}

/**
 * Lark 看板（需求看板接入 Lark X3；需求 4.2–4.4、4.11；技术设计 4.1、K5、K6、K14、七）：以登录者本人的身份读 Lark 多维表格，
 * 整理成看板、行详情与接入时的识别结果。行的内容只在本机内存里缓存 30 秒，不落盘、不上传（R3、R5）。
 *
 * 一致性（ADR-0004）：这里没有拒绝式守卫。读不到时按 Lark 的原因说明（没登录、没权限、找不到、站点不对……），
 * 字段对应对不上只标出来（mappingIssues）、照样显示能显示的；锚点的标题快照是后写生效的尽力更新，失败不影响读取。
 */
export class LarkBoardService {
  private readonly boards = new Map<string, CacheEntry<LarkBoardDto>>();
  private readonly fieldLists = new Map<string, CacheEntry<LarkFieldDto[]>>();
  private readonly inflight = new Map<string, Promise<LarkBoardDto>>();
  private sequence = 0;
  /** 每个项目最近一次丢缓存时的读取编号：在那之前发起的读取，结果不再写回缓存（写入前读到的旧值不盖回去）。 */
  private readonly droppedAt = new Map<string, number>();
  private droppedAllAt = 0;

  constructor(private readonly deps: LarkBoardServiceDependencies) {}

  // ── 接入：识别链接 ────────────────────────────────────────────────────────

  /**
   * 识别粘贴的链接（需求 4.2 ①）：认出站点与表（知识库节点先换出多维表格），以本人身份读多维表格名、表、字段、视图，
   * 猜字段对应，读前 3 行预览。链接没指明表且不止一张表时只回表清单，界面让人选好再识别一次。
   */
  async inspect(input: unknown): Promise<LarkInspectDto> {
    const request = parseInspect(input);
    const link = parseLarkLink(request.url);
    if (link.kind === "docx") throw linkInvalid("docx", (t) => t.lark.board.linkIsDoc);
    if (link.kind === "unknown" || link.site === null) throw linkInvalid("unknown", (t) => t.lark.board.linkInvalid);
    const appSite = this.requireAppSite();
    if (link.site !== appSite) throw siteMismatch(link.site, appSite);
    return await this.lark(async () => {
      let baseToken = link.token;
      if (link.kind === "wiki") {
        const node = await this.deps.bitable.wikiNode(link.token);
        if (node.objType !== "bitable" || node.objToken === "") throw linkInvalid("wiki", (t) => t.lark.board.wikiNotBase);
        baseToken = node.objToken;
      }
      const [baseName, tables] = await Promise.all([this.deps.bitable.appName(baseToken), this.deps.bitable.tables(baseToken)]);
      const wanted = request.tableId ?? link.tableId;
      let table: LarkTableDto | null = null;
      // 链接（或选的）表找不到（可能已删除，或没有权限）：不报错，回表清单让人重新选。
      let missingTableId: string | null = null;
      if (wanted !== null) {
        table = tables.find((candidate) => candidate.id === wanted) ?? null;
        if (table === null) missingTableId = wanted;
      } else if (tables.length === 1) {
        table = tables[0]!;
      }
      const base = {
        site: link.site!,
        linkKind: link.kind as "base" | "wiki",
        baseToken,
        baseName,
        linkBase: link.linkBase,
        tables,
        missingTableId,
      };
      if (table === null) return { ...base, table: null, viewId: null, views: [], fields: [], guessedMapping: null, preview: [] };
      const [fields, views] = await Promise.all([this.fields(baseToken, table.id, true), this.deps.bitable.views(baseToken, table.id)]);
      // 链接里的视图只认这张表的（换了表就不带）。
      const viewId = link.tableId === table.id && link.viewId !== null && views.some((view) => view.id === link.viewId) ? link.viewId : null;
      const rows = await this.deps.bitable.search(baseToken, table.id, { viewId, limit: PREVIEW_ROWS, pageSize: PREVIEW_ROWS });
      return {
        ...base,
        table,
        viewId,
        views,
        fields,
        guessedMapping: guessMapping(fields),
        preview: rows.records.map((row) => ({ recordId: row.recordId, cells: cellsOf(row, fields) })),
      };
    });
  }

  // ── 看板 ──────────────────────────────────────────────────────────────────

  /**
   * 看板（需求 4.3）：取云端的看板配置 → 以本人身份读字段、视图与全部行（每页 500，最多 5000 行）→ 按字段对应整理。
   * 按（项目、配置、视图、Lark 账号）缓存 30 秒；`refresh` 跳过缓存。`view` 覆盖接入时的视图（空串 = 不按视图）。
   */
  async board(projectId: string, options: { refresh?: boolean; view?: string } = {}): Promise<LarkBoardDto> {
    if (options.view !== undefined && options.view !== "" && !ID_PATTERN.test(options.view)) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.board.viewIdInvalid);
    }
    const config = await this.config(projectId);
    const appSite = this.requireAppSite();
    if (config.site !== appSite) throw siteMismatch(config.site, appSite);
    const viewId = options.view === undefined ? config.viewId : options.view === "" ? null : options.view;
    const key = cacheKey(projectId, [config.id, config.updatedAt, config.baseToken, config.tableId, viewId ?? "", this.deps.larkUserKey()]);
    if (options.refresh !== true) {
      const cached = this.fresh(this.boards.get(key));
      if (cached !== null) return cached;
      const running = this.inflight.get(key);
      if (running !== undefined) return await running;
    }
    // 每次读 Lark 编号：先发起、后完成的旧结果不覆盖刷新拿到的新结果。
    this.sequence += 1;
    const sequence = this.sequence;
    const loading = this.lark(async () => {
      const [fields, views] = await Promise.all([this.fields(config.baseToken, config.tableId, true), this.deps.bitable.views(config.baseToken, config.tableId)]);
      // 视图在 Lark 里被删了（接入时选的，或地址上带的）：不按视图读，照样显示全部行，并告知（K5：检测并告知）。
      const viewMissing = viewId !== null && !views.some((view) => view.id === viewId) ? viewId : null;
      const readView = viewMissing === null ? viewId : null;
      const rows = await this.deps.bitable.search(config.baseToken, config.tableId, { viewId: readView, limit: LARK_BOARD_MAX_RECORDS });
      const board = buildBoard(config, readView, fields, views, rows.records, rows.truncated, new Date(this.now()).toISOString(), viewMissing);
      this.log({ event: "suduo.lark.board_loaded", rows: board.records.length, truncated: board.truncated, issues: board.mappingIssues.length });
      return board;
    });
    this.inflight.set(key, loading);
    try {
      const board = await loading;
      this.prune();
      const existing = this.boards.get(key);
      const stale = sequence <= Math.max(this.droppedAt.get(projectId) ?? 0, this.droppedAllAt);
      if (!stale && (existing === undefined || (existing.sequence ?? 0) < sequence)) this.boards.set(key, { at: this.now(), value: board, sequence });
      // 读到行时顺手更新已有锚点的标题快照（需求 4.7「本机每次读到这一行时」）；不等它，失败不影响看板。
      this.anchorSync = this.syncBoardAnchors(projectId, board).catch(() => undefined);
      return board;
    } finally {
      if (this.inflight.get(key) === loading) this.inflight.delete(key);
    }
  }

  /** 最近一次看板读取后更新锚点标题快照的进行中任务（测试等它）。 */
  anchorSync: Promise<void> = Promise.resolve();

  /**
   * 丢掉这个项目的看板缓存：本机改了看板配置（接入、改对应、换表、断开），本机写了 Lark（会话里的写工具、确认写入提案），
   * 或云端推来别人改了配置 / 写了这一行（X7 复核 M3）。进行中的读取不再被复用，它们的结果也不写回缓存。
   */
  dropCache(projectId: string): void {
    const prefix = `${projectId}\u0000`;
    for (const key of [...this.boards.keys()]) if (key.startsWith(prefix)) this.boards.delete(key);
    for (const key of [...this.inflight.keys()]) if (key.startsWith(prefix)) this.inflight.delete(key);
    this.droppedAt.set(projectId, this.sequence);
  }

  /** 登录换了人或没了：全部看板与字段缓存丢掉（缓存虽按 Lark 账号分开，账号信息没取到时分不清）。 */
  dropAll(): void {
    this.boards.clear();
    this.fieldLists.clear();
    this.inflight.clear();
    this.droppedAllAt = this.sequence;
  }

  // ── 行详情 ────────────────────────────────────────────────────────────────

  /**
   * 一行的详情（需求 4.4）：batch_get 取这一行（带「在 Lark 打开」的链接）。`baseToken` / `tableId` 指向换表前的旧表时，
   * 不套用现在的字段对应：标题取主字段，其余按 Lark 原字段名显示（4.11）。读到时顺手更新锚点的标题快照（尽力而为）。
   */
  async record(projectId: string, recordId: string, options: { baseToken?: string; tableId?: string } = {}): Promise<LarkRecordDto> {
    if (!ID_PATTERN.test(recordId)) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.board.recordIdInvalid);
    if ((options.baseToken !== undefined && !ID_PATTERN.test(options.baseToken)) || (options.tableId !== undefined && !ID_PATTERN.test(options.tableId))) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.board.tableIdInvalid);
    }
    const config = (await this.deps.remote.getExternalBoard(projectId)).board;
    const baseToken = options.baseToken ?? config?.baseToken;
    const tableId = options.tableId ?? config?.tableId;
    if (baseToken === undefined || tableId === undefined) throw boardNotConfigured();
    const appSite = this.requireAppSite();
    const fromCurrentTable = config !== null && config.baseToken === baseToken && config.tableId === tableId;
    if (fromCurrentTable && config.site !== appSite) throw siteMismatch(config.site, appSite);
    const result = await this.lark(async () => {
      const [fields, rows] = await Promise.all([this.fields(baseToken, tableId, false), this.deps.bitable.batchGet(baseToken, tableId, [recordId])]);
      const row = rows.records.find((candidate) => candidate.recordId === recordId);
      if (row === undefined) {
        if (rows.forbidden.includes(recordId)) throw new LarkApiError("permission", "record forbidden");
        throw new LarkApiError("not_found", "record absent");
      }
      return buildRecord({
        row,
        fields,
        site: config?.site ?? appSite,
        baseToken,
        tableId,
        mapping: fromCurrentTable ? config.fieldMapping : null,
        fetchedAt: new Date(this.now()).toISOString(),
      });
    });
    result.externalItem = await this.syncAnchor(projectId, result);
    return result;
  }

  /**
   * 现在接的表里这几行各在哪一列（体检补读看板视图里没有的行用，K4）：按批 batch_get（一批 100 行），只取所在的列，
   * 不更新锚点的标题快照（只读）。读不到的行（已被删、没权限）不在结果里。
   */
  async columnsOf(projectId: string, recordIds: readonly string[]): Promise<Map<string, string | null>> {
    const config = await this.config(projectId);
    const appSite = this.requireAppSite();
    if (config.site !== appSite) throw siteMismatch(config.site, appSite);
    const ids = [...new Set(recordIds)].filter((id) => ID_PATTERN.test(id));
    const found = new Map<string, string | null>();
    if (ids.length === 0) return found;
    await this.lark(async () => {
      const fields = await this.fields(config.baseToken, config.tableId, false);
      for (let start = 0; start < ids.length; start += 100) {
        const rows = await this.deps.bitable.batchGet(config.baseToken, config.tableId, ids.slice(start, start + 100));
        for (const row of rows.records) {
          const record = buildRecord({ row, fields, site: config.site, baseToken: config.baseToken, tableId: config.tableId, mapping: config.fieldMapping, fetchedAt: "" });
          found.set(row.recordId, record.column?.name ?? null);
        }
      }
    });
    return found;
  }

  // ── 内部 ──────────────────────────────────────────────────────────────────

  private async config(projectId: string): Promise<ProjectExternalBoardDto> {
    const config = (await this.deps.remote.getExternalBoard(projectId)).board;
    if (config === null) throw boardNotConfigured();
    return config;
  }

  private requireAppSite(): LarkSite {
    const site = this.deps.appSite();
    if (site === null) throw toApiError(new LarkApiError("not_configured", "Lark app is not set up"));
    return site;
  }

  /** 表的字段（30 秒缓存；看板刷新与接入时重读）。 */
  private async fields(baseToken: string, tableId: string, reload: boolean): Promise<LarkFieldDto[]> {
    const key = `${this.deps.larkUserKey()}|${baseToken}|${tableId}`;
    if (!reload) {
      const cached = this.fresh(this.fieldLists.get(key));
      if (cached !== null) return cached;
    }
    const fields = await this.deps.bitable.fields(baseToken, tableId);
    this.fieldLists.set(key, { at: this.now(), value: fields });
    return fields;
  }

  /** 看板上有锚点、标题变了的行：逐个更新标题快照（后写生效、不写审计；一次最多这么多条，其余下次读到再更）。 */
  private async syncBoardAnchors(projectId: string, board: LarkBoardDto): Promise<void> {
    let items: ExternalItemDto[];
    try {
      items = (await this.deps.remote.listExternalItems(projectId, { baseToken: board.source.baseToken, tableId: board.source.tableId })).items;
    } catch {
      return;
    }
    const titles = new Map(board.records.map((record) => [record.recordId, record.title]));
    let updated = 0;
    for (const item of items) {
      if (updated >= ANCHOR_SYNC_MAX) break;
      const title = titles.get(item.recordId);
      if (title === undefined) continue;
      const snapshot = snapshotTitle(title);
      if (snapshot === "" || snapshot === item.titleSnapshot) continue;
      updated += 1;
      try {
        await this.deps.remote.updateExternalItemTitle(item.id, title);
      } catch (error) {
        this.log({ event: "suduo.lark.anchor_title_failed", reason: error instanceof ApiError ? error.code : "unknown" });
      }
    }
  }

  /**
   * 锚点（外部条目）：只查不建（R7）。有锚点且标题变了就更新标题快照（技术设计 4.4「标题快照」：后写生效、不写审计）。
   * 查不到、更新失败都不影响读这一行。
   */
  private async syncAnchor(projectId: string, record: LarkRecordDto): Promise<ExternalItemDto | null> {
    let item: ExternalItemDto | null;
    try {
      const items = await this.deps.remote.listExternalItems(projectId, { baseToken: record.baseToken, tableId: record.tableId });
      item = items.items.find((candidate) => candidate.recordId === record.recordId) ?? null;
    } catch (error) {
      this.log({ event: "suduo.lark.anchor_lookup_failed", reason: error instanceof ApiError ? error.code : "unknown" });
      return null;
    }
    if (item === null) return null;
    const title = snapshotTitle(record.title);
    if (title === "" || title === item.titleSnapshot) return item;
    try {
      return await this.deps.remote.updateExternalItemTitle(item.id, record.title);
    } catch (error) {
      this.log({ event: "suduo.lark.anchor_title_failed", reason: error instanceof ApiError ? error.code : "unknown" });
      return item;
    }
  }

  private async lark<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof LarkApiError) throw toApiError(error);
      throw error;
    }
  }

  private fresh<T>(entry: CacheEntry<T> | undefined): T | null {
    return entry !== undefined && this.now() - entry.at < CACHE_TTL_MS ? entry.value : null;
  }

  private prune(): void {
    const now = this.now();
    for (const [key, entry] of this.boards) if (now - entry.at >= CACHE_TTL_MS) this.boards.delete(key);
    for (const [key, entry] of this.fieldLists) if (now - entry.at >= CACHE_TTL_MS) this.fieldLists.delete(key);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private log(line: Record<string, unknown>): void {
    this.deps.log?.(line);
  }
}

// ── 字段对应猜测（技术设计 4.1） ───────────────────────────────────────────────

// 按 Lark 表里的字段名认（团队的表多半是中文字段名），不是界面文字。
/* eslint-disable no-restricted-syntax */
const COLUMN_NAMES = ["阶段", "状态", "stage", "status"];
const PRIORITY_NAMES = ["优先级", "priority"];
const ASSIGNEE_NAMES = ["负责人", "owner", "assignee"];
/* eslint-enable no-restricted-syntax */

/**
 * 按字段名与类型猜对应：标题 = 主字段；分列 = 名为「阶段 / 状态 / Stage / Status」的单选，没有就取第一个单选；
 * 优先级 = 名为「优先级 / Priority」的单选；负责人 = 第一个人员字段，没有就取名为「负责人 / Owner / Assignee」的文本；
 * 链接 = 超链接字段；分段文字 = 其余文本；模块 / 标签 = 其余单选、多选。猜不出的标题 / 分列为空串，界面让人选。
 */
export function guessMapping(fields: readonly LarkFieldDto[]): ExternalFieldMapping {
  const named = (field: LarkFieldDto, names: readonly string[]) => names.some((name) => field.name.toLowerCase().includes(name));
  const singles = fields.filter((field) => field.type === LARK_FIELD_TYPES.singleSelect);
  const title = fields.find((field) => field.isPrimary) ?? fields.find(isPlainText) ?? null;
  const column = singles.find((field) => named(field, COLUMN_NAMES)) ?? singles.find((field) => !named(field, PRIORITY_NAMES)) ?? null;
  const priority = singles.find((field) => field !== column && named(field, PRIORITY_NAMES)) ?? null;
  const assignee =
    fields.find((field) => field.type === LARK_FIELD_TYPES.user) ??
    fields.find((field) => field !== title && isPlainText(field) && named(field, ASSIGNEE_NAMES)) ??
    null;
  const used = new Set([title, column, priority, assignee].filter((field): field is LarkFieldDto => field !== null).map((field) => field.id));
  return {
    title: title?.id ?? "",
    column: column?.id ?? "",
    priority: priority?.id ?? null,
    assignee: assignee?.id ?? null,
    tags: fields
      .filter((field) => !used.has(field.id) && (field.type === LARK_FIELD_TYPES.singleSelect || field.type === LARK_FIELD_TYPES.multiSelect))
      .map((field) => field.id),
    links: fields.filter((field) => field.type === LARK_FIELD_TYPES.url).map((field) => field.id),
    sections: fields.filter((field) => !used.has(field.id) && isPlainText(field)).map((field) => field.id),
  };
}

/** 普通文本（不是条码、邮箱）。 */
function isPlainText(field: LarkFieldDto): boolean {
  return field.type === LARK_FIELD_TYPES.text && (field.uiType === null || field.uiType === "Text");
}

// ── 整理 ──────────────────────────────────────────────────────────────────────

const EMPTY_COLUMN = "empty";

function optionColumnKey(name: string): string {
  return `opt:${name}`;
}

/** 一行全部字段的可读内容（按字段 id）；字段清单里没有的键（字段刚加）按值的形状猜。 */
function cellsOf(row: LarkRecordRaw, fields: readonly LarkFieldDto[]): LarkRecordCells {
  const cells: LarkRecordCells = {};
  for (const field of fields) {
    const cell = larkCell(row.fields[field.name], field);
    if (cell !== null) cells[field.id] = cell;
  }
  return cells;
}

function mappingIssues(mapping: ExternalFieldMapping, byId: ReadonlyMap<string, LarkFieldDto>): LarkMappingIssueDto[] {
  const issues: LarkMappingIssueDto[] = [];
  const check = (slot: LarkMappingIssueDto["slot"], fieldId: string | null) => {
    if (fieldId === null || fieldId === "") return;
    const field = byId.get(fieldId);
    if (field === undefined) issues.push({ slot, fieldId, problem: "missing" });
    else if (slot === "column" && field.type !== LARK_FIELD_TYPES.singleSelect) issues.push({ slot, fieldId, problem: "wrong_type" });
  };
  check("title", mapping.title);
  check("column", mapping.column);
  check("priority", mapping.priority);
  check("assignee", mapping.assignee);
  for (const id of mapping.tags) check("tags", id);
  for (const id of mapping.links) check("links", id);
  for (const id of mapping.sections) check("sections", id);
  return issues;
}

interface MappedRow {
  title: string;
  column: LarkOptionValueDto | null;
  priority: LarkOptionValueDto | null;
  assignee: string[];
  assigneeKind: LarkAssigneeKind;
  tags: LarkOptionValueDto[];
  sections: LarkRecordSectionDto[];
  links: LarkRecordLinkDto[];
}

function mapRow(row: LarkRecordRaw, mapping: ExternalFieldMapping, byId: ReadonlyMap<string, LarkFieldDto>): MappedRow {
  const cell = (fieldId: string | null): LarkCellDto | null => {
    if (fieldId === null) return null;
    const field = byId.get(fieldId);
    return field === undefined ? null : larkCell(row.fields[field.name], field);
  };
  const columnField = byId.get(mapping.column);
  const column = columnField?.type === LARK_FIELD_TYPES.singleSelect ? (cellOptions(cell(mapping.column))[0] ?? null) : null;
  const sections: LarkRecordSectionDto[] = [];
  for (const id of mapping.sections) {
    const text = cell(id)?.text ?? "";
    if (text.trim() !== "") sections.push({ fieldId: id, name: byId.get(id)!.name, text });
  }
  const links: LarkRecordLinkDto[] = [];
  for (const id of mapping.links) {
    const field = byId.get(id);
    for (const link of cell(id)?.links ?? []) links.push({ ...link, target: larkLinkTarget(link.url), fieldName: field?.name ?? "" });
  }
  return {
    title: cell(mapping.title)?.text ?? "",
    column,
    priority: cellOptions(cell(mapping.priority))[0] ?? null,
    assignee: cellNames(cell(mapping.assignee)),
    assigneeKind: assigneeKindOf(mapping, byId),
    tags: mapping.tags.flatMap((id) => cellOptions(cell(id))),
    sections,
    links,
  };
}

const PEOPLE_TYPES: readonly number[] = [LARK_FIELD_TYPES.user, LARK_FIELD_TYPES.createdUser, LARK_FIELD_TYPES.modifiedUser];

/** 负责人对应的字段是人员类（显示头像与名字）还是文本等其他字段（原样显示文字）。 */
function assigneeKindOf(mapping: ExternalFieldMapping, byId: ReadonlyMap<string, LarkFieldDto>): LarkAssigneeKind {
  const field = mapping.assignee === null ? undefined : byId.get(mapping.assignee);
  return field !== undefined && PEOPLE_TYPES.includes(field.type) ? "people" : "text";
}

export function buildBoard(
  config: ProjectExternalBoardDto,
  viewId: string | null,
  fields: readonly LarkFieldDto[],
  views: readonly LarkViewDto[],
  rows: readonly LarkRecordRaw[],
  truncated: boolean,
  fetchedAt: string,
  viewMissing: string | null = null,
): LarkBoardDto {
  const mapping = config.fieldMapping;
  const byId = new Map(fields.map((field) => [field.id, field]));
  const columnField = byId.get(mapping.column);
  const columns: LarkBoardColumnDto[] =
    columnField?.type === LARK_FIELD_TYPES.singleSelect
      ? columnField.options.map((option) => ({ key: optionColumnKey(option.name), name: option.name, color: option.color }))
      : [];
  const known = new Set(columns.map((column) => column.key));
  let hasEmpty = false;
  const records: LarkBoardRecordDto[] = rows.map((row) => {
    const mapped = mapRow(row, mapping, byId);
    let column = EMPTY_COLUMN;
    if (mapped.column === null) hasEmpty = true;
    else {
      column = optionColumnKey(mapped.column.name);
      // 选项清单里没有的值（选项刚改过名、清单还没更新）：补一列，放在已知选项之后。
      if (!known.has(column)) {
        known.add(column);
        columns.push({ key: column, name: mapped.column.name, color: mapped.column.color });
      }
    }
    return {
      recordId: row.recordId,
      title: mapped.title,
      column,
      priority: mapped.priority,
      assignee: mapped.assignee,
      tags: mapped.tags,
      summary: summaryOf(mapped.sections),
    };
  });
  if (hasEmpty) columns.push({ key: EMPTY_COLUMN, name: null, color: null });
  const usedIds = new Set([mapping.title, mapping.column, mapping.priority, mapping.assignee, ...mapping.tags, ...mapping.links, ...mapping.sections]);
  return {
    source: {
      site: config.site,
      baseToken: config.baseToken,
      tableId: config.tableId,
      tableName: config.tableName,
      url: config.url,
      configuredViewId: config.viewId,
      viewId,
    },
    mapping,
    assigneeKind: assigneeKindOf(mapping, byId),
    columns,
    fields: fields.filter((field) => usedIds.has(field.id)),
    views: [...views],
    records,
    truncated,
    fetchedAt,
    mappingIssues: mappingIssues(mapping, byId),
    viewMissing,
  };
}

function summaryOf(sections: readonly LarkRecordSectionDto[]): string {
  const text = sections[0]?.text.replace(/\s+/gu, " ").trim() ?? "";
  return text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX)}…` : text;
}

export function buildRecord(input: {
  row: LarkRecordRaw;
  fields: readonly LarkFieldDto[];
  site: LarkSite;
  baseToken: string;
  tableId: string;
  /** 现在接的表才有；旧表的行为 null（不套用现在的对应）。 */
  mapping: ExternalFieldMapping | null;
  fetchedAt: string;
}): LarkRecordDto {
  const { row, fields, mapping } = input;
  const byId = new Map(fields.map((field) => [field.id, field]));
  const all: LarkRecordDto["fields"] = [];
  const seen = new Set<string>();
  for (const field of fields) {
    seen.add(field.name);
    const cell = larkCell(row.fields[field.name], field);
    if (cell !== null) all.push({ id: field.id, name: field.name, cell });
  }
  // 字段清单里没有的键（读字段之后才加的字段）：按值的形状猜。
  for (const [name, value] of Object.entries(row.fields)) {
    if (seen.has(name)) continue;
    const cell = larkCell(value, null);
    if (cell !== null) all.push({ id: name, name, cell });
  }
  const base = {
    recordId: row.recordId,
    site: input.site,
    baseToken: input.baseToken,
    tableId: input.tableId,
    sharedUrl: row.sharedUrl,
    fields: all,
    externalItem: null,
    fetchedAt: input.fetchedAt,
  };
  if (mapping !== null) {
    const mapped = mapRow(row, mapping, byId);
    return { ...base, fromCurrentTable: true, ...mapped };
  }
  // 旧表的行：标题取主字段；链接收所有超链接字段。
  const primary = fields.find((field) => field.isPrimary);
  const title = primary === undefined ? "" : (larkCell(row.fields[primary.name], primary)?.text ?? "");
  const links: LarkRecordLinkDto[] = [];
  for (const entry of all) {
    if (entry.cell.kind !== "url") continue;
    for (const link of entry.cell.links ?? []) links.push({ ...link, target: larkLinkTarget(link.url), fieldName: entry.name });
  }
  return { ...base, fromCurrentTable: false, title, column: null, priority: null, assignee: [], assigneeKind: "text", tags: [], sections: [], links };
}

/** 与云端的标题快照同一规则：去 NUL 与孤立代理字符，空白并成一个空格，截到 200 字符（末尾「…」）。 */
export function snapshotTitle(value: string): string {
  const cleaned = value
    .replaceAll("\u0000", "")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  const characters = Array.from(cleaned);
  return characters.length <= EXTERNAL_ITEM_TITLE_MAX ? cleaned : `${characters.slice(0, EXTERNAL_ITEM_TITLE_MAX - 1).join("")}…`;
}

// ── 请求与错误 ────────────────────────────────────────────────────────────────

function parseInspect(input: unknown): { url: string; tableId: string | null } {
  const body = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
  const url = body?.["url"];
  if (typeof url !== "string" || url.trim() === "") throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.board.urlRequired);
  if (url.length > 2048) throw linkInvalid("unknown", (t) => t.lark.board.linkInvalid);
  const tableId = body?.["tableId"];
  if (tableId !== undefined && tableId !== null && (typeof tableId !== "string" || !ID_PATTERN.test(tableId))) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.board.tableIdInvalid);
  }
  return { url, tableId: typeof tableId === "string" ? tableId : null };
}

function linkInvalid(kind: string, message: ErrorText): ApiError {
  return new ApiError(400, "LARK_LINK_INVALID", message, { kind });
}

function siteMismatch(linkSite: LarkSite, appSite: LarkSite): ApiError {
  return new ApiError(409, "LARK_SITE_MISMATCH", (t) => t.lark.board.siteMismatch(t.lark.sites[linkSite], t.lark.sites[appSite]), { linkSite, appSite });
}

function boardNotConfigured(): ApiError {
  return new ApiError(409, "LARK_BOARD_NOT_CONFIGURED", (t) => t.lark.board.notConfigured);
}

function cacheKey(projectId: string, parts: readonly string[]): string {
  return `${projectId}\u0000${parts.join("\u0001")}`;
}

/**
 * 云端推来的一帧（需求事件是无名事件，data 是 RequirementsEventDto）要不要丢本机的 Lark 缓存（X7 复核 M3）：
 * config = 项目的看板配置变了（接入、改对应、换表、断开；可能是别人在别的电脑上改的）；
 * data = 这一行有了写入记录（会话里写的，或确认写入提案时记的；可能是别人写了 Lark），看板数据要重读。
 * 提案的新建、不用了不改 Lark，不算。其余为 null。
 */
export function larkCacheSignal(frame: { event: string; data: string }): { projectId: string; scope: "config" | "data" } | null {
  if (frame.event !== "message") return null;
  let event: unknown;
  try {
    event = JSON.parse(frame.data) as unknown;
  } catch {
    return null;
  }
  if (event === null || typeof event !== "object") return null;
  const record = event as Record<string, unknown>;
  const projectId = record["projectId"];
  if (typeof projectId !== "string" || projectId === "") return null;
  if (record["type"] === "external_board.changed") return { projectId, scope: "config" };
  if (record["type"] === "external_item.changed" && record["what"] === "activity") return { projectId, scope: "data" };
  return null;
}

/**
 * 访问 Lark 失败 → 本机接口的错误（需求 11.2 的各状态）：界面按错误码决定说明与下一步。
 * 登录类状态用 409（不用 401：401 在前端表示 SuDuo 自己的登录过期）。
 */
export function toApiError(error: LarkApiError): ApiError {
  switch (error.kind) {
    case "not_configured":
      return new ApiError(409, "LARK_NOT_CONFIGURED", (t) => t.lark.notConfigured);
    case "not_logged_in":
      return new ApiError(409, "LARK_NOT_LOGGED_IN", (t) => t.lark.board.notLoggedIn);
    case "needs_relogin":
      return new ApiError(409, "LARK_NEEDS_RELOGIN", (t) => t.lark.board.needsRelogin, { reason: error.reason as LarkReloginReason | null });
    case "app_error": {
      const reason = error.reason as LarkAppErrorReason | null;
      return new ApiError(409, "LARK_APP_ERROR", (t) => (reason === null ? t.lark.board.appError : t.lark.appError[reason]), { reason });
    }
    case "permission": {
      // 应用没开通 / 你没授予所需权限（去开发者后台开通、重新登录），与「你对这张表没有权限」（去 Lark 申请）分开说。
      const scope = error.code !== null && SCOPE_CODES.has(error.code);
      return new ApiError(403, "LARK_PERMISSION", (t) => (scope ? t.lark.board.scopeMissing : t.lark.board.permission), {
        larkCode: error.code,
        reason: scope ? "scope" : "resource",
      });
    }
    case "not_found":
      return new ApiError(404, "LARK_NOT_FOUND", (t) => t.lark.board.notFound, { larkCode: error.code });
    case "rate_limited":
      return new ApiError(429, "LARK_RATE_LIMITED", (t) => t.lark.board.rateLimited);
    case "network":
      return new ApiError(502, "LARK_UNREACHABLE", (t) => t.lark.unreachable(error.message));
    case "other":
      return new ApiError(502, "LARK_REQUEST_FAILED", (t) => t.lark.board.requestFailed(error.message), { larkCode: error.code });
  }
}
