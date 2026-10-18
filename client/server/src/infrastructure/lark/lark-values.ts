import type { LarkCellDto, LarkLinkValueDto, LarkOptionDto, LarkOptionValueDto } from "@suduo/client-contracts";

/**
 * 多维表格单元格的读取侧转换（需求看板接入 Lark X3；技术设计 4.4「取值展示（读）」）：把 records/search、batch_get 返回的
 * 字段值转成可读内容（LarkCellDto）。格式按飞书开放平台「多维表格记录数据结构」与 search / batch_get 文档的示例（2026-10-17 核对），
 * 另兼容旧版「列出记录」接口的写法（文本是字符串、关联是 `[{record_ids, text_arr}]`、公式不带外层 `{type, value}`）。
 * 不认识的类型按值的形状尽力而为，实在认不出就给一段截短的 JSON。空值（null、空串、空数组、未勾选的复选框）返回 null。
 */

/** Lark 字段类型（`type`）。 */
export const LARK_FIELD_TYPES = {
  text: 1,
  number: 2,
  singleSelect: 3,
  multiSelect: 4,
  dateTime: 5,
  checkbox: 7,
  user: 11,
  phone: 13,
  url: 15,
  attachment: 17,
  singleLink: 18,
  lookup: 19,
  formula: 20,
  duplexLink: 21,
  location: 22,
  groupChat: 23,
  stage: 24,
  createdTime: 1001,
  modifiedTime: 1002,
  createdUser: 1003,
  modifiedUser: 1004,
  autoNumber: 1005,
  button: 3001,
} as const;

export interface LarkFieldMeta {
  type: number;
  uiType?: string | null;
  options?: readonly LarkOptionDto[];
  /** 日期类字段在 Lark 里设的显示格式（LarkFieldDto.dateFormat），原样交给界面。 */
  dateFormat?: string | undefined;
}

/** 一个单元格最多留这么多字（分段文字可能很长；再长的去 Lark 里看）。 */
export const LARK_CELL_TEXT_MAX = 20_000;
/** 认不出的值给的 JSON 文字上限。 */
const UNKNOWN_JSON_MAX = 200;
const LIST_SEPARATOR = ", ";

export function larkCell(value: unknown, field: LarkFieldMeta | null): LarkCellDto | null {
  if (isEmpty(value)) return null;
  const type = field?.type ?? null;
  switch (type) {
    case LARK_FIELD_TYPES.text:
    case LARK_FIELD_TYPES.phone:
    case LARK_FIELD_TYPES.autoNumber:
      return textCell(value);
    case LARK_FIELD_TYPES.number:
      return numberCell(value, field?.uiType ?? null);
    case LARK_FIELD_TYPES.singleSelect:
    case LARK_FIELD_TYPES.multiSelect:
      return selectCell(value, field?.options ?? []);
    case LARK_FIELD_TYPES.dateTime:
    case LARK_FIELD_TYPES.createdTime:
    case LARK_FIELD_TYPES.modifiedTime:
      return dateCell(value, field?.dateFormat);
    case LARK_FIELD_TYPES.checkbox:
      return value === true ? { kind: "checkbox", text: "true", checked: true } : null;
    case LARK_FIELD_TYPES.user:
    case LARK_FIELD_TYPES.createdUser:
    case LARK_FIELD_TYPES.modifiedUser:
    case LARK_FIELD_TYPES.groupChat:
      return peopleCell(value);
    case LARK_FIELD_TYPES.url:
      return urlCell(value);
    case LARK_FIELD_TYPES.attachment:
      return filesCell(value);
    case LARK_FIELD_TYPES.singleLink:
    case LARK_FIELD_TYPES.duplexLink:
      return linkRecordsCell(value);
    case LARK_FIELD_TYPES.lookup:
    case LARK_FIELD_TYPES.formula:
      return computedCell(value);
    case LARK_FIELD_TYPES.location:
      return locationCell(value);
    default:
      return guessCell(value);
  }
}

/** 单选 / 多选的选项（带颜色序号）；文本类给一项（颜色为 null）；其余为空。负责人、标签、优先级共用。 */
export function cellOptions(cell: LarkCellDto | null): LarkOptionValueDto[] {
  if (cell === null) return [];
  if (cell.options !== undefined) return cell.options;
  if (cell.names !== undefined) return cell.names.map((name) => ({ name, color: null }));
  return cell.text === "" ? [] : [{ name: cell.text, color: null }];
}

/** 人员的名字；文本类给原文（一项）。 */
export function cellNames(cell: LarkCellDto | null): string[] {
  if (cell === null) return [];
  if (cell.names !== undefined) return cell.names;
  if (cell.options !== undefined) return cell.options.map((option) => option.name);
  return cell.text === "" ? [] : [cell.text];
}

function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function clip(text: string): string {
  return text.length > LARK_CELL_TEXT_MAX ? `${text.slice(0, LARK_CELL_TEXT_MAX)}…` : text;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
}

/** 文本：字符串，或分段数组 `[{type: text|mention|url, text, link?, name?}]`。分段里的超链接与 @文档 收进 links。 */
function textCell(value: unknown): LarkCellDto | null {
  const plain = str(value);
  if (plain !== null) return plain.trim() === "" ? null : { kind: "text", text: clip(plain) };
  const segments = Array.isArray(value) ? value : record(value) === null ? [] : [value];
  let text = "";
  const links: LarkLinkValueDto[] = [];
  for (const item of segments) {
    const segment = record(item);
    if (segment === null) {
      const piece = str(item);
      if (piece !== null) text += piece;
      continue;
    }
    const piece = str(segment["text"]) ?? str(segment["name"]) ?? "";
    text += piece;
    const link = str(segment["link"]);
    if (link !== null && /^https?:\/\//iu.test(link)) links.push({ text: piece === "" ? link : piece, url: link });
  }
  if (text.trim() === "" && links.length === 0) return null;
  return { kind: "text", text: clip(text), ...(links.length === 0 ? {} : { links }) };
}

function numberCell(value: unknown, uiType: string | null): LarkCellDto | null {
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(number)) return textCell(value);
  // 进度字段存 0~1 的小数，按百分比显示。
  if (uiType === "Progress") return { kind: "number", text: `${String(Math.round(number * 1000) / 10)}%` };
  return { kind: "number", text: String(number) };
}

function selectCell(value: unknown, options: readonly LarkOptionDto[]): LarkCellDto | null {
  const names = (Array.isArray(value) ? value : [value]).map((item) => str(item) ?? str(record(item)?.["text"]) ?? str(record(item)?.["name"])).filter(
    (name): name is string => name !== null && name.trim() !== "",
  );
  if (names.length === 0) return null;
  const picked = names.map((name) => ({ name, color: options.find((option) => option.name === name)?.color ?? null }));
  return { kind: "select", text: names.join(LIST_SEPARATOR), options: picked };
}

function dateCell(value: unknown, format: string | undefined): LarkCellDto | null {
  const ms = typeof value === "number" ? value : typeof value === "string" && /^\d+$/u.test(value) ? Number(value) : Number.NaN;
  if (!Number.isFinite(ms)) return textCell(value);
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  const iso = date.toISOString();
  return { kind: "date", text: iso, iso, ...(format === undefined || format === "" ? {} : { format }) };
}

function peopleCell(value: unknown): LarkCellDto | null {
  const items = Array.isArray(value) ? value : [value];
  const names = items
    .map((item) => {
      const person = record(item);
      return person === null ? str(item) : (str(person["name"]) ?? str(person["en_name"]) ?? str(person["email"]) ?? str(person["id"]));
    })
    .filter((name): name is string => name !== null && name.trim() !== "");
  if (names.length === 0) return null;
  return { kind: "people", text: names.join(LIST_SEPARATOR), names };
}

function urlCell(value: unknown): LarkCellDto | null {
  const items = Array.isArray(value) ? value : [value];
  const links: LarkLinkValueDto[] = [];
  for (const item of items) {
    const entry = record(item);
    const link = entry === null ? str(item) : str(entry["link"]);
    // 只认 http(s)：界面会把它做成可点的链接。
    if (link === null || !/^https?:\/\//iu.test(link.trim())) continue;
    const text = entry === null ? link : (str(entry["text"]) ?? link);
    links.push({ text: text.trim() === "" ? link : text, url: link });
  }
  if (links.length === 0) return null;
  return { kind: "url", text: links.map((link) => link.text).join(LIST_SEPARATOR), links };
}

/** 附件只显示文件名（技术设计 4.4）：临时下载链接要带令牌，不交给界面。 */
function filesCell(value: unknown): LarkCellDto | null {
  const names = (Array.isArray(value) ? value : [value])
    .map((item) => str(record(item)?.["name"]) ?? str(item))
    .filter((name): name is string => name !== null && name.trim() !== "");
  if (names.length === 0) return null;
  return { kind: "files", text: names.join(LIST_SEPARATOR), names };
}

/** 关联：`{link_record_ids}`（新接口）或 `[{record_ids, text, text_arr}]`（旧接口）。有文字给文字，没有给行 id。 */
function linkRecordsCell(value: unknown): LarkCellDto | null {
  const texts: string[] = [];
  const ids: string[] = [];
  for (const item of Array.isArray(value) ? value : [value]) {
    const entry = record(item);
    if (entry === null) {
      const plain = str(item);
      if (plain !== null) ids.push(plain);
      continue;
    }
    for (const key of ["link_record_ids", "record_ids"]) {
      const list = entry[key];
      if (Array.isArray(list)) ids.push(...list.map((id) => str(id)).filter((id): id is string => id !== null));
    }
    const textArray = entry["text_arr"];
    if (Array.isArray(textArray)) texts.push(...textArray.map((text) => str(text)).filter((text): text is string => text !== null && text !== ""));
    else {
      const text = str(entry["text"]);
      if (text !== null && text !== "") texts.push(text);
    }
  }
  const shown = texts.length > 0 ? texts : ids;
  if (shown.length === 0) return null;
  return { kind: "other", text: clip(shown.join(LIST_SEPARATOR)) };
}

/** 查找引用、公式：`{type, value: [...]}`，按内层类型转换；不带外层的裸值按形状猜。 */
function computedCell(value: unknown): LarkCellDto | null {
  const wrapped = record(value);
  if (wrapped !== null && "value" in wrapped) {
    const innerType = typeof wrapped["type"] === "number" ? wrapped["type"] : null;
    const inner = wrapped["value"];
    if (innerType !== null && innerType !== LARK_FIELD_TYPES.lookup && innerType !== LARK_FIELD_TYPES.formula) {
      // 内层是同一类型值的数组；文本是分段数组，整体交给文本转换。数字、日期等有几个就逐个转换再连起来（不把 1、2、3 拼成 123）。
      if (!Array.isArray(inner) || innerType === LARK_FIELD_TYPES.text) return larkCell(inner, { type: innerType });
      if (inner.length === 1) return larkCell(inner[0], { type: innerType });
      return joinCells(inner.map((value) => larkCell(value, { type: innerType })));
    }
    return guessCell(inner);
  }
  return guessCell(value);
}

/** 几个单元格并成一个（查找引用的多个值）：种类取第一个，文字用分隔符连起来，选项、链接、名字合在一起。 */
function joinCells(cells: ReadonlyArray<LarkCellDto | null>): LarkCellDto | null {
  const present = cells.filter((cell): cell is LarkCellDto => cell !== null);
  if (present.length === 0) return null;
  const options = present.flatMap((cell) => cell.options ?? []);
  const links = present.flatMap((cell) => cell.links ?? []);
  const names = present.flatMap((cell) => cell.names ?? []);
  return {
    kind: present[0]!.kind === "date" ? "text" : present[0]!.kind,
    text: clip(present.map((cell) => cell.text).join(LIST_SEPARATOR)),
    ...(options.length === 0 ? {} : { options }),
    ...(links.length === 0 ? {} : { links }),
    ...(names.length === 0 ? {} : { names }),
  };
}

function locationCell(value: unknown): LarkCellDto | null {
  const entry = record(value);
  if (entry === null) return textCell(value);
  const text = str(entry["full_address"]) ?? str(entry["address"]) ?? str(entry["name"]) ?? str(entry["location"]);
  return text === null || text.trim() === "" ? null : { kind: "text", text };
}

/** 不知道类型：按值的形状尽力而为。 */
function guessCell(value: unknown): LarkCellDto | null {
  if (isEmpty(value)) return null;
  if (typeof value === "boolean") return value ? { kind: "checkbox", text: "true", checked: true } : null;
  if (typeof value === "number") return { kind: "number", text: String(value) };
  if (typeof value === "string") return { kind: "text", text: clip(value) };
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === "string")) return { kind: "text", text: clip(value.join(LIST_SEPARATOR)) };
    if (value.every((item) => typeof item === "number")) return { kind: "number", text: value.join(LIST_SEPARATOR) };
    const first = record(value[0]);
    if (first !== null && ("file_token" in first || "tmp_url" in first)) return filesCell(value);
    if (first !== null && "type" in first && "text" in first) return textCell(value);
    if (first !== null && ("record_ids" in first || "text_arr" in first)) return linkRecordsCell(value);
    if (first !== null && "name" in first) return peopleCell(value);
    if (first !== null && "text" in first) return textCell(value);
  }
  const entry = record(value);
  if (entry !== null) {
    if ("link" in entry) return urlCell(value);
    if ("link_record_ids" in entry) return linkRecordsCell(value);
    if ("value" in entry) return computedCell(value);
    if ("full_address" in entry || "location" in entry) return locationCell(value);
    const text = str(entry["text"]) ?? str(entry["name"]);
    if (text !== null && text.trim() !== "") return { kind: "text", text: clip(text) };
  }
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    return null;
  }
  return { kind: "other", text: json.length > UNKNOWN_JSON_MAX ? `${json.slice(0, UNKNOWN_JSON_MAX)}…` : json };
}

// ── 写入侧的取值转换（需求看板接入 Lark X4；技术设计 4.4「取值转换（写）」） ─────────────────────────────

/**
 * 一期能写的字段类型：文本、数字、单选（按选项名）、多选、日期（ISO 或毫秒时间戳）、复选框、超链接。
 * 人员、附件、关联、公式等不支持（工具与改动提案直接说明）。格式按飞书开放平台「新增 / 更新记录」文档核对（2026-10-17）：
 * 文本是字符串，数字是数值，单选是选项名，多选是选项名数组，日期是毫秒时间戳，复选框是布尔，超链接是 `{text, link}`；写 null 清空。
 */
export const LARK_WRITABLE_TYPES: ReadonlySet<number> = new Set([
  LARK_FIELD_TYPES.text,
  LARK_FIELD_TYPES.number,
  LARK_FIELD_TYPES.singleSelect,
  LARK_FIELD_TYPES.multiSelect,
  LARK_FIELD_TYPES.dateTime,
  LARK_FIELD_TYPES.checkbox,
  LARK_FIELD_TYPES.url,
]);

/** 写入时的字段说明（字段清单里的一项）。 */
export interface LarkWriteField {
  name: string;
  type: number;
  options?: readonly LarkOptionDto[];
}

/** 取值不对的原因（调用方按会话语言说明，输入校验，不是守卫）。 */
export type LarkWriteProblem =
  | { kind: "unsupported"; type: number }
  | { kind: "invalid"; expected: "text" | "number" | "singleSelect" | "multiSelect" | "date" | "checkbox" | "url" | "appendTextOnly" | "appendString" | "createNoAppend" }
  | { kind: "unknownOption"; value: string };

/**
 * 解析后的写入意图：set = 写这个值（`value` 是交给 Lark 的形状，`text` 是给人看的文字，清空时为空串）；
 * append = 文字字段追加（执行时读当前值再拼，见 `appendText`）。
 */
export type LarkWriteIntent = { kind: "set"; value: unknown; text: string } | { kind: "append"; text: string };

export function parseLarkWrite(field: LarkWriteField, raw: unknown, options: { create?: boolean } = {}): { ok: true; intent: LarkWriteIntent } | { ok: false; problem: LarkWriteProblem } {
  if (!LARK_WRITABLE_TYPES.has(field.type)) return { ok: false, problem: { kind: "unsupported", type: field.type } };
  const appendObject = record(raw);
  if (appendObject !== null && "append" in appendObject && Object.keys(appendObject).length === 1) {
    if (options.create === true) return invalid("createNoAppend");
    if (field.type !== LARK_FIELD_TYPES.text) return invalid("appendTextOnly");
    const text = appendObject["append"];
    if (typeof text !== "string" || text.trim() === "") return invalid("appendString");
    return { ok: true, intent: { kind: "append", text } };
  }
  if (raw === null) return { ok: true, intent: { kind: "set", value: null, text: "" } };
  switch (field.type) {
    case LARK_FIELD_TYPES.text:
      return typeof raw === "string" ? set(raw, raw) : typeof raw === "number" && Number.isFinite(raw) ? set(String(raw), String(raw)) : invalid("text");
    case LARK_FIELD_TYPES.number: {
      const number = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw.trim()) : Number.NaN;
      return Number.isFinite(number) ? set(number, String(number)) : invalid("number");
    }
    case LARK_FIELD_TYPES.singleSelect: {
      if (typeof raw !== "string" || raw.trim() === "") return invalid("singleSelect");
      const option = findOption(field, raw);
      if (option === null) return { ok: false, problem: { kind: "unknownOption", value: raw.trim() } };
      return set(option, option);
    }
    case LARK_FIELD_TYPES.multiSelect: {
      const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,，]/u) : null;
      if (list === null || !list.every((item) => typeof item === "string")) return invalid("multiSelect");
      const names: string[] = [];
      for (const item of list as string[]) {
        if (item.trim() === "") continue;
        const option = findOption(field, item);
        if (option === null) return { ok: false, problem: { kind: "unknownOption", value: item.trim() } };
        if (!names.includes(option)) names.push(option);
      }
      return set(names, names.join(LIST_SEPARATOR));
    }
    case LARK_FIELD_TYPES.dateTime: {
      const ms = dateMs(raw);
      return ms === null ? invalid("date") : set(ms, new Date(ms).toISOString());
    }
    case LARK_FIELD_TYPES.checkbox: {
      const value = raw === true || raw === "true" ? true : raw === false || raw === "false" ? false : null;
      return value === null ? invalid("checkbox") : set(value, String(value));
    }
    case LARK_FIELD_TYPES.url: {
      const entry = record(raw);
      const link = entry === null ? (typeof raw === "string" ? raw.trim() : null) : str(entry["link"]);
      if (link === null || !/^https?:\/\/\S+$/iu.test(link)) return invalid("url");
      const text = entry === null ? link : (str(entry["text"]) ?? link);
      return set({ text: text.trim() === "" ? link : text, link }, text.trim() === "" ? link : `${text} ${link}`);
    }
    default:
      return { ok: false, problem: { kind: "unsupported", type: field.type } };
  }
}

/** 文字追加（技术设计 4.3）：当前内容 + 换行 + 新内容；当前为空时就是新内容。 */
export function appendText(current: string | null, addition: string): string {
  const base = current ?? "";
  return base.trim() === "" ? addition : `${base}\n${addition}`;
}

/**
 * 按单元格的原始值追加（X4 复核：不能拿可读文字去拼——可读文字会截到 2 万字、@ 与链接会变成纯文字）：
 * - 字符串或只有纯文字分段：拼成完整的字符串（不截断）再接上换行与新内容；
 * - 带 @、链接等分段：原样保留所有分段，末尾加一个纯文字分段「换行 + 新内容」（这种写法开放平台文档没写明，Lark 不收时写入失败、什么都不改）；
 * - 空：就是新内容。
 * 返回要写进 Lark 的值与写入后的完整文字（给写入记录与回包）。
 */
export function appendToRaw(raw: unknown, addition: string): { value: unknown; text: string } {
  if (raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "") || (Array.isArray(raw) && raw.length === 0)) {
    return { value: addition, text: addition };
  }
  if (typeof raw === "string") {
    const text = `${raw}\n${addition}`;
    return { value: text, text };
  }
  const segments = Array.isArray(raw) ? raw : [raw];
  const plain = segments.every((segment) => {
    const entry = record(segment);
    return entry === null ? typeof segment === "string" : (entry["type"] === undefined || entry["type"] === "text") && entry["link"] === undefined && entry["mentionType"] === undefined;
  });
  const fullText = segments.map((segment) => str(segment) ?? str(record(segment)?.["text"]) ?? str(record(segment)?.["name"]) ?? "").join("");
  const text = fullText.trim() === "" ? addition : `${fullText}\n${addition}`;
  if (plain) return { value: text, text };
  return { value: [...segments, { type: "text", text: `\n${addition}` }], text };
}

/** 原始值里的完整文字（不截断），预览判断「只显示了前 N 字」用。 */
export function rawText(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") return raw;
  const segments = Array.isArray(raw) ? raw : [raw];
  return segments.map((segment) => str(segment) ?? str(record(segment)?.["text"]) ?? str(record(segment)?.["name"]) ?? "").join("");
}

/** 字段类型能不能用工具写（工具说明里标出）。 */
export function larkWritable(type: number): boolean {
  return LARK_WRITABLE_TYPES.has(type);
}

function set(value: unknown, text: string): { ok: true; intent: LarkWriteIntent } {
  return { ok: true, intent: { kind: "set", value, text } };
}

function invalid(expected: Extract<LarkWriteProblem, { kind: "invalid" }>["expected"]): { ok: false; problem: LarkWriteProblem } {
  return { ok: false, problem: { kind: "invalid", expected } };
}

/** 选项名按原样匹配，找不到再忽略大小写与首尾空白；返回表里的写法。 */
function findOption(field: LarkWriteField, value: string): string | null {
  const options = field.options ?? [];
  const exact = options.find((option) => option.name === value);
  if (exact !== undefined) return exact.name;
  const wanted = value.trim().toLowerCase();
  return options.find((option) => option.name.trim().toLowerCase() === wanted)?.name ?? null;
}

/** 小于它的时间戳按秒算（1e11 毫秒是 1973 年，1e11 秒是 5138 年）：Agent 常给 10 位的秒级时间戳（X4 复核）。 */
const SECONDS_BELOW = 1e11;
/** 比它还小的数不像时间戳（1e9 秒是 2001 年；20261017 这种多半是写成数字的日期）：说明取值不对，不悄悄换算。 */
const TIMESTAMP_MIN = 1e9;

/** 日期：时间戳（数字或 10～13 位数字串；小于 1e11 按秒，否则按毫秒）或 ISO（2026-10-17、2026-10-17T10:00:00+08:00）。 */
function dateMs(raw: unknown): number | null {
  const fromNumber = (value: number) => (!Number.isFinite(value) || value < TIMESTAMP_MIN ? null : Math.round(value < SECONDS_BELOW ? value * 1000 : value));
  if (typeof raw === "number") return fromNumber(raw);
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (/^\d{10,13}$/u.test(value)) return fromNumber(Number(value));
  if (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/u.test(value)) return null;
  const ms = Date.parse(value.replace(" ", "T"));
  return Number.isFinite(ms) ? ms : null;
}
