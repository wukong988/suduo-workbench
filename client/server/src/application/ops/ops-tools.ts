import {
  OPS_CARD_STATEMENT_MAX,
  TOOL_CALL_ALWAYS_ASK_OPTIONS,
  TOOL_CALL_CONFIRM_OPTIONS,
  toolCallConfirmationOf,
  type Locale,
  type OpsRevealResponseDto,
  type OpsTestConnectionRequest,
  type OpsTestConnectionResultDto,
  type OpsToolCallPreviewDto,
  type SuDuoOpsExecToolName,
} from "@suduo/client-contracts";
import {
  OPS_SESSION_TITLE_MAX,
  OPS_STATEMENT_MAX,
  OPS_USAGE_ERROR_MAX,
  truncateOpsText,
  validateOpsConnection,
  validateOpsSecret,
  type FinishOpsUsageRequest,
  type FinishOpsUsageResponse,
  type ListOpsAccountsResponse,
  type OpsAccountDto,
  type OpsAccountKind,
  type OpsConnection,
  type OpsCredentialRequest,
  type OpsCredentialResponse,
  type OpsMysqlConnection,
  type OpsSecret,
  type OpsSshConnection,
  type OpsUsageRecordDto,
  type OpsUsageSession,
  type RecordOpsUsageRequest,
} from "@suduo/cloud-contracts";
import { ApiError } from "../api-error.js";
import { messagesFor, type ServerMessages } from "../../i18n/messages/index.js";
import type { ApprovalRepository } from "../../infrastructure/db/repositories/approval-repository.js";
import type { ToolCardExtras } from "../../infrastructure/mcp/tool-gate.js";
import { failure, textResult, toolFormat, type ToolResult } from "../session-tools/format.js";
import type { ToolSessionContext } from "../session-tools/requirement-tools.js";
import { mcpToolName } from "../session-tools/catalog.js";
import { decideOps, type OpsDecision, type OpsDenyReason } from "./ops-consent-policy.js";
import { MYSQL_CLEARTEXT_REFUSED, MYSQL_NEEDS_TLS, OpsExecError, scrub, scrubTruncatedTail, toOpsError } from "./ops-errors.js";
import { MYSQL_DEFAULTS, runMysqlExecute, runMysqlQuery, testMysql, type MysqlRows, type MysqlTarget } from "./mysql-executor.js";
import { SSH_DEFAULTS, normalizeFingerprint, runSshCommand, testSsh, type SshAuth, type SshTarget } from "./ssh-executor.js";

/**
 * 会话里的运维工具（团队运维账号 4.4、4.6、R3–R12；技术设计 K14–K23、4.6；ADR-0025）：
 * - `suduo_ops_accounts` 列出本项目分配给我的账号（只有元数据）；
 * - `suduo_mysql_query` / `suduo_mysql_execute` / `suduo_ssh_exec` 按 OpsConsentPolicy 决定放行、出卡还是拒绝，然后
 *   再取一次账号元数据确认仍分配 → 读语句判定 → 向云端取凭据（云端先记一条使用记录）→ 执行 → 丢弃凭据 → 补记结果 → 结果截断交回。
 * - 没执行的（被拒、没同意、只读账号拒写、判定不通过）直接记一条使用记录。
 *
 * 凭据只在执行函数的局部变量里：不进 SQLite、事件账本、日志、诊断；报错与结果先抹掉凭据再交出去（R3、R4、K15）。
 * 默认不缓存凭据，每次调用取一次（取消分配、改密码对下一次调用立即生效）；账号元数据缓存 30 秒，只用在出卡前与会话信息。
 */

/** 账号元数据的本机缓存（只在出卡前与会话信息里用；执行前一律重取）。 */
const ACCOUNTS_TTL_MS = 30_000;
/** 云端功能声明的缓存。 */
const FEATURES_TTL_MS = 5 * 60_000;
export const OPS_FEATURE = "ops_accounts_v1";
/** 查看密码时界面显示多久（需求 D6）。 */
const REVEAL_DISPLAY_SECONDS = 30;
/**
 * 运维工具结果的文字上限：结果本身由执行器限过（MySQL 查询总长 64 KB；SSH 标准输出 / 错误输出各 64 KB），这里给到两者之和再加说明行，
 * 不再按通用的 12000 字截。
 */
export const OPS_RESULT_TEXT_LIMIT = 2 * SSH_DEFAULTS.outputMax + 16 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface OpsToolsRemote {
  listOpsAccounts(projectId: string): Promise<ListOpsAccountsResponse>;
  opsCredential(accountId: string, input: OpsCredentialRequest): Promise<OpsCredentialResponse>;
  recordOpsUsage(projectId: string, input: RecordOpsUsageRequest): Promise<OpsUsageRecordDto>;
  finishOpsUsage(usageId: string, input: FinishOpsUsageRequest): Promise<FinishOpsUsageResponse>;
  cloudFeatures(): Promise<string[] | null>;
  currentUserId(): string | null;
}

/** 执行器（测试替换成指向假服务的同一套实现即可；这里留注入口只为计时等参数）。 */
export interface OpsExecutors {
  mysqlQuery: typeof runMysqlQuery;
  mysqlExecute: typeof runMysqlExecute;
  ssh: typeof runSshCommand;
  testMysql: typeof testMysql;
  testSsh: typeof testSsh;
}

export interface OpsToolsDependencies {
  remote: OpsToolsRemote;
  /** 审批表：认回「这个生产账号本会话已确认过」（与完全同意同一来源，K18）。 */
  approvals: Pick<ApprovalRepository, "listBySession">;
  /** 本会话「完全同意」与时间线标注（ToolConsentService）；不传时没有完全同意。 */
  consent?: { hasFullConsent(sessionId: string): boolean; markFullConsent(sessionId: string, mcpName: string): void };
  /** 使用记录里的会话（标题、Agent、需求编号、外部条目）；查不到为 null。 */
  usageSession(sessionId: string): OpsUsageSession | null;
  executors?: Partial<OpsExecutors>;
  now?: () => number;
  /** 只记事件与结论（账号 id、工具、状态、耗时），不记语句、结果与凭据。 */
  log?: (line: Record<string, unknown>) => void;
}

/** 兜底挂起来问的结局（与工具服务一致）。 */
export type OpsConfirmOutcome = "accept" | "decline" | "timeout" | "interrupted" | "no-thread";

export interface OpsCallOptions {
  signal: AbortSignal;
  /** Agent 调用前已经问过、用户同意了这一次（通行票，绑定参数）。 */
  ticket: boolean;
  /** 这一回合是只读档。 */
  readonly: boolean;
  /** 兜底挂起、出卡来问（工具服务给出：建卡、等决定、到期按未同意）。 */
  confirm(preview: OpsToolCallPreviewDto, options: ReadonlyArray<{ id: string; decision: string }>): Promise<OpsConfirmOutcome>;
  /**
   * 这次调用最晚什么时候要把结果交回（毫秒时间戳；MCP 调用上限减去余量）。等确认用掉的时间从执行时限里扣：执行时限取
   * min(工具自己的时限, 剩下的预算)，剩得太少就不执行（免得 Agent 那边先超时、结果丢了、模型再重试一遍）。不传为不限。
   */
  deadline?: number;
}

interface CachedAccounts {
  at: number;
  userId: string | null;
  accounts: OpsAccountDto[];
}

type ExecTool = SuDuoOpsExecToolName;

export class OpsTools {
  private readonly accountsCache = new Map<string, CachedAccounts>();
  private features: { at: number; value: string[] | null } | null = null;
  /**
   * 本进程里确认过的生产账号（会话 + 账号 + 连接信息 → 确认的时刻）：卡刚被同意、审批表还没写完时也认得（审批表是重启后的来源）。
   * 连接信息（主机、端口、用户名、库）变了就不算确认过（管理员把账号改指向别处之后重新问）。
   */
  private readonly confirmed = new Map<string, number>();
  /**
   * 账号的分配中断过的时刻（账号 id → 时刻，本进程里看到的）：取凭据时云端说已不再分配、元数据里本人不在分配里、或项目已查不到。
   * 中断之前的确认不算（取消分配后再分配、移出项目再加回，同一会话重新问首次使用）。
   */
  private readonly interruptedAt = new Map<string, number>();
  /**
   * Agent 来问、用户点了同意的运维卡上写的账号（会话 + 调用参数 → 卡上的账号）：之后那次调用带着通行票来时核对——
   * 找到的不是卡上那个账号（改名、同名指向了别的账号），或账号已被改成生产而卡上写的不是生产，就不认这张票、重新出卡；
   * 卡上的主机 / 用户名与执行时取到的连接信息不一致时在结果里告知（不拒绝，ADR-0004）。
   */
  private readonly approvedCards = new Map<string, ShownAccount>();

  constructor(private readonly deps: OpsToolsDependencies) {}

  // ───────────── 挂载与会话信息 ─────────────

  /**
   * 建会话时挂不挂运维工具（K16）：云端声明支持（健康检查有 ops_accounts_v1）、而且本项目有分配给我的账号。
   * 云端一时查不到、老云端（没有接口 404）、没登录都按不挂：开场那句「有分配给你的运维账号」必须是真的。
   */
  async mountable(remoteProjectId: string): Promise<boolean> {
    try {
      if (!(await this.supported())) return false;
      return (await this.assigned(remoteProjectId, { fresh: true })).length > 0;
    } catch (error) {
      this.log({ event: "ops.mount_check_failed", projectId: remoteProjectId, message: reasonCode(error) });
      return false;
    }
  }

  /** 会话信息里的「运维账号：N 个可用」：分配给我的账号现在有几个（缓存 30 秒）；查不到为 null。 */
  async availableCount(remoteProjectId: string): Promise<number | null> {
    try {
      return (await this.assigned(remoteProjectId, { fresh: false })).length;
    } catch {
      return null;
    }
  }

  /** 账号或分配有变动（云端 ops_accounts.changed）、登录换了人：丢掉缓存。 */
  dropCache(remoteProjectId?: string): void {
    // 只标过期、不删：下次重取时还要和上次的列表比，看出哪些账号的分配中断了。
    for (const [projectId, entry] of this.accountsCache) {
      if (remoteProjectId === undefined || projectId === remoteProjectId) this.accountsCache.set(projectId, { ...entry, at: 0 });
    }
  }

  private async supported(): Promise<boolean> {
    const now = this.now();
    if (this.features === null || now - this.features.at > FEATURES_TTL_MS) {
      this.features = { at: now, value: await this.deps.remote.cloudFeatures() };
    }
    return this.features.value?.includes(OPS_FEATURE) === true;
  }

  /**
   * 本项目分配给我的账号：成员的列表本来就只有分配给自己的；管理员的列表是全部（带分配），只留分配里有自己的
   * （管理员要用也得分给自己，需求 4.2）。
   */
  async assigned(remoteProjectId: string, options: { fresh: boolean }): Promise<OpsAccountDto[]> {
    const userId = this.deps.remote.currentUserId();
    const cached = this.accountsCache.get(remoteProjectId);
    if (!options.fresh && cached !== undefined && cached.userId === userId && this.now() - cached.at <= ACCOUNTS_TTL_MS) return cached.accounts;
    let response: ListOpsAccountsResponse;
    try {
      response = await this.deps.remote.listOpsAccounts(remoteProjectId);
    } catch (error) {
      // 项目查不到了（被移出项目等）：之前分配给我的账号都算中断过。
      if (error instanceof ApiError && error.statusCode === 404 && cached !== undefined && cached.userId === userId) {
        for (const account of cached.accounts) this.markInterrupted(account.id);
      }
      throw error;
    }
    const accounts = response.items.filter((account) => account.assignees === undefined || (userId !== null && account.assignees.some((assignee) => assignee.user.id === userId)));
    if (cached !== undefined && cached.userId === userId) {
      // 上次还分配给我、这次不在了：分配中断过（之后再分配回来，首次使用要重新确认）。
      const now = new Set(accounts.map((account) => account.id));
      for (const account of cached.accounts) if (!now.has(account.id)) this.markInterrupted(account.id);
    }
    this.accountsCache.set(remoteProjectId, { at: this.now(), userId, accounts });
    return accounts;
  }

  /** 账号的分配中断过（见 interruptedAt）。 */
  markInterrupted(accountId: string): void {
    this.interruptedAt.set(accountId, this.now());
    if (this.interruptedAt.size > 5_000) this.interruptedAt.delete(this.interruptedAt.keys().next().value!);
  }

  /**
   * 云端推来账号 / 分配 / 成员变动：缓存里有这个项目时在后台重取一次（顺带看出哪些账号的分配中断了）；没有就只丢缓存。
   * 出错只进日志。
   */
  accountsChanged(remoteProjectId: string): void {
    const cached = this.accountsCache.get(remoteProjectId);
    if (cached === undefined) return;
    void this.assigned(remoteProjectId, { fresh: true }).catch((error: unknown) => {
      this.accountsCache.set(remoteProjectId, { ...cached, at: 0 });
      this.log({ event: "ops.accounts_refresh_failed", projectId: remoteProjectId, message: reasonCode(error) });
    });
  }

  // ───────────── 工具 ─────────────

  /** `suduo_ops_accounts`：列出分配给我的账号（没有密码）。 */
  async listAccounts(context: ToolSessionContext): Promise<ToolResult> {
    const t = messagesFor(context.locale).opsTools;
    let accounts: OpsAccountDto[];
    try {
      accounts = await this.assigned(context.remoteProjectId, { fresh: true });
    } catch (error) {
      return failure(t.reply.unavailable(toolFormat(context.locale).reasonOf(error)));
    }
    if (accounts.length === 0) return textResult(t.reply.listEmpty);
    const lines = [t.reply.listHeading(accounts.length)];
    for (const account of accounts) {
      lines.push(
        t.reply.listItem({
          id: account.id,
          kind: t.kind[account.kind],
          name: account.name,
          environment: t.environment[account.environment],
          readOnly: account.readOnly,
          target: targetLabel(account, t),
        }),
      );
      if (account.note.trim() !== "") lines.push(t.reply.listNote(account.note.trim().replace(/\s*\n\s*/gu, " / ")));
    }
    lines.push("", t.reply.listUsage);
    return textResult(lines.join("\n"));
  }

  /**
   * Agent 来问时的出卡前补充（K17：放在 ToolCardExtras 同一位置，不改三家运行时的通道）：放行或拒绝都不出卡
   * （skip：Agent 照常调用，工具服务那边没有通行票，按同一套策略再判一次——放行就执行，拒绝就回原因并记使用记录）；
   * 要问就给卡片种类对应的选项（只有非生产写有「完全同意」）与账号、语句的预览。
   */
  async cardExtras(context: ToolSessionContext, tool: ExecTool, args: unknown, readonlySession: boolean): Promise<ToolCardExtras> {
    const parsed = parseArgs(tool, args);
    if (parsed === null) return { skip: true };
    let accounts: OpsAccountDto[];
    try {
      accounts = await this.assigned(context.remoteProjectId, { fresh: false });
    } catch {
      // 取不到账号：不出卡，工具调用本身会说明（照样会再取一次）。
      return { skip: true };
    }
    const account = findAccount(accounts, parsed.account);
    const decision = this.decide(context.sessionId, tool, account, parsed.statement, readonlySession, false);
    if (decision.verdict !== "ask" || account === null) return { skip: true };
    return { options: optionsFor(decision), ops: previewOf(account, tool, parsed.statement, decision) };
  }

  /** 执行类工具（查询、执行、SSH）：判定 → （出卡）→ 取凭据 → 执行 → 补记 → 交回。从不抛错。 */
  async call(context: ToolSessionContext, tool: ExecTool, args: unknown, options: OpsCallOptions): Promise<ToolResult> {
    const started = this.now();
    const t = messagesFor(context.locale).opsTools;
    const parsed = parseArgs(tool, args);
    if (parsed === null) return failure(t.reply.badArguments);
    let accounts: OpsAccountDto[];
    try {
      // 执行前再取一次账号元数据（不用缓存）：确认仍分配给我、环境与只读是现在的值（4.6）。
      accounts = await this.assigned(context.remoteProjectId, { fresh: true });
    } catch (error) {
      return failure(t.reply.unavailable(toolFormat(context.locale).reasonOf(error)));
    }
    const account = findAccount(accounts, parsed.account);
    const approvedAs = this.approvedCards.get(approvalKey(context.sessionId, args));
    // 用户同意的卡上不是这个账号、或卡上写的不是生产而账号现在是生产：这张通行票不算数，按现在的设置再问一次。
    const ticket =
      options.ticket &&
      !(account !== null && approvedAs !== undefined && (approvedAs.id !== account.id || (account.environment === "prod" && approvedAs.environment !== "prod")));
    let shown: ShownAccount | null = ticket && approvedAs !== undefined ? approvedAs : null;
    const decision = this.decide(context.sessionId, tool, account, parsed.statement, options.readonly, ticket);
    const usageBase = { tool, statement: parsed.statement };
    if (decision.verdict === "deny") {
      const accountId = account?.id ?? (UUID_PATTERN.test(parsed.account) ? parsed.account : null);
      if (decision.reason === "not_assigned" && accountId !== null) this.markInterrupted(accountId);
      this.recordUnexecuted(context, accountId, { ...usageBase, status: "rejected", error: decision.reason, durationMs: this.now() - started });
      this.log({ event: "ops.tool.rejected", sessionId: context.sessionId, tool, accountId, reason: decision.reason });
      return failure(denyText(decision, account, t));
    }
    if (account === null) return failure(t.reply.notAssigned);
    if (decision.verdict === "ask") {
      const preview = previewOf(account, tool, parsed.statement, decision);
      shown = preview.account;
      const outcome = await options.confirm(preview, optionsFor(decision));
      if (outcome !== "accept") {
        this.recordUnexecuted(context, account.id, { ...usageBase, status: "declined", error: outcome, durationMs: this.now() - started });
        this.log({ event: "ops.tool.not_approved", sessionId: context.sessionId, tool, accountId: account.id, outcome });
        return failure(outcome === "decline" ? t.reply.declined : outcome === "timeout" ? t.reply.timedOutWaiting : outcome === "no-thread" ? t.reply.noThread : t.reply.interrupted);
      }
      if (account.environment === "prod") this.rememberConfirmed(context.sessionId, account.id, connectionSignature(preview.account));
    } else if (decision.reason === "ticket") {
      if (account.environment === "prod") this.rememberConfirmed(context.sessionId, account.id, connectionSignature(approvedAs ?? accountShown(account)));
    } else if (decision.reason === "full_consent") {
      this.deps.consent?.markFullConsent(context.sessionId, mcpToolName(tool));
    }
    if (options.signal.aborted) {
      this.recordUnexecuted(context, account.id, { ...usageBase, status: "declined", error: "interrupted", durationMs: this.now() - started });
      return failure(t.reply.interrupted);
    }
    return this.execute(context, tool, account, parsed, options.signal, started, shown, options.deadline);
  }

  /**
   * 用户在 Agent 来问的运维卡上点了同意（审批服务转来）：卡上是生产账号的，记下这个账号本会话已确认（审批表随后也会有，K18）；
   * 另记下卡上写的环境，通行票来时据此核对。
   */
  approved(sessionId: string, preview: OpsToolCallPreviewDto, args: unknown): void {
    if (preview.account.environment === "prod") this.rememberConfirmed(sessionId, preview.account.id, connectionSignature(preview.account));
    this.approvedCards.set(approvalKey(sessionId, args), preview.account);
    if (this.approvedCards.size > 2_000) this.approvedCards.delete(this.approvedCards.keys().next().value!);
  }

  /** 这个生产账号（在这份连接信息下）本会话已确认（K18）。 */
  rememberConfirmed(sessionId: string, accountId: string, signature: string): void {
    this.confirmed.set(confirmKey(sessionId, accountId, signature), this.now());
    if (this.confirmed.size > 5_000) this.confirmed.delete(this.confirmed.keys().next().value!);
  }

  /** Agent 来问的卡被拒绝（审批服务转来）：记一条「未同意」（工具服务收不到这次调用，只能在这里记）。从不抛错。 */
  recordDeclined(context: ToolSessionContext, preview: OpsToolCallPreviewDto): void {
    this.recordUnexecuted(context, preview.account.id, {
      tool: ("suduo_" + preview.tool) as ExecTool,
      statement: preview.statement,
      status: "declined",
      error: "decline",
    });
  }

  private decide(sessionId: string, tool: ExecTool, account: OpsAccountDto | null, statement: string, readonlySession: boolean, ticket: boolean): OpsDecision {
    return decideOps({
      tool,
      account,
      statement,
      readonlySession,
      ticket,
      fullConsent: this.deps.consent?.hasFullConsent(sessionId) === true,
      prodConfirmed: account !== null && account.environment === "prod" && this.prodConfirmed(sessionId, account),
    });
  }

  /**
   * 这个生产账号本会话已确认过吗（K18）：本进程记下的，或审批表里本会话有一张这个账号的运维卡被同意过（含重启前的）。
   * 「首次使用」按需求 D4「本会话第一次使用这个账号时确认一次」：本会话里对这个账号同意过任何一张运维卡（首次使用、生产写）都算用过；
   * 只算卡上写着「生产」的（账号后来才改成生产的，之前在非生产时同意的卡不算）。按「账号 id + 连接信息（主机、端口、用户名、库）」认：
   * 管理员把账号改指向别的主机 / 端口 / 库 / 用户之后重新问；分配中断过（见 interruptedAt）之后，中断之前的确认也不算。
   */
  private prodConfirmed(sessionId: string, account: OpsAccountDto): boolean {
    const signature = connectionSignature(accountShown(account));
    const since = this.interruptedAt.get(account.id) ?? Number.NEGATIVE_INFINITY;
    const remembered = this.confirmed.get(confirmKey(sessionId, account.id, signature));
    if (remembered !== undefined && remembered > since) return true;
    const found = this.deps.approvals.listBySession(sessionId).some((approval) => {
      if (approval.status !== "resolved" || (approval.decision !== "accept" && approval.decision !== "acceptForSession" && approval.decision !== "acceptAlways")) return false;
      if ((approval.decidedAt ?? approval.requestedAt) <= since) return false;
      const ops = toolCallConfirmationOf(approval.requestPayload)?.ops;
      return ops?.account.id === account.id && ops.account.environment === "prod" && connectionSignature(ops.account) === signature;
    });
    if (found) this.rememberConfirmed(sessionId, account.id, signature);
    return found;
  }

  private async execute(
    context: ToolSessionContext,
    tool: ExecTool,
    account: OpsAccountDto,
    parsed: ParsedArgs,
    signal: AbortSignal,
    started: number,
    /** 用户在卡上看到的账号（出了卡、或带通行票时）；没出卡为 null。 */
    shown: ShownAccount | null = null,
    /** 这次调用最晚交回结果的时刻（见 OpsCallOptions.deadline）。 */
    deadline?: number,
  ): Promise<ToolResult> {
    const f = toolFormat(context.locale);
    const t = f.t.opsTools;
    const session = this.usageSessionOf(context.sessionId);
    // 执行时限 = min(工具自己的时限, 这次调用剩下的预算)。剩下的不够就不执行（先于取凭据，不留 started 记录）。
    const ownLimitMs = tool === "suduo_ssh_exec" ? parsed.timeoutSec * 1000 : tool === "suduo_mysql_query" ? MYSQL_DEFAULTS.queryTimeoutMs : MYSQL_DEFAULTS.executeTimeoutMs;
    const budgetMs = deadline === undefined ? Number.POSITIVE_INFINITY : deadline - this.now();
    if (budgetMs < MIN_EXECUTION_BUDGET_MS) {
      this.recordUnexecuted(context, account.id, { tool, statement: parsed.statement, status: "failed", error: "budget_exhausted", durationMs: this.now() - started });
      this.log({ event: "ops.tool.budget_exhausted", sessionId: context.sessionId, tool, accountId: account.id });
      return failure(t.reply.budgetExhausted);
    }
    const limitMs = Math.min(ownLimitMs, budgetMs);
    const limitSec = Math.max(1, Math.floor(limitMs / 1000));
    let credential: OpsCredentialResponse;
    try {
      credential = await this.deps.remote.opsCredential(account.id, {
        purpose: "execute",
        tool,
        statement: truncateOpsText(parsed.statement, OPS_STATEMENT_MAX),
        ...(session === null ? {} : { session }),
      });
    } catch (error) {
      const code = error instanceof ApiError ? error.code : null;
      const notAssigned = code === "OPS_NOT_ASSIGNED" || code === "OPS_ACCOUNT_NOT_FOUND";
      this.recordUnexecuted(context, account.id, { tool, statement: parsed.statement, status: notAssigned ? "rejected" : "failed", error: code ?? reasonCode(error), durationMs: this.now() - started });
      this.dropCache(context.remoteProjectId);
      this.log({ event: "ops.tool.credential_failed", sessionId: context.sessionId, tool, accountId: account.id, code });
      if (notAssigned) {
        this.markInterrupted(account.id);
        return failure(t.reply.notAssigned);
      }
      if (code === "OPS_INSECURE_TRANSPORT") return failure(t.reply.insecure);
      return failure(t.reply.unavailable(f.reasonOf(error)));
    }
    const usageId = credential.usageId;
    const secrets = secretTexts(credential.secret);
    const label = accountLabel(account, t);
    // 卡上写的主机 / 用户名 / 库与执行时取到的连接信息不一致（管理员刚改过）：照常执行，结果里告知（复核低 7，ADR-0004）。
    const actual = credential.connection;
    const changed =
      shown !== null &&
      (shown.host !== actual.host ||
        shown.port !== actual.port ||
        shown.username !== actual.username ||
        (credential.kind === "mysql" && (shown.database ?? null) !== ((actual as OpsMysqlConnection).database ?? null)));
    const notice = changed && shown !== null ? t.reply.connectionChanged(shownTarget(shown), targetLabel({ kind: credential.kind, connection: actual } as OpsAccountDto, t)) + "\n" : "";
    // 云端给的是取凭据那一刻的环境与只读：比判定时更严了（变成生产、执行工具遇到只读）就不执行，请 Agent 重新调用（再判一次）。
    const stricter = credential.kind !== account.kind || (credential.environment === "prod" && account.environment !== "prod") || (tool === "suduo_mysql_execute" && credential.readOnly);
    if (stricter) {
      await this.finish(usageId, { status: "rejected", error: "settings_changed", durationMs: this.now() - started });
      this.dropCache(context.remoteProjectId);
      return failure(credential.readOnly && tool === "suduo_mysql_execute" ? t.reply.readOnlyAccount : t.reply.settingsChanged);
    }
    if (credential.secret === null) {
      await this.finish(usageId, { status: "failed", error: "secret_missing", durationMs: this.now() - started });
      return failure(t.reply.secretMissing(account.name));
    }
    const executors = this.executors();
    try {
      if (credential.kind === "mysql") {
        const target = mysqlTarget(credential.connection, credential.secret as { password: string });
        if (tool === "suduo_mysql_query") {
          const result = await executors.mysqlQuery(target, parsed.statement, { maxRows: parsed.maxRows, signal, timeoutMs: limitMs });
          await this.finish(usageId, { status: "succeeded", durationMs: this.now() - started, rowCount: result.rows.length });
          this.log({ event: "ops.tool.executed", sessionId: context.sessionId, tool, accountId: account.id, rows: result.rows.length, durationMs: this.now() - started });
          return textResult(scrub(notice + formatRows(t.reply.queryHeading(label, result.rows.length, result.durationMs), result, t), secrets));
        }
        const result = await executors.mysqlExecute(target, parsed.statement, { signal, timeoutMs: limitMs });
        await this.finish(usageId, { status: "succeeded", durationMs: this.now() - started, affectedRows: result.affectedRows });
        this.log({ event: "ops.tool.executed", sessionId: context.sessionId, tool, accountId: account.id, affectedRows: result.affectedRows, durationMs: this.now() - started });
        return textResult(scrub(notice + formatExecute(label, result, t), secrets));
      }
      const target = sshTarget(credential.connection, credential.secret as SshAuth);
      const result = await executors.ssh(target, parsed.statement, { timeoutMs: limitMs, signal });
      const completed = !result.timedOut && !result.stoppedAtLimit;
      await this.finish(usageId, {
        status: completed ? "succeeded" : "failed",
        durationMs: this.now() - started,
        ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
        // 超时或输出到上限时停止等待：命令可能已经生效，结果未知（复核低 6，云端状态不加值，用 error 码区分）。
        ...(completed ? {} : { error: result.timedOut ? "timeout_unknown" : "output_limit_unknown" }),
      });
      this.log({ event: "ops.tool.executed", sessionId: context.sessionId, tool, accountId: account.id, exitCode: result.exitCode, durationMs: this.now() - started });
      // 截到上限的输出末尾可能停在凭据中间：先整段抹，再补抹截断处。
      const cleaned = {
        ...result,
        stdout: result.stdoutTruncated || result.stoppedAtLimit ? scrubTruncatedTail(scrub(result.stdout, secrets), secrets) : result.stdout,
        stderr: result.stderrTruncated || result.stoppedAtLimit ? scrubTruncatedTail(scrub(result.stderr, secrets), secrets) : result.stderr,
      };
      return textResult(scrub(notice + formatSsh(label, cleaned, limitSec, t), secrets), completed);
    } catch (error) {
      const problem = toOpsError(error, secrets);
      // 写语句等到超时：已经发给服务器了，可能已经生效（复核低 6）。查询超时没有副作用，照常说「已停止」。
      const unknownOutcome = tool === "suduo_mysql_execute" && problem.kind === "timeout";
      const code = unknownOutcome ? "timeout_unknown" : problem.kind;
      await this.finish(usageId, { status: "failed", error: truncateOpsText(`${code}: ${problem.detail}`, OPS_USAGE_ERROR_MAX), durationMs: this.now() - started });
      this.log({ event: "ops.tool.failed", sessionId: context.sessionId, tool, accountId: account.id, kind: code, durationMs: this.now() - started });
      const text = unknownOutcome ? t.reply.executeTimeout(problem.extra.timeoutSec ?? Math.round(MYSQL_DEFAULTS.executeTimeoutMs / 1000)) : errorText(problem, account, t);
      return failure(scrub(text, secrets));
    }
  }

  /** 执行后补结果：失败只丢结果字段（K14），不影响交给 Agent 的结果。 */
  private async finish(usageId: string, input: FinishOpsUsageRequest): Promise<void> {
    try {
      await this.deps.remote.finishOpsUsage(usageId, input);
    } catch (error) {
      this.log({ event: "ops.usage.finish_failed", usageId, message: reasonCode(error) });
    }
  }

  /** 没执行的记一条（被拒、没同意、取凭据之前就失败）：不等结果、不报错（记录失败只进日志）。 */
  private recordUnexecuted(
    context: ToolSessionContext,
    accountId: string | null,
    input: { tool: ExecTool; statement: string; status: "failed" | "rejected" | "declined"; error?: string; durationMs?: number },
  ): void {
    if (accountId === null || !UUID_PATTERN.test(accountId)) return;
    const session = this.usageSessionOf(context.sessionId);
    const body: RecordOpsUsageRequest = {
      accountId,
      tool: input.tool,
      statement: truncateOpsText(input.statement, OPS_STATEMENT_MAX),
      ...(session === null ? {} : { session }),
      status: input.status,
      ...(input.durationMs === undefined ? {} : { durationMs: Math.max(0, Math.round(input.durationMs)) }),
      ...(input.error === undefined ? {} : { error: truncateOpsText(input.error, OPS_USAGE_ERROR_MAX) }),
    };
    void this.deps.remote.recordOpsUsage(context.remoteProjectId, body).catch((error: unknown) => {
      this.log({ event: "ops.usage.record_failed", accountId, status: input.status, message: reasonCode(error) });
    });
  }

  private usageSessionOf(sessionId: string): OpsUsageSession | null {
    try {
      const session = this.deps.usageSession(sessionId);
      return session === null ? null : { ...session, title: truncateOpsText(session.title, OPS_SESSION_TITLE_MAX) };
    } catch {
      return null;
    }
  }

  // ───────────── 查看密码与测试连接（本机接口） ─────────────

  /** 查看密码（需求 D6）：现取一次，云端记一条「查看密码」；不缓存、不落盘。 */
  async reveal(accountId: string): Promise<OpsRevealResponseDto> {
    const credential = await this.deps.remote.opsCredential(accountId, { purpose: "reveal" });
    return {
      accountId: credential.accountId,
      kind: credential.kind,
      name: credential.name,
      environment: credential.environment,
      secret: credential.secret,
      secretVersion: credential.secretVersion,
      usageId: credential.usageId,
      displaySeconds: REVEAL_DISPLAY_SECONDS,
    };
  }

  /**
   * 测试连接（K22）：表单里填了凭据就用表单的值直接测（不经云端）；否则带 accountId 向云端取一次（记一条「测试连接」）。
   * SSH 没有指纹时只取指纹、不登录（不把凭据发给没核对过的服务器），也就不必取凭据。结果说明已抹掉凭据。
   */
  async test(request: OpsTestConnectionRequest, locale: Locale): Promise<OpsTestConnectionResultDto> {
    const t = messagesFor(locale).opsTools;
    const started = this.now();
    const executors = this.executors();
    let kind: OpsAccountKind;
    let connection: OpsConnection;
    let secret: OpsSecret | null = null;
    let secretSource: "form" | "saved" = "form";
    let accountName: string | null = null;
    if (request.secret !== undefined || request.accountId === undefined || request.accountId === "") {
      // 表单里的值（新账号、或改了密码）：直接测，不经云端、不记使用记录。
      if (request.kind === undefined || request.connection === undefined) throw invalid("kind and connection are required");
      kind = request.kind;
      connection = validated(validateOpsConnection(kind, request.connection));
      if (request.secret !== undefined) secret = validated(validateOpsSecret(kind, connection, request.secret));
      else if (!(kind === "ssh" && missingFingerprint(connection))) throw invalid("secret is required for a new account");
    } else if (request.connection !== undefined && request.kind !== undefined && request.kind === "ssh" && missingFingerprint(validated(validateOpsConnection("ssh", request.connection)))) {
      // 已保存的 SSH 账号、表单里还没有指纹：只取指纹，不必取凭据。
      kind = "ssh";
      connection = validated(validateOpsConnection("ssh", request.connection));
      secretSource = "saved";
    } else {
      // 已保存的账号、表单里没填凭据：向云端取一次（云端记一条「测试连接」）。表单里改过的连接信息优先。
      secretSource = "saved";
      const credential = await this.deps.remote.opsCredential(request.accountId, { purpose: "test" });
      kind = credential.kind;
      accountName = credential.name;
      connection = request.connection === undefined ? credential.connection : validated(validateOpsConnection(kind, request.connection));
      secret = credential.secret;
      if (secret === null && !(kind === "ssh" && missingFingerprint(connection))) {
        return { outcome: "failed", hostKeyFingerprint: null, fingerprintMatches: null, tlsFingerprint: null, tlsFingerprintMatches: null, serverVersion: null, errorKind: "secret_missing", message: t.reply.secretMissing(credential.name), durationMs: this.now() - started, secretSource };
      }
    }
    const secrets = secretTexts(secret);
    const result = (partial: Omit<OpsTestConnectionResultDto, "durationMs" | "secretSource" | "tlsFingerprint" | "tlsFingerprintMatches"> & Partial<Pick<OpsTestConnectionResultDto, "tlsFingerprint" | "tlsFingerprintMatches">>): OpsTestConnectionResultDto => ({
      tlsFingerprint: null,
      tlsFingerprintMatches: null,
      ...partial,
      message: scrub(partial.message, secrets),
      durationMs: this.now() - started,
      secretSource,
    });
    try {
      if (kind === "mysql") {
        const mysql = connection as OpsMysqlConnection;
        const tested = await executors.testMysql(mysqlTarget(mysql, secret as { password: string }));
        const pinned = mysql.tlsFingerprint === undefined ? null : normalizeFingerprint(mysql.tlsFingerprint);
        return result({
          outcome: "connected",
          hostKeyFingerprint: null,
          fingerprintMatches: null,
          tlsFingerprint: tested.tlsFingerprint,
          tlsFingerprintMatches: pinned === null || tested.tlsFingerprint === null ? null : pinned === tested.tlsFingerprint,
          serverVersion: tested.serverVersion,
          errorKind: null,
          message: t.test.mysqlConnected(tested.serverVersion) + (tested.tlsFingerprint === null ? " " + t.test.mysqlPlaintext : " " + t.test.mysqlCertificate(tested.tlsFingerprint)),
        });
      }
      const ssh = connection as OpsSshConnection;
      const target = sshTarget(ssh, (secret ?? { password: "" }) as SshAuth);
      const tested = await executors.testSsh(target);
      if (tested.outcome === "fingerprint_only") {
        return result({ outcome: "fingerprint_only", hostKeyFingerprint: tested.fingerprint, fingerprintMatches: null, serverVersion: null, errorKind: null, message: t.test.fingerprintOnly(tested.fingerprint) });
      }
      if (tested.outcome === "mismatch") {
        const expected = normalizeFingerprint(ssh.hostKeyFingerprint ?? "");
        return result({ outcome: "failed", hostKeyFingerprint: tested.fingerprint, fingerprintMatches: false, serverVersion: null, errorKind: "host_key_mismatch", message: t.test.mismatch(expected, tested.fingerprint) });
      }
      return result({ outcome: "connected", hostKeyFingerprint: tested.fingerprint, fingerprintMatches: true, serverVersion: null, errorKind: null, message: t.test.sshConnected(tested.fingerprint) });
    } catch (error) {
      const problem = toOpsError(error, secrets);
      const name = accountName ?? connection.username;
      const tlsMismatch = problem.kind === "tls_fingerprint_mismatch";
      return result({
        outcome: "failed",
        hostKeyFingerprint: tlsMismatch ? null : (problem.extra.actualFingerprint ?? null),
        fingerprintMatches: problem.kind === "host_key_mismatch" ? false : null,
        tlsFingerprint: tlsMismatch ? (problem.extra.actualFingerprint ?? null) : null,
        tlsFingerprintMatches: tlsMismatch ? false : null,
        serverVersion: null,
        errorKind: problem.kind,
        message: t.test.failed(errorText(problem, { name, connection }, t)),
      });
    }
  }

  private executors(): OpsExecutors {
    return {
      mysqlQuery: this.deps.executors?.mysqlQuery ?? runMysqlQuery,
      mysqlExecute: this.deps.executors?.mysqlExecute ?? runMysqlExecute,
      ssh: this.deps.executors?.ssh ?? runSshCommand,
      testMysql: this.deps.executors?.testMysql ?? testMysql,
      testSsh: this.deps.executors?.testSsh ?? testSsh,
    };
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private log(line: Record<string, unknown>): void {
    (this.deps.log ?? ((value) => console.info(JSON.stringify(value))))(line);
  }
}

/** 卡上显示的账号（OpsToolCallPreviewDto.account）。 */
type ShownAccount = OpsToolCallPreviewDto["account"];

/** 剩下的预算少于这个就不执行（取凭据、连接、补记结果、交回都要时间）。 */
const MIN_EXECUTION_BUDGET_MS = 5_000;

/** 账号现在的样子，按卡上的写法（只取连接信息相关的几项）。 */
function accountShown(account: OpsAccountDto): Pick<ShownAccount, "host" | "port" | "username" | "database"> {
  return {
    host: account.connection.host,
    port: account.connection.port,
    username: account.connection.username,
    database: account.kind === "mysql" ? ((account.connection as OpsMysqlConnection).database ?? null) : null,
  };
}

/** 连接信息的签名：主机、端口、用户名、库（「生产账号已确认」按它认）。 */
function connectionSignature(shown: Pick<ShownAccount, "host" | "port" | "username" | "database">): string {
  return JSON.stringify([shown.host.toLowerCase(), shown.port, shown.username, shown.database ?? null]);
}

function confirmKey(sessionId: string, accountId: string, signature: string): string {
  return sessionId + "\u0000" + accountId + "\u0000" + signature;
}

function shownTarget(shown: ShownAccount): string {
  const base = `${shown.username}@${shown.host}:${String(shown.port)}`;
  return shown.database === null || shown.database === "" ? base : `${base}/${shown.database}`;
}

interface ParsedArgs {
  account: string;
  statement: string;
  maxRows: number;
  timeoutSec: number;
}

function parseArgs(tool: ExecTool, args: unknown): ParsedArgs | null {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return null;
  const record = args as Record<string, unknown>;
  const account = record["account"];
  const statement = tool === "suduo_ssh_exec" ? record["command"] : record["sql"];
  if (typeof account !== "string" || account.trim() === "" || typeof statement !== "string") return null;
  return {
    account: account.trim(),
    statement,
    maxRows: clampInteger(record["maxRows"], 1, MYSQL_DEFAULTS.maxRowsLimit, MYSQL_DEFAULTS.maxRows),
    timeoutSec: clampInteger(record["timeoutSec"], 1, SSH_DEFAULTS.timeoutMaxMs / 1000, SSH_DEFAULTS.timeoutMs / 1000),
  };
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

/** 会话 + 调用参数（键排好序的 JSON，同通行票）。 */
function approvalKey(sessionId: string, args: unknown): string {
  return sessionId + "\u0000" + canonicalJson(args ?? null);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined);
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/** 按 id 找；找不到时名称完全相同而且只有一个也认（Agent 偶尔会传名称）。 */
function findAccount(accounts: readonly OpsAccountDto[], key: string): OpsAccountDto | null {
  const byId = accounts.find((account) => account.id.toLowerCase() === key.toLowerCase());
  if (byId !== undefined) return byId;
  const byName = accounts.filter((account) => account.name === key);
  return byName.length === 1 ? byName[0]! : null;
}

function optionsFor(decision: Extract<OpsDecision, { verdict: "ask" }>): ReadonlyArray<{ id: string; decision: string }> {
  return decision.fullConsentOffered ? TOOL_CALL_CONFIRM_OPTIONS : TOOL_CALL_ALWAYS_ASK_OPTIONS;
}

function previewOf(account: OpsAccountDto, tool: ExecTool, statement: string, decision: Extract<OpsDecision, { verdict: "ask" }>): OpsToolCallPreviewDto {
  const connection = account.connection;
  const shown = cardStatement(statement);
  return {
    cardKind: decision.cardKind,
    tool: mcpToolName(tool) as OpsToolCallPreviewDto["tool"],
    account: {
      id: account.id,
      kind: account.kind,
      name: account.name,
      note: account.note,
      environment: account.environment,
      readOnly: account.readOnly,
      host: connection.host,
      port: connection.port,
      username: connection.username,
      database: account.kind === "mysql" ? ((connection as OpsMysqlConnection).database ?? null) : null,
    },
    statement: shown.text,
    ...(shown.clipped ? { statementClipped: true as const, statementHead: shown.head, statementTail: shown.tail, statementOmittedChars: shown.omitted } : {}),
    fullConsentOffered: decision.fullConsentOffered,
  };
}

/**
 * 卡上显示的语句：太长时给开头与结尾各一半，另外单独给出头、尾与省略字数（界面按字段渲染，不解析拼起来的文字，
 * 免得语句里本来就有的「…[N]…」被当成省略标记）；`text` 里拼好的那份只为较早的界面兼容。按码点切，不拆字。
 */
export function cardStatement(statement: string): { text: string; clipped: false } | { text: string; clipped: true; head: string; tail: string; omitted: number } {
  const chars = Array.from(statement);
  if (chars.length <= OPS_CARD_STATEMENT_MAX) return { text: statement, clipped: false };
  const half = Math.floor(OPS_CARD_STATEMENT_MAX / 2);
  const omitted = chars.length - half * 2;
  const head = chars.slice(0, half).join("");
  const tail = chars.slice(chars.length - half).join("");
  return { text: head + `\n…[${String(omitted)}]…\n` + tail, clipped: true, head, tail, omitted };
}

type OpsMessages = ServerMessages["opsTools"];

function targetLabel(account: Pick<OpsAccountDto, "kind" | "connection">, t: OpsMessages): string {
  const connection = account.connection;
  const base = `${connection.username}@${connection.host}:${String(connection.port)}`;
  const database = account.kind === "mysql" ? (connection as OpsMysqlConnection).database : undefined;
  return database === undefined || database === "" ? base : `${base} · ${t.reply.database(database)}`;
}

function accountLabel(account: OpsAccountDto, t: OpsMessages): string {
  return t.reply.accountLabel(account.name, t.kind[account.kind], t.environment[account.environment], targetLabel(account, t));
}

function denyText(decision: Extract<OpsDecision, { verdict: "deny" }>, account: OpsAccountDto | null, t: OpsMessages): string {
  const reasons: Record<OpsDenyReason, string> = {
    not_assigned: t.reply.notAssigned,
    kind_mismatch: account === null ? t.reply.badArguments : t.reply.kindMismatch(account.name, t.kind[account.kind]),
    empty_statement: t.reply.emptyStatement,
    read_only_account: t.reply.readOnlyAccount,
    readonly_session: t.reply.readonlySession,
    not_read_statement: decision.classification?.reason === "executable_comment" ? t.reply.executableComment : t.reply.notReadStatement,
    multiple_statements: t.reply.multipleStatements,
    unterminated_statement: t.reply.unterminated,
  };
  return reasons[decision.reason];
}

/** 出错时给 Agent 与人的话（K23）。 */
function errorText(problem: OpsExecError, account: { name: string; connection: OpsConnection }, t: OpsMessages): string {
  const host = account.connection.host;
  const port = account.connection.port;
  switch (problem.kind) {
    case "unreachable": {
      const code = String(problem.extra.code ?? "");
      const why = code === "ECONNREFUSED" ? t.reply.unreachableWhy.refused : code === "ENOTFOUND" || code === "EAI_AGAIN" ? t.reply.unreachableWhy.notFound : code === "ETIMEDOUT" || /timed? ?out/iu.test(problem.detail) ? t.reply.unreachableWhy.timeout : t.reply.unreachableWhy.other;
      return t.reply.unreachable(host, port, why);
    }
    case "auth_failed":
      if (problem.extra.code === MYSQL_NEEDS_TLS) return t.reply.needsTls(account.name);
      if (problem.extra.code === MYSQL_CLEARTEXT_REFUSED) return t.reply.cleartextRefused(account.name);
      return t.reply.authFailed(account.name);
    case "host_key_missing":
      return t.reply.hostKeyMissing;
    case "host_key_mismatch":
      return t.reply.hostKeyMismatch(problem.extra.expectedFingerprint ?? "?", problem.extra.actualFingerprint ?? "?");
    case "tls_fingerprint_mismatch":
      return t.reply.tlsFingerprintMismatch(problem.extra.expectedFingerprint ?? "?", problem.extra.actualFingerprint ?? "?");
    case "timeout":
      return t.reply.timeout(problem.extra.timeoutSec ?? Math.round(MYSQL_DEFAULTS.queryTimeoutMs / 1000));
    case "tls":
      return t.reply.tls(problem.detail);
    case "secret_missing":
      return t.reply.secretMissing(account.name);
    case "invalid_key":
      return t.reply.invalidKey;
    case "server_error":
      return t.reply.serverError(String(problem.extra.code ?? "?"), problem.detail);
    case "other":
      return t.reply.other(problem.detail);
  }
}

/** 查询结果：标题行、`columns: [...]`、每行一个 JSON 数组，最后是截断说明。 */
function formatRows(heading: string, rows: MysqlRows, t: OpsMessages): string {
  const lines = [heading, `columns: ${JSON.stringify(rows.columns)}`, ...rows.rows.map((row) => JSON.stringify(row))];
  if (rows.truncatedRows) lines.push(t.reply.truncatedRows(rows.rows.length));
  if (rows.truncatedBytes) lines.push(t.reply.truncatedBytes(Math.round(MYSQL_DEFAULTS.totalBytes / 1024)));
  if (rows.truncatedCells) lines.push(t.reply.truncatedCells(MYSQL_DEFAULTS.cellMax));
  return lines.join("\n");
}

function formatExecute(label: string, result: Awaited<ReturnType<typeof runMysqlExecute>>, t: OpsMessages): string {
  const head = [t.reply.executeHeading(label, result.affectedRows, result.durationMs)];
  const extras: string[] = [];
  if (result.changedRows !== null) extras.push(t.reply.changedRows(result.changedRows));
  if (result.insertId !== null) extras.push(t.reply.insertId(String(result.insertId)));
  if (extras.length > 0) head[0] += " · " + extras.join(" · ");
  if (result.info !== null) head.push(t.reply.info(result.info));
  if (result.warningCount > 0) {
    head.push(t.reply.warningsHeading(result.warningCount), ...result.warnings.map((warning) => t.reply.warningItem(warning.level, String(warning.code), warning.message)));
  }
  if (result.resultSet !== null) head.push(formatRows(t.reply.executeResultSet, result.resultSet, t));
  return head.join("\n");
}

function formatSsh(label: string, result: Awaited<ReturnType<typeof runSshCommand>>, timeoutSec: number, t: OpsMessages): string {
  const exit = result.exitCode !== null ? t.reply.exitCode(result.exitCode) : result.exitSignal !== null ? t.reply.exitSignal(result.exitSignal) : t.reply.exitUnknown;
  const kb = Math.round(SSH_DEFAULTS.outputMax / 1024);
  const lines = [t.reply.sshHeading(label, exit, result.durationMs)];
  if (result.timedOut) lines.push(t.reply.sshTimedOut(timeoutSec));
  if (result.stoppedAtLimit) lines.push(t.reply.sshStoppedAtLimit(kb));
  lines.push(t.reply.stdout, result.stdout === "" ? t.reply.emptyOutput : result.stdout.replace(/\n$/u, ""));
  if (result.stdoutTruncated) lines.push(t.reply.outputTruncated(kb));
  lines.push(t.reply.stderr, result.stderr === "" ? t.reply.emptyOutput : result.stderr.replace(/\n$/u, ""));
  if (result.stderrTruncated) lines.push(t.reply.outputTruncated(kb));
  return lines.join("\n");
}

function mysqlTarget(connection: OpsMysqlConnection, secret: { password: string }): MysqlTarget {
  return {
    host: connection.host,
    port: connection.port,
    username: connection.username,
    password: secret.password,
    ...(connection.database === undefined ? {} : { database: connection.database }),
    tls: connection.tls,
    ...(connection.tlsFingerprint === undefined ? {} : { tlsFingerprint: connection.tlsFingerprint }),
  };
}

function sshTarget(connection: OpsSshConnection, secret: SshAuth): SshTarget {
  return {
    host: connection.host,
    port: connection.port,
    username: connection.username,
    auth: "privateKey" in secret ? { privateKey: secret.privateKey, ...(secret.passphrase === undefined ? {} : { passphrase: secret.passphrase }) } : { password: secret.password },
    hostKeyFingerprint: connection.hostKeyFingerprint ?? null,
  };
}

function missingFingerprint(connection: OpsConnection): boolean {
  const fingerprint = (connection as OpsSshConnection).hostKeyFingerprint;
  return fingerprint === undefined || fingerprint.trim() === "";
}

/** 凭据里要抹掉的原文：密码、私钥、口令。 */
function secretTexts(secret: OpsSecret | null): string[] {
  if (secret === null) return [];
  const values = "privateKey" in secret ? [secret.privateKey, secret.passphrase ?? ""] : [secret.password];
  return values.filter((value) => value !== "");
}

function validated<T>(result: { ok: true; value: T } | { ok: false; issues: Array<{ path: string; message: string }> }): T {
  if (result.ok) return result.value;
  throw invalid(result.issues.map((issue) => `${issue.path} ${issue.message}`).join("; "));
}

function invalid(detail: string): ApiError {
  return new ApiError(400, "VALIDATION_ERROR", (t) => t.opsTools.test.invalid(detail), { detail });
}

/** 日志里只记错误码，不记原文（原文可能带服务器回显的内容）。 */
function reasonCode(error: unknown): string {
  if (error instanceof ApiError) return error.code;
  if (error instanceof OpsExecError) return error.kind;
  return error instanceof Error ? error.name : "error";
}

/**
 * 云端推来的事件里与运维账号缓存有关的（账号或分配变了、项目成员变了）：返回要丢缓存的项目；无关为 null。
 * 与转给浏览器的是同一帧。
 */
export function opsCacheSignal(frame: { event: string; data: string }): { projectId: string } | null {
  if (frame.event !== "message") return null;
  let event: unknown;
  try {
    event = JSON.parse(frame.data) as unknown;
  } catch {
    return null;
  }
  if (event === null || typeof event !== "object") return null;
  const record = event as Record<string, unknown>;
  const projectId = record["projectId"];
  if (typeof projectId !== "string" || projectId === "") return null;
  return record["type"] === "ops_accounts.changed" || record["type"] === "project.members_changed" ? { projectId } : null;
}
