import type {
  LarkCommentAuthorDto,
  LarkCommentDto,
  LarkCommentReplyDto,
  LarkCommentSegmentDto,
  LarkRecordCommentsDto,
  LarkSite,
  LarkViewDto,
} from "@suduo/client-contracts";
import type { GetProjectExternalBoardResponse } from "@suduo/cloud-contracts";
import { ApiError } from "../api-error.js";
import { LarkApiError } from "../../infrastructure/lark/lark-errors.js";
import { USER_BATCH_SIZE, type LarkCommentPage, type LarkCommentRaw, type LarkCommentReplyRaw, type LarkComments } from "../../infrastructure/lark/lark-comments.js";
import { toApiError } from "./lark-board-service.js";

/** 整个多维表格的评论在本机缓存多久（同看板 30 秒）。 */
const LIST_TTL_MS = 30_000;
/** 评论人名字缓存多久。 */
const NAME_TTL_MS = 60 * 60_000;
/** 名字查询没权限后多久内不再查（缺「获取用户基本信息」时每次都查一遍没有意义）。 */
const NAME_DENIED_MS = 5 * 60_000;
/** 名字查询别的失败之后隔多久再查。 */
const NAME_RETRY_MS = 60_000;
/** 一次最多给几条评论补全回复。 */
const REPLY_FILL_MAX = 30;
/** 一次最多查几个人的名字（basic_batch 每次 10 个，限 5 次 / 秒，串行）。 */
const NAME_LOOKUP_MAX = 50;
/** 评论正文的上限（需求 4.1：最多 4000 字）。 */
export const LARK_COMMENT_TEXT_MAX = 4_000;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

export interface LarkCommentServiceDependencies {
  comments: Pick<LarkComments, "list" | "replies" | "createOnRecord" | "reply" | "userNames">;
  /** 表的视图（发评论要带一个视图：只决定从通知点进来打开哪个视图）。 */
  views(baseToken: string, tableId: string): Promise<LarkViewDto[]>;
  remote: { getExternalBoard(projectId: string): Promise<GetProjectExternalBoardResponse> };
  /** 设置里应用的站点；没设置应用为 null。 */
  appSite(): LarkSite | null;
  /** 当前登录的 Lark 账号：缓存按它分开，自己写的显示「你」。 */
  currentUser(): { openId: string; name: string } | null;
  now?: () => number;
  /** 只记事件与结论，不记评论内容。 */
  log?: (line: Record<string, unknown>) => void;
}

/** 一行的评论（工具与界面共用）。 */
export interface RecordComments {
  comments: LarkCommentDto[];
  truncated: boolean;
  namesAvailable: boolean;
  /** 整个多维表格里认不出属于哪一行的评论数（需求 D6：Lark 没给行时）。 */
  unattributed: number;
}

interface CacheEntry<T> {
  at: number;
  value: T;
}

/**
 * Lark 行评论（Lark 行评论需求 4.1、4.3；ADR-0023）：以登录者本人的身份读写多维表格一行的评论。列评论的接口一次给整个多维表格，
 * 本机按（Lark 账号、多维表格）缓存 30 秒，按行筛出来；评论人的名字批量查、缓存 1 小时，缺权限时写「Lark 用户」（R8）。
 * 内容只在本机内存里，不落盘、不上传。
 *
 * 一致性（ADR-0004）：没有拒绝式守卫。回复已解决的评论、回复不在这一行的评论是 Lark 本身的限制或输入不对，说明怎么办。
 */
export class LarkCommentService {
  private readonly lists = new Map<string, CacheEntry<LarkCommentPage>>();
  private readonly inflight = new Map<string, Promise<LarkCommentPage>>();
  private readonly names = new Map<string, CacheEntry<string>>();
  private namesDeniedUntil = 0;
  /** 名字查询别的失败（限流、网络、通讯录范围）之后多久内不再查（独立复核低-7）。 */
  private namesRetryAt = 0;
  /** 每次丢缓存加 1：丢之前发起、之后才回来的读取不写回缓存（发评论之前读到的旧列表不盖回去）。 */
  private dropped = 0;

  constructor(private readonly deps: LarkCommentServiceDependencies) {}

  /**
   * 界面用（GET …/lark/records/:recordId/comments）：这一行在哪张表同行详情——给了 base / table 就是那张表（换表前的旧表），
   * 否则是项目现在接入的表。读不到按 Lark 的原因说明（toApiError）。
   */
  async recordComments(projectId: string, recordId: string, options: { baseToken?: string; tableId?: string; refresh?: boolean } = {}): Promise<LarkRecordCommentsDto> {
    if (!ID_PATTERN.test(recordId)) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.board.recordIdInvalid);
    if ((options.baseToken !== undefined && !ID_PATTERN.test(options.baseToken)) || (options.tableId !== undefined && !ID_PATTERN.test(options.tableId))) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.board.tableIdInvalid);
    }
    const site = this.deps.appSite();
    if (site === null) throw toApiError(new LarkApiError("not_configured", "Lark app is not set up"));
    let baseToken = options.baseToken;
    if (baseToken === undefined) {
      const config = (await this.deps.remote.getExternalBoard(projectId)).board;
      if (config === null) throw new ApiError(409, "LARK_BOARD_NOT_CONFIGURED", (t) => t.lark.board.notConfigured);
      if (config.site !== site) {
        throw new ApiError(409, "LARK_SITE_MISMATCH", (t) => t.lark.board.siteMismatch(t.lark.sites[config.site], t.lark.sites[site]), {
          linkSite: config.site,
          appSite: site,
        });
      }
      baseToken = config.baseToken;
    }
    const base = baseToken;
    const result = await this.lark(() => this.forRecord(base, recordId, { ...(options.refresh === undefined ? {} : { refresh: options.refresh }) }));
    return {
      recordId,
      comments: result.comments,
      truncated: result.truncated,
      namesAvailable: result.namesAvailable,
      unattributed: result.unattributed,
      fetchedAt: new Date(this.now()).toISOString(),
    };
  }

  /** 一行的评论：未解决的在前、各按时间先后；回复补全；名字补上。失败抛 LarkApiError。 */
  async forRecord(baseToken: string, recordId: string, options: { refresh?: boolean } = {}): Promise<RecordComments> {
    const page = await this.list(baseToken, options.refresh === true);
    const mine = page.comments.filter((comment) => comment.recordId === recordId);
    const unattributed = page.comments.filter((comment) => comment.recordId === null).length;
    const filled = await this.fillReplies(baseToken, mine);
    const names = await this.resolveNames(filled);
    const comments = filled.map((comment) => this.toDto(comment, names.names));
    comments.sort((a, b) => Number(a.solved) - Number(b.solved) || timeOf(a.createdAt) - timeOf(b.createdAt));
    if (unattributed > 0) this.log({ event: "suduo.lark.comments_unattributed", count: unattributed, total: page.comments.length });
    return { comments, truncated: page.truncated, namesAvailable: names.available, unattributed };
  }

  /**
   * 一条评论（回复时的确认卡与校验用）：found 为 null 时这个多维表格里没有它；truncated = 评论太多只读了一部分，
   * 没找到不代表没有（独立复核低-3）。
   */
  async find(baseToken: string, commentId: string): Promise<{ found: { comment: LarkCommentDto; recordId: string | null } | null; truncated: boolean }> {
    const page = await this.list(baseToken, false);
    const raw = page.comments.find((comment) => comment.commentId === commentId);
    if (raw === undefined) return { found: null, truncated: page.truncated };
    const names = await this.resolveNames([raw]);
    return { found: { comment: this.toDto(raw, names.names), recordId: raw.recordId }, truncated: page.truncated };
  }

  /** 视图（发评论用）：给了就用，没给取这张表的第一个视图；表里一个视图都没有为 null。 */
  async viewFor(baseToken: string, tableId: string, preferred: string | null): Promise<string | null> {
    if (preferred !== null && preferred !== "") return preferred;
    const views = await this.deps.views(baseToken, tableId);
    return views[0]?.id ?? null;
  }

  /** 发评论或回复（以登录者本人的身份）；成了丢掉这个多维表格的评论缓存。失败抛 LarkApiError。 */
  async create(input: { baseToken: string; tableId: string; recordId: string; viewId: string; text: string; replyTo: string | null }): Promise<{ commentId: string; replyId: string | null }> {
    try {
      if (input.replyTo !== null) {
        const reply = await this.deps.comments.reply(input.baseToken, input.replyTo, input.text);
        return { commentId: input.replyTo, replyId: reply.replyId };
      }
      return await this.deps.comments.createOnRecord(input.baseToken, { tableId: input.tableId, recordId: input.recordId, viewId: input.viewId }, input.text);
    } finally {
      // 成了要重读；没成（含说不准写没写进去）也重读，看到的以 Lark 为准。
      this.drop(input.baseToken);
    }
  }

  /** 丢掉一个多维表格的评论缓存。 */
  drop(baseToken: string): void {
    this.dropped += 1;
    const suffix = `|${baseToken}`;
    for (const key of [...this.lists.keys()]) if (key.endsWith(suffix)) this.lists.delete(key);
    for (const key of [...this.inflight.keys()]) if (key.endsWith(suffix)) this.inflight.delete(key);
  }

  /** 登录换了人或没了：全部丢掉。 */
  dropAll(): void {
    this.dropped += 1;
    this.lists.clear();
    this.inflight.clear();
    this.names.clear();
    this.namesDeniedUntil = 0;
    this.namesRetryAt = 0;
  }

  // ── 内部 ──────────────────────────────────────────────────────────────────

  private async list(baseToken: string, refresh: boolean): Promise<LarkCommentPage> {
    const key = `${this.deps.currentUser()?.openId ?? ""}|${baseToken}`;
    if (!refresh) {
      const cached = this.lists.get(key);
      if (cached !== undefined && this.now() - cached.at < LIST_TTL_MS) return cached.value;
      const running = this.inflight.get(key);
      if (running !== undefined) return await running;
    }
    const dropped = this.dropped;
    const loading = this.deps.comments.list(baseToken);
    this.inflight.set(key, loading);
    try {
      const page = await loading;
      if (dropped === this.dropped) this.lists.set(key, { at: this.now(), value: page });
      return page;
    } finally {
      if (this.inflight.get(key) === loading) this.inflight.delete(key);
    }
  }

  /** 列表里回复没给全的评论：再取一次回复（最多 REPLY_FILL_MAX 条评论；取不到就用列表里有的）。 */
  private async fillReplies(baseToken: string, comments: readonly LarkCommentRaw[]): Promise<LarkCommentRaw[]> {
    let budget = REPLY_FILL_MAX;
    const result: LarkCommentRaw[] = [];
    for (const comment of comments) {
      if (!comment.repliesMore || budget <= 0) {
        result.push(comment);
        continue;
      }
      budget -= 1;
      try {
        const replies = await this.deps.comments.replies(baseToken, comment.commentId);
        result.push(replies.length >= comment.replies.length ? { ...comment, replies, repliesMore: false } : comment);
      } catch (error) {
        this.log({ event: "suduo.lark.comment_replies_failed", reason: error instanceof LarkApiError ? error.kind : "unknown" });
        result.push(comment);
      }
    }
    return result;
  }

  /** 评论人与 @ 的人的名字：先看缓存，缺的批量查；没权限就不查了（R8）。 */
  private async resolveNames(comments: readonly LarkCommentRaw[]): Promise<{ names: Map<string, string>; available: boolean }> {
    const me = this.deps.currentUser();
    const ids = new Set<string>();
    for (const comment of comments) {
      if (comment.userId !== null) ids.add(comment.userId);
      for (const reply of comment.replies) {
        if (reply.userId !== null) ids.add(reply.userId);
        for (const element of reply.elements) if (element.type === "mention") ids.add(element.openId);
      }
    }
    const names = new Map<string, string>();
    const missing: string[] = [];
    for (const id of ids) {
      if (me !== null && id === me.openId) {
        names.set(id, me.name);
        continue;
      }
      const cached = this.names.get(id);
      if (cached !== undefined && this.now() - cached.at < NAME_TTL_MS) names.set(id, cached.value);
      else missing.push(id);
    }
    if (missing.length === 0) return { names, available: true };
    if (this.now() < this.namesDeniedUntil) return { names, available: false };
    if (this.now() < this.namesRetryAt) return { names, available: true };
    let available = true;
    for (let index = 0; index < Math.min(missing.length, NAME_LOOKUP_MAX); index += USER_BATCH_SIZE) {
      try {
        const found = await this.deps.comments.userNames(missing.slice(index, index + USER_BATCH_SIZE));
        for (const [id, name] of found) {
          names.set(id, name);
          this.names.set(id, { at: this.now(), value: name });
        }
      } catch (error) {
        if (error instanceof LarkApiError && error.kind === "permission") {
          this.namesDeniedUntil = this.now() + NAME_DENIED_MS;
          available = false;
          break;
        }
        // 别的错误（限流、网络、通讯录范围）：这一轮先不写名字，1 分钟后再查。
        this.namesRetryAt = this.now() + NAME_RETRY_MS;
        this.log({ event: "suduo.lark.comment_names_failed", reason: error instanceof LarkApiError ? error.kind : "unknown" });
        break;
      }
    }
    return { names, available };
  }

  private toDto(comment: LarkCommentRaw, names: ReadonlyMap<string, string>): LarkCommentDto {
    return {
      id: comment.commentId,
      author: this.author(comment.userId ?? comment.replies[0]?.userId ?? null, names),
      solved: comment.solved,
      createdAt: isoOf(comment.createdAt),
      replies: comment.replies.map((reply) => this.replyDto(reply, names)),
    };
  }

  private replyDto(reply: LarkCommentReplyRaw, names: ReadonlyMap<string, string>): LarkCommentReplyDto {
    return {
      id: reply.replyId,
      author: this.author(reply.userId, names),
      createdAt: isoOf(reply.createdAt),
      segments: reply.elements.map((element): LarkCommentSegmentDto => {
        if (element.type === "text") return { type: "text", text: element.text };
        if (element.type === "link") return { type: "link", url: element.url };
        return { type: "mention", openId: element.openId, name: names.get(element.openId) ?? null };
      }),
      hasImages: reply.hasImages,
    };
  }

  private author(openId: string | null, names: ReadonlyMap<string, string>): LarkCommentAuthorDto {
    const me = this.deps.currentUser();
    return { openId, name: openId === null ? null : (names.get(openId) ?? null), isMe: me !== null && openId !== null && openId === me.openId };
  }

  private async lark<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof LarkApiError) throw toApiError(error);
      throw error;
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private log(line: Record<string, unknown>): void {
    this.deps.log?.(line);
  }
}

/** 评论正文的纯文本（工具回包、确认卡引用用）：@ 的人写成 @名字，链接原样，图片写占位。 */
export function commentPlainText(reply: Pick<LarkCommentReplyDto, "segments" | "hasImages">, labels: { someone: string; image: string }): string {
  const text = reply.segments
    .map((segment) => (segment.type === "text" ? segment.text : segment.type === "link" ? segment.url : `@${segment.name ?? labels.someone}`))
    .join("");
  return reply.hasImages ? `${text}${text === "" ? "" : " "}${labels.image}` : text;
}

function isoOf(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function timeOf(iso: string | null): number {
  return iso === null ? 0 : Date.parse(iso);
}
