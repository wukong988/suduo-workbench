import type { Messages } from "../zh-CN/index.js";

/** In-progress desk, unread sessions and finish alerts. */
export const desk = {
  page: {
    title: "In progress",
    description: "Sessions across all projects: what needs you, what is running, and what finished but you haven't looked at yet.",
    summary: (running: number, needs: number, unread: number) =>
      `${String(running)} running · ${String(needs)} need you · ${String(unread)} unread`,
    scopeLabel: "Scope",
    scopeAll: "All projects",
    markAllRead: "Mark all as read",
    markAllReadDone: (count: number) =>
      count === 0 ? "No unread sessions" : `Marked ${String(count)} session${count === 1 ? "" : "s"} as read`,
    markAllReadFailed: "Couldn't mark everything as read",
    loadFailed: "Couldn't load the desk",
    retry: "Retry",
    offline: "Live updates are disconnected and reconnecting; refreshing every 30 seconds meanwhile.",
    notifyHint: {
      text: "Want to know when a session finishes while SuDuo is in the background?",
      enable: "Turn on system notifications",
      dismiss: "Don't show again",
    },
    empty: {
      title: "Nothing in progress",
      body: "Start a session; it shows up here while it runs, when it finishes, and when it needs your approval.",
      action: "Go to sessions",
    },
  },
  columns: {
    needs_me: "Needs you",
    running: "Running",
    unread: "Finished, unread",
    seen_today: "Seen today",
  },
  column: {
    empty: "None",
    more: (count: number) => `${String(count)} more`,
    less: "Show less",
    countLabel: (label: string, count: number) => `${label}, ${String(count)}`,
  },
  card: {
    notePlaceholder: "Add a line: what this session is for / what's next",
    untitled: "Untitled session",
    unread: "Unread",
    running: (step: string | null, elapsed: string) => (step === null ? `Running · ${elapsed}` : `${step} · ${elapsed}`),
    backgroundOnly: (elapsed: string) => `Background tasks running · ${elapsed}`,
    finished: (time: string) => `Finished · ${time}`,
    failed: (time: string) => `Failed · ${time}`,
    activity: (time: string) => `Active ${time}`,
    needs: {
      approval: "Needs approval",
      failed_turn: "Failed",
      delegation_verdict: "Awaiting review",
      review: "Review comments",
      room_mention: "Mentioned in a discussion",
      change_proposal: "Change proposal",
    },
    moreNeeds: (count: number) => `${String(count)} more`,
    children: (running: number, awaiting: number) =>
      [running > 0 ? `${String(running)} working` : null, awaiting > 0 ? `${String(awaiting)} awaiting review` : null]
        .filter(Boolean)
        .join(" · "),
    actions: "More actions",
    open: "Open",
    stop: "Stop",
    stopFailed: "Couldn't stop",
    markRead: "Mark as read",
    markUnread: "Mark as unread",
    unreadFailed: "Couldn't change read state",
    noteAndMark: "Note and mark…",
  },
  alert: {
    label: {
      completed: "Finished",
      failed: "Failed",
      approval: "Needs approval",
    },
    open: "Open",
    fallbackSession: "Session",
    more: (count: number) => `${String(count)} more sessions have new results`,
    viewDesk: "View desk",
    systemSummary: (count: number) => `${String(count)} sessions have new results`,
    systemSummaryBody: "Open In progress to see them.",
  },
  list: {
    unread: "Unread",
    markRead: "Mark as read",
    markUnread: "Mark as unread",
  },
  settings: {
    inApp: {
      title: "In-app alerts",
      description: "While you're in another session or page, show a toast when a session finishes, fails or needs approval; click it to go there.",
    },
    badge: {
      title: "Number on the app icon",
      description: "Show \"needs you\" plus \"finished, unread\" on the SuDuo icon in the Dock (taskbar on Windows).",
    },
  },
} satisfies Messages["desk"];
