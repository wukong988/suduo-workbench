import { plural } from "@suduo/client-contracts";
import type { Messages } from "../zh-CN/index.js";

export const projectKnowledge = {
  title: "Knowledge base",
  description:
    "The project's documents are its knowledge base. Overview, architecture, module specs, lessons and decisions are evergreen knowledge; requirements, technical designs and reports are process documents that belong to one requirement. SuDuo only reads them to take stock and never changes a file.",
  loading: "Taking stock of the knowledge base…",
  loadFailed: (reason: string) => `Couldn't read the knowledge base: ${reason}`,
  refresh: "Rescan",
  location: {
    label: "Knowledge base location",
    inRoot: (root: string) => `in ${root}`,
    change: "Change",
    placeholder: "A path relative to the project folder, such as docs",
    hint: "A path relative to the project's local folder; use . for the whole project folder. Stored on this computer only.",
    save: "Save",
    cancel: "Cancel",
    saved: (path: string) => `Knowledge base location changed to ${path}`,
    saveFailed: "Couldn't save the knowledge base location",
    unmapped: "This project isn't linked to a local folder yet. Pick the code folder under General first, then come back here.",
    missing: (path: string) => `The project folder has no “${path}” folder (or it points outside the project folder). Change the location to wherever you keep the documents.`,
    empty: "There are no Markdown documents in this folder yet.",
  },
  settings: {
    enabled: "Use the knowledge base in this project's sessions",
    enabledHint: "When on, new sessions start with the entry document and a directory of evergreen knowledge, and the agent can search the knowledge base, look at outlines and read only the section it needs. When off, sessions start without the directory or these tools; the agent can still read files in the working directory directly.",
    saveFailed: "Couldn't save the switch",
  },
  notVersioned: "This folder isn't inside any git repository: the documents have no version history and your teammates can't get them. Consider putting it in a repository.",
  size: (chars: number) => {
    if (chars < 1_000) return `${String(chars)} chars`;
    const k = chars / 1_000;
    return `${k >= 100 ? String(Math.round(k)) : k.toFixed(1).replace(/\.0$/u, "")}k chars`;
  },
  truncated: (limit: number) => `There are too many documents or the folders are too deep, so only part was scanned (at most ${String(limit)} documents).`,
  summary: {
    evergreen: "Evergreen knowledge",
    evergreenHint: "Overview, architecture, module specs, API docs, lessons, decisions",
    process: "Process documents",
    processHint: (active: number, ended: number) => `${String(active)} in progress · ${String(ended)} ended`,
    rest: "Archived and other",
    restHint: (archived: number, other: number, templates: number) => `${String(archived)} archived · ${String(other)} other · ${String(templates)} templates`,
    count: (count: number) => (count === 1 ? "1 document" : `${String(count)} documents`),
  },
  attention: {
    title: (count: number) => `Worth a look (${String(count)})`,
    typeInferred: (count: number) => `${String(count)} with no type, inferred from the folder`,
    noStatus: (count: number) => `${String(count)} process documents with no status, counted as in progress`,
    unlinked: (count: number) => `${String(count)} process documents not linked to a requirement`,
    more: (count: number) => `…and ${String(count)} more`,
    largest: "Largest documents",
    hint: "Put doc_type, status and requirement_id in a document's front matter to make these exact. SuDuo won't edit documents for you.",
  },
  view: { label: "View", byType: "By type", byRequirement: "By requirement" },
  types: {
    project_overview: "Project overview",
    architecture: "Architecture",
    module_spec: "Module specs",
    interface_doc: "API docs",
    lesson: "Lessons",
    adr: "Decisions",
    requirement: "Requirements",
    technical_design: "Technical designs",
    dev_task: "Dev tasks",
    plan: "Plans",
    report: "Reports",
    other: "Other",
  },
  requirementGroup: {
    untitled: "(no requirement document)",
    ended: "Ended",
    active: "In progress",
    unlinked: "Process documents not linked to a requirement",
    none: "No documents are linked to a requirement yet. Put requirement_id in the front matter, or start the file name with the requirement number (such as LK-12-…).",
  },
  doc: {
    ended: "Ended",
    noStatus: "No status",
    inferred: "Type inferred",
    modified: (time: string) => `Modified ${time}`,
    open: (title: string) => `Preview ${title}`,
  },
  preview: {
    loading: "Loading…",
    loadFailed: (reason: string) => `Couldn't read this document: ${reason}`,
    truncated: "This document is long, so only the first part is shown.",
    close: "Close",
    empty: "This document is empty.",
  },
  related: {
    title: "Related documents",
    count: (count: number) => (count === 1 ? "1 document" : `${String(count)} documents`),
    hint: "Documents in the knowledge base linked to this requirement. Click one to preview it on the right.",
    hintPreview: "Documents in the knowledge base linked to this requirement. Click one to preview it.",
    failed: (reason: string) => `Couldn't look up related documents: ${reason}`,
    retry: "Retry",
    none: "No documents in the knowledge base are linked to this requirement yet.",
  },
  wrapUp: {
    action: "Wrap up",
    hint: "When the requirement is done, ask the agent to wrap up its documents: update statuses, update the evergreen documents it affected, record decisions, and tidy this requirement's memories. It lists what it plans to do first and waits for you to confirm.",
    pending: "This requirement is Completed on the board, but some of its documents aren't marked as delivered yet. Click Wrap up to have the agent handle it.",
    queued: "The wrap-up request was sent to the agent (it's in the send queue and goes out when its turn comes).",
    message:
      "This requirement is done, so please wrap it up. Don't change anything yet: look into it, list what you plan to do under the four items below, and wait for me to confirm each one before you act.\n" +
      "1. Document statuses: find this requirement's documents in the knowledge base (requirement, technical design and so on) and say which ones should be marked as delivered.\n" +
      "2. Evergreen documents: what this requirement changed, and which sections of the project overview, architecture, module specs and API docs need to be updated to match (name the document and section).\n" +
      "3. Decisions: which decisions made along the way still have to be followed later and are worth writing down as decision records, with one sentence each.\n" +
      "4. Memories and conclusions: among this requirement's project memories, which are outdated and can be deleted, which should be merged into the conclusion notes, and which are useful across requirements (keep them and drop the requirement tag); and whether the conclusion notes need a final conclusion.\n" +
      "After I confirm and you have made the changes: list the files you changed and remind me to commit and push the knowledge base changes (teammates' agents can read them only once they are pushed); don't commit or push yourself.\n" +
      "SuDuo gives you tools for the knowledge base, project memory and conclusion notes: look in your tool list for names containing suduo (there may be other prefixes around it); the ones with docs, memory and notes in the name are these. Use them to look things up first, and only if they really aren't there, read the files in the working directory directly. Stop after listing and wait for me.",
  },
  scaffold: {
    action: "Create document structure",
    hint: "Create a commonly used set of folders and templates. You see what will be created first and it is written only after you confirm; existing files are left alone.",
    title: "Create document structure",
    description: "Creates a set of folders and templates under the knowledge base location. The list below is what would be created: what already exists is left alone, and only what's missing is created.",
    optionalTitle: "Beyond the core folders, also create",
    sections: {
      architecture: { label: "Architecture", hint: "System and subsystem architecture" },
      modules: { label: "Module specs", hint: "Module-level detailed specs" },
      api: { label: "API docs", hint: "External and inter-module interfaces" },
      lessons: { label: "Lessons learned", hint: "Pitfalls and lessons" },
    },
    planning: "Working out what to create…",
    planFailed: (reason: string) => `Couldn't work out what to create: ${reason}`,
    unmapped: "This project isn't linked to a local folder yet, so there is nowhere to create it. Link a local folder under General first.",
    summary: (fresh: number, existing: number) =>
      `${String(fresh)} ${plural("en", fresh, { one: "item", other: "items" })} will be created${existing > 0 ? `; ${String(existing)} already ${plural("en", existing, { one: "exists", other: "exist" })} and won't be touched` : ""}.`,
    nothingNew: "All of these already exist; there is nothing to create.",
    willCreate: "New",
    exists: "Exists, untouched",
    blockedSummary: (count: number) =>
      `${String(count)} ${plural("en", count, { one: "item", other: "items" })} can't be created as things stand (marked below); the rest will be.`,
    blockedOutside: "Can't create: points outside the project",
    blockedNotDirectory: "Can't create: a file is in the way",
    cancel: "Cancel",
    apply: (count: number) => (count === 0 ? "Create" : `Create ${String(count)} ${plural("en", count, { one: "item", other: "items" })}`),
    applyFailed: (reason: string) => `Nothing was created: ${reason}`,
    done: (created: number, skipped: number) =>
      `Created ${String(created)} ${plural("en", created, { one: "item", other: "items" })}${skipped > 0 ? `; ${String(skipped)} already existed and ${plural("en", skipped, { one: "was", other: "were" })} left alone` : ""}.`,
    failedTitle: (count: number) => `${String(count)} ${plural("en", count, { one: "item wasn't", other: "items weren't" })} created:`,
    reasonSeparator: ": ",
    reasons: {
      outsideProject: "this location actually points outside the project folder (a symbolic link), so nothing was written",
      notDirectory: "a file with the same name is already at this location (or one level up) where a folder is needed, so it couldn't be created",
      writeFailed: "couldn't be written (no permission, or a disk error)",
    },
    close: "Close",
  },
  playbook: {
    title: "Way of working",
    hint: "A team agreement: set it once here, and every member's new sessions in this project follow it. Sessions that are already open don't change.",
    light: "Light",
    docs: "Document-driven",
    lightHint: "Light: sessions start with project memory and the knowledge base listing, and the agent looks things up as needed.",
    docsHint:
      "Document-driven: on top of Light, sessions start with a set of working rules (size the work first, write documents before implementing, verify what was done, ask before committing) and get four workflow skills.",
    savedDocs: "Changed to Document-driven. New sessions will follow it.",
    savedLight: "Changed to Light. New sessions will follow it.",
    unsupported: "The team server is on an earlier version that doesn't have this setting yet, so everything runs as Light for now. You can change it here after the team server is upgraded.",
    showRules: "See the full rules that Document-driven adds to the start of a session",
    rulesLoading: "Loading…",
    rulesFailed: "Couldn't load the rules (the local service didn't answer).",
    skillsTitle: "The four workflow skills that get mounted",
    skillSeparator: ": ",
    rulesNote: "These are built in and can't be edited here. Put your team's own additions in AI rules; where the two conflict, AI rules win.",
  },
  card: {
    title: "Knowledge base",
    open: "Open knowledge base",
    docs: (evergreen: number, active: number, ended: number, other: number) =>
      `${String(evergreen)} evergreen ${plural("en", evergreen, { one: "document", other: "documents" })} · requirement documents: ${String(active)} in progress, ${String(ended)} ended${other > 0 ? ` · ${String(other)} other` : ""}`,
    docsTruncated: " (too many documents; only part of them were counted)",
    notVersioned: "Not under version control: no history, and teammates can't get it.",
    ignored: "The knowledge base folder is ignored by its repository, which is as good as not under version control: teammates can't get it.",
    differs: (items: readonly string[]) => `Differs from the remote: ${items.join(", ")}.`,
    syncUnsure: "It isn't clear how far this is from the remote (never checked, or can't be compared). Click \"Open knowledge base\" to see.",
    pending: (count: number) =>
      `${String(count)} ${plural("en", count, { one: "requirement has", other: "requirements have" })} ended on the board while the documents aren't wrapped up:`,
    pendingPartial: (count: number) =>
      `${String(count)} ${plural("en", count, { one: "requirement has", other: "requirements have" })} ended on the board while the documents aren't wrapped up (some couldn't be compared, so there may be more):`,
    pendingMore: (count: number) => `${String(count)} more`,
    pendingNone: "No requirements are waiting to be wrapped up.",
    pendingUnsure:
      "It isn't clear whether any requirements are waiting to be wrapped up: the board or the Lark table couldn't be read or wasn't fully read, or some rows couldn't be read. A health check shows which ones weren't compared.",
    pendingUncomparable: (count: number) =>
      `${String(count)} requirement ${plural("en", count, { one: "document that isn't marked as ended has", other: "documents that aren't marked as ended have" })} no recognizable requirement number, so ${count === 1 ? "it" : "they"} can't be compared with the board; nothing else is waiting to be wrapped up.`,
    pendingLoading: "Checking whether any requirements are waiting to be wrapped up…",
    pendingFailed: "Couldn't find out which requirements are waiting to be wrapped up (the local service didn't answer).",
  },
  sync: {
    title: "Sync",
    hint: "Teammates' agents can read the knowledge base only when it lives in a git repository the team shares.",
    where: (branch: string | null, upstream: string | null) =>
      branch === null ? "Not on any branch right now" : upstream === null ? `Branch ${branch}` : `Branch ${branch}, tracking ${upstream}`,
    behind: (count: number) => `${String(count)} ${plural("en", count, { one: "commit", other: "commits" })} behind the remote`,
    uncommitted: (count: number) => `${String(count)} ${plural("en", count, { one: "file", other: "files" })} with uncommitted changes`,
    unpushed: (count: number) => `${String(count)} ${plural("en", count, { one: "commit", other: "commits" })} not pushed`,
    same: "In sync with the remote.",
    localClean: "No uncommitted changes on this machine.",
    uncommittedUnknown: "Uncommitted changes could not be counted.",
    noUpstream: "There is no remote branch to compare with, so there is no way to tell whether it is behind or has unpushed commits.",
    uncounted: "Commits behind and commits not pushed could not be counted (reading the repository timed out or failed).",
    ignoredDocs: (count: number) =>
      `${String(count)} ${plural("en", count, { one: "document or folder in the knowledge base is", other: "documents or folders in the knowledge base are" })} ignored by the repository (.gitignore), so ${count === 1 ? "it" : "they"} won't be version-controlled and teammates can't get ${count === 1 ? "it" : "them"}.`,
    checkedAt: (time: string) => `Last checked against the remote: ${time} ("behind" is as of then)`,
    neverChecked: "It isn't known when this was last checked against the remote, so it may be behind. Click \"Check remote\" to find out.",
    checkedStale: (time: string) => `Last checked against the remote: ${time}. That was a while ago, so it may be behind. Click "Check remote" to find out.`,
    fetched: "Checked against the remote.",
    fetch: "Check remote",
    fetchHint: "Goes online once to get the remote's latest state (git fetch). Doesn't change your files; no pull, no push.",
    fetchTimeout: "Couldn't check: the fetch didn't finish within 30 seconds (the remote didn't respond, or there was too much to fetch). You can run git fetch yourself in a terminal.",
    fetchNoRemote: "This repository has no remote, so there is nothing to check against.",
    fetchFailed: (detail: string | null) => `Couldn't check: ${detail ?? "git gave no reason (possibly offline, or sign-in needed)"}`,
    noGit: "git is not installed on this machine, so sync can't be shown.",
    ignored: "The knowledge base folder is ignored by its repository (.gitignore), which is as good as not under version control: no history, and teammates can't get it.",
    unknown: "The repository state couldn't be read, so sync wasn't checked.",
    failed: (reason: string) => `Couldn't read the sync state: ${reason}`,
  },
  health: {
    title: "Health check",
    hint: "See what has gone stale: document statuses that disagree with the board, evergreen documents that may be out of date, and broken links. It only checks; no document is changed.",
    run: "Run health check",
    rerun: "Run again",
    checked: (docs: number) => (docs === 1 ? "1 document checked" : `${String(docs)} documents checked`),
    failed: (reason: string) => `The health check didn't finish: ${reason}`,
    clean: "No problems found.",
    cleanPartial: "No problems found in the part that was checked; see below for what wasn't checked or was only partly checked.",
    notReady: "The health check didn't run: the knowledge base folder can't be found right now (it may have been moved, or the branch changed). Click refresh at the top right to take stock again.",
    more: (count: number) => `${String(count)} more not listed`,
    status: {
      title: (count: number) => `Status mismatches (${String(count)})`,
      boardCompleted: (key: string, docStatus: string | null) => `${key} is Completed on the board, but the document ${docStatus === null ? "has no status" : `says ${docStatus}`}`,
      docEnded: (key: string, docStatus: string, board: string) => `The document says ${docStatus}, but ${key} is still ${board} on the board`,
      unavailable: "Status mismatches: SuDuo requirements (the REQ-12 kind) were not checked. The requirement statuses on the board couldn't be read; the team server may be unreachable.",
      partial: "The project has too many requirements (or the board was too slow to read), so not all statuses were read and the status mismatches may be incomplete.",
      uncomparable: (count: number) =>
        `${count === 1 ? "1 requirement document has" : `${String(count)} requirement documents have`} no recognizable SuDuo requirement number (neither the id in the front matter nor the start of the file name looks like REQ-12), so ${count === 1 ? "its status wasn't" : "their statuses weren't"} compared with the board.`,
      larkEnded: (key: string, column: string, docStatus: string | null) =>
        `${key} is in the "${column}" column of the Lark table (counted as ended), but the document ${docStatus === null ? "has no status" : `says ${docStatus}`}`,
      larkOpen: (key: string, docStatus: string, column: string) =>
        `The document says ${docStatus}, but ${key} ${column === "" ? "has no column yet" : `is still in the "${column}" column`} of the Lark table`,
      larkColumns: (columns: readonly string[], configured: boolean) =>
        `Columns of the Lark table counted as ended (${configured ? "set by the team" : "judged by name"}): ${columns.join(", ")}.${configured ? "" : " If that's wrong, a project admin can set it under External board."}`,
      larkUnavailable: (count: number) =>
        `${count === 1 ? "1 requirement document for a Lark row wasn't" : `${String(count)} requirement documents for Lark rows weren't`} compared: the Lark table couldn't be read (not signed in to Lark, no table connected, or the read failed or was too slow).`,
      larkUnrecognized: (count: number, why: "guessed" | "none" | "missing") =>
        `${count === 1 ? "1 requirement document for a Lark row wasn't" : `${String(count)} requirement documents for Lark rows weren't`} compared: ${
          why === "guessed"
            ? "it isn't known which column of the Lark table means ended (none could be recognized by name; a project admin can set this under External board)"
            : why === "none"
              ? "the team set that no column of the Lark table counts as ended"
              : "none of the ended columns set by the team can be found in the Lark table any more"
        }.`,
      larkEndedMissing: (names: readonly string[]) =>
        `These ended columns set by the team can't be found in the Lark table any more (they may have been renamed or removed in Lark): ${names.map((name) => `“${name}”`).join(", ")}. Rows that were in them count as not ended for now, and documents marked as ended whose rows aren't ended in the Lark table were not compared this time. Ask a project admin to set them again under External board.`,
      larkRowMissing: (count: number) =>
        `${count === 1 ? "1 requirement document for a Lark row wasn't" : `${String(count)} requirement documents for Lark rows weren't`} compared: the row isn't on the board that was read (not in the view, deleted, from a table connected earlier, or beyond what was read of a very large table).`,
      larkDoneUnrecognized: (configured: boolean) =>
        configured
          ? "None of the ended columns set by the team currently matches a column meaning done (none was set, or the ones set can't be found in the table), so documents marked as ended whose rows aren't ended in the Lark table were not compared."
          : "No column of the Lark table was recognized as meaning done (only cancelled or archived kinds were), so documents marked as ended whose rows aren't ended in the Lark table were not compared.",
      larkPartial: "The Lark table has too many rows to read them all, so the status mismatches for Lark rows may be incomplete.",
    },
    stale: {
      title: (count: number) => `Evergreen documents that may be stale (${String(count)})`,
      undated: (count: number) =>
        `${count === 1 ? "1 ended requirement has" : `${String(count)} ended requirements have`} no update date (updated) in the front matter of ${count === 1 ? "its" : "their"} documents and ${count === 1 ? "wasn't" : "weren't"} counted as ended since.`,
      item: (date: string, declared: boolean, endedAfter: number, referencedBy: number) =>
        `${declared ? "Last updated" : "File modified"} ${date}; ${endedAfter === 1 ? "1 requirement has" : `${String(endedAfter)} requirements have`} ended since${referencedBy > 0 ? `, ${String(referencedBy)} of which ${referencedBy === 1 ? "has" : "have"} documents that link to it` : ""}`,
    },
    links: {
      title: (total: number, docs: number) => `Broken relative links (${String(total)} in ${docs === 1 ? "1 document" : `${String(docs)} documents`})`,
      item: (line: number, target: string) => `Line ${String(line)} → ${target}`,
    },
    linksTruncated: "Not all links were checked (there are too many, or some documents are very large or have very long lines).",
    scanTruncated: "The knowledge base is too large to take stock of completely, so the check only covers the part that was counted.",
    unreadable: (count: number) => `${count === 1 ? "1 document couldn't" : `${String(count)} documents couldn't`} be read and ${count === 1 ? "wasn't" : "weren't"} checked.`,
  },
} satisfies Messages["projectKnowledge"];
