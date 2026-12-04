import type { ServerMessages } from "../zh-CN/index.js";

export const attention = {
  approvalCommandTitle: (agent: string) => `${agent} wants to run a command`,
  approvalFileTitle: (agent: string) => `${agent} wants to edit files`,
  approvalPermissionTitle: (agent: string) => `${agent} requests permission`,
  approvalToolTitle: (agent: string) => `${agent} wants to call a tool`,
  approvalGenericTitle: (agent: string) => `${agent} is waiting for approval`,
  failedTurnTitle: "Session hit an error",
  delegationVerdictTitle: (agent: string) => `${agent} finished and awaits your verdict`,
  reviewTitle: (count: number) => `Review has ${String(count)} ${count === 1 ? "finding" : "findings"}`,
  roomMentionTitle: (author: string, room: string) => `${author} mentioned you in "${room}"`,
  roomMentionNoRoomTitle: (author: string) => `${author} mentioned you in a room`,
  changeProposalTitle: "A change proposal awaits confirmation",
  sessionCompletedTitle: "Session completed",
  mergedApprovalsTitle: (count: number) => `${String(count)} approvals waiting`,
  hiddenTitle: "SuDuo",
  hiddenBody: "1 item needs your attention",
  testPushTitle: "SuDuo test notification",
  testPushBody: "Push notifications are connected for this device",
  unnamedSession: "Untitled session",
  unnamedRoom: "Room",
  someone: "Someone",
} satisfies ServerMessages["attention"];
