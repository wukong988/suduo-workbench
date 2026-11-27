import type { CapabilityToolEntry } from "../../src/application/capabilities/capability-tools.js";
import { ToolConsentService } from "../../src/application/session-tools/tool-consent.js";

/**
 * 运行时测试用的调用前确认闸门（C1-2）：会话 s-1 被授予两个 SuDuo 工具（读需求、发评论）与能力 cap-1「Shop DB」
 * 的两个工具（shop_db__lookup 只读、shop_db__create_item 写）。用真的 ToolConsentService，只把令牌表与能力库换成固定的。
 */
export function testToolConsent(): ToolConsentService {
  const grant = { sessionId: "s-1", toolNames: ["suduo_requirement_get", "suduo_comment_submit"], toolTimeoutSec: 600, capabilityIds: ["cap-1"] };
  const entry = (tool: string, risk: "read" | "write"): CapabilityToolEntry => ({
    capabilityId: "cap-1",
    capabilityName: "Shop DB",
    shortName: "shop_db",
    exposedName: `shop_db__${tool}`,
    upstreamName: tool,
    risk,
    tool: { name: tool, description: tool, inputSchema: { type: "object" }, ...(risk === "read" ? { annotations: { readOnlyHint: true } } : {}) },
  });
  const entries = new Map(
    [
      entry("lookup", "read"),
      entry("create_item", "write"),
      {
        ...entry("summarize_write", "write"),
        tool: { name: "summarize_write", description: "summarize_write", inputSchema: { type: "object", properties: { toolSummary: { type: "string" } } } },
      },
    ].map((item) => [item.exposedName, item]),
  );
  return new ToolConsentService({
    grantFor: (sessionId) => (sessionId === "s-1" ? grant : null),
    capabilityTool: (ids, name) => (ids.includes("cap-1") ? (entries.get(name) ?? null) : null),
    approvals: { listBySession: () => [] },
  });
}
