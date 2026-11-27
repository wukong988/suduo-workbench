import { isAlwaysAskToolName, isSuDuoOpsExecToolName, isSuDuoOpsWriteToolName, toolCallConfirmationOf } from "@suduo/client-contracts";
import type { ApprovalRepository } from "../../infrastructure/db/repositories/approval-repository.js";
import type { SuDuoToolGate, ToolCardExtras, ToolGateEntry, ToolGateVerdict } from "../../infrastructure/mcp/tool-gate.js";
import type { ToolGrant } from "../../infrastructure/mcp/tool-tokens.js";
import type { CapabilityToolEntry } from "../capabilities/capability-tools.js";
import { internalToolName, suDuoToolRisk } from "./catalog.js";

/**
 * 工具调用前确认的会话状态（能力层一期 C1-2，ADR-0020）：
 * - **判定**：令牌授予的 SuDuo 自带工具按固定清单（D-T11），「我的 MCP」按能力库工具表里的只读标注；
 * - **完全同意**（ADR-0020 第 3 条，用户 2026-10-12 定：本会话之后的全部写操作不再询问）：按会话记在 SuDuo 这边，
 *   不交给 Agent 写盘。来源就是审批表里那张被点了「完全同意」的确认卡——本机服务重启后从审批表里认回来，新会话没有；
 * - **通行票**：Agent 调用前已经问过（用户点了同意，或按完全同意放行）的写调用，工具服务收到时据此直接执行，不再挂起
 *   再问一次（顺带修掉 ACP 询问档的两次确认）。没有通行票的写调用 = Agent 没来问（例如 Codex 完全访问档），工具服务兜底挂起来问。
 *   票按（会话, 工具名）计数，不做参数哈希（技术设计 D-T12）；回合结束时清掉本会话剩下的票、10 分钟过期、交给 Agent 失败时撤回，
 *   免得「问过却没调用」留下的票让之后一次没问的写调用（例如切到完全访问档后）直接执行。认不出工具名时不发票（交给兜底再问）；
 * - **标注**：按完全同意放行的写调用，入账时给工具条目标上「已按完全同意放行」（时间线显示）。
 */

/** 通行票与标注的有效期：Agent 问完到真的调用通常在一秒内；放久了的不再算数。 */
const TICKET_TTL_MS = 10 * 60_000;

export interface ToolConsentOptions {
  /** 会话当前有效令牌授予的东西（令牌表）。 */
  grantFor(sessionId: string): ToolGrant | null;
  /** 「我的 MCP」工具表的同步查询（只查缓存）。 */
  capabilityTool?(capabilityIds: readonly string[], mcpName: string): CapabilityToolEntry | null;
  /** 缓存里没有时去上游列一遍（最多等一会儿）。 */
  resolveCapabilityTool?(capabilityIds: readonly string[], mcpName: string): Promise<CapabilityToolEntry | null>;
  /** 审批表：认回本会话以前点过的「完全同意」。 */
  approvals: Pick<ApprovalRepository, "listBySession">;
  now?: () => number;
  ticketTtlMs?: number;
}

export class ToolConsentService implements SuDuoToolGate {
  /** 会话 → 是否已完全同意（查过审批表的都在这里，false 也记，免得每次都查）。 */
  private readonly fullConsent = new Map<string, boolean>();
  private readonly tickets = new Map<string, number[]>();
  private readonly marks = new Map<string, number[]>();

  constructor(private readonly options: ToolConsentOptions) {}

  describe(sessionId: string, mcpName: string): ToolGateEntry | null {
    const grant = this.options.grantFor(sessionId);
    if (grant === null || mcpName === "") return null;
    const internal = internalToolName(mcpName);
    if (grant.toolNames.includes(internal)) {
      // MySQL 查询标写（让 Agent 来问），但只读档里也能调用（评审会话查库，团队运维账号 K17）。
      const readonlyAllowed = isSuDuoOpsExecToolName(internal) && !isSuDuoOpsWriteToolName(internal);
      return { tool: mcpName, risk: suDuoToolRisk(internal), source: { kind: "suduo" }, upstreamTool: null, ...(readonlyAllowed ? { readonlyAllowed } : {}) };
    }
    const entry = this.options.capabilityTool?.(grant.capabilityIds ?? [], mcpName) ?? null;
    if (entry === null) return null;
    const declaresToolSummary = schemaDeclaresProperty(entry.tool.inputSchema, "toolSummary");
    return {
      tool: entry.exposedName,
      risk: entry.risk,
      source: { kind: "capability", capabilityId: entry.capabilityId, name: entry.capabilityName },
      upstreamTool: entry.upstreamName,
      ...(declaresToolSummary ? { declaresToolSummary } : {}),
    };
  }

  preCall(sessionId: string, mcpName: string, options: { readonly?: boolean } = {}): ToolGateVerdict {
    const entry = this.describe(sessionId, mcpName);
    if (entry?.risk === "read") return { verdict: "allow", reason: "read", entry };
    if (entry !== null && entry.source.kind === "suduo" && isSuDuoOpsExecToolName(internalToolName(entry.tool))) {
      // 运维工具（团队运维账号 K17）：按参数里的账号逐次决定（出卡前的补充里走 OpsConsentPolicy：放行 / 出卡 / 拒绝），
      // 这里不按完全同意放行（生产写每次都问）。只读档里写的拒掉，查询照样往下走。
      if (options.readonly === true && entry.readonlyAllowed !== true) return { verdict: "deny", reason: "readonly", entry };
      return { verdict: "ask", entry };
    }
    // 只读档：写（与认不出的）一律拒，先于完全同意判断——用户选了只读，完全同意不越过它（复核中 1）。
    if (options.readonly === true) return { verdict: "deny", reason: "readonly", entry };
    // 认得出的写工具、本会话已完全同意：直接放行，记一张通行票（工具服务不再挂起）与一条标注（时间线显示）。
    // 认不出的工具不按完全同意放行：不知道它是什么，照样问。删除 Lark 的行每次都问（K11）。
    if (entry !== null && !alwaysAsks(entry) && this.hasFullConsent(sessionId)) {
      this.admit(sessionId, entry.tool, "full-consent");
      return { verdict: "allow", reason: "full-consent", entry };
    }
    return { verdict: "ask", entry };
  }

  async describeAsync(sessionId: string, mcpName: string): Promise<ToolGateEntry | null> {
    const known = this.describe(sessionId, mcpName);
    if (known !== null) return known;
    const grant = this.options.grantFor(sessionId);
    if (grant === null || (grant.capabilityIds ?? []).length === 0 || this.options.resolveCapabilityTool === undefined) return null;
    await this.options.resolveCapabilityTool(grant.capabilityIds ?? [], mcpName).catch(() => null);
    return this.describe(sessionId, mcpName);
  }

  /** 本会话已「完全同意」（含本机服务重启前点的：从审批表里认回来）。 */
  hasFullConsent(sessionId: string): boolean {
    const known = this.fullConsent.get(sessionId);
    if (known !== undefined) return known;
    const granted = this.options.approvals
      .listBySession(sessionId)
      .some((approval) => approval.status === "resolved" && approval.decision === "acceptForSession" && toolCallConfirmationOf(approval.requestPayload) !== null);
    this.fullConsent.set(sessionId, granted);
    return granted;
  }

  /** 用户在确认卡上点了「完全同意」。 */
  grantFullConsent(sessionId: string): void {
    this.fullConsent.set(sessionId, true);
  }

  /**
   * Agent 调用前已经问过这次写调用：记一张通行票（工具服务收到调用时直接执行）。按完全同意放行的另记一条标注。
   * 工具名认不出（空串）时不记：那次调用到工具服务时没有票，兜底再问一次（多问一次，不会少问）。
   * 每次都要问的工具（删除 Lark 的行，K11）的票绑定到这次调用的参数（X4 复核）：问过的是删 A，就不能拿去删 B。
   */
  admit(sessionId: string, mcpName: string, how: "user" | "full-consent", args?: unknown): void {
    if (mcpName === "") return;
    this.push(this.tickets, sessionId, ticketTool(mcpName, args));
    if (how === "full-consent") this.push(this.marks, sessionId, mcpName);
  }

  /** 交给 Agent 失败（Agent 已撤回、连接断了）：撤回刚记的票。 */
  revoke(sessionId: string, mcpName: string, args?: unknown): void {
    this.take(this.tickets, sessionId, ticketTool(mcpName, args));
  }

  /** 工具服务收到写调用：有通行票就用掉一张（每次都要问的工具按参数对上那一张）。 */
  takeTicket(sessionId: string, mcpName: string, args?: unknown): boolean {
    return this.take(this.tickets, sessionId, ticketTool(mcpName, args));
  }

  /** 手上还有通行票的会话（运行时整条连接断开时据此清票）。 */
  sessionsWithTickets(): string[] {
    return [...new Set([...this.tickets.keys()].map((key) => key.slice(0, key.indexOf("\u0000"))))];
  }

  /** 回合开始 / 结束、连接断开：这个会话剩下的通行票与标注都不再算数（问过却没调用的不能留给之后的调用）。 */
  forgetTurn(sessionId: string): void {
    const prefix = sessionId + "\u0000";
    for (const store of [this.tickets, this.marks]) {
      for (const key of [...store.keys()]) if (key.startsWith(prefix)) store.delete(key);
    }
  }

  /** 工具服务兜底时按完全同意直接放行：记一条标注。 */
  markFullConsent(sessionId: string, mcpName: string): void {
    this.push(this.marks, sessionId, mcpName);
  }

  /** 入账时取标注：这次调用是按完全同意放行的吗。 */
  takeConsentMark(sessionId: string, mcpName: string): boolean {
    return this.take(this.marks, sessionId, mcpName);
  }

  private push(store: Map<string, number[]>, sessionId: string, tool: string): void {
    const key = keyOf(sessionId, tool);
    const now = this.now();
    const live = (store.get(key) ?? []).filter((expiresAt) => expiresAt > now);
    live.push(now + (this.options.ticketTtlMs ?? TICKET_TTL_MS));
    store.set(key, live);
    if (store.size > 2_000) this.prune(store, now);
  }

  private take(store: Map<string, number[]>, sessionId: string, tool: string): boolean {
    const key = keyOf(sessionId, tool);
    const now = this.now();
    const live = (store.get(key) ?? []).filter((expiresAt) => expiresAt > now);
    const taken = live.shift() !== undefined;
    if (live.length === 0) store.delete(key);
    else store.set(key, live);
    return taken;
  }

  private prune(store: Map<string, number[]>, now: number): void {
    for (const [key, list] of store) {
      const live = list.filter((expiresAt) => expiresAt > now);
      if (live.length === 0) store.delete(key);
      else store.set(key, live);
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

/**
 * 通行票按什么记：一般按工具名；每次都要问的工具与运维工具（账号与语句就是要确认的内容，团队运维账号 K17「生产写的通行票绑定参数」）
 * 另带参数（键排好序的 JSON），只放行问过的那一次调用。
 */
function ticketTool(mcpName: string, args: unknown): string {
  const internal = internalToolName(mcpName);
  if (!isAlwaysAskToolName(internal) && !isSuDuoOpsExecToolName(internal)) return mcpName;
  return mcpName + "\u0001" + canonicalJson(args ?? null);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined);
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/** SuDuo 自带工具里每次都要问的（删除 Lark 的行，K11）；「我的 MCP」不在此列。 */
function alwaysAsks(entry: ToolGateEntry): boolean {
  return entry.source.kind === "suduo" && isAlwaysAskToolName(internalToolName(entry.tool));
}

function keyOf(sessionId: string, tool: string): string {
  return sessionId + "\u0000" + tool;
}

function schemaDeclaresProperty(schema: unknown, prop: string): boolean {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return false;
  const props = (schema as Record<string, unknown>)["properties"];
  return props !== null && typeof props === "object" && !Array.isArray(props) && prop in (props as Record<string, unknown>);
}

/**
 * 交给三家运行时的闸门（本机服务组装时用）：会话状态与出卡前的补充在后面才建好，这里按需取。
 * preCall 把「这一回合是只读档」原样交下去（X4 复核：之前的包装丢了这个参数，只读档里的写会先弹卡、再被工具服务拒掉）。
 */
export function suDuoToolGateOf(consent: () => ToolConsentService, cardExtras: (sessionId: string, mcpName: string, args: unknown) => Promise<ToolCardExtras>): SuDuoToolGate {
  return {
    describe: (sessionId, mcpName) => consent().describe(sessionId, mcpName),
    preCall: (sessionId, mcpName, options) => consent().preCall(sessionId, mcpName, options),
    cardExtras,
  };
}
