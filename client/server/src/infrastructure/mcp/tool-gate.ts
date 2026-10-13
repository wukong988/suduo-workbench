import { SUDUO_WRITE_TOOL_NAMES, type RuntimeToolServer, type ToolCallSourceDto } from "@suduo/client-contracts";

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
}

export type ToolGateVerdict =
  /** read = 只读直接放行；full-consent = 本会话已完全同意，写也直接放行（闸门已记下通行与时间线标注）。 */
  | { verdict: "allow"; reason: "read" | "full-consent"; entry: ToolGateEntry }
  /** 要弹确认卡；entry 为 null = 认不出这个工具（按写处理）。 */
  | { verdict: "ask"; entry: ToolGateEntry | null };

export interface SuDuoToolGate {
  /** 这个会话被授予的工具（MCP 名）；不在授予清单里、或认不出为 null。 */
  describe(sessionId: string, mcpName: string): ToolGateEntry | null;
  /** 调用前：只读放行；本会话已「完全同意」的写放行；其余要问。 */
  preCall(sessionId: string, mcpName: string): ToolGateVerdict;
}

/**
 * 没接闸门时（测试与老调用方）的判定：只认令牌授予的 SuDuo 自带工具，按固定清单分只读 / 写（只读放行、写要问）；
 * 其余认不出（要问）。没有完全同意。
 */
export function staticToolVerdict(server: RuntimeToolServer | null, mcpName: string): ToolGateVerdict {
  if (server?.tools?.includes(mcpName) !== true) return { verdict: "ask", entry: null };
  const risk = (SUDUO_WRITE_TOOL_NAMES as readonly string[]).includes("suduo_" + mcpName) ? "write" : "read";
  const entry: ToolGateEntry = { tool: mcpName, risk, source: { kind: "suduo" }, upstreamTool: null };
  return risk === "read" ? { verdict: "allow", reason: "read", entry } : { verdict: "ask", entry };
}

/** 没接闸门时的描述（Claude 钩子用）：同 staticToolVerdict 的判定。 */
export function staticToolEntry(server: RuntimeToolServer | null, mcpName: string): ToolGateEntry | null {
  return staticToolVerdict(server, mcpName).entry;
}

/** 运行时用：有闸门问闸门，没有用静态判定。 */
export function toolVerdict(gate: SuDuoToolGate | undefined, sessionId: string, server: RuntimeToolServer | null, mcpName: string): ToolGateVerdict {
  return gate === undefined ? staticToolVerdict(server, mcpName) : gate.preCall(sessionId, mcpName);
}

/** 确认卡标题里的工具说法：「jira · create_issue」（我的 MCP）或「comment_submit」（SuDuo 自带）。 */
export function toolGateLabel(entry: ToolGateEntry | null, fallback: string): string {
  if (entry === null) return fallback;
  return entry.source.kind === "capability" ? `${entry.source.name} · ${entry.upstreamTool ?? entry.tool}` : entry.tool;
}
