import type { ApplyChangeProposalResponse, ChangeProposalPreviewDto, LarkConnectionDto, LarkFieldDto, LarkReloginReason, LarkAppErrorReason, Locale } from "@suduo/client-contracts";
import {
  formatExternalItemNumber,
  type ChangeProposalDto,
  type ChangeProposalFailureCode,
  type ChangeProposalResultDto,
  type DecideChangeProposalRequest,
  type EnsureExternalItemRequest,
  type ExternalItemDto,
  type ProjectExternalBoardDto,
  type RecordExternalWriteRequest,
  type RoomDto,
  type RoomExternalItemRefDto,
} from "@suduo/cloud-contracts";
import { messagesFor } from "../../i18n/messages/index.js";
import { LarkApiError } from "../../infrastructure/lark/lark-errors.js";
import { ApiError } from "../api-error.js";
import { typeName } from "../session-tools/lark-tools.js";
import { toolFormat } from "../session-tools/format.js";
import { toApiError } from "./lark-board-service.js";
import {
  LarkChangeInputError,
  LarkWriteUnconfirmedError,
  type LarkChange,
  type LarkChangeExecutor,
  type LarkChangeProblem,
  type LarkChangeResult,
} from "./lark-change-executor.js";

/**
 * 讨论里的改动提案在点按者本机的那一半（需求看板接入 Lark X6；需求 4.8、R12、R16、R18、R26；技术设计 4.4、K7、K21；ADR-0022）：
 * - 预览：以看的人本人的 Lark 身份读这一行的当前内容；未校验的提案（所有者读不到字段）这时按字段名核对，对不上就说明；
 * - 执行：以点按者本人的 Lark 身份写（同一个按表串行的执行器，与会话里的 Lark 写工具一起排队），结果作为一条决定记到云端
 *   （写成了另记写入记录，来源是这条提案）。点按者的 Lark 现在用不了时报对应的错误码、不记决定，界面引导登录（R12：不代为执行）。
 *
 * 一致性（ADR-0004 / K7）：不加锁、不按提案的当前状态拒绝——已写入、不用了、失败之后都照样可以再执行，由人决定；
 * 写之前显示当前内容是检测 + 告知。失败不自动重试（执行器自己的写冲突重试除外），重试由人点。
 * 范围：只写本项目现在接入的那张表（与会话里的 Lark 写工具一致，技术设计 K3）；提案所属那一行的表不是它时说明原因、记为失败。
 * 这是写入范围，不是一致性守卫：锚点与提案谁都能经云端接口建（X5 复核 H1），不能拿提案所属那一行的表当范围，
 * 否则别人可以借点按者的 Lark 身份写本项目之外的表。
 */

export interface ChangeProposalServiceDependencies {
  remote: {
    getChangeProposal(id: string): Promise<ChangeProposalDto>;
    decideChangeProposal(id: string, input: DecideChangeProposalRequest): Promise<ChangeProposalDto>;
    getRoom(roomId: string): Promise<RoomDto>;
    ensureExternalItem(projectId: string, input: EnsureExternalItemRequest): Promise<ExternalItemDto>;
    recordExternalWrite(externalItemId: string, input: RecordExternalWriteRequest): Promise<unknown>;
  };
  /** 项目现在接入的看板（30 秒缓存，LarkTools.config）。 */
  board(projectId: string): Promise<ProjectExternalBoardDto | null>;
  executor: Pick<LarkChangeExecutor, "fieldList" | "preview" | "apply" | "placeholder">;
  /** 本机（看的人 / 点按者）的 Lark 连接状态。 */
  connection(): LarkConnectionDto;
  /** 写成之后（X7 复核 M3）：本机按项目缓存的看板数据据此丢掉，看板与详情下次读到的是写入后的值。 */
  afterWrite?: (projectId: string) => void;
  log?: (line: Record<string, unknown>) => void;
}

interface Loaded {
  proposal: ChangeProposalDto;
  room: RoomDto;
  item: RoomExternalItemRefDto;
}

/** 按提案拼出来的写入（字段名换成现在的名字）。 */
interface Built {
  change: LarkChange;
  renamed: Array<{ from: string; to: string }>;
  /**
   * 对不上的字段：提案记下的字段 id 现在叫另一个名字，而表里另有一个叫提案时那个名字的字段——分不清要写哪个（改名后又建了同名字段，
   * 或提案本身前后不一致）。说明，不猜（X6 复核 M1）。
   */
  conflicts: Array<{ name: string; current: string }>;
  board: ProjectExternalBoardDto | null;
  inScope: boolean;
}

export class ChangeProposalService {
  constructor(private readonly deps: ChangeProposalServiceDependencies) {}

  /** 以看的人本人的身份读当前内容（技术设计 4.4）。对不上的地方只说明，不挡确认（ADR-0004）。 */
  async preview(id: string, locale: Locale): Promise<ChangeProposalPreviewDto> {
    const t = messagesFor(locale);
    const loaded = await this.load(id);
    this.requireReady();
    const code = codeOf(loaded);
    let built: Built;
    try {
      built = await this.build(loaded);
    } catch (error) {
      if (error instanceof LarkApiError) {
        if (needsSignIn(error)) throw toApiError(error);
        const placeholder = this.placeholder(loaded, code);
        return { preview: { ...placeholder, previewError: "unreadable" }, problems: [], renamed: [] };
      }
      throw error;
    }
    const title = knownTitle(loaded);
    if (!built.inScope) {
      return { preview: this.deps.executor.placeholder(built.change, { code, title }), problems: [t.lark.proposal.outOfScope], renamed: built.renamed };
    }
    const conflicts = built.conflicts.map((conflict) => t.lark.proposal.ambiguousField(conflict.name, conflict.current));
    const result = await this.deps.executor.preview(built.change, { code });
    if (!result.ok) {
      return {
        preview: this.deps.executor.placeholder(built.change, { code, title }),
        problems: [...conflicts, problemText(result.problem, locale)],
        renamed: built.renamed,
      };
    }
    return { preview: result.preview, problems: conflicts, renamed: built.renamed };
  }

  /**
   * 以点按者本人的身份执行，结果作为一条决定记到云端。点按者的 Lark 用不了时报错误码、不记决定；Lark 那边写不成记「写入失败」与原因；
   * 写成了记「已写入」（带 Lark 账号与写的是哪一行），另记写入记录（来源是这条提案）。决定没记上时如实告诉界面，不要再点一次。
   */
  async apply(id: string, locale: Locale): Promise<ApplyChangeProposalResponse> {
    const t = messagesFor(locale);
    const loaded = await this.load(id);
    this.requireReady();
    const identity = this.deps.connection().user;
    const larkUser = identity === null ? undefined : { openId: identity.openId, name: identity.name };
    let built: Built;
    try {
      built = await this.build(loaded);
    } catch (error) {
      // 写之前就失败了（读看板配置、读字段清单）：还没有写任何东西。云端一时出错不记决定、交给界面说明；Lark 那边的原因记为失败，
      // 连不上说「没有写入」而不是「结果未确认」（X6 复核 M3）。
      if (!(error instanceof LarkApiError)) throw error;
      if (needsSignIn(error)) throw toApiError(error);
      const failure = failureOf(error, locale, { attempted: false });
      this.log({ event: "suduo.change_proposal.apply_failed", proposalId: id, code: failure.code, stage: "prepare" });
      return this.recordFailure(loaded, larkUser, failure);
    }
    if (!built.inScope) return this.recordFailure(loaded, larkUser, { code: "out_of_scope", message: t.lark.proposal.outOfScope });
    const conflict = built.conflicts[0];
    if (conflict !== undefined) {
      return this.recordFailure(loaded, larkUser, { code: "field_changed", message: t.lark.proposal.ambiguousField(conflict.name, conflict.current), field: conflict.name });
    }
    let result: LarkChangeResult;
    try {
      result = await this.deps.executor.apply(built.change, identity);
    } catch (error) {
      if (error instanceof LarkApiError && needsSignIn(error)) throw toApiError(error);
      // 真的去写过、写没写进去说不准（连不上、重复提交等）：照样丢看板缓存，看板与详情下次重读（X7 复核）。
      if (!(error instanceof LarkChangeInputError)) this.deps.afterWrite?.(loaded.room.projectId);
      const failure = failureOf(error, locale, { attempted: true });
      this.log({ event: "suduo.change_proposal.apply_failed", proposalId: id, code: failure.code });
      return this.recordFailure(loaded, larkUser, failure);
    }
    this.log({ event: "suduo.change_proposal.applied", proposalId: id, operation: result.operation });
    this.deps.afterWrite?.(loaded.room.projectId);
    let proposal: ChangeProposalDto | null = null;
    try {
      proposal = await this.deps.remote.decideChangeProposal(id, {
        decision: "applied",
        ...(larkUser === undefined ? {} : { larkUser }),
        result: { recordId: result.recordId },
      });
    } catch (error) {
      // 已经写进 Lark 了：决定没记上不能当成失败（再点一次会写第二遍），如实告诉界面。
      this.log({ event: "suduo.change_proposal.decision_failed", proposalId: id, reason: reasonCode(error) });
    }
    void this.recordWrite(loaded, built, result, larkUser);
    return { outcome: "applied", proposal, recorded: proposal !== null };
  }

  /** 提案、它所属的讨论与那一行。 */
  private async load(id: string): Promise<Loaded> {
    const proposal = await this.deps.remote.getChangeProposal(id);
    const room = await this.deps.remote.getRoom(proposal.roomId);
    const item = room.externalItem ?? null;
    if (item === null || item.id !== proposal.externalItemId) {
      throw new ApiError(404, "NOT_FOUND", (t) => t.lark.proposal.roomMissing);
    }
    return { proposal, room, item };
  }

  /** 看的人 / 点按者的 Lark 现在能不能用（R12：用不了时引导登录，不代为执行）。 */
  private requireReady(): void {
    const connection = this.deps.connection();
    switch (connection.kind) {
      case "signed_in":
        return;
      case "no_app":
        throw toApiError(new LarkApiError("not_configured", "not configured"));
      case "signed_out":
        throw toApiError(new LarkApiError("not_logged_in", "not logged in"));
      case "needs_relogin":
        throw toApiError(new LarkApiError("needs_relogin", "needs relogin", { reason: (connection.reason as LarkReloginReason | null) ?? null }));
      case "app_error":
        throw toApiError(new LarkApiError("app_error", "app error", { reason: (connection.reason as LarkAppErrorReason | null) ?? null }));
    }
  }

  /**
   * 按提案拼出要写的内容：字段按字段 id 找回现在的名字（改了名也认得，并告知）；找不到 id 的（未校验的、或字段删了）按提案时的名字，
   * 由执行器核对。只写本项目现在接入的那张表（范围不对时 inScope 为 false）。
   */
  private async build(loaded: Loaded): Promise<Built> {
    const { proposal, room, item } = loaded;
    const board = await this.deps.board(room.projectId);
    const inScope = board !== null && board.baseToken === item.baseToken && board.tableId === item.tableId;
    const renamed: Built["renamed"] = [];
    let current: LarkFieldDto[] = [];
    if (inScope && proposal.operation !== "delete" && proposal.fields.some((field) => field.fieldId !== null)) {
      current = await this.deps.executor.fieldList(item.baseToken, item.tableId);
    }
    const byId = new Map(current.map((field) => [field.id, field]));
    const byName = new Map(current.map((field) => [field.name, field]));
    const conflicts: Built["conflicts"] = [];
    const fields: Record<string, unknown> = {};
    for (const field of proposal.fields) {
      const now = field.fieldId === null ? undefined : byId.get(field.fieldId);
      const name = now?.name ?? field.name;
      if (now !== undefined && now.name !== field.name) {
        const sameName = byName.get(field.name);
        if (sameName !== undefined && sameName.id !== now.id) conflicts.push({ name: field.name, current: now.name });
        else renamed.push({ from: field.name, to: now.name });
      }
      fields[name] = field.mode === "append" ? { append: field.value } : field.value;
    }
    return {
      change: { operation: proposal.operation, baseToken: item.baseToken, tableId: item.tableId, recordId: proposal.recordId, fields },
      renamed,
      conflicts,
      board,
      inScope,
    };
  }

  /** 读不到当前值时的卡片内容：提案里要写的东西。 */
  private placeholder(loaded: Loaded, code: string | null) {
    const { proposal, item } = loaded;
    const fields: Record<string, unknown> = {};
    for (const field of proposal.fields) fields[field.name] = field.mode === "append" ? { append: field.value } : field.value;
    return this.deps.executor.placeholder(
      { operation: proposal.operation, baseToken: item.baseToken, tableId: item.tableId, recordId: proposal.recordId, fields },
      { code, title: knownTitle(loaded) },
    );
  }

  /** 记一条「写入失败」（原因 code + 说明）；记不上时如实告诉界面。 */
  private async recordFailure(
    loaded: Loaded,
    larkUser: { openId: string; name: string } | undefined,
    failure: { code: ChangeProposalFailureCode; message: string; field?: string },
  ): Promise<ApplyChangeProposalResponse> {
    const result: ChangeProposalResultDto = { code: failure.code, message: failure.message, ...(failure.field === undefined ? {} : { field: failure.field }) };
    let proposal: ChangeProposalDto | null = null;
    try {
      proposal = await this.deps.remote.decideChangeProposal(loaded.proposal.id, { decision: "failed", ...(larkUser === undefined ? {} : { larkUser }), result });
    } catch (error) {
      this.log({ event: "suduo.change_proposal.decision_failed", proposalId: loaded.proposal.id, reason: reasonCode(error) });
    }
    return { outcome: "failed", proposal, recorded: proposal !== null, message: failure.message };
  }

  /**
   * 写入记录（R16）：写的是讨论所属的那一行就记在它上面；别的行、新建的行先按（base、table、record）合并出锚点再记（技术设计 4.3）。
   * 来源是这条提案。失败只记日志。
   */
  private async recordWrite(loaded: Loaded, built: Built, result: LarkChangeResult, larkUser: { openId: string; name: string } | undefined): Promise<void> {
    if (larkUser === undefined || larkUser.openId === "") return;
    const { item, room, proposal } = loaded;
    try {
      const itemId =
        result.recordId === item.recordId
          ? item.id
          : (
              await this.deps.remote.ensureExternalItem(room.projectId, {
                source: "lark",
                site: item.site,
                baseToken: item.baseToken,
                tableId: item.tableId,
                recordId: result.recordId,
                url: built.board?.url ?? item.url,
                title: result.title,
              })
            ).id;
      await this.deps.remote.recordExternalWrite(itemId, {
        operation: result.operation,
        recordId: result.recordId,
        // 追加只记追加的那段（「+ …」）：整段新值可能很长，云端截到 1000 字后就看不到追加了什么（同会话里的写入记录）。
        fields: result.fields.slice(0, 50).map((field) => ({ name: field.name, value: field.appended === undefined ? field.value : `+ ${field.appended}` })),
        larkUser,
        origin: { kind: "proposal", ref: proposal.id },
      });
    } catch (error) {
      this.log({ event: "suduo.change_proposal.write_record_failed", proposalId: proposal.id, reason: reasonCode(error) });
    }
  }

  private log(line: Record<string, unknown>): void {
    this.deps.log?.(line);
  }
}

/** 卡上这一行的短代号：讨论所属的那一行有 LK-n；别的行、新建没有。 */
function codeOf(loaded: Loaded): string | null {
  const { proposal, item } = loaded;
  return proposal.recordId !== null && proposal.recordId === item.recordId ? formatExternalItemNumber(item.source, item.number) : null;
}

/**
 * 读不到当前值时卡上写的标题：讨论所属的那一行用锚点的标题快照（云端按本机读到的更新）；别的行不写——提案里的标题是提的一方给的，
 * 没核对过（X6 复核 H1）。
 */
function knownTitle(loaded: Loaded): string {
  const { proposal, item } = loaded;
  if (proposal.recordId !== null && proposal.recordId === item.recordId) return item.title !== "" ? item.title : proposal.title;
  return proposal.operation === "create" ? proposal.title : "";
}

/** 这些错误要点按者自己登录 / 设置，不算这条提案写入失败。 */
function needsSignIn(error: LarkApiError): boolean {
  return error.kind === "not_configured" || error.kind === "not_logged_in" || error.kind === "needs_relogin" || error.kind === "app_error";
}

/** 执行失败归类（需求 4.8「写失败」：没权限、行已删、字段已改名或类型变了、结果未确认……），说明按点按者的语言。 */
function failureOf(error: unknown, locale: Locale, stage: { attempted: boolean }): { code: ChangeProposalFailureCode; message: string; field?: string } {
  const t = messagesFor(locale);
  const text = t.lark.proposal;
  if (error instanceof LarkChangeInputError) {
    const problem = error.problem;
    const message = problemText(problem, locale);
    switch (problem.kind) {
      case "record_not_found":
        return { code: "record_not_found", message };
      case "unknown_field":
        return { code: "field_changed", message, field: problem.name };
      case "value":
        return { code: "invalid_value", message, field: problem.name };
      default:
        return { code: "invalid_value", message };
    }
  }
  if (error instanceof LarkWriteUnconfirmedError) return { code: "unconfirmed", message: text.unconfirmed(t.larkTools.reply.write.duplicateSubmit) };
  if (error instanceof LarkApiError) {
    const reason = toApiError(error).render(t);
    switch (error.kind) {
      case "permission":
        return { code: "permission", message: text.permission };
      case "not_found":
        return { code: "record_not_found", message: text.recordNotFound };
      case "rate_limited":
        return { code: "rate_limited", message: text.rateLimited };
      case "network":
        // 连不上：写的时候连不上，写没写进去说不准（同会话里的 Lark 写工具），请人去 Lark 里核对；写之前就连不上，是没有写入。
        return stage.attempted ? { code: "unconfirmed", message: text.unconfirmed(reason) } : { code: "other", message: text.notWritten(reason) };
      default:
        return { code: "other", message: text.failed(reason) };
    }
  }
  const detail = error instanceof ApiError ? error.render(t) : error instanceof Error ? error.message : String(error);
  return stage.attempted ? { code: "unconfirmed", message: text.unconfirmed(detail) } : { code: "other", message: text.notWritten(detail) };
}

/** 对不上的说明（给人看，按看的人的语言）。 */
function problemText(problem: LarkChangeProblem, locale: Locale): string {
  const t = messagesFor(locale);
  const text = t.lark.proposal;
  const expected = t.larkTools.reply.expected;
  switch (problem.kind) {
    case "record_not_found":
      return text.recordNotFound;
    case "fields_required":
      return text.fieldsRequired;
    case "too_many_fields":
      return text.tooMany(problem.limit);
    case "unknown_field":
      return text.unknownField(problem.name);
    case "value": {
      const options = problem.field.options.map((option) => option.name).join(", ");
      const value = problem.problem;
      switch (value.kind) {
        case "unsupported":
          return text.unsupported(problem.name, typeName(value.type, toolFormat(locale)));
        case "unknownOption":
          return text.invalidValue(problem.name, expected.unknownOption(value.value, options));
        case "invalid":
          return text.invalidValue(
            problem.name,
            value.expected === "singleSelect" ? expected.singleSelect(options) : value.expected === "multiSelect" ? expected.multiSelect(options) : expected[value.expected],
          );
      }
    }
  }
}

function reasonCode(error: unknown): string {
  return error instanceof ApiError ? error.code : error instanceof Error ? error.name : "unknown";
}
