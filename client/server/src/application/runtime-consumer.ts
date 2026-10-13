import { setTimeout as delay } from "node:timers/promises";
import type { AgentRuntime, RuntimeEventDraft } from "@suduo/client-contracts";
import type { ApprovalService } from "./approval-service.js";
import type { RuntimeEventIngestor } from "./runtime-event-ingestor.js";
import type { RuntimeSupervisor } from "./runtime-supervisor.js";

export async function consumeRuntimeUntilAborted(input: {
  runtime: AgentRuntime;
  ingestor: RuntimeEventIngestor;
  approvals: ApprovalService;
  supervisor: RuntimeSupervisor;
  /**
   * 客户端自定义工具调用（ADR-0008）：`tool.call-*` 事件不进账本（Codex 自己的
   * dynamicToolCall item 已经在账本里），交给工具服务异步执行。
   */
  toolCalls?: {
    handle(event: RuntimeEventDraft): void;
    /** 入账前给 SuDuo 工具调用补来源与「已按完全同意放行」（能力层一期 C1-2）。 */
    decorate?(event: RuntimeEventDraft): RuntimeEventDraft;
    /** 回合开始 / 结束、连接断开：清掉本会话剩下的通行票，还挂着的兜底确认按未同意返回（C1-2）。 */
    sessionLifecycle?(event: RuntimeEventDraft): void;
    /** 整个运行时的连接断了：这个运行时上的会话的通行票都作废（C1-2）。 */
    runtimeClosed?(runtimeId: string): void;
  };
  signal: AbortSignal;
  onError?(error: unknown): void;
  onActivity?(): void;
  /** 连接断开后恢复：只恢复这个运行时的线程（参数是运行时 id）。 */
  recover?(runtimeId: string): Promise<void>;
  restartMaxMs?: number;
}): Promise<void> {
  let restartDelayMs = 250;
  while (!input.signal.aborted) {
    let receivedEvent = false;
    try {
      for await (const event of input.runtime.subscribe({
        signal: input.signal,
      })) {
        receivedEvent = true;
        input.onActivity?.();
        if (event.type === "tool.call-requested" || event.type === "tool.call-cancelled") {
          try {
            if (input.toolCalls) {
              input.toolCalls.handle(event);
            } else if (event.type === "tool.call-requested") {
              // 没有工具服务时也必须回包，否则 Codex 的回合会一直等。
              void declineToolCall(input.runtime, event);
            }
          } catch (error) {
            input.onError?.(error);
          }
          continue;
        }
        if (event.type === "runtime.connection-closed" || event.type === "approval.withdrawn") {
          // 一个会话的 Agent 连接关了 / Agent 撤回了审批请求：只作废相应的卡（ADR-0017 故障隔离），不进账本。
          try {
            routeApprovalLifecycle(input.approvals, event);
            if (event.type === "runtime.connection-closed") input.toolCalls?.sessionLifecycle?.(event);
          } catch (error) {
            input.onError?.(error);
          }
          continue;
        }
        let ingestable = event;
        try {
          ingestable = input.toolCalls?.decorate?.(event) ?? event;
          input.toolCalls?.sessionLifecycle?.(event);
        } catch (error) {
          input.onError?.(error);
        }
        try {
          input.ingestor.ingest(ingestable);
        } catch (error) {
          input.onError?.(error);
        }
      }
    } catch (error) {
      if (!input.signal.aborted) {
        input.onError?.(error);
      }
    }
    if (input.signal.aborted) {
      return;
    }
    try {
      input.toolCalls?.runtimeClosed?.(input.runtime.runtimeId);
    } catch (error) {
      input.onError?.(error);
    }
    try {
      // 只作废这个运行时的确认卡：多 Agent 时别家 Agent 的会话不受影响（ADR-0017 故障隔离）。
      input.approvals.orphanPersistedPending("runtime connection closed", {
        inProcess: true,
        runtimeId: input.runtime.runtimeId,
      });
    } catch (error) {
      input.onError?.(error);
    }
    input.supervisor.markUnavailable(input.runtime.runtimeId);
    await delay(restartDelayMs, undefined, { signal: input.signal }).catch(
      () => undefined,
    );
    if (input.signal.aborted) {
      return;
    }
    try {
      await input.recover?.(input.runtime.runtimeId);
      restartDelayMs = 250;
    } catch (error) {
      input.onError?.(error);
      restartDelayMs = Math.min(
        restartDelayMs * 2,
        input.restartMaxMs ?? 30_000,
      );
    }
    if (receivedEvent) {
      restartDelayMs = 250;
    }
  }
}

async function declineToolCall(runtime: AgentRuntime, event: RuntimeEventDraft): Promise<void> {
  const payload = event.payload;
  const callRef =
    payload !== null && typeof payload === "object" && !Array.isArray(payload)
      ? payload["callRef"]
      : undefined;
  if (typeof callRef !== "string") {
    return;
  }
  // 这里没有会话记录可查（没挂工具服务时才会走到，正式运行总会挂上），拿不到会话语言，固定写英文。
  await runtime
    .respondToolCall?.({
      callRef,
      success: false,
      contentItems: [{ type: "inputText", text: "The SuDuo tool service is unavailable, so this call wasn't run." }],
    })
    .catch(() => undefined);
}

function routeApprovalLifecycle(approvals: ApprovalService, event: RuntimeEventDraft): void {
  const payload = event.payload !== null && typeof event.payload === "object" && !Array.isArray(event.payload) ? event.payload : {};
  if (event.type === "runtime.connection-closed" && typeof payload["connectionId"] === "string") {
    approvals.orphanConnection(payload["connectionId"]);
  }
  if (event.type === "approval.withdrawn" && typeof payload["approvalRef"] === "string") {
    approvals.orphanWithdrawn(payload["approvalRef"], typeof payload["reason"] === "string" ? payload["reason"] : "withdrawn by the agent");
  }
}
