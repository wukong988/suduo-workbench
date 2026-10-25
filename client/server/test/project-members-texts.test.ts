import { describe, expect, it, vi } from "vitest";
import type { RoomMessageDto } from "@suduo/cloud-contracts";
import { ApiError } from "../src/application/api-error.js";
import { formatMessageLine } from "../src/application/room-agent/message-format.js";
import { createMembershipProbe } from "../src/application/session-tools/membership-probe.js";
import { REMOTE_ROUTE_MISSING } from "../src/infrastructure/requirements-v2/remote-client.js";

/** 项目成员与角色（M2）：讨论里「Agent 已停止共享」给模型看的写法；会话工具的成员确认。 */

describe("讨论里的「Agent 已停止共享」系统消息（4.6）", () => {
  const message = {
    seq: 7,
    authorKind: "system",
    author: null,
    agent: null,
    body: "Alice's Claude Code · Mac is no longer shared here: Alice is no longer a member of this project",
    files: [],
    system: { kind: "agent_share_closed", params: { agentId: "a1", ownerName: "老周", deviceName: "MacBook", agentKind: "claude-code", reason: "owner_left_project" } },
  } as unknown as RoomMessageDto;

  it("按任务会话的语言写；不认识的 reason 用正文兜底", () => {
    expect(formatMessageLine(message, { bodyLimit: 500, time: "10:02", withTool: false, locale: "zh-CN" })).toContain(
      "老周 的 Claude Code · MacBook 已停止在这里共享：老周 已不在这个项目里",
    );
    expect(formatMessageLine(message, { bodyLimit: 500, time: "10:02", withTool: false, locale: "en" })).toContain(
      "老周's Claude Code · MacBook is no longer shared here: 老周 is no longer a member of this project",
    );
    const unknown = { ...message, system: { kind: "agent_share_closed", params: { ...(message.system as { params: object }).params, reason: "later" } } } as unknown as RoomMessageDto;
    expect(formatMessageLine(unknown, { bodyLimit: 500, time: "10:02", withTool: false, locale: "zh-CN" })).toContain("Alice's Claude Code");
  });
});

describe("会话工具的成员确认（membership-probe）", () => {
  it("云端说项目不存在 = 已不在项目里；取得到、没有这个接口、连不上、超时都算不确定；当前服务器没关联这个项目时不问", async () => {
    const getProject = vi.fn();
    const mapped = new Set(["p1"]);
    const probe = createMembershipProbe({ getProject }, { mappedOnCurrentServer: (id) => mapped.has(id) }, 50);
    getProject.mockRejectedValueOnce(new ApiError(404, "NOT_FOUND", "找不到"));
    expect(await probe.hasLeft("p1")).toBe(true);
    getProject.mockResolvedValueOnce({ id: "p1" });
    expect(await probe.hasLeft("p1")).toBe(false);
    getProject.mockRejectedValueOnce(new ApiError(404, "NOT_FOUND", "找不到", REMOTE_ROUTE_MISSING));
    expect(await probe.hasLeft("p1")).toBe(false);
    getProject.mockRejectedValueOnce(new ApiError(503, "DEPENDENCY_UNAVAILABLE", "连不上"));
    expect(await probe.hasLeft("p1")).toBe(false);
    getProject.mockReturnValueOnce(new Promise(() => undefined));
    expect(await probe.hasLeft("p1")).toBe(false);
    // 换过服务器（别的服务器上的项目）：不问、不改写。
    getProject.mockClear();
    getProject.mockRejectedValue(new ApiError(404, "NOT_FOUND", "找不到"));
    expect(await probe.hasLeft("p-other-server")).toBe(false);
    expect(getProject).not.toHaveBeenCalled();
  });
});
