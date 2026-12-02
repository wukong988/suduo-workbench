import {
  SUDUO_TOOL_NATIVE_METHOD,
  currentSuDuoToolName,
  toolCallSourceOf,
  type JsonValue,
  type SuDuoToolConfirmationDto,
  type ToolCallConfirmationDto,
  type ToolCallSourceDto,
} from "@suduo/client-contracts";
import { formatRequirementNumber } from "@suduo/cloud-contracts";
import { formatClock } from "../ui/format.js";
import { objectValue } from "./shared.js";
import { currentLocale } from "../i18n/locale.js";
import { messagesFor, type Messages } from "../i18n/messages/index.js";

/**
 * 会话里的 SuDuo 工具（ADR-0008）在界面上的说法：审批坞的确认卡、时间线上的工具步骤共用。
 * 文字按调用时的语言取（`t` 默认是当前语言的字典）。
 */

type ConfirmationFile = NonNullable<SuDuoToolConfirmationDto["publish"]>["files"][number];

/**
 * 从审批载荷里认出 SuDuo 写工具的确认卡（`nativeMethod = item/tool/call`，带 `suDuoTool`）。
 * 载荷形状对不上时返回 null，按普通审批显示。`suDuoTool` 放在载荷顶层；也兼容放在 `request` 里。
 */
export function suDuoToolConfirmationOf(payload: JsonValue): SuDuoToolConfirmationDto | null {
  const outer = objectValue(payload);
  const inner = objectValue(outer["request"]);
  const nativeMethod = outer["nativeMethod"] ?? inner["nativeMethod"];
  if (nativeMethod !== SUDUO_TOOL_NATIVE_METHOD) return null;
  const raw = objectValue(outer["suDuoTool"] ?? inner["suDuoTool"]);
  const toolName = typeof raw["tool"] === "string" ? raw["tool"].replace(/^suduo_/, "") : "";
  if (toolName !== "comment_submit" && toolName !== "artifact_publish") return null;
  const requirement = objectValue(raw["requirement"]);
  const comment = objectValue(raw["comment"]);
  const publish = objectValue(raw["publish"]);
  const duplicate = objectValue(raw["duplicateOf"]);
  const duplicateAt = timestampOf(duplicate["at"]);
  const files = Array.isArray(publish["files"]) ? publish["files"].map(fileOf).filter((file) => file !== null) : [];
  return {
    tool: toolName,
    requirement: {
      id: stringOr(requirement["id"], ""),
      projectId: stringOr(requirement["projectId"], ""),
      number: typeof requirement["number"] === "number" ? requirement["number"] : null,
      title: typeof requirement["title"] === "string" ? requirement["title"] : null,
    },
    ...(typeof comment["body"] === "string" ? { comment: { body: comment["body"] } } : {}),
    ...(toolName === "artifact_publish"
      ? { publish: { files, note: typeof publish["note"] === "string" && publish["note"].trim() !== "" ? publish["note"] : null } }
      : {}),
    duplicateOf: duplicateAt === null ? null : { at: duplicateAt },
  };
}

/** 确认卡标题：「发评论到 REQ-1「标题」」「发布确认版到 REQ-1「标题」」；编号与标题都没有时说「这条需求」。 */
export function suDuoToolConfirmationTitle(
  confirmation: SuDuoToolConfirmationDto,
  t: Messages = messagesFor(currentLocale()),
): string {
  const target = requirementLabel(confirmation.requirement, t);
  const text = t.timeline.suDuoTool;
  return confirmation.tool === "comment_submit" ? text.commentOn(target) : text.publishTo(target);
}

export function requirementLabel(
  requirement: { number: number | null; title: string | null },
  t: Messages = messagesFor(currentLocale()),
): string {
  const text = t.timeline.suDuoTool.requirement;
  const code = typeof requirement.number === "number" && requirement.number > 0 ? formatRequirementNumber(requirement.number) : null;
  const title = requirement.title !== null && requirement.title.trim() !== "" ? requirement.title.trim() : null;
  if (code !== null && title !== null) return text.codeAndTitle(code, title);
  if (code !== null) return code;
  if (title !== null) return text.title(title);
  return text.unnamed;
}

/** 重复提示（只告知，不拒绝；ADR-0004）：「本会话 14:32 已发过相同内容」。 */
export function duplicateNotice(
  confirmation: Pick<SuDuoToolConfirmationDto, "duplicateOf">,
  t: Messages = messagesFor(currentLocale()),
): string | null {
  if (confirmation.duplicateOf === null) return null;
  const at = formatClock(confirmation.duplicateOf.at);
  const text = t.timeline.suDuoTool;
  return confirmation.duplicateOf.pending === true ? text.duplicatePending(at) : text.duplicateSent(at);
}

/**
 * 时间线上工具步骤的标题：认识的 suduo 工具用动作名；「我的 MCP」的工具（`suduo_<短名>__<工具名>`，能力层一期）说成
 * 「调用 我的 MCP <名> · <工具名>」——来源取条目上的 `source`，没有时（旧事件）用短名；其它显示「调用 原名」。
 */
export function dynamicToolTitle(tool: string, t: Messages = messagesFor(currentLocale()), source?: JsonValue, args?: JsonValue): string {
  const internal = currentSuDuoToolName(tool);
  const label = suDuoToolTitle(internal, t);
  if (label !== null) {
    // 项目记忆工具（ADR-0028）：动作名后接是哪一条（「记一条记忆 · 本机跑测试先设 TMPDIR」）。
    const memory = Object.hasOwn(t.timeline.suDuoTool.memoryLabels, internal) ? memoryNameOf(args) : null;
    if (memory !== null) return t.timeline.suDuoTool.memoryNamed(label, memory);
    // 知识库工具（K2-2）：动作名后接搜的是什么、看的是哪篇（「搜知识库 · nginx」「读文档 · 总架构.md」）。
    const docs = Object.hasOwn(t.timeline.suDuoTool.docsLabels, internal) ? docsTargetOf(args) : null;
    return docs === null ? label : t.timeline.suDuoTool.memoryNamed(label, docs);
  }
  const capability = capabilityToolParts(internal, toolCallSourceOf(source));
  if (capability !== null) return t.timeline.suDuoTool.capabilityTool(capability.name, capability.tool);
  return tool === "" ? t.timeline.step.callUnnamedTool : t.timeline.step.callTool(tool);
}

/** `suduo_<短名>__<工具名>` → 来源名与工具名（SuDuo 自带工具的名字里没有 `__`）；不是这种写法返回 null。 */
function capabilityToolParts(internal: string, source: ToolCallSourceDto | null): { name: string; tool: string } | null {
  if (!internal.startsWith("suduo_")) return null;
  const exposed = internal.slice("suduo_".length);
  const split = exposed.indexOf("__");
  if (split <= 0) return null;
  const shortName = exposed.slice(0, split);
  return { name: source?.kind === "capability" ? source.name : shortName, tool: exposed.slice(split + 2) };
}

/**
 * 工具调用前确认卡（能力层一期，ADR-0020）要调用的东西：「我的 MCP jira · create_issue」或 SuDuo 自带工具的动作名（「发评论」）；
 * 认不出的工具写原名。
 */
export function toolCallSubject(card: ToolCallConfirmationDto, t: Messages = messagesFor(currentLocale())): string {
  if (card.source.kind === "capability") return t.timeline.suDuoTool.capabilitySubject(card.source.name, card.upstreamTool ?? card.tool);
  // 发评论：说清发到哪条需求（与原来的发评论卡同一说法）。
  if (card.tool === "comment_submit" && card.comment !== undefined) {
    return t.timeline.suDuoTool.commentOn(requirementLabel(card.comment.requirement ?? { number: null, title: null }, t));
  }
  const label = suDuoToolTitle("suduo_" + card.tool, t);
  return label ?? (card.tool === "" ? t.timeline.step.callUnnamedTool : card.tool);
}

/** 任一 SuDuo 工具（需求、房间、会话工具）的动作名；不认识的返回 null。 */
function suDuoToolTitle(tool: string, t: Messages): string | null {
  const { labels, roomLabels, sessionLabels, larkLabels, memoryLabels, docsLabels } = t.timeline.suDuoTool;
  if (Object.hasOwn(labels, tool)) return labels[tool as keyof typeof labels];
  if (Object.hasOwn(memoryLabels, tool)) return memoryLabels[tool as keyof typeof memoryLabels];
  if (Object.hasOwn(docsLabels, tool)) return docsLabels[tool as keyof typeof docsLabels];
  if (Object.hasOwn(larkLabels, tool)) return larkLabels[tool as keyof typeof larkLabels];
  if (Object.hasOwn(roomLabels, tool)) return roomLabels[tool as keyof typeof roomLabels];
  if (Object.hasOwn(sessionLabels, tool)) return sessionLabels[tool as keyof typeof sessionLabels];
  return null;
}

/** Agent 读另一个会话（session_read，多 Agent 协作 S7）读的是哪个会话、哪一层。 */
export interface SessionReadRef {
  sessionId: string;
  view: "summary" | "conversation" | "turns" | "turn" | "changes";
  /** conversation 的轮数、turn 的回合序号；其他层为 null。 */
  number: number | null;
}

const READ_VIEWS = new Set<SessionReadRef["view"]>(["summary", "conversation", "turns", "turn", "changes"]);

/** 认出 session_read 调用的参数；不是这个工具或参数不全时返回 null（按普通工具步骤显示）。 */
export function sessionReadRef(tool: string, args: JsonValue | undefined): SessionReadRef | null {
  if (currentSuDuoToolName(tool) !== "suduo_session_read") return null;
  const record = objectValue(parseArguments(args));
  const sessionId = record["sessionId"];
  if (typeof sessionId !== "string" || sessionId.trim() === "") return null;
  const raw = typeof record["view"] === "string" ? record["view"] : "summary";
  const view = READ_VIEWS.has(raw as SessionReadRef["view"]) ? (raw as SessionReadRef["view"]) : "summary";
  const numberOf = (value: JsonValue | undefined) => {
    const parsed = typeof value === "string" ? Number(value) : value;
    return typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  };
  const number = view === "turn" ? numberOf(record["turn"]) : view === "conversation" ? (numberOf(record["rounds"]) ?? 3) : null;
  return { sessionId: sessionId.trim(), view, number };
}

/** 读的那一层的说法：「概要」「最近 3 轮」「第 2 回合」。 */
export function sessionReadViewLabel(ref: SessionReadRef, t: Messages = messagesFor(currentLocale())): string {
  const views = t.sessionLinks.read.views;
  switch (ref.view) {
    case "conversation":
      return views.conversation(ref.number ?? 3);
    case "turn":
      return ref.number === null ? views.turns : views.turn(ref.number);
    default:
      return views[ref.view];
  }
}

/** 讨论句柄解析结果（讨论与会话互通 S2）：房间 / 话题 / 单条消息。 */
export interface ParsedRoomHandle {
  handle: string;
  roomId: string;
  targetKind: "room" | "thread" | "message";
  targetId: string | null;
}

const ROOM_HANDLE_EXACT = /^suduo:\/\/room\/([A-Za-z0-9_-]+)(?:\/(thread|message)\/([A-Za-z0-9_-]+))?$/iu;

/** 解析单个讨论句柄；不是约定格式时返回 null。 */
export function parseRoomHandle(raw: string): ParsedRoomHandle | null {
  const trimmed = raw.trim();
  const match = ROOM_HANDLE_EXACT.exec(trimmed);
  if (match === null || match[1] === undefined) return null;
  const kindRaw = match[2]?.toLowerCase();
  const targetKind: ParsedRoomHandle["targetKind"] =
    kindRaw === "thread" ? "thread" : kindRaw === "message" ? "message" : "room";
  return {
    handle: trimmed,
    roomId: match[1],
    targetKind,
    targetId: match[3] ?? null,
  };
}

/** Agent 读讨论（suduo_room_read，讨论与会话互通 S2）读的是哪个句柄、哪一层。 */
export interface RoomReadRef {
  handle: string;
  roomId: string;
  targetKind: "room" | "thread" | "message";
  targetId: string | null;
  view: "recent" | "thread" | "message" | "around" | "file";
}

const ROOM_READ_VIEWS = new Set<RoomReadRef["view"]>(["recent", "thread", "message", "around", "file"]);

/** 认出 suduo_room_read 调用的参数；不是这个工具或句柄不合法时返回 null（按普通工具步骤显示）。 */
export function roomReadRef(tool: string, args: JsonValue | undefined): RoomReadRef | null {
  if (currentSuDuoToolName(tool) !== "suduo_room_read") return null;
  const record = objectValue(parseArguments(args));
  const rawHandle = typeof record["handle"] === "string" ? record["handle"] : "";
  const parsed = parseRoomHandle(rawHandle);
  if (parsed === null) return null;
  const defaultView: RoomReadRef["view"] =
    parsed.targetKind === "thread" ? "thread" : parsed.targetKind === "message" ? "message" : "recent";
  const rawView = typeof record["view"] === "string" ? record["view"] : defaultView;
  const view = ROOM_READ_VIEWS.has(rawView as RoomReadRef["view"]) ? (rawView as RoomReadRef["view"]) : defaultView;
  return { ...parsed, view };
}

/** 读讨论那一层的说法：「最近消息」「话题」「单条消息」「上下文消息」「文件」。 */
export function roomReadViewLabel(ref: RoomReadRef, t: Messages = messagesFor(currentLocale())): string {
  return t.sessionLinks.roomRead.views[ref.view];
}

/** 时间线上 suduo_room_read 的可读标题：「读取了讨论 · 订单中心 · 导出慢」或「读取了讨论 · 最近消息」。 */
export function roomReadTitle(
  ref: RoomReadRef,
  options: { roomName?: string | null; topic?: string | null } = {},
  t: Messages = messagesFor(currentLocale()),
): string {
  const topic = options.topic?.trim() ?? "";
  const detail =
    topic !== "" && (ref.view === "thread" || ref.view === "message")
      ? topic
      : roomReadViewLabel(ref, t);
  const roomName = options.roomName?.trim() ?? "";
  return roomName === "" ? t.sessionLinks.roomRead.title(detail) : t.sessionLinks.roomRead.withRoom(roomName, detail);
}

const COMMENT_PREVIEW_CHARS = 60;

/**
 * 工具步骤的关键参数（等宽显示）：需求编号、附件 ID、确认版号、评论开头、要发布的文件。
 * 认不出的参数（非 suduo 工具）原样给紧凑 JSON。
 */
export function dynamicToolDetail(
  tool: string,
  args: JsonValue | undefined,
  t: Messages = messagesFor(currentLocale()),
): string {
  const text = t.timeline.suDuoTool;
  const value = parseArguments(args);
  const record = objectValue(value);
  const parts: string[] = [];
  const number = requirementNumberArg(record["number"]);
  if (number !== null) parts.push(formatRequirementNumber(number));
  if (typeof record["attachmentId"] === "string" && record["attachmentId"] !== "") parts.push(text.attachments([record["attachmentId"]]));
  if (typeof record["version"] === "number") parts.push(text.version(record["version"]));
  if (Array.isArray(record["attachmentIds"]) && record["attachmentIds"].length > 0) {
    parts.push(text.attachments(record["attachmentIds"].map(String)));
  }
  if (Array.isArray(record["paths"]) && record["paths"].length > 0) parts.push(t.timeline.joinList(record["paths"].map(String)));
  if (typeof record["body"] === "string" && record["body"].trim() !== "") parts.push(text.quote(clip(record["body"], COMMENT_PREVIEW_CHARS)));
  if (parts.length > 0 || suDuoToolTitle(currentSuDuoToolName(tool), t) !== null) return parts.join(" · ");
  return compactJson(value);
}

/** 工具结果：文本按段换行拼接，图片显示「（图片）」（服务端落库前已把图片地址换掉）。 */
export function dynamicToolOutput(contentItems: JsonValue | undefined, t: Messages = messagesFor(currentLocale())): string {
  if (!Array.isArray(contentItems)) return "";
  return contentItems
    .map((raw) => {
      const item = objectValue(raw);
      if (item["type"] === "inputText") return typeof item["text"] === "string" ? item["text"] : "";
      if (item["type"] === "inputImage") return t.timeline.suDuoTool.imageOutput;
      return "";
    })
    .filter((text) => text !== "")
    .join("\n");
}

function parseArguments(args: JsonValue | undefined): JsonValue | undefined {
  if (typeof args !== "string") return args;
  try {
    return JSON.parse(args) as JsonValue;
  } catch {
    return args;
  }
}

function fileOf(raw: JsonValue): ConfirmationFile | null {
  const file = objectValue(raw);
  if (typeof file["name"] !== "string") return null;
  return {
    name: file["name"],
    sizeBytes: typeof file["sizeBytes"] === "number" ? file["sizeBytes"] : null,
    source: file["source"] === "path" ? "path" : "attachment",
    ref: stringOr(file["ref"], ""),
  };
}

function timestampOf(value: JsonValue | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function stringOr(value: JsonValue | undefined, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function compactJson(value: JsonValue | undefined): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

/** 工具参数里的需求编号：数字、「12」或「REQ-12」都认（服务端同样都接受）。 */
function requirementNumberArg(value: JsonValue | undefined): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value !== "string") return null;
  const match = /^(?:req[-\s]?|#)?(\d{1,9})$/iu.exec(value.trim());
  return match ? Number(match[1]) : null;
}

/** 知识库工具参数里的对象：搜索是关键字，看大纲 / 读文档是文件名（带章节时接在后面）；没有返回 null。 */
function docsTargetOf(args: JsonValue | undefined): string | null {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return null;
  const clip = (value: string) => (value.length > 60 ? value.slice(0, 60) + "…" : value);
  const query = args["query"];
  if (typeof query === "string" && query.trim() !== "") return clip(query.replace(/\s+/gu, " ").trim());
  const path = args["path"];
  if (typeof path !== "string" || path.trim() === "") return null;
  const file = path.trim().split(/[\\/]/u).at(-1) ?? path;
  const section = args["section"];
  const suffix = typeof section === "number" ? ` §${String(section)}` : typeof section === "string" && section.trim() !== "" ? ` §${section.trim()}` : "";
  return clip(file + suffix);
}

/** 记忆工具参数里的名字（压成一行、太长截断）；没有返回 null。 */
function memoryNameOf(args: JsonValue | undefined): string | null {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return null;
  const name = args["name"];
  if (typeof name !== "string") return null;
  const line = name.replace(/\s+/gu, " ").trim();
  if (line === "") return null;
  return line.length > 60 ? line.slice(0, 60) + "…" : line;
}
