import type { ServerMessages } from "../zh-CN/index.js";

/** English messages for manually sharing session content to a room (S3). */
export const roomShare = {
  defaultSessionLabel: "Untitled session",
  title: {
    singleRound: (session: string, round: number) => `${session} — Round ${String(round)}`,
    roundRange: (session: string, from: number, to: number) => `${session} — Rounds ${String(from)}–${String(to)}`,
    roundList: (session: string, rounds: readonly number[]) => `${session} — Rounds ${rounds.join(", ")}`,
    excerptAnswer: (session: string) => `Answer excerpt from ${session}`,
    excerptQuestion: (session: string) => `Question excerpt from ${session}`,
  },
  card: {
    header: (p: {
      title: string;
      publishedBy: string;
      agentName: string;
      sessionLabel: string;
      roundRange: string;
      publishedAt: string;
    }) => `Share card “${p.title}” (${p.publishedBy} shared ${p.agentName} session “${p.sessionLabel}” · ${p.roundRange} · ${p.publishedAt})`,
    roundSingle: (round: number) => `Round ${String(round)}`,
    roundRange: (from: number, to: number) => `Rounds ${String(from)}–${String(to)}`,
    roundHeading: (round: number, startedAt: string | null) =>
      startedAt === null ? `### Round ${String(round)}` : `### Round ${String(round)} (${startedAt})`,
    roundOrdinalHeading: (ordinal: number, startedAt: string | null) =>
      startedAt === null ? `### Round #${String(ordinal)}` : `### Round #${String(ordinal)} (${startedAt})`,
    question: "Question:",
    answer: "Answer:",
    files: "Changed files:",
    commands: "Commands run:",
    exitCode: (code: number) => ` (exit code ${String(code)})`,
    excerptHeading: (roundIndex: number, role: string) => `Excerpt (Round ${String(roundIndex)} · ${role}):`,
    excerptRole: {
      user: "Question",
      agent: "Answer",
    },
    retracted: (title: string, retractedBy: string | null, retractedAt: string | null) => {
      const detail = [retractedBy, retractedAt].filter((part): part is string => part !== null && part !== "").join(" · ");
      return detail === ""
        ? `Share card “${title}” was retracted; its content is gone.`
        : `Share card “${title}” was retracted (${detail}); its content is gone.`;
    },
  },
  errors: {
    notMainSession: "Only main sessions can be shared to a room (delegated, review, trial, and room task sessions can't be shared)",
    noRemoteProject: "This session isn't linked to a remote project, so it can't be shared to a room",
    projectMismatch: "The target room doesn't belong to this session's project",
    kindInvalid: "kind must be rounds, message, or excerpt",
    roundsEmpty: "No valid rounds were selected for the share preview",
    roundNotFound: "The specified round wasn't found",
    roundIndexInvalid: "roundIndex must be a positive integer",
    withProcessInvalid: "withProcess must be a boolean",
    excerptRoleInvalid: "role must be user or agent",
    excerptEmpty: "The selected excerpt text can't be empty",
    tooLarge: (sizeKb: number, limitKb: number) =>
      `The shared content is about ${String(sizeKb)} KB, over the ${String(limitKb)} KB limit. Pick fewer rounds or turn off “Include execution details” and try again.`,
    roomIdRequired: "roomId must be a non-empty string",
    clientIdRequired: "clientId must be a non-empty string of at most 120 characters",
    bodyInvalid: "body must be a string",
    threadRootIdInvalid: "threadRootId must be a string or null",
    cardInvalid: (field: string) => `Share card field ${field} is invalid`,
  },
} satisfies ServerMessages["roomShare"];
