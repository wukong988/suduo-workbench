import { plural } from "@suduo/client-contracts";
import type { ServerMessages } from "../zh-CN/index.js";

export const room = {
  codexNotRemovable: "Codex is registered on this computer by default and can't be removed",
  kindUsedBySessionShare: "A session using this agent is still shared in a room; close that share first",
  agentNotReadOnly: (name: string) =>
    `${name} can't run read-only (it may write files without asking), so it can't be shared in rooms or run room tasks`,
  agentDisabled: (name: string) => `${name} is turned off in this computer's AI agent settings, so it doesn't run room tasks`,
  agentCannotHideData: (name: string) =>
    name === "OpenCode"
      ? `${name} can't keep room tasks out of the SuDuo data folder and agent sign-in files (a symlink in the project or the project's Git repository can get around it), so it can't be shared in rooms or run room tasks. Use Codex or Claude Code instead`
      : `${name} can't yet guarantee that room tasks stay out of the SuDuo data folder and agent sign-in files, so it can't be shared in rooms or run room tasks. Use Codex or Claude Code instead`,
  agentUnsupported: (agentId: string) => `This version of SuDuo can't use ${agentId} in rooms`,
  clipped: (total: number) =>
    `… (cut off here; ${plural("en", total, { one: "1 character", other: `${String(total)} characters` })} in total)`,
  noTextReply: "(No text answer this time. See the run details.)",
  replyClipped:
    "\n\n… (The answer was too long, so the rest was cut off. The full answer is in the room task session on the owner's computer.)",
} satisfies ServerMessages["room"];
