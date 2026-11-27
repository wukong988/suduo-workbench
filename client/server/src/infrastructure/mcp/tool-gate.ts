import {
  SUDUO_OPS_EXEC_TOOL_NAMES,
  SUDUO_OPS_WRITE_TOOL_NAMES,
  SUDUO_WRITE_TOOL_NAMES,
  toolCallConfirmOptions,
  type JsonValue,
  type LarkChangePreviewDto,
  type LarkCommentPreviewDto,
  type OpsToolCallPreviewDto,
  type RequirementCreatePreviewDto,
  type RuntimeToolServer,
  type ToolCallSourceDto,
} from "@suduo/client-contracts";

/**
 * 工具调用前确认的闸门（能力层一期 C1-2，ADR-0020）：三家运行时在 Agent 来问（Codex 征求同意、Claude 权限回调、
 * ACP 权限请求）时问它「这个 SuDuo 工具是只读还是写、来自哪里、本会话是否已完全同意」。实现在
 * `application/session-tools/tool-consent.ts`（按令牌授予的工具清单、能力库的工具表、本会话的完全同意）。
 */

export type ToolGateRisk = "read" | "write";

export interface ToolGateEntry {
  /** 交给 Agent 的工具名（SuDuo 工具服务里的名字，不带 suduo 前缀）。 */
  tool: string;
  risk: ToolGateRisk;
  source: ToolCallSourceDto;
  /** 我的 MCP：上游服务里的原名；SuDuo 自带为 null。 */
  upstreamTool: string | null;
  /**
   * 标为写、但只读档里也能调用（MySQL 查询：评审会话可以查库，团队运维账号 K17）：只读档不据此拒绝，由 SuDuo 在工具服务里
   * 按参数决定（生产账号首次使用仍会出卡）。
   */
  readonlyAllowed?: boolean;
  /** 我的 MCP 上游工具自身的 inputSchema.properties 声明了 `toolSummary` 字段（此时不按 agy 内部展示字段剥离）。 */
  declaresToolSummary?: boolean;
}

export type ToolGateVerdict =
  /** read = 只读直接放行；full-consent = 本会话已完全同意，写也直接放行（闸门已记下通行与时间线标注）。 */
  | { verdict: "allow"; reason: "read" | "full-consent"; entry: ToolGateEntry }
  /** 要弹确认卡；entry 为 null = 认不出这个工具（按写处理）。 */
  | { verdict: "ask"; entry: ToolGateEntry | null }
  /** 只读档里的写（或认不出的）调用：直接拒（用户选了只读），不问、不按完全同意放行（C1-2 复核中 1）。 */
  | { verdict: "deny"; reason: "readonly"; entry: ToolGateEntry | null };

/**
 * 确认卡的补充（需求看板接入 Lark X4，技术设计 K10、K11、K22）：卡上的选项（删除 Lark 的行没有「完全同意」）与
 * Lark 写工具的「字段 / 当前 / 写入后」预览。skip = 不出卡：Lark 不能用或输入不对，放行这一次调用（不发通行票），
 * 由工具调用本身回说明（工具服务那边没有通行票，万一情况变了照样兜底再问）。建需求的卡另带「要建的需求」预览
 * （「会话里查需求与建需求」4.3），参数不对时同样 skip。
 */
export type ToolCardExtras =
  | { skip: true }
  | {
      skip?: false;
      options: ReadonlyArray<{ id: string; decision: string }>;
      larkChange?: LarkChangePreviewDto;
      requirementCreate?: RequirementCreatePreviewDto;
      /** Lark 发评论的卡（Lark 行评论需求 4.2）。 */
      larkComment?: LarkCommentPreviewDto;
      /** 运维工具的卡（团队运维账号 4.4）：账号、环境、语句或命令、卡片种类。 */
      ops?: OpsToolCallPreviewDto;
    };

/** 补充里要放进确认卡（`toolCall`）的预览：Lark 改动、要建的需求。三家运行时出卡时展开进卡里。 */
export function toolCardPreviews(extras: ToolCardExtras): Record<string, JsonValue> {
  if (extras.skip === true) return {};
  return {
    ...(extras.larkChange === undefined ? {} : { larkChange: extras.larkChange as unknown as JsonValue }),
    ...(extras.requirementCreate === undefined ? {} : { requirementCreate: extras.requirementCreate as unknown as JsonValue }),
    ...(extras.larkComment === undefined ? {} : { larkComment: extras.larkComment as unknown as JsonValue }),
    ...(extras.ops === undefined ? {} : { ops: extras.ops as unknown as JsonValue }),
  };
}

export interface SuDuoToolGate {
  /** 出卡前取补充（异步：Lark 写工具要读当前值，5 秒为限）；不接时按工具名给选项。 */
  cardExtras?(sessionId: string, mcpName: string, args: unknown): Promise<ToolCardExtras>;
  /** 这个会话被授予的工具（MCP 名）；不在授予清单里、或认不出为 null。 */
  describe(sessionId: string, mcpName: string): ToolGateEntry | null;
  /** 调用前：只读放行；只读档里的写拒绝；本会话已「完全同意」的写放行；其余要问。 */
  preCall(sessionId: string, mcpName: string, options?: { readonly?: boolean }): ToolGateVerdict;
  /**
   * 同步查不到时（「我的 MCP」的工具表还没列出来）去上游列一遍再查（最多等一会儿）；仍不知道为 null（按写处理）。
   * 运行时在本来就是异步的回调里用（Claude 的钩子与权限回调、ACP 的权限请求）。
   */
  describeAsync?(sessionId: string, mcpName: string): Promise<ToolGateEntry | null>;
}

/**
 * 没接闸门时（测试与老调用方）的判定：只认令牌授予的 SuDuo 自带工具，按固定清单分只读 / 写（只读放行、写要问）；
 * 其余认不出（要问）。没有完全同意。
 */
export function staticToolVerdict(server: RuntimeToolServer | null, mcpName: string, readonly = false): ToolGateVerdict {
  if (server?.tools?.includes(mcpName) !== true) return readonly ? { verdict: "deny", reason: "readonly", entry: null } : { verdict: "ask", entry: null };
  const internal = "suduo_" + mcpName;
  const ops = (SUDUO_OPS_EXEC_TOOL_NAMES as readonly string[]).includes(internal);
  const risk = (SUDUO_WRITE_TOOL_NAMES as readonly string[]).includes(internal) || ops ? "write" : "read";
  const readonlyAllowed = ops && !(SUDUO_OPS_WRITE_TOOL_NAMES as readonly string[]).includes(internal);
  const entry: ToolGateEntry = { tool: mcpName, risk, source: { kind: "suduo" }, upstreamTool: null, ...(readonlyAllowed ? { readonlyAllowed } : {}) };
  if (risk === "read") return { verdict: "allow", reason: "read", entry };
  return readonly && !readonlyAllowed ? { verdict: "deny", reason: "readonly", entry } : { verdict: "ask", entry };
}

/** 没接闸门时的描述（Claude 钩子用）：同 staticToolVerdict 的判定。 */
export function staticToolEntry(server: RuntimeToolServer | null, mcpName: string): ToolGateEntry | null {
  return staticToolVerdict(server, mcpName).entry;
}

/** 运行时用：有闸门问闸门，没有用静态判定。readonly = 这一回合是只读档。 */
export function toolVerdict(gate: SuDuoToolGate | undefined, sessionId: string, server: RuntimeToolServer | null, mcpName: string, readonly = false): ToolGateVerdict {
  return gate === undefined ? staticToolVerdict(server, mcpName, readonly) : gate.preCall(sessionId, mcpName, { readonly });
}

/**
 * 异步回调里用：同步认不出时先让闸门去上游列一遍工具（「我的 MCP」的工具表可能还没列出来），再判定（C1-2 复核低 5b）。
 */
export async function toolVerdictAsync(gate: SuDuoToolGate | undefined, sessionId: string, server: RuntimeToolServer | null, mcpName: string, readonly = false): Promise<ToolGateVerdict> {
  if (gate?.describeAsync !== undefined && gate.describe(sessionId, mcpName) === null) await gate.describeAsync(sessionId, mcpName).catch(() => null);
  return toolVerdict(gate, sessionId, server, mcpName, readonly);
}

/** 确认卡标题里的工具说法：「jira · create_issue」（我的 MCP）或「comment_submit」（SuDuo 自带）。 */
export function toolGateLabel(entry: ToolGateEntry | null, fallback: string): string {
  if (entry === null) return fallback;
  return entry.source.kind === "capability" ? `${entry.source.name} · ${entry.upstreamTool ?? entry.tool}` : entry.tool;
}

/** 出卡前的补充最多等这么久（闸门自己 5 秒为限，这里再兜一层，免得卡住确认卡）。 */
export const TOOL_CARD_EXTRAS_TIMEOUT_MS = 6_000;

/** 运行时出卡前用：有闸门问闸门（出错或超时按工具名给选项、照样出卡），没有按工具名给选项。 */
export async function toolCardExtras(
  gate: SuDuoToolGate | undefined,
  sessionId: string | null,
  mcpName: string,
  args: unknown,
  timeoutMs = TOOL_CARD_EXTRAS_TIMEOUT_MS,
): Promise<ToolCardExtras> {
  const fallback: ToolCardExtras = { options: toolCallConfirmOptions(mcpName) };
  if (gate?.cardExtras === undefined || sessionId === null) return fallback;
  let timer: NodeJS.Timeout | null = null;
  try {
    const timeout = new Promise<ToolCardExtras>((resolve) => {
      timer = setTimeout(() => resolve(fallback), timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([gate.cardExtras(sessionId, mcpName, args), timeout]);
  } catch {
    return fallback;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
