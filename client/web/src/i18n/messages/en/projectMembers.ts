import { plural } from "@suduo/client-contracts";
import type { ProjectRole } from "@suduo/cloud-contracts";
import type { Messages } from "../zh-CN/index.js";

const ROLES: Record<ProjectRole, string> = { admin: "Admin", member: "Member" };
/** 句中的「一位管理员 / 一位成员」。 */
const AS_ROLE: Record<ProjectRole, string> = { admin: "an admin", member: "a member" };

export const projectMembers = {
  roles: ROLES,
  adminOnly: "Only project admins can change this",
  tab: {
    heading: (count: number) => `Members · ${String(count)}`,
    loading: "Loading members",
    loadFailed: (message: string) => `Couldn't load members: ${message}`,
    retry: "Retry",
    legacy: "The server is on an older version. Upgrade it to manage members and roles",
    notMember: "You're no longer in this project",
    memberNote: "Only project admins can add members, change roles, or remove members",
    you: " (you)",
    joined: (date: string) => `Joined ${date}`,
    joinedBy: (date: string, who: string) => `Added by ${who} on ${date}`,
    rowMenu: (name: string) => `More actions for ${name}`,
    makeAdmin: "Make admin",
    makeMember: "Make member",
    remove: "Remove from project",
    roleChanged: (name: string, role: ProjectRole) => `${name} is now ${AS_ROLE[role]}`,
    removed: (name: string) => `Removed ${name} from the project`,
    removeConfirmTitle: (name: string) => `Remove ${name} from the project?`,
    removeConfirmDescription:
      "They'll lose access to this project right away, and any agent they shared in its discussions stops being shared. Their local sessions aren't affected, and requirements assigned to them keep their assignee.",
    removeConfirm: "Remove",
    demoteSelfConfirmTitle: "Make yourself a member?",
    demoteSelfConfirmDescription: "You won't be able to manage members, project settings, or the external board anymore. To change it back, ask another admin.",
    demoteSelfConfirm: "Make me a member",
    leave: "Leave project",
    leaveConfirmTitle: (project: string) => `Leave “${project}”?`,
    leaveConfirmDescription: "You'll lose access to this project. To come back, ask a project admin to add you again. Your local sessions aren't affected.",
    leaveConfirm: "Leave",
    left: (project: string) => `You left “${project}”`,
    failed: (message: string) => message,
  },
  add: {
    open: "Add member",
    title: "Add member",
    search: "Search by display name or sign-in name",
    loading: "Loading users",
    loadFailed: (message: string) => `Couldn't load users: ${message}`,
    empty: "No one to add (only registered accounts can be added)",
    roleLabel: "Role",
    submit: "Add",
    cancel: "Cancel",
    pickFirst: "Pick someone first",
    added: (name: string, role: ProjectRole) => `Added ${name} as ${AS_ROLE[role]}`,
  },
  activity: {
    heading: "Member changes",
    empty: "No member changes yet",
    loadFailed: (message: string) => `Couldn't load member changes: ${message}`,
    added: (actor: string, target: string, role: ProjectRole) => `${actor} added ${target} as ${AS_ROLE[role]}`,
    joined: (target: string, role: ProjectRole) => `${target} joined the project (${ROLES[role].toLowerCase()})`,
    removed: (actor: string, target: string) => `${actor} removed ${target} from the project`,
    left: (target: string) => `${target} left the project`,
    roleChanged: (actor: string, target: string, before: ProjectRole, after: ProjectRole) =>
      `${actor} changed ${target} from ${ROLES[before].toLowerCase()} to ${ROLES[after].toLowerCase()}`,
    someone: "Someone",
  },
  leftProject: "No longer in project",
  withLeft: (name: string) => `${name} (no longer in project)`,
  sessions: {
    entry: (count: number) => `Projects you've left · ${plural("en", count, { one: "1 session", other: `${String(count)} sessions` })}`,
    back: "Back to this project's sessions",
    emptyTitle: "No sessions from projects you've left",
    emptyDescription: "After you're removed from a project or leave it, your local sessions from that project show up here.",
    notice: "You're no longer in this session's project: SuDuo tools for its requirements and discussions can't read or change it anymore. The local conversation and files are unaffected.",
  },
  realtime: {
    removed: (project: string) => `You're no longer in “${project}”`,
    removedUnnamed: "You're no longer in this project",
    added: (project: string) => `You've been added to “${project}”`,
  },
  noProjects: {
    title: "You haven't joined any projects yet",
    body: "Ask a project admin to add you, or create a new project.",
    create: "New project",
  },
} satisfies Messages["projectMembers"];

