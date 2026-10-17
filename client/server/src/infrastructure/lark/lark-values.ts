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
      return dateCell(value);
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

function dateCell(value: unknown): LarkCellDto | null {
  const ms = typeof value === "number" ? value : typeof value === "string" && /^\d+$/u.test(value) ? Number(value) : Number.NaN;
  if (!Number.isFinite(ms)) return textCell(value);
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  const iso = date.toISOString();
  return { kind: "date", text: iso, iso };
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
