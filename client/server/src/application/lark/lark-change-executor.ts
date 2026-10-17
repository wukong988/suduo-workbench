import { LARK_CHANGE_PREVIEW_TEXT_MAX, type LarkChangePreviewDto, type LarkFieldDto, type LarkUserDto } from "@suduo/client-contracts";
import { LarkApiError } from "../../infrastructure/lark/lark-errors.js";
import type { LarkBitable, LarkRecordRaw } from "../../infrastructure/lark/lark-bitable.js";
import { appendToRaw, larkCell, parseLarkWrite, rawText as rawCellText, type LarkWriteIntent, type LarkWriteProblem } from "../../infrastructure/lark/lark-values.js";

/**
 * Lark 写入的执行器（需求看板接入 Lark X4；技术设计 4.3、4.4「按表串行写」、K10；X6 的改动提案复用）：
 * - `check`：输入校验（这一行在这张表里、字段存在、类型支持、取值可转换）——说明，不是守卫；
 * - `preview`：以登录者本人的身份读当前值，整理成确认卡上的「字段 / 当前 / 写入后」，读不到就写明（不按版本拒绝，ADR-0004）；
 * - `apply`：同一张表的写入排队一个一个来（Lark 同一张表不支持并发写）；每一次尝试都重读这一行、按原始值重新拼追加
 *   （不拿截断、拍平过的可读文字去拼，X4 复核），遇到写冲突、数据未就绪、限流（1254291 / 1254607 / 1254290 / 99991400）
 *   间隔 1 秒重试，最多 3 次（只在这里重试，LarkClient 对写请求不再重试）；1254608（重复提交）改字段、删行照样重试，
 *   新建不重试，说「结果未确认」（前一次可能已经建了）。
 * 这里只管 Lark；写入记录（谁、哪个会话、哪一行）由调用方记到 SuDuo。
 */

/**
 * 写入时间隔重试的错误码（飞书开放平台「更新记录」文档，2026-10-17 核对）：1254291 写冲突（同一张表不支持并发写）、
 * 1254607 数据未就绪、1254290 / 99991400 请求过快。
 */
export const LARK_WRITE_RETRY_CODES: ReadonlySet<number | string> = new Set([1254291, 1254607, 1254290, 99991400]);
/**
 * 重复提交：只有直接设值的改字段再试（再写一遍结果一样）；新建、追加、删行不再试，说「结果未确认」——前一次可能已经生效，
 * 再试会多建一行、多追加一遍，或删行时读不到这一行而说成「行不在表里」（独立复核）。
 */
export const LARK_DUPLICATE_SUBMIT_CODE = 1254608;
/** 预览里当前值、写入后的值最多显示这么多字（再长的标出「只显示前 N 字」）；数值在契约里，卡上据此写明。 */
export const LARK_PREVIEW_TEXT_MAX = LARK_CHANGE_PREVIEW_TEXT_MAX;
/** 一次最多写多少个字段（与云端写入记录的上限一致）。 */
export const LARK_WRITE_MAX_FIELDS = 50;
const RETRY_DELAY_MS = 1_000;
const RETRY_TIMES = 3;
/** 字段清单的本机缓存（同看板，30 秒）。 */
const FIELDS_TTL_MS = 30_000;
/** 预览读当前值最多等多久（技术设计 K10）。 */
export const LARK_PREVIEW_TIMEOUT_MS = 5_000;

export interface LarkChange {
  operation: "update" | "create" | "delete";
  baseToken: string;
  tableId: string;
  /** 新建时为 null。 */
  recordId: string | null;
  /** 字段名 → 值，或 `{append: "…"}`（文字追加）。删除时为空。 */
  fields: Record<string, unknown>;
}

/** 输入不对（调用方按会话语言说明，不建确认卡）。 */
export type LarkChangeProblem =
  | { kind: "record_not_found"; recordId: string }
  | { kind: "fields_required" }
  | { kind: "too_many_fields"; limit: number }
  | { kind: "unknown_field"; name: string; names: string[] }
  | { kind: "value"; name: string; field: LarkFieldDto; problem: LarkWriteProblem };

/** 写入的结果说不准（新建遇到「重复提交」：前一次可能已经建了）：请人去 Lark 里核对，不要直接重试。 */
export class LarkWriteUnconfirmedError extends Error {
  constructor(readonly code: number | string | null) {
    super("lark write unconfirmed");
    this.name = "LarkWriteUnconfirmedError";
  }
}

export class LarkChangeInputError extends Error {
  constructor(readonly problem: LarkChangeProblem) {
    super(`lark change input: ${problem.kind}`);
    this.name = "LarkChangeInputError";
  }
}

/**
 * 写入的结果：写的是哪一行（新建时是新行）、这一行的标题、写进去的字段（给人看的文字，删除时为空；追加时另给追加的那段）。
 */
export interface LarkChangeResult {
  operation: LarkChange["operation"];
  recordId: string;
  title: string;
  fields: Array<{ name: string; value: string; appended?: string }>;
  /** 以谁的 Lark 身份写的（R26）。 */
  identity: LarkUserDto | null;
}

export interface LarkChangeExecutorDependencies {
  bitable: Pick<LarkBitable, "fields" | "batchGet" | "updateRecord" | "createRecord" | "deleteRecord">;
  /** 当前登录的 Lark 账号（换账号后不用上一个人的缓存；确认卡写「以 X 的身份」）。 */
  currentUser(): LarkUserDto | null;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface Checked {
  fields: LarkFieldDto[];
  byName: Map<string, LarkFieldDto>;
  /** 改、删时这一行的当前内容。 */
  row: LarkRecordRaw | null;
  intents: Array<{ field: LarkFieldDto; intent: LarkWriteIntent }>;
}

export class LarkChangeExecutor {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly fieldCache = new Map<string, { at: number; fields: LarkFieldDto[] }>();

  constructor(private readonly deps: LarkChangeExecutorDependencies) {}

  /**
   * 输入校验：不对就抛 LarkChangeInputError；读 Lark 失败抛 LarkApiError。`skipRow`：只核对字段与取值、不读这一行
   * （讨论里的改动提案改的不是讨论所属的那一行时：所有者的凭据只读「这一行」，X6 复核 M2）。
   */
  async check(change: LarkChange, options: { reloadFields?: boolean; skipRow?: boolean } = {}): Promise<Checked> {
    const names = Object.keys(change.fields);
    if (change.operation !== "delete" && names.length === 0) throw new LarkChangeInputError({ kind: "fields_required" });
    if (names.length > LARK_WRITE_MAX_FIELDS) throw new LarkChangeInputError({ kind: "too_many_fields", limit: LARK_WRITE_MAX_FIELDS });
    const [fields, row] = await Promise.all([
      this.fields(change.baseToken, change.tableId, options.reloadFields === true),
      change.operation === "create" || change.recordId === null || options.skipRow === true ? Promise.resolve(null) : this.row(change.baseToken, change.tableId, change.recordId),
    ]);
    const byName = new Map(fields.map((field) => [field.name, field]));
    const intents: Checked["intents"] = [];
    for (const name of names) {
      const field = byName.get(name);
      if (field === undefined) throw new LarkChangeInputError({ kind: "unknown_field", name, names: fields.map((candidate) => candidate.name) });
      const parsed = parseLarkWrite(field, change.fields[name], { create: change.operation === "create" });
      if (!parsed.ok) throw new LarkChangeInputError({ kind: "value", name, field, problem: parsed.problem });
      intents.push({ field, intent: parsed.intent });
    }
    return { fields, byName, row, intents };
  }

  /**
   * 确认卡上的预览（技术设计 K10）：5 秒内读不到当前值就写「读不到当前值」照样出卡；输入不对返回 problem（不出卡）。
   * 这一行在这张表里找不到也算输入不对。
   */
  async preview(
    change: LarkChange,
    options: { code?: string | null; timeoutMs?: number } = {},
  ): Promise<{ ok: true; preview: LarkChangePreviewDto } | { ok: false; problem: LarkChangeProblem }> {
    const base = this.placeholder(change, { code: options.code ?? null });
    const timeoutMs = options.timeoutMs ?? LARK_PREVIEW_TIMEOUT_MS;
    let timer: NodeJS.Timeout | null = null;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
      timer.unref?.();
    });
    try {
      const checked = await Promise.race([this.check(change), timeout]);
      if (checked === "timeout") return { ok: true, preview: { ...base, previewError: "timeout" } };
      return { ok: true, preview: buildPreview(change, checked, base) };
    } catch (error) {
      if (error instanceof LarkChangeInputError) return { ok: false, problem: error.problem };
      return { ok: true, preview: { ...base, previewError: "unreadable" } };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * 读不到当前值时的预览（超时、读取失败、出卡前的补充整体超时）：只列要写的内容。字段清单在缓存里时按字段类型换成
   * 给人看的写法（例如日期的时间戳显示成时间），不在时原样。
   */
  placeholder(change: LarkChange, options: { code?: string | null; title?: string } = {}): LarkChangePreviewDto {
    const user = this.deps.currentUser();
    const fields = this.cachedFields(change.baseToken, change.tableId);
    const byName = new Map((fields ?? []).map((field) => [field.name, field]));
    return {
      operation: change.operation,
      record: { recordId: change.recordId, title: options.title ?? "", code: options.code ?? null },
      fields:
        change.operation === "delete"
          ? []
          : Object.entries(change.fields).map(([name, value]) => {
              const field = byName.get(name);
              const parsed = field === undefined ? null : parseLarkWrite(field, value, { create: change.operation === "create" });
              if (parsed?.ok === true && parsed.intent.kind === "set") return { name, current: null, ...clipped(parsed.intent.text, "next") };
              return { name, current: null, next: rawValueText(value), ...appendedOf(value) };
            }),
      identity: user === null ? null : { name: user.name },
    };
  }

  /** 这张表的字段（以登录者本人的身份读，30 秒缓存）：改动提案按字段 id 找回现在的字段名（字段改了名也认得，X6）。 */
  fieldList(baseToken: string, tableId: string): Promise<LarkFieldDto[]> {
    return this.fields(baseToken, tableId, false);
  }

  /** 缓存里的字段清单（没有或过期为 null，不发请求）。 */
  cachedFields(baseToken: string, tableId: string): LarkFieldDto[] | null {
    const cached = this.fieldCache.get(`${this.deps.currentUser()?.openId ?? ""}|${baseToken}|${tableId}`);
    const now = this.deps.now?.() ?? Date.now();
    return cached !== undefined && now - cached.at < FIELDS_TTL_MS ? cached.fields : null;
  }

  /**
   * 执行（人确认之后）：同一张表排队；每一次尝试都重新读字段与这一行（追加按最新的原始值拼），可重试的错误间隔重试。
   * 输入不对抛 LarkChangeInputError，Lark 拒绝抛 LarkApiError，新建结果说不准抛 LarkWriteUnconfirmedError。
   */
  apply(change: LarkChange, identity: LarkUserDto | null = this.deps.currentUser()): Promise<LarkChangeResult> {
    const retryDuplicate = change.operation === "update" && !Object.values(change.fields).some((value) => appendedOf(value).appended !== undefined);
    return this.serial(`${change.baseToken}\u0000${change.tableId}`, () => this.withRetry(retryDuplicate, () => this.attempt(change, identity)));
  }

  /** 一次尝试：重读字段与这一行，按最新的原始值拼出要写的内容，写。 */
  private async attempt(change: LarkChange, identity: LarkUserDto | null): Promise<LarkChangeResult> {
    const checked = await this.check(change, { reloadFields: false });
    const title = titleOf(checked.row, checked.fields);
    if (change.operation === "delete") {
      await this.deps.bitable.deleteRecord(change.baseToken, change.tableId, change.recordId!);
      return { operation: "delete", recordId: change.recordId!, title, fields: [], identity };
    }
    const payload: Record<string, unknown> = {};
    const written: LarkChangeResult["fields"] = [];
    for (const { field, intent } of checked.intents) {
      if (intent.kind === "append") {
        const appended = appendToRaw(checked.row?.fields[field.name], intent.text);
        payload[field.name] = appended.value;
        written.push({ name: field.name, value: appended.text, appended: intent.text });
      } else {
        payload[field.name] = intent.value;
        written.push({ name: field.name, value: intent.text });
      }
    }
    if (change.operation === "create") {
      const created = await this.deps.bitable.createRecord(change.baseToken, change.tableId, payload);
      const primary = checked.fields.find((field) => field.isPrimary);
      const createdTitle = primary === undefined ? "" : (written.find((entry) => entry.name === primary.name)?.value ?? "");
      return { operation: "create", recordId: created.recordId, title: createdTitle, fields: written, identity };
    }
    await this.deps.bitable.updateRecord(change.baseToken, change.tableId, change.recordId!, payload);
    return { operation: "update", recordId: change.recordId!, title, fields: written, identity };
  }

  /**
   * 可重试的错误（写冲突、数据未就绪、请求过快）间隔 1 秒重试，最多 3 次；重复提交只在直接设值的改字段时重试，其余说「结果未确认」。
   * 每次重试都重新读这一行再写（work 是整个一次尝试）。
   */
  private async withRetry<T>(retryDuplicate: boolean, work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof LarkApiError)) throw error;
        if (error.code === LARK_DUPLICATE_SUBMIT_CODE && !retryDuplicate) throw new LarkWriteUnconfirmedError(error.code);
        // 写请求在 LarkClient 里不重试「请求过快」（retryRateLimit: false）：只在这里重试一层，没有错误码的 HTTP 429 也算。
        const retryable =
          error.kind === "rate_limited" || (error.code !== null && (LARK_WRITE_RETRY_CODES.has(error.code) || error.code === LARK_DUPLICATE_SUBMIT_CODE));
        if (!retryable || attempt >= RETRY_TIMES) throw error;
        await (this.deps.sleep ?? defaultSleep)(RETRY_DELAY_MS);
      }
    }
  }

  private serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    const settled = next.catch(() => undefined);
    this.queues.set(key, settled);
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    });
    return next;
  }

  private async fields(baseToken: string, tableId: string, reload: boolean): Promise<LarkFieldDto[]> {
    const key = `${this.deps.currentUser()?.openId ?? ""}|${baseToken}|${tableId}`;
    const cached = this.fieldCache.get(key);
    const now = this.deps.now?.() ?? Date.now();
    if (!reload && cached !== undefined && now - cached.at < FIELDS_TTL_MS) return cached.fields;
    const fields = await this.deps.bitable.fields(baseToken, tableId);
    this.fieldCache.set(key, { at: now, fields });
    return fields;
  }

  private async row(baseToken: string, tableId: string, recordId: string): Promise<LarkRecordRaw> {
    const result = await this.deps.bitable.batchGet(baseToken, tableId, [recordId]);
    const row = result.records.find((candidate) => candidate.recordId === recordId);
    if (row !== undefined) return row;
    if (result.forbidden.includes(recordId)) throw new LarkApiError("permission", "record forbidden");
    throw new LarkChangeInputError({ kind: "record_not_found", recordId });
  }
}

function buildPreview(change: LarkChange, checked: Checked, base: LarkChangePreviewDto): LarkChangePreviewDto {
  const fields = checked.intents.map(({ field, intent }) => {
    const raw = change.operation === "create" ? undefined : checked.row?.fields[field.name];
    // 当前值：按原始值取完整文字（不是截到 2 万字的可读文字），太长只显示前 N 字并标出。
    const currentFull = change.operation === "create" ? null : larkCell(raw, field) === null ? null : field.type === 1 ? rawCellText(raw) : (larkCell(raw, field)?.text ?? null);
    const current = currentFull === null ? null : clipped(currentFull, "current");
    if (intent.kind === "append") {
      const next = currentFull === null || currentFull.trim() === "" ? intent.text : `${current?.current ?? ""}\n${intent.text}`;
      return { name: field.name, current: current?.current ?? null, next, appended: intent.text, ...(current?.clipped === true ? { clipped: true as const } : {}) };
    }
    const next = clipped(intent.text, "next");
    return { name: field.name, current: current?.current ?? null, ...next, ...(current?.clipped === true ? { clipped: true as const } : {}) };
  });
  const title =
    change.operation === "create"
      ? (() => {
          const primary = checked.fields.find((field) => field.isPrimary);
          return primary === undefined ? "" : (checked.intents.find((entry) => entry.field.id === primary.id && entry.intent.kind === "set")?.intent.text ?? "");
        })()
      : titleOf(checked.row, checked.fields);
  return { ...base, record: { ...base.record, title }, fields: change.operation === "delete" ? [] : fields };
}

/** 预览里的文字：超过上限只留前 N 字（末尾「…」）并标出。 */
function clipped<K extends "current" | "next">(text: string, key: K): Record<K, string> & { clipped?: true } {
  if (text.length <= LARK_PREVIEW_TEXT_MAX) return { [key]: text } as Record<K, string>;
  return { [key]: `${text.slice(0, LARK_PREVIEW_TEXT_MAX)}…`, clipped: true } as Record<K, string> & { clipped: true };
}

/** 一行的标题：主字段的可读文字。 */
function titleOf(row: LarkRecordRaw | null, fields: readonly LarkFieldDto[]): string {
  if (row === null) return "";
  const primary = fields.find((field) => field.isPrimary);
  return primary === undefined ? "" : (larkCell(row.fields[primary.name], primary)?.text ?? "");
}

/** 读不到当前值、也不知道字段类型时预览里「写入后」的文字：值原样（追加时是追加的那段）。 */
function rawValueText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object" && !Array.isArray(value) && "append" in value) {
    const appended = (value as { append?: unknown }).append;
    return typeof appended === "string" ? appended : "";
  }
  if (Array.isArray(value)) return value.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(", ");
  if (typeof value === "object") {
    const link = (value as { link?: unknown; text?: unknown }).link;
    if (typeof link === "string") return link;
  }
  return JSON.stringify(value);
}

function appendedOf(value: unknown): { appended?: string } {
  if (value !== null && typeof value === "object" && !Array.isArray(value) && "append" in value) {
    const appended = (value as { append?: unknown }).append;
    if (typeof appended === "string") return { appended };
  }
  return {};
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
