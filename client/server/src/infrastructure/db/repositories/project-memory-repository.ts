import { randomUUID } from "node:crypto";
import { PROJECT_MEMORY_LIMITS, type ProjectMemorySettingsDto, type ProjectMemoryType } from "@suduo/client-contracts";
import type { DatabasePort } from "../database-port.js";

/**
 * 这一版是谁写的：Agent 在会话里记的（记下会话与 Agent 种类）、人在界面里写的，或人确认后从某个 Agent 自带的记忆里
 * 导入的（记下是哪家的，K2-3）。
 */
export type ProjectMemoryWriter = { kind: "user" } | { kind: "agent"; sessionId: string; agentId: string | null } | { kind: "import"; agentId: string };

export type ProjectMemorySourceKind = "agent" | "user" | "import";

export interface ProjectMemoryRecord {
  id: string;
  remoteProjectId: string;
  name: string;
  description: string;
  type: ProjectMemoryType;
  content: string;
  /** 需求标签（KR9）；没有为 null。 */
  requirementKey: string | null;
  source: ProjectMemorySourceKind;
  sourceSessionId: string | null;
  sourceAgentId: string | null;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export interface ProjectMemoryRevisionRecord {
  id: string;
  memoryId: string;
  name: string;
  description: string;
  type: ProjectMemoryType;
  content: string;
  source: ProjectMemorySourceKind;
  sourceSessionId: string | null;
  sourceAgentId: string | null;
  writtenAt: number;
  archivedAt: number;
}

/** 已经校验、整理过的字段（校验在 ProjectMemoryService）。 */
export interface ProjectMemoryInput {
  name: string;
  description: string;
  type: ProjectMemoryType;
  content: string;
  /** 需求标签：undefined = 新建时没有、更新时保留原来的；null = 去掉。 */
  requirementKey?: string | null;
}

interface MemoryRow {
  id: string;
  remote_project_id: string;
  name: string;
  description: string;
  type: ProjectMemoryType;
  content: string;
  requirement_key: string | null;
  source: ProjectMemorySourceKind;
  source_session_id: string | null;
  source_agent_id: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

interface RevisionRow {
  id: string;
  memory_id: string;
  name: string;
  description: string;
  type: ProjectMemoryType;
  content: string;
  source: ProjectMemorySourceKind;
  source_session_id: string | null;
  source_agent_id: string | null;
  written_at: number;
  archived_at: number;
}

const COLUMNS =
  "id, remote_project_id, name, description, type, content, requirement_key, source, source_session_id, source_agent_id, created_at, updated_at, deleted_at";
const REVISION_COLUMNS =
  "id, memory_id, name, description, type, content, source, source_session_id, source_agent_id, written_at, archived_at";

export const DEFAULT_PROJECT_MEMORY_SETTINGS: ProjectMemorySettingsDto = { enabled: true, autoSave: true };

/** 名字的比对键（R4）：去首尾空格、不分大小写；先归一成 NFC（同一个字的两种编码算同一个名字）。 */
export function memoryNameKey(name: string): string {
  return name.normalize("NFC").trim().toLowerCase();
}

/**
 * 项目记忆（迁移 033，ADR-0028）：只存本机、按远程项目分。以最后一次写为准，不比对版本、不拒绝（ADR-0004）：
 * 覆盖之前把旧内容存进历史（人写的版本一直留着，Agent 写的每条留最近 50 版，R3），删除是标记删除、可恢复；名字被占用时工具是「同名即更新」，
 * 界面的新建 / 改名 / 恢复自动加序号并把原名带回去让界面告知。
 */
export class ProjectMemoryRepository {
  constructor(private readonly database: DatabasePort) {}

  settings(projectId: string): ProjectMemorySettingsDto {
    const row = this.database
      .prepare("SELECT enabled, auto_save FROM project_memory_settings WHERE remote_project_id = @projectId")
      .get<{ enabled: number; auto_save: number }>({ projectId });
    return row === undefined ? { ...DEFAULT_PROJECT_MEMORY_SETTINGS } : { enabled: row.enabled === 1, autoSave: row.auto_save === 1 };
  }

  saveSettings(projectId: string, patch: Partial<ProjectMemorySettingsDto>, now = Date.now()): ProjectMemorySettingsDto {
    const next = { ...this.settings(projectId), ...patch };
    this.database
      .prepare(
        "INSERT INTO project_memory_settings (remote_project_id, enabled, auto_save, updated_at) VALUES (@projectId, @enabled, @autoSave, @now) " +
          "ON CONFLICT (remote_project_id) DO UPDATE SET enabled = excluded.enabled, auto_save = excluded.auto_save, updated_at = excluded.updated_at",
      )
      .run({ projectId, enabled: next.enabled ? 1 : 0, autoSave: next.autoSave ? 1 : 0, now });
    return next;
  }

  /** 在用的，最近更新的在前。 */
  listLive(projectId: string): ProjectMemoryRecord[] {
    return this.database
      .prepare(`SELECT ${COLUMNS} FROM project_memories WHERE remote_project_id = @projectId AND deleted_at IS NULL ORDER BY updated_at DESC, name_key ASC`)
      .all<MemoryRow>({ projectId })
      .map(toRecord);
  }

  /** 已删除的，最近删的在前。 */
  listDeleted(projectId: string): ProjectMemoryRecord[] {
    return this.database
      .prepare(`SELECT ${COLUMNS} FROM project_memories WHERE remote_project_id = @projectId AND deleted_at IS NOT NULL ORDER BY deleted_at DESC, name_key ASC`)
      .all<MemoryRow>({ projectId })
      .map(toRecord);
  }

  countLive(projectId: string): number {
    return (
      this.database
        .prepare("SELECT COUNT(*) AS count FROM project_memories WHERE remote_project_id = @projectId AND deleted_at IS NULL")
        .get<{ count: number }>({ projectId })?.count ?? 0
    );
  }

  getById(projectId: string, id: string): ProjectMemoryRecord | null {
    const row = this.database
      .prepare(`SELECT ${COLUMNS} FROM project_memories WHERE remote_project_id = @projectId AND id = @id`)
      .get<MemoryRow>({ projectId, id });
    return row === undefined ? null : toRecord(row);
  }

  findLiveByName(projectId: string, name: string): ProjectMemoryRecord | null {
    const row = this.database
      .prepare(`SELECT ${COLUMNS} FROM project_memories WHERE remote_project_id = @projectId AND name_key = @key AND deleted_at IS NULL`)
      .get<MemoryRow>({ projectId, key: memoryNameKey(name) });
    return row === undefined ? null : toRecord(row);
  }

  /**
   * 工具的「记一条」（R4）：有同名在用的就把旧内容存进历史再更新，否则新建。`previous` 是更新前的那一版（新建为 null），
   * 调用方据它的更新时间判断「期间被改过」（R5，只告知）。
   */
  upsertByName(
    projectId: string,
    input: ProjectMemoryInput,
    writer: ProjectMemoryWriter,
    now = Date.now(),
  ): { item: ProjectMemoryRecord; previous: ProjectMemoryRecord | null; changed: boolean } {
    return this.database.transaction(() => {
      const previous = this.findLiveByName(projectId, input.name);
      if (previous === null) return { item: this.insert(projectId, input, writer, now), previous: null, changed: true };
      // 名字的大小写按这次给的（比对键相同）。
      const item = this.overwrite(previous, input, writer, now);
      return { item, previous, changed: item !== previous };
    })();
  }

  /** 界面新建：名字被在用的占用时自动加序号，`renamedFrom` 带回原名（只告知）。 */
  create(
    projectId: string,
    input: ProjectMemoryInput,
    writer: ProjectMemoryWriter,
    now = Date.now(),
  ): { item: ProjectMemoryRecord; renamedFrom: string | null } {
    return this.database.transaction(() => {
      const name = this.freeName(projectId, input.name, null);
      return { item: this.insert(projectId, { ...input, name }, writer, now), renamedFrom: name === input.name ? null : input.name };
    })();
  }

  /**
   * 界面编辑一条：旧内容存进历史；改名撞上别的在用条目时自动加序号。这条在编辑期间被删除了（标记删除）也照常保存，
   * 并把它恢复回来（`restored`）——不因状态拒绝（ADR-0004），由调用方告知。`previous` 是保存前的那一版。
   * 找不到（已被永久清除）返回 null。
   */
  update(
    projectId: string,
    id: string,
    input: ProjectMemoryInput,
    writer: ProjectMemoryWriter,
    now = Date.now(),
  ): { item: ProjectMemoryRecord; previous: ProjectMemoryRecord; changed: boolean; renamedFrom: string | null; restored: boolean } | null {
    return this.database.transaction(() => {
      const current = this.getById(projectId, id);
      if (current === null) return null;
      const name = this.freeName(projectId, input.name, id);
      const restored = current.deletedAt !== null;
      if (restored) this.database.prepare("UPDATE project_memories SET deleted_at = NULL WHERE id = @id").run({ id });
      const live = { ...current, deletedAt: null };
      const item = this.overwrite(live, { ...input, name }, writer, now);
      return { item, previous: current, changed: item !== live, renamedFrom: name === input.name ? null : input.name, restored };
    })();
  }

  /** 标记删除（可恢复）。找不到或已经删了返回 null。 */
  softDelete(projectId: string, id: string, now = Date.now()): ProjectMemoryRecord | null {
    return this.database.transaction(() => {
      const current = this.getById(projectId, id);
      if (current === null || current.deletedAt !== null) return null;
      this.database.prepare("UPDATE project_memories SET deleted_at = @now WHERE id = @id").run({ id, now });
      return { ...current, deletedAt: now };
    })();
  }

  /** 恢复已删除的：名字这期间被别的条目占用时自动加序号。找不到或没删返回 null。 */
  restore(projectId: string, id: string, at = Date.now()): { item: ProjectMemoryRecord; renamedFrom: string | null } | null {
    return this.database.transaction(() => {
      const current = this.getById(projectId, id);
      if (current === null || current.deletedAt === null) return null;
      // 更新时间只增不减（系统时钟回拨时也是）：历史的先后、「上次读到的是不是这一版」都靠它。
      const now = Math.max(at, current.updatedAt + 1);
      const name = this.freeName(projectId, current.name, id);
      this.database
        .prepare("UPDATE project_memories SET deleted_at = NULL, name = @name, name_key = @key, updated_at = @now WHERE id = @id")
        .run({ id, name, key: memoryNameKey(name), now });
      return { item: { ...current, name, deletedAt: null, updatedAt: now }, renamedFrom: name === current.name ? null : current.name };
    })();
  }

  /** 永久清除已删除的一条（连历史）；只有人在界面里能做。在用的不清，返回 false。 */
  purge(projectId: string, id: string): boolean {
    return this.database.transaction(() => {
      const current = this.getById(projectId, id);
      if (current === null || current.deletedAt === null) return false;
      this.database.prepare("DELETE FROM project_memory_revisions WHERE memory_id = @id").run({ id });
      this.database.prepare("DELETE FROM project_memories WHERE id = @id").run({ id });
      return true;
    })();
  }

  /** 历史版本，最近被覆盖的在前。 */
  revisions(memoryId: string): ProjectMemoryRevisionRecord[] {
    return this.database
      .prepare(`SELECT ${REVISION_COLUMNS} FROM project_memory_revisions WHERE memory_id = @memoryId ORDER BY archived_at DESC, id ASC`)
      .all<RevisionRow>({ memoryId })
      .map(toRevision);
  }

  private insert(projectId: string, input: ProjectMemoryInput, writer: ProjectMemoryWriter, now: number): ProjectMemoryRecord {
    const record: ProjectMemoryRecord = {
      id: randomUUID(),
      remoteProjectId: projectId,
      name: input.name,
      description: input.description,
      type: input.type,
      content: input.content,
      requirementKey: input.requirementKey ?? null,
      ...sourceOf(writer),
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    this.database
      .prepare(
        "INSERT INTO project_memories (id, remote_project_id, name, name_key, description, type, content, requirement_key, source, source_session_id, source_agent_id, created_at, updated_at, deleted_at) " +
          "VALUES (@id, @projectId, @name, @key, @description, @type, @content, @requirementKey, @source, @sessionId, @agentId, @now, @now, NULL)",
      )
      .run({
        id: record.id,
        projectId,
        name: record.name,
        key: memoryNameKey(record.name),
        description: record.description,
        type: record.type,
        content: record.content,
        requirementKey: record.requirementKey,
        source: record.source,
        sessionId: record.sourceSessionId,
        agentId: record.sourceAgentId,
        now,
      });
    return record;
  }

  /**
   * 把现在的内容存进历史，再写入新内容；内容一点没变时不存历史、不动时间（原样返回 `current`）。
   * 更新时间严格递增（同一毫秒里连着写两次也分得开）：调用方靠它判断「上次读到的是不是这一版」。
   */
  private overwrite(current: ProjectMemoryRecord, input: ProjectMemoryInput, writer: ProjectMemoryWriter, at: number): ProjectMemoryRecord {
    // 需求标签没给（undefined）就保留原来的。
    const requirementKey = input.requirementKey === undefined ? current.requirementKey : input.requirementKey;
    const sameText = current.name === input.name && current.description === input.description && current.type === input.type && current.content === input.content;
    if (sameText && requirementKey === current.requirementKey) return current;
    const now = Math.max(at, current.updatedAt + 1);
    if (sameText) {
      // 只改了标签（内容一字没动）：不存历史，也不换「谁写的」——内容还是原来那个人 / Agent 写的。
      // 换了的话，人写的内容会被记成 Agent 写的，之后进历史时受裁剪（R3 红线：人写的版本不自动丢，独立复核 H2）。
      this.database.prepare("UPDATE project_memories SET requirement_key = @requirementKey, updated_at = @now WHERE id = @id").run({ id: current.id, requirementKey, now });
      return { ...current, requirementKey, updatedAt: now };
    }
    this.archive(current, now);
    const source = sourceOf(writer);
    this.database
      .prepare(
        "UPDATE project_memories SET name = @name, name_key = @key, description = @description, type = @type, content = @content, requirement_key = @requirementKey, " +
          "source = @source, source_session_id = @sessionId, source_agent_id = @agentId, updated_at = @now WHERE id = @id",
      )
      .run({
        id: current.id,
        name: input.name,
        key: memoryNameKey(input.name),
        description: input.description,
        type: input.type,
        content: input.content,
        requirementKey,
        source: source.source,
        sessionId: source.sourceSessionId,
        agentId: source.sourceAgentId,
        now,
      });
    return { ...current, name: input.name, description: input.description, type: input.type, content: input.content, requirementKey, ...source, updatedAt: now };
  }

  private archive(current: ProjectMemoryRecord, now: number): void {
    this.database
      .prepare(
        "INSERT INTO project_memory_revisions (id, memory_id, name, description, type, content, source, source_session_id, source_agent_id, written_at, archived_at) " +
          "VALUES (@id, @memoryId, @name, @description, @type, @content, @source, @sessionId, @agentId, @writtenAt, @now)",
      )
      .run({
        id: randomUUID(),
        memoryId: current.id,
        name: current.name,
        description: current.description,
        type: current.type,
        content: current.content,
        source: current.source,
        sessionId: current.sourceSessionId,
        agentId: current.sourceAgentId,
        writtenAt: current.updatedAt,
        now,
      });
    // 裁剪（R3）：人写的版本一直留着（系统不自动丢人写的内容，ADR-0004 红线）；Agent 写的每条只留最近的若干版。
    this.database
      .prepare(
        "DELETE FROM project_memory_revisions WHERE memory_id = @memoryId AND source = 'agent' AND id NOT IN (" +
          "SELECT id FROM project_memory_revisions WHERE memory_id = @memoryId AND source = 'agent' ORDER BY archived_at DESC, rowid DESC LIMIT @keep)",
      )
      .run({ memoryId: current.id, keep: PROJECT_MEMORY_LIMITS.revisions });
  }

  /** 没被别的在用条目占用的名字：原名可用就用原名，否则「名字 (2)」「名字 (3)」……（超过上限时截短原名）。 */
  private freeName(projectId: string, name: string, exceptId: string | null): string {
    const taken = (candidate: string): boolean => {
      const other = this.findLiveByName(projectId, candidate);
      return other !== null && other.id !== exceptId;
    };
    if (!taken(name)) return name;
    for (let index = 2; ; index += 1) {
      const suffix = ` (${String(index)})`;
      const head = Array.from(name).slice(0, PROJECT_MEMORY_LIMITS.name - suffix.length).join("").trimEnd();
      const candidate = head + suffix;
      if (!taken(candidate)) return candidate;
    }
  }
}

function sourceOf(writer: ProjectMemoryWriter): Pick<ProjectMemoryRecord, "source" | "sourceSessionId" | "sourceAgentId"> {
  if (writer.kind === "user") return { source: "user", sourceSessionId: null, sourceAgentId: null };
  if (writer.kind === "import") return { source: "import", sourceSessionId: null, sourceAgentId: writer.agentId };
  return { source: "agent", sourceSessionId: writer.sessionId, sourceAgentId: writer.agentId };
}

function toRecord(row: MemoryRow): ProjectMemoryRecord {
  return {
    id: row.id,
    remoteProjectId: row.remote_project_id,
    name: row.name,
    description: row.description,
    type: row.type,
    content: row.content,
    requirementKey: row.requirement_key,
    source: row.source,
    sourceSessionId: row.source_session_id,
    sourceAgentId: row.source_agent_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function toRevision(row: RevisionRow): ProjectMemoryRevisionRecord {
  return {
    id: row.id,
    memoryId: row.memory_id,
    name: row.name,
    description: row.description,
    type: row.type,
    content: row.content,
    source: row.source,
    sourceSessionId: row.source_session_id,
    sourceAgentId: row.source_agent_id,
    writtenAt: row.written_at,
    archivedAt: row.archived_at,
  };
}
