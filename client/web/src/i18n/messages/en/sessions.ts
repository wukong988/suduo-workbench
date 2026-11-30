import type { Messages } from "../zh-CN/index.js";

export const sessions = {
  effort: {
    off: "No reasoning",
    none: "No reasoning",
    minimal: "Fastest",
    low: "Fast",
    medium: "Balanced",
    high: "Deep",
    xhigh: "Deepest",
    max: "Max",
    ultra: "Max+",
  },
  checkpoints: {
    turnStart: "Auto-saved before turn",
    manual: (note: string) => `Checkpoint: ${note}`,
  },
  delegation: {
    running: (count: number) => `${String(count)} running`,
    awaiting: (count: number) => `${String(count)} to review`,
    separator: " · ",
    searchHit: (agent: string, title: string) => (agent === "" ? `Matched member task: ${title}` : `Matched member task: ${title} · ${agent}`),
    moreAgents: (count: number) => `+${String(count)}`,
    membersTitle: (names: string) => `Members: ${names}`,
  },
} satisfies Messages["sessions"];
