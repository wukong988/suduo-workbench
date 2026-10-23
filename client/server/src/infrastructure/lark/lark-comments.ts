import type { LarkClient } from "./lark-client.js";

/**
 * 多维表格行评论与评论人名字的接口（Lark 行评论需求 4.1、4.3）：都以登录者本人的令牌经 LarkClient 请求，失败抛 LarkApiError。
 * 字段名按飞书开放平台文档与官方 lark-cli（v1.0.57 起支持多维表格记录评论）核对（2026-10-22）：
 * - `GET  /open-apis/drive/v1/files/:base_token/comments?file_type=bitable&page_size≤100&user_id_type=open_id`
 *   → `items[] {comment_id, user_id, create_time(秒), is_solved, is_whole, quote, has_more, page_token, reply_list.replies[]}`、`has_more`、`page_token`。
 *   一次返回整个多维表格的评论；每条属于哪一行由 `recordIdOfComment` 认（实测后定，需求 D6）。
 * - `GET  …/comments/:comment_id/replies?file_type=bitable` → `items[]`（回复没取全时补）。
 * - `POST …/files/:base_token/new_comments`（体 `{file_type: "bitable", anchor: {block_id: 表, base_record_id, base_view_id}, reply_elements[]}`）
 *   → `{comment_id, reply_id}`。多维表格没有全文评论，评论都挂在行上；视图只决定从通知点进来打开哪个视图。
 * - `POST …/comments/:comment_id/replies?file_type=bitable`（体 `{content: {elements: [{type: "text_run", text_run: {text}}]}}`）→ `{reply_id}`。
 * - `POST /open-apis/contact/v3/users/basic_batch?user_id_type=open_id`（体 `{user_ids ≤ 10}`）→ `users[] {user_id, name}`。
 * 回复的元素：`text_run {text}`、`docs_link {url}`、`person {user_id}`；图片在 `extra.image_list`（不能下载，只说有图）。
 * 评论写接口在 LarkClient 里不做限流重试（同行的写接口）。
 */

/** 列评论每页条数（上限 100）。 */
const COMMENT_PAGE_SIZE = 100;
/** 一次最多翻这么多页（2000 条），超出时说明只显示了最近的（需求第七节）。 */
export const COMMENT_MAX_PAGES = 20;
/** 回复没取全时，每条评论最多再翻这么多页。 */
const REPLY_MAX_PAGES = 5;
/** 名字批量查询一次最多几个（basic_batch 上限 10）。 */
export const USER_BATCH_SIZE = 10;
/** 发评论时一段文字的上限（new_comments 的 text 元素 1–1000 字）。 */
export const COMMENT_ELEMENT_MAX = 1000;

export type LarkCommentElementRaw =
  | { type: "text"; text: string }
  | { type: "link"; url: string }
  | { type: "mention"; openId: string };

export interface LarkCommentReplyRaw {
  replyId: string;
  userId: string | null;
  /** 毫秒。 */
  createdAt: number | null;
  elements: LarkCommentElementRaw[];
  hasImages: boolean;
}

export interface LarkCommentRaw {
  commentId: string;
  userId: string | null;
  createdAt: number | null;
  solved: boolean;
  /** 这条评论挂在哪一行（认不出为 null）。 */
  recordId: string | null;
  replies: LarkCommentReplyRaw[];
  /** Lark 说回复没给全（列表里只带了一部分）。 */
  repliesMore: boolean;
  repliesPageToken: string | null;
  /** 原样留着：认行用（实测期），不外传。 */
  source: Record<string, unknown>;
}

export interface LarkCommentPage {
  comments: LarkCommentRaw[];
  /** 翻到上限还没取完。 */
  truncated: boolean;
}

interface RawElement {
  type?: string;
  text_run?: { text?: string } | null;
  docs_link?: { url?: string } | null;
  person?: { user_id?: string } | null;
}

interface RawReply {
  reply_id?: string;
  user_id?: string;
  create_time?: number | string;
  content?: { elements?: RawElement[] | null } | null;
  extra?: { image_list?: unknown[] | null } | null;
}

interface RawComment extends Record<string, unknown> {
  comment_id?: string;
  user_id?: string;
  create_time?: number | string;
  is_solved?: boolean;
  has_more?: boolean;
  page_token?: string;
  reply_list?: { replies?: RawReply[] | null } | null;
}

interface Page<T> {
  items?: T[] | null;
  has_more?: boolean;
  page_token?: string;
}

export class LarkComments {
  constructor(private readonly client: Pick<LarkClient, "request">) {}

  /** 整个多维表格的评论（翻页取全，最多 COMMENT_MAX_PAGES 页）。 */
  async list(baseToken: string): Promise<LarkCommentPage> {
    const comments: LarkCommentRaw[] = [];
    let pageToken: string | undefined;
    for (let index = 0; index < COMMENT_MAX_PAGES; index += 1) {
      const page = await this.client.request<Page<RawComment> | null>({
        method: "GET",
        path: `/open-apis/drive/v1/files/${enc(baseToken)}/comments`,
        query: {
          file_type: "bitable",
          user_id_type: "open_id",
          page_size: COMMENT_PAGE_SIZE,
          ...(pageToken === undefined ? {} : { page_token: pageToken }),
        },
      });
      for (const item of page?.items ?? []) {
        const comment = commentOf(item);
        if (comment !== null) comments.push(comment);
      }
      if (page?.has_more !== true || typeof page.page_token !== "string" || page.page_token === "") return { comments, truncated: false };
      pageToken = page.page_token;
    }
    return { comments, truncated: true };
  }

  /** 一条评论的全部回复（列表里没给全时补）。 */
  async replies(baseToken: string, commentId: string): Promise<LarkCommentReplyRaw[]> {
    const replies: LarkCommentReplyRaw[] = [];
    let pageToken: string | undefined;
    for (let index = 0; index < REPLY_MAX_PAGES; index += 1) {
      const page = await this.client.request<Page<RawReply> | null>({
        method: "GET",
        path: `/open-apis/drive/v1/files/${enc(baseToken)}/comments/${enc(commentId)}/replies`,
        query: {
          file_type: "bitable",
          user_id_type: "open_id",
          page_size: COMMENT_PAGE_SIZE,
          ...(pageToken === undefined ? {} : { page_token: pageToken }),
        },
      });
      for (const item of page?.items ?? []) {
        const reply = replyOf(item);
        if (reply !== null) replies.push(reply);
      }
      if (page?.has_more !== true || typeof page.page_token !== "string" || page.page_token === "") break;
      pageToken = page.page_token;
    }
    return byTime(replies);
  }

  /** 在一行上发一条新评论。 */
  async createOnRecord(
    baseToken: string,
    target: { tableId: string; recordId: string; viewId: string },
    text: string,
  ): Promise<{ commentId: string; replyId: string | null }> {
    const data = await this.client.request<{ comment_id?: string; reply_id?: string } | null>({
      method: "POST",
      path: `/open-apis/drive/v1/files/${enc(baseToken)}/new_comments`,
      body: {
        file_type: "bitable",
        anchor: { block_id: target.tableId, base_record_id: target.recordId, base_view_id: target.viewId },
        reply_elements: splitText(text).map((part) => ({ type: "text", text: part })),
      },
      retryRateLimit: false,
    });
    return { commentId: data?.comment_id ?? "", replyId: data?.reply_id ?? null };
  }

  /** 回复一条评论。 */
  async reply(baseToken: string, commentId: string, text: string): Promise<{ replyId: string | null }> {
    const data = await this.client.request<{ reply_id?: string } | null>({
      method: "POST",
      path: `/open-apis/drive/v1/files/${enc(baseToken)}/comments/${enc(commentId)}/replies`,
      query: { file_type: "bitable" },
      body: { content: { elements: splitText(text).map((part) => ({ type: "text_run", text_run: { text: part } })) } },
      retryRateLimit: false,
    });
    return { replyId: data?.reply_id ?? null };
  }

  /** 一批 open_id 的名字（每次最多 USER_BATCH_SIZE 个）；没给名字的不在结果里。 */
  async userNames(openIds: readonly string[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    const data = await this.client.request<{ users?: Array<Record<string, unknown>> | null } | null>({
      method: "POST",
      path: "/open-apis/contact/v3/users/basic_batch",
      query: { user_id_type: "open_id" },
      body: { user_ids: openIds.slice(0, USER_BATCH_SIZE) },
    });
    for (const user of data?.users ?? []) {
      const id = typeof user["user_id"] === "string" ? user["user_id"] : typeof user["open_id"] === "string" ? user["open_id"] : null;
      const name = nameOf(user);
      if (id !== null && name !== null) names.set(id, name);
    }
    return names;
  }
}

/**
 * 这条评论挂在哪一行。公开文档没写列评论的返回里有没有行（需求 D6），这里按实测到的字段认；认不出为 null。
 * 候选：评论上的 `base_record_id` / `record_id`，或 `anchor` 里的同名字段。
 */
export function recordIdOfComment(item: Record<string, unknown>): string | null {
  const direct = stringOf(item["base_record_id"]) ?? stringOf(item["record_id"]);
  if (direct !== null) return direct;
  const anchor = item["anchor"];
  if (anchor !== null && typeof anchor === "object") {
    const record = anchor as Record<string, unknown>;
    return stringOf(record["base_record_id"]) ?? stringOf(record["record_id"]);
  }
  return null;
}

/** 把正文切成每段不超过 COMMENT_ELEMENT_MAX 字（按字符，不切开代理对）。 */
export function splitText(text: string): string[] {
  const chars = [...text];
  const parts: string[] = [];
  for (let index = 0; index < chars.length; index += COMMENT_ELEMENT_MAX) parts.push(chars.slice(index, index + COMMENT_ELEMENT_MAX).join(""));
  return parts.length === 0 ? [""] : parts;
}

function commentOf(item: RawComment): LarkCommentRaw | null {
  if (typeof item.comment_id !== "string" || item.comment_id === "") return null;
  const replies = byTime(
    (item.reply_list?.replies ?? []).flatMap((reply) => {
      const parsed = replyOf(reply);
      return parsed === null ? [] : [parsed];
    }),
  );
  return {
    commentId: item.comment_id,
    userId: stringOf(item.user_id),
    createdAt: secondsToMs(item.create_time),
    solved: item.is_solved === true,
    recordId: recordIdOfComment(item),
    replies,
    repliesMore: item.has_more === true,
    repliesPageToken: stringOf(item.page_token),
    source: item,
  };
}

function replyOf(item: RawReply): LarkCommentReplyRaw | null {
  if (typeof item.reply_id !== "string" || item.reply_id === "") return null;
  const elements: LarkCommentElementRaw[] = [];
  for (const element of item.content?.elements ?? []) {
    if (element.type === "text_run" && typeof element.text_run?.text === "string") elements.push({ type: "text", text: element.text_run.text });
    else if (element.type === "docs_link" && typeof element.docs_link?.url === "string") elements.push({ type: "link", url: element.docs_link.url });
    else if (element.type === "person" && typeof element.person?.user_id === "string") elements.push({ type: "mention", openId: element.person.user_id });
  }
  return {
    replyId: item.reply_id,
    userId: stringOf(item.user_id),
    createdAt: secondsToMs(item.create_time),
    elements,
    hasImages: Array.isArray(item.extra?.image_list) && item.extra.image_list.length > 0,
  };
}

/** 回复按时间先后（第一条是评论正文）；Lark 给的顺序不保证，时间相同或缺失的保持原来的先后。 */
function byTime(replies: LarkCommentReplyRaw[]): LarkCommentReplyRaw[] {
  return replies
    .map((reply, index) => ({ reply, index }))
    .sort((a, b) => (a.reply.createdAt ?? Number.MAX_SAFE_INTEGER) - (b.reply.createdAt ?? Number.MAX_SAFE_INTEGER) || a.index - b.index)
    .map((entry) => entry.reply);
}

function nameOf(user: Record<string, unknown>): string | null {
  for (const key of ["name", "user_name", "display_name", "en_name"]) {
    const value = user[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    // 有的返回把名字放在 i18n 对象里：取默认值。
    if (value !== null && typeof value === "object") {
      const fallback = (value as Record<string, unknown>)["default_value"];
      if (typeof fallback === "string" && fallback.trim() !== "") return fallback.trim();
    }
  }
  return null;
}

function secondsToMs(value: unknown): number | null {
  const seconds = typeof value === "number" ? value : typeof value === "string" && /^\d+$/u.test(value) ? Number(value) : null;
  return seconds === null || !Number.isFinite(seconds) || seconds <= 0 ? null : seconds * 1000;
}

function stringOf(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function enc(value: string): string {
  return encodeURIComponent(value);
}
