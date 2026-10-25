import { REQUIREMENT_CREATE_PREVIEW_SUMMARY_MAX, type RequirementCreatePreviewDto } from "@suduo/client-contracts";
import {
  REQUIREMENT_ASSIGNEE_FILTER_ME,
  REQUIREMENT_ASSIGNEE_FILTER_NONE,
  REQUIREMENT_PRIORITIES,
  REQUIREMENT_PRIORITY_FILTER_NONE,
  REQUIREMENT_STATUSES,
  type CreateRequirementRequest,
  type RequirementPriority,
  type RequirementStatus,
  type UserSummaryDto,
} from "@suduo/cloud-contracts";
import { ApiError } from "../api-error.js";
import { isRemoteRouteMissing, type RequirementsRemoteClient } from "../../infrastructure/requirements-v2/remote-client.js";
import { failure, formatTime, textResult, toolFormat, type ToolFormat, type ToolResult } from "./format.js";
import type { ToolSessionContext } from "./requirement-tools.js";

/**
 * 查需求与建需求（需求「会话里查需求与建需求」）：查需求只读，建需求是写——调用前确认（ADR-0020）在工具服务那边，
 * 这里只负责参数、预览与执行。只作用于会话所属的项目（R2），以登录成员本人的身份调云端（R8）。
 */

/** 工具实现用到的远程接口（RequirementsRemoteClient 的子集，测试里可替换）。 */
export type RequirementBoardRemote = Pick<RequirementsRemoteClient, "listRequirements" | "createRequirement" | "listProjectMembers" | "listUsers" | "me">;

/** 与界面「新建需求」一致的上限（R4；本机服务 requirements-v2-service 的校验）。 */
const TITLE_MAX = 200;
const SUMMARY_MAX = 4_000;
/** 查需求的关键字上限（云端 listRequirements 的 schema）。 */
const QUERY_MAX = 200;
const LIST_DEFAULT = 20;
const LIST_MAX = 50;
/** 负责人对不上时最多列出多少个成员。 */
const MEMBER_HINT_LIMIT = 30;
/** 确认卡上最多列几条同名需求。 */
const SAME_TITLE_LIMIT = 5;
/** 查同名最多翻几页（每页 50 条）；还没翻完就在卡上写明「没查全」。 */
const SAME_TITLE_PAGES = 3;
/** 兜底卡的预览最多等多久。 */
const PREVIEW_TIMEOUT_MS = 5_000;
/**
 * Agent 来问时，出卡前的补充（参数准备 + 预览）一共最多用多久：运行时外层只等 6 秒（TOOL_CARD_EXTRAS_TIMEOUT_MS），
 * 超了整张卡就没有预览；预览只用参数准备剩下的时间（复核 L2）。
 */
const CARD_BUDGET_MS = 4_500;

/** 校验过的建需求参数：发给云端的请求体与负责人显示名（预览用）。 */
export interface PreparedRequirementCreate {
  input: CreateRequirementRequest & { title: string; summary: string; status: RequirementStatus; priority: RequirementPriority | null; assigneeId: string | null };
  assigneeName: string | null;
}

export class RequirementBoardTools {
  constructor(
    private readonly remote: RequirementBoardRemote,
    private readonly options: { previewTimeoutMs?: number } = {},
  ) {}

  /** 查需求（4.1）：按条件列出当前项目的需求，最近更新的在前，可翻页。 */
  async list(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    const text = f.t.toolReply.board;
    const query: Record<string, string | undefined> = {};
    const search = optionalText(args["query"]);
    if (search === INVALID) return failure(text.argText("query"));
    if (search !== null && search.length > QUERY_MAX) return failure(text.queryTooLong(QUERY_MAX, search.length));
    if (search !== null) query["search"] = search;
    const status = optionalText(args["status"]);
    if (status === INVALID) return failure(text.argText("status"));
    if (status !== null) {
      if (!isStatus(status)) return failure(text.statusInvalid(status, REQUIREMENT_STATUSES.join(" / ")));
      query["status"] = status;
    }
    const priority = optionalText(args["priority"]);
    if (priority === INVALID) return failure(text.argText("priority"));
    if (priority !== null) {
      const allowed: readonly string[] = [...REQUIREMENT_PRIORITIES, REQUIREMENT_PRIORITY_FILTER_NONE];
      if (!allowed.includes(priority)) return failure(text.priorityInvalid(priority, allowed.join(" / ")));
      query["priority"] = priority;
    }
    const assignee = optionalText(args["assignee"]);
    if (assignee === INVALID) return failure(text.argText("assignee"));
    if (assignee !== null) {
      const reserved = assignee.toLowerCase();
      if (reserved === REQUIREMENT_ASSIGNEE_FILTER_ME || reserved === REQUIREMENT_ASSIGNEE_FILTER_NONE) {
        query["assignee"] = reserved;
      } else {
        const resolved = await this.memberByName(ctx, f, assignee);
        if (!resolved.ok) return resolved.result;
        query["assignee"] = resolved.user.id;
      }
    }
    const limit = limitOf(args["limit"]);
    if (limit === null) return failure(text.limitInvalid);
    query["limit"] = String(limit);
    const cursor = optionalText(args["cursor"]);
    if (cursor === INVALID) return failure(text.argText("cursor"));
    if (cursor !== null) query["cursor"] = cursor;
    let page;
    try {
      page = await this.remote.listRequirements(ctx.remoteProjectId, query);
    } catch (error) {
      return f.unavailable(f.t.toolReply.what.requirementList, error);
    }
    if (page.items.length === 0) {
      const filtered = Object.keys(query).some((key) => key !== "limit");
      return textResult(filtered ? text.listNoMatch : text.listEmpty);
    }
    const nav = text.navigation(page.nextCursor);
    const lines = [
      text.listHeader(page.items.length, nav),
      ...page.items.map((item) =>
        text.listItem(f.requirementLabel(item), f.statusLabel(item.status), f.priorityLabel(item.priority), f.userName(item.assignee), formatTime(item.updatedAt)),
      ),
    ];
    // 翻页提示首尾都给：结果太长被截断时也看得到。
    if (page.nextCursor !== null) lines.push(nav);
    return textResult(lines.join("\n"));
  }

  /**
   * 建需求的参数（R4–R6）：标题、描述、状态、优先级、负责人。不对时返回说明（不出卡）；负责人按显示名在成员里找，
   * 找不到或重名都不猜。
   */
  async prepareCreate(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<{ ok: true; prepared: PreparedRequirementCreate } | { ok: false; result: ToolResult }> {
    const f = toolFormat(ctx.locale);
    const text = f.t.toolReply.board;
    const fail = (message: string) => ({ ok: false as const, result: failure(message) });
    const rawTitle = args["title"];
    if (rawTitle !== undefined && rawTitle !== null && typeof rawTitle !== "string") return fail(text.argText("title"));
    const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
    if (title === "") return fail(text.titleEmpty);
    if (title.length > TITLE_MAX) return fail(text.titleTooLong(TITLE_MAX, title.length));
    const summary = optionalText(args["summary"]);
    if (summary === INVALID) return fail(text.argText("summary"));
    const body = summary ?? "";
    if (body.length > SUMMARY_MAX) return fail(text.summaryTooLong(SUMMARY_MAX, body.length));
    const status = optionalText(args["status"]);
    if (status === INVALID) return fail(text.argText("status"));
    if (status !== null && !isStatus(status)) return fail(text.statusInvalid(status, REQUIREMENT_STATUSES.join(" / ")));
    const priority = optionalText(args["priority"]);
    if (priority === INVALID) return fail(text.argText("priority"));
    const noPriority = priority === null || priority === REQUIREMENT_PRIORITY_FILTER_NONE;
    if (!noPriority && !isPriority(priority)) return fail(text.priorityInvalid(priority, REQUIREMENT_PRIORITIES.join(" / ")));
    const assignee = optionalText(args["assignee"]);
    if (assignee === INVALID) return fail(text.argText("assignee"));
    let assigneeUser: UserSummaryDto | null = null;
    // me / none 不分大小写（复核 L3）；显示名正好叫 me / none 的成员没法按名字指定（可接受）。
    const reserved = assignee?.toLowerCase() ?? null;
    if (assignee !== null && reserved !== REQUIREMENT_ASSIGNEE_FILTER_NONE) {
      if (reserved === REQUIREMENT_ASSIGNEE_FILTER_ME) {
        try {
          assigneeUser = await this.remote.me();
        } catch (error) {
          return { ok: false, result: f.unavailable(f.t.toolReply.what.currentUser, error) };
        }
      } else {
        const resolved = await this.memberByName(ctx, f, assignee);
        if (!resolved.ok) return resolved;
        assigneeUser = resolved.user;
      }
    }
    return {
      ok: true,
      prepared: {
        input: {
          title,
          summary: body,
          status: status === null ? "draft" : (status as RequirementStatus),
          priority: noPriority ? null : (priority as RequirementPriority),
          assigneeId: assigneeUser?.id ?? null,
        },
        assigneeName: assigneeUser?.displayName ?? null,
      },
    };
  }

  /**
   * 确认卡上的预览（4.3、R7）：项目名、各字段、以谁的身份建，以及项目里标题相同的需求。创建人与同名查询并行、一起限时，
   * 查不到或没查全就写明（不影响出卡）。
   */
  async preview(ctx: ToolSessionContext, prepared: PreparedRequirementCreate, timeoutMs = this.options.previewTimeoutMs ?? PREVIEW_TIMEOUT_MS): Promise<RequirementCreatePreviewDto> {
    const { title, summary, status, priority } = prepared.input;
    const [creator, same] = await Promise.all([
      withTimeout(this.remote.me().then((user) => ({ name: user.displayName })), timeoutMs).catch(() => null),
      withTimeout(this.sameTitle(ctx, title), timeoutMs).catch(() => null),
    ]);
    const clipped = summary.length > REQUIREMENT_CREATE_PREVIEW_SUMMARY_MAX;
    return {
      project: ctx.projectName === undefined || ctx.projectName === "" ? null : { name: ctx.projectName },
      title,
      summary: clipped ? summary.slice(0, REQUIREMENT_CREATE_PREVIEW_SUMMARY_MAX) : summary,
      ...(clipped ? { summaryClipped: true as const } : {}),
      status,
      priority,
      assignee: prepared.assigneeName === null ? null : { name: prepared.assigneeName },
      creator,
      sameTitle: same?.items ?? [],
      ...(same === null || !same.complete ? { sameTitleUnchecked: true as const } : {}),
    };
  }

  /**
   * Agent 来问时出卡前的补充（同 Lark 写工具 K22）：参数不对就不出卡（skip），由工具调用本身回说明；
   * 参数对就给预览。
   */
  async cardPreview(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<{ skip: true } | { skip: false; preview: RequirementCreatePreviewDto }> {
    const startedAt = Date.now();
    const prepared = await this.prepareCreate(ctx, args);
    if (!prepared.ok) return { skip: true };
    const budget = this.options.previewTimeoutMs ?? CARD_BUDGET_MS;
    return { skip: false, preview: await this.preview(ctx, prepared.prepared, Math.max(0, budget - (Date.now() - startedAt))) };
  }

  /** 用户同意后建（R8、R9）：成功回编号与要点；云端明确没接受 = 没建成，其他失败 = 不确定、先核对。 */
  async executeCreate(ctx: ToolSessionContext, prepared: PreparedRequirementCreate): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    const text = f.t.toolReply.board;
    try {
      const created = await this.remote.createRequirement(ctx.remoteProjectId, prepared.input);
      return textResult(
        text.created(f.requirementLabel(created), f.statusLabel(created.status), f.priorityLabel(created.priority), f.userName(created.assignee), f.userName(created.createdBy)),
      );
    } catch (error) {
      if (error instanceof ApiError && error.statusCode >= 400 && error.statusCode < 500 && error.statusCode !== 408) {
        return failure(text.notCreated(f.reasonOf(error)));
      }
      return failure(text.unconfirmed(f.reasonOf(error)));
    }
  }

  /**
   * 按显示名找成员（不分大小写、去首尾空格）：唯一才算找到；显示名对不上时再按登录名找。候选是这个项目的成员
   * （项目成员与角色 K7：不再用全站用户列表）；较早的云端没有成员接口时退回全站用户（那时人人都是成员）。
   */
  private async memberByName(ctx: ToolSessionContext, f: ToolFormat, name: string): Promise<{ ok: true; user: UserSummaryDto } | { ok: false; result: ToolResult }> {
    const text = f.t.toolReply.board;
    let users: Array<UserSummaryDto & { loginName?: string }>;
    try {
      users = await this.projectPeople(ctx.remoteProjectId);
    } catch (error) {
      return { ok: false, result: f.unavailable(f.t.toolReply.what.members, error) };
    }
    const key = normalized(name);
    const byName = users.filter((user) => normalized(user.displayName) === key);
    const matches = byName.length > 0 ? byName : users.filter((user) => user.loginName !== undefined && normalized(user.loginName) === key);
    if (matches.length === 1) return { ok: true, user: { id: matches[0]!.id, displayName: matches[0]!.displayName } };
    if (matches.length > 1) return { ok: false, result: failure(text.assigneeAmbiguous(name.trim(), matches.length)) };
    const names = users.slice(0, MEMBER_HINT_LIMIT).map((user) => user.displayName);
    const hint = names.length === 0 ? "" : text.members(names, users.length > names.length);
    return { ok: false, result: failure(text.assigneeNotFound(name.trim(), hint)) };
  }

  /** 项目成员（显示名 + 登录名）；较早的云端没有成员接口时是全站用户。 */
  private async projectPeople(remoteProjectId: string): Promise<Array<UserSummaryDto & { loginName?: string }>> {
    try {
      return (await this.remote.listProjectMembers(remoteProjectId)).items.map((member) => ({
        id: member.userId,
        displayName: member.displayName,
        loginName: member.loginName,
      }));
    } catch (error) {
      if (isRemoteRouteMissing(error)) return (await this.remote.listUsers()).items;
      throw error;
    }
  }

  /**
   * 项目里标题相同的需求（R7）：按标题搜（云端匹配标题与描述，最近更新在前），再挑去首尾空格、不分大小写完全相同的。
   * 最多翻 SAME_TITLE_PAGES 页；还有下一页就是没查全（复核 L1）。
   */
  private async sameTitle(ctx: ToolSessionContext, title: string): Promise<{ items: Array<{ number: number; title: string }>; complete: boolean }> {
    const key = normalized(title);
    const items: Array<{ number: number; title: string }> = [];
    let cursor: string | null = null;
    for (let page = 0; page < SAME_TITLE_PAGES; page += 1) {
      const response = await this.remote.listRequirements(ctx.remoteProjectId, { search: title, limit: String(LIST_MAX), ...(cursor === null ? {} : { cursor }) });
      items.push(...response.items.filter((item) => normalized(item.title) === key).map((item) => ({ number: item.number, title: item.title })));
      cursor = response.nextCursor;
      if (cursor === null) break;
    }
    return { items: items.slice(0, SAME_TITLE_LIMIT), complete: cursor === null };
  }
}

/** 参数取值不是文字（也不是省略 / null）。 */
const INVALID = Symbol("invalid");

/** 可选的文字参数：省略、null 或空白为 null；不是字符串为 INVALID；其余去首尾空格。 */
function optionalText(value: unknown): string | null | typeof INVALID {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return INVALID;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function isStatus(value: string): value is RequirementStatus {
  return (REQUIREMENT_STATUSES as readonly string[]).includes(value);
}

function isPriority(value: string): value is RequirementPriority {
  return (REQUIREMENT_PRIORITIES as readonly string[]).includes(value);
}

/** 条数：省略为默认值；1–50 的整数（也认数字字符串）；其余为 null。 */
function limitOf(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return LIST_DEFAULT;
  const number = typeof value === "string" ? Number(value.trim()) : value;
  return typeof number === "number" && Number.isInteger(number) && number >= 1 && number <= LIST_MAX ? number : null;
}

function normalized(value: string): string {
  return value.trim().toLocaleLowerCase();
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
