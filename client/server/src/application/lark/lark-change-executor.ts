import type { LarkChangePreviewDto, LarkFieldDto, LarkUserDto } from "@suduo/client-contracts";
import { LarkApiError } from "../../infrastructure/lark/lark-errors.js";
import type { LarkBitable, LarkRecordRaw } from "../../infrastructure/lark/lark-bitable.js";
import { appendText, larkCell, parseLarkWrite, type LarkWriteIntent, type LarkWriteProblem } from "../../infrastructure/lark/lark-values.js";

/**
 * Lark 写入的执行器（需求看板接入 Lark X4；技术设计 4.3、4.4「按表串行写」、K10；X6 的改动提案复用）：
 * - `check`：输入校验（这一行在这张表里、字段存在、类型支持、取值可转换）——说明，不是守卫；
 * - `preview`：以登录者本人的身份读当前值，整理成确认卡上的「字段 / 当前 / 写入后」，读不到就写明（不按版本拒绝，ADR-0004）；
 * - `apply`：同一张表的写入排队一个一个来（Lark 同一张表不支持并发写），文字追加在执行时读当前值再拼，
 *   遇到写冲突（1254291 / 1254607 / 1254608）间隔 1 秒重试，最多 3 次。
 * 这里只管 Lark；写入记录（谁、哪个会话、哪一行）由调用方记到 SuDuo。
 */

/** Lark 同一张表不支持并发写时回的错误码（飞书开放平台「更新记录」文档，2026-10-17 核对）。 */
export const LARK_WRITE_CONFLICT_CODES: ReadonlySet<number | string> = new Set([1254291, 1254607, 1254608]);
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

export class LarkChangeInputError extends Error {
  constructor(readonly problem: LarkChangeProblem) {
    super(`lark change input: ${problem.kind}`);
    this.name = "LarkChangeInputError";
  }
}

/** 写入的结果：写的是哪一行（新建时是新行）、这一行的标题、写进去的字段（给人看的文字，删除时为空）。 */
export interface LarkChangeResult {
  operation: LarkChange["operation"];
  recordId: string;
  title: string;
  fields: Array<{ name: string; value: string }>;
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

  /** 输入校验：不对就抛 LarkChangeInputError；读 Lark 失败抛 LarkApiError。 */
  async check(change: LarkChange, options: { reloadFields?: boolean } = {}): Promise<Checked> {
    const names = Object.keys(change.fields);
    if (change.operation !== "delete" && names.length === 0) throw new LarkChangeInputError({ kind: "fields_required" });
    if (names.length > LARK_WRITE_MAX_FIELDS) throw new LarkChangeInputError({ kind: "too_many_fields", limit: LARK_WRITE_MAX_FIELDS });
    const [fields, row] = await Promise.all([
      this.fields(change.baseToken, change.tableId, options.reloadFields === true),
      change.operation === "create" || change.recordId === null ? Promise.resolve(null) : this.row(change.baseToken, change.tableId, change.recordId),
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
    const user = this.deps.currentUser();
    const identity = user === null ? null : { name: user.name };
    const base: LarkChangePreviewDto = {
      operation: change.operation,
      record: { recordId: change.recordId, title: "", code: options.code ?? null },
      fields:
        change.operation === "delete"
          ? []
          : Object.entries(change.fields).map(([name, value]) => ({ name, current: null, next: rawText(value), ...appendedOf(value) })),
      identity,
    };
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
   * 执行（人确认之后）：同一张表排队；执行时重新读字段与这一行（追加用最新的当前值），写冲突重试。
   * 输入不对抛 LarkChangeInputError，Lark 拒绝抛 LarkApiError。
   */
  apply(change: LarkChange, identity: LarkUserDto | null = this.deps.currentUser()): Promise<LarkChangeResult> {
    return this.serial(`${change.baseToken}\u0000${change.tableId}`, async () => {
      const checked = await this.check(change);
      const title = titleOf(checked.row, checked.fields);
      if (change.operation === "delete") {
        await this.withRetry(() => this.deps.bitable.deleteRecord(change.baseToken, change.tableId, change.recordId!));
        return { operation: "delete", recordId: change.recordId!, title, fields: [], identity };
      }
      const payload: Record<string, unknown> = {};
      const written: LarkChangeResult["fields"] = [];
      for (const { field, intent } of checked.intents) {
        if (intent.kind === "append") {
          const current = larkCell(checked.row?.fields[field.name], field)?.text ?? null;
          const next = appendText(current, intent.text);
          payload[field.name] = next;
          written.push({ name: field.name, value: next });
        } else {
          payload[field.name] = intent.value;
          written.push({ name: field.name, value: intent.text });
        }
      }
      if (change.operation === "create") {
        const created = await this.withRetry(() => this.deps.bitable.createRecord(change.baseToken, change.tableId, payload));
        const primary = checked.fields.find((field) => field.isPrimary);
        const createdTitle = primary === undefined ? "" : (written.find((entry) => entry.name === primary.name)?.value ?? "");
        return { operation: "create", recordId: created.recordId, title: createdTitle, fields: written, identity };
      }
      await this.withRetry(() => this.deps.bitable.updateRecord(change.baseToken, change.tableId, change.recordId!, payload));
      return { operation: "update", recordId: change.recordId!, title, fields: written, identity };
    });
  }

  /** 写冲突（同一张表正在被写）间隔 1 秒重试，最多 3 次；其余错误直接交回。 */
  private async withRetry<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await work();
      } catch (error) {
        const conflict = error instanceof LarkApiError && error.code !== null && LARK_WRITE_CONFLICT_CODES.has(error.code);
        if (!conflict || attempt >= RETRY_TIMES) throw error;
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
    const current = change.operation === "create" ? null : (larkCell(checked.row?.fields[field.name], field)?.text ?? null);
    if (intent.kind === "append") return { name: field.name, current, next: appendText(current, intent.text), appended: intent.text };
    return { name: field.name, current, next: intent.text };
  });
  const title =
    change.operation === "create"
      ? (() => {
          const primary = checked.fields.find((field) => field.isPrimary);
          return primary === undefined ? "" : (fields.find((entry) => entry.name === primary.name)?.next ?? "");
        })()
      : titleOf(checked.row, checked.fields);
  return { ...base, record: { ...base.record, title }, fields: change.operation === "delete" ? [] : fields };
}

/** 一行的标题：主字段的可读文字。 */
function titleOf(row: LarkRecordRaw | null, fields: readonly LarkFieldDto[]): string {
  if (row === null) return "";
  const primary = fields.find((field) => field.isPrimary);
  return primary === undefined ? "" : (larkCell(row.fields[primary.name], primary)?.text ?? "");
}

/** 读不到当前值时预览里「写入后」的文字：值原样（追加时是追加的那段）。 */
function rawText(value: unknown): string {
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
