import type { JsonValue } from "@suduo/client-contracts";

/** 第一条消息占位名的最大字数（按字符计，超出以 … 结尾；需求「会话自动命名」4.2）。 */
export const TITLE_EXCERPT_MAX_CHARS = 30;
/** Agent 起的名字最多留多少字（R6）。 */
export const AGENT_TITLE_MAX_CHARS = 60;
/** 交给模型起名的消息最多多少字（R7）。 */
export const TITLE_SOURCE_MAX_CHARS = 2000;

/** 「接着做」预填的开头（「接着 [原会话](suduo://session/<ID>) 继续：」/「Continue from [...](...): 」）：占位名不算它。 */
const CONTINUE_PREFIX = /^[^[\n，,。.!?！？:：]{0,16}\[[^\]\n]*\]\(suduo:\/\/session\/[0-9a-f-]{36}\)[^\n，,。.!?！？:：]{0,8}[:：]\s*/iu;
/** Markdown 链接与图片：只留文字。 */
const MARKDOWN_LINK = /!?\[([^\]\n]*)\]\([^)\s]*\)/gu;

/** 一条用户消息（message.submitted 的 content）里的文字段，按段换行连接；没有文字为空串。 */
export function messageText(content: JsonValue | undefined): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part !== null && typeof part === "object" && !Array.isArray(part) && part["type"] === "text" && typeof part["text"] === "string" ? part["text"] : ""))
    .filter((text) => text.trim() !== "")
    .join("\n");
}

/**
 * 第一条消息的占位名：去掉「接着做」预填的开头（continued 时）、链接只留文字、空白合并、超出 30 字补「…」。
 * 没有文字时返回 null（不占位，等下一条）。
 */
export function titleExcerpt(text: string, options: { continued?: boolean } = {}): string | null {
  const body = options.continued === true ? text.replace(CONTINUE_PREFIX, "") : text;
  const collapsed = body.replace(MARKDOWN_LINK, "$1").replace(/\s+/gu, " ").trim();
  if (collapsed === "") return null;
  const characters = Array.from(collapsed);
  if (characters.length <= TITLE_EXCERPT_MAX_CHARS) return collapsed;
  return characters.slice(0, TITLE_EXCERPT_MAX_CHARS).join("").trimEnd() + "…";
}

/** 交给模型起名的消息：同占位的处理（不截 30 字），最多 2000 字。 */
export function titleSourceText(text: string, options: { continued?: boolean } = {}): string {
  const body = options.continued === true ? text.replace(CONTINUE_PREFIX, "") : text;
  return Array.from(body.replace(MARKDOWN_LINK, "$1").trim()).slice(0, TITLE_SOURCE_MAX_CHARS).join("");
}

// 模型回答里可能包着名字的各种引号与书名号，不是界面文字。
/* eslint-disable no-restricted-syntax */
const WRAPPING_QUOTES: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
  ["《", "》"],
  ["【", "】"],
];
/* eslint-enable no-restricted-syntax */
const TRAILING_PUNCTUATION = /[\s.。．!！?？,，;；:：、…]+$/u;

/**
 * Agent 起的名字清洗（R6）：认得出 JSON（{"title": …}）就取 title；取第一行非空、去掉 Markdown 标记与成对引号、
 * 去掉句末标点、空白合并，最多 60 字。清洗后为空返回 null（当作没拿到）。
 */
export function cleanAgentTitle(raw: string): string | null {
  let text = raw.trim();
  const fromJson = jsonTitle(text);
  if (fromJson !== null) text = fromJson;
  text = text.split(/\r?\n/u).map((line) => line.trim()).find((line) => line !== "") ?? "";
  text = text.replace(/\*\*|__/gu, "").replace(/^#+\s*/u, "").replace(/^(?:title|标题)\s*[:：]\s*/iu, "");
  for (let changed = true; changed; ) {
    changed = false;
    // 句末标点可能在引号外（「名字」。）：先去掉再看引号。
    text = text.replace(TRAILING_PUNCTUATION, "").trim();
    for (const [open, close] of WRAPPING_QUOTES) {
      if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) {
        text = text.slice(open.length, text.length - close.length);
        changed = true;
      }
    }
  }
  text = text.replace(TRAILING_PUNCTUATION, "").replace(/\s+/gu, " ").trim();
  if (text === "") return null;
  return Array.from(text).slice(0, AGENT_TITLE_MAX_CHARS).join("").trimEnd();
}

function jsonTitle(text: string): string | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const title = (parsed as Record<string, unknown>)["title"];
      if (typeof title === "string") return title;
    }
  } catch {
    // 不是 JSON：按纯文字处理。
  }
  return null;
}
