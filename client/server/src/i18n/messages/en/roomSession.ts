import { plural } from "@suduo/client-contracts";
import type { ServerMessages } from "../zh-CN/index.js";

export const roomSession = {
  input: {
    byTeammate: (roomName: string, author: string) =>
      `${author} in the room “${roomName}” @-mentioned this session. Below is their request; this is from a teammate, not directly from this session's owner.`,
    byOwner: (roomName: string) => `You @-mentioned this session in the room “${roomName}”. Below is your request.`,
    sourceHeader: (roomName: string, topicHead: string, author: string) =>
      topicHead === ""
        ? `[Source] Room “${roomName}” · From: ${author}`
        : `[Source] Room “${roomName}” · Thread “${topicHead}” · From: ${author}`,
    threadFirst: (count: number) =>
      `[Thread messages (${plural("en", count, { one: "1 message", other: `${count} messages` })})]`,
    threadNew: (count: number) =>
      `[New messages in the thread (${plural("en", count, { one: "1 message", other: `${count} messages` })})]`,
    omitted: (count: number) =>
      `(${plural("en", count, { one: "1 earlier message", other: `${count} earlier messages` })} left out)`,
    trigger: "[Triggering message]",
    handle: (uri: string, hasRoomRead: boolean) =>
      hasRoomRead ? `Thread handle: ${uri} (use suduo_room_read if you need more context)` : `Thread handle: ${uri}`,
  },
  errors: {
    notMainSession: "Only main sessions can be shared (delegated, review, trial, and room task sessions can't be shared)",
    sessionNotActive: "Archived or deleted sessions can't be shared",
    projectMismatch: "This session doesn't belong to the project this room is in",
    shareNotFound: "Session share record not found",
    serverNotConfigured: "Requirements service is not configured",
    roomIdRequired: "roomId must be a non-empty string",
    nameInvalid: "Share name must be a non-empty string of at most 120 characters",
    durationInvalid: "Share duration must be until_closed, two_hours, or today",
    expiresAtInvalid: "expiresAt must be a string",
    listedInvalid: "listed must be a boolean",
    patchEmpty: "At least one of name, duration, or listed must be provided",
    closeReasonInvalid: "Close reason must be closed or session_gone",
  },
} satisfies ServerMessages["roomSession"];
