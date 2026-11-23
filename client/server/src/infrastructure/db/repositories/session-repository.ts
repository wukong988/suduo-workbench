import { randomUUID } from "node:crypto";
import { isReasoningEffort, type JsonValue, type Locale, type ReasoningEffort, type RuntimeApprovalMode } from "@suduo/client-contracts";
import type { DatabasePort } from "../database-port.js";
import { parseJson, serializeJson } from "./repository-json.js";

export type SessionState =
  | "starting"
  | "active"
  | "error"
  | "archived"
  | "deleted";

/** 会话的审批档（含用户可选的只读，迁移 021 以独立的 read_only 列存）。 */
export type SessionApprovalMode = RuntimeApprovalMode;
/** approval_mode 列能存的档（只读另存 read_only）。 */
type StoredApprovalMode = "ask" | "auto" | "full";
/** normal = 普通会话；room_task = 房间共享 Agent 的隐藏任务会话（迁移 016）。 */
export type SessionKind = "normal" | "room_task";
/**
 * 会话标题的来源（迁移 029，需求「会话自动命名」R1）：default 没给标题、first_message 第一条消息占位、
 * agent Agent 起的名、user 人改的名、given 创建时给定。只有 default 与 first_message 会被自动改。
 */
export type SessionTitleSource = "default" | "first_message" | "agent" | "user" | "given";
export type SessionPurpose =
  | "general"
  | "pm_requirement"
  | "backend"
  | "fe_ui"
  | "fe_connect"
  | "test";

export interface SessionRecord {
  id: string;
  projectId: string;
  title: string;
  state: SessionState;
  purpose: SessionPurpose;
  approvalMode: SessionApprovalMode;
  /** 会话种类；房间任务会话不进普通列表，安全档固定为房间 Agent 档。 */
  kind: SessionKind;
  /** 建会话时定下的语言：交给 Codex 的说明、工具定义与工具回包按它写（迁移 017，存量会话为 zh-CN）。 */
  locale: Locale;
  /** 会话用的 Agent（迁移 019，存量会话为 codex；ADR-0014）。 */
  agentId: string;
  /** 会话级模型；null = 跟随全局默认。 */
  model: string | null;
  /** 会话级推理强度；null = 跟随全局默认。 */
  reasoningEffort: ReasoningEffort | null;
  createdAt: number;
  updatedAt: number;
  lastOpenedAt: number | null;
  lastActivityAt: number | null;
  archivedAt: number | null;
  deletedAt: number | null;
  error: JsonValue | null;
  version: number;
  /**
   * 会话图（迁移 019；多 Agent 协作 S7 起写入，ADR-0017）：父会话、根会话（NULL = 自己就是根）与和父会话的关系。
   * 可选只为兼容测试里手写的记录；从库里读出的一定有（没有关系时为 null）。
   */
  parentSessionId?: string | null;
  rootSessionId?: string | null;
  relation?: SessionRelation | null;
  /** 会话实际干活的目录（并行试做的 git worktree，多 Agent 协作 S10）；null = 项目目录。 */
  workspacePath?: string | null;
  /** 开场说明里注入的项目 AI 规范版本（多 Agent 协作 S11）；没注入为 null。 */
  rulesVersion?: number | null;
  /** 最后一句话的事件序号；会话里还没有过消息为 null（续接时据此判断 Agent 的会话记录应不应该还在）。 */
  lastMessageSeq?: number | null;
  /** 标题来源（迁移 029）；可选只为兼容测试里手写的记录，从库里读出的一定有。 */
  titleSource?: SessionTitleSource;
  /** 向 Agent 要名字的次数（迁移 029，R3）。 */
  titleAttempts?: number;
  /** 分工（迁移 036，主理与执行 4.12）：lead = 主理 + 执行；null = 单独做。 */
  workMode?: "lead" | null;
  /** 执行 Agent 的 id（workMode = lead 时有）。 */
  workerAgentIds?: string[];
  /** 中途改了分工、下一条消息要附的说明（R26）；附过为 null。 */
  leadBriefState?: "pending_on" | "pending_off" | null;
}

/** 与父会话的关系：委派、接着做、评审、试做（迁移 019 的 CHECK）。 */
export type SessionRelation = "delegate" | "continue" | "review" | "trial";

export interface CreateSessionInput {
  id?: string;
  projectId: string;
  title: string;
  state?: SessionState;
  approvalMode?: SessionApprovalMode;
  purpose?: SessionPurpose;
  kind?: SessionKind;
  locale?: Locale;
  now?: number;
  /** 会话用的 Agent；不传为 codex。 */
  agentId?: string;
  /** 开会话时选的模型与推理强度；不传为跟随默认。 */
  model?: string;
  reasoningEffort?: ReasoningEffort;
  /** 与另一个会话的关系（接着做等）；根会话取父会话的根。 */
  graph?: SessionGraphInput;
  /** 会话实际干活的目录（并行试做的 worktree，S10）；不传 = 项目目录。 */
  workspacePath?: string;
  /** 标题来源；不传为 given（创建时给定）。没给标题、用了默认名时传 default（等自动命名）。 */
  titleSource?: "default" | "given";
}

export interface SessionGraphInput {
  /** 父会话；并行试做的各版没有父会话（S10）为 null。 */
  parentSessionId: string | null;
  rootSessionId: string | null;
  relation: SessionRelation;
}

export interface SessionRow {
  id: string;
  project_id: string;
  title: string;
  state: SessionState;
  purpose: SessionPurpose;
  approval_mode: StoredApprovalMode;
  /** 迁移 021 之前的库没有这一列。 */
  read_only?: number;
  /** 迁移 016 之前的库没有这一列。 */
  kind?: SessionKind;
  /** 迁移 017 之前的库没有这一列。 */
  locale?: string;
  /** 迁移 019 之前的库没有这些列。 */
  agent_id?: string;
  parent_session_id?: string | null;
  root_session_id?: string | null;
  relation?: string | null;
  /** 迁移 019 之前的库没有这一列。 */
  workspace_path?: string | null;
  rules_version?: number | null;
  last_message_seq?: number | null;
  /** 迁移 029 之前的库没有这两列。 */
  title_source?: string;
  title_attempts?: number;
  /** 迁移 036 之前的库没有这三列。 */
  work_mode?: string | null;
  worker_agents_json?: string | null;
  lead_brief_state?: string | null;
  model: string | null;
  reasoning_effort: string | null;
  created_at: number;
  updated_at: number;
  last_opened_at: number | null;
  last_activity_at: number | null;
  archived_at: number | null;
  deleted_at: number | null;
  error_json: string | null;
  version: number;
}

export class SessionRepository {
  constructor(private readonly database: DatabasePort) {}

  create(input: CreateSessionInput): SessionRecord {
    const id = input.id ?? randomUUID();
    const now = input.now ?? Date.now();
    const state = input.state ?? "starting";
    // 普通会话不写 kind 列、中文会话不写 locale 列、Codex 会话不写 agent_id 列（走默认值）：
    // 迁移 016 / 017 / 019 之前的库（升级测试）仍能建会话。
    const roomTask = input.kind === "room_task";
    const english = input.locale === "en";
    const agentId = input.agentId !== undefined && input.agentId !== "codex" ? input.agentId : null;
    // 只读会话才写 read_only 列（迁移 021 之前的库仍能建普通会话）。
    const readOnly = input.approvalMode === "readonly";
    const chosen = input.model !== undefined || input.reasoningEffort !== undefined;
    const graph = input.graph;
    const workspacePath = input.workspacePath;
    // 默认名才写 title_source 列（列默认 given）：迁移 029 之前的库（升级测试）仍能建给了标题的会话。
    const defaultTitle = input.titleSource === "default";
    this.database
      .prepare(
        [
          "INSERT INTO sessions",
          `(id, project_id, title, state, purpose, approval_mode, created_at, updated_at, last_activity_at, version${roomTask ? ", kind" : ""}${english ? ", locale" : ""}${agentId === null ? "" : ", agent_id"}${readOnly ? ", read_only" : ""}${chosen ? ", model, reasoning_effort" : ""}${graph === undefined ? "" : ", parent_session_id, root_session_id, relation"}${workspacePath === undefined ? "" : ", workspace_path"}${defaultTitle ? ", title_source" : ""})`,
          `VALUES (@id, @projectId, @title, @state, @purpose, @approvalMode, @now, @now, @now, 1${roomTask ? ", 'room_task'" : ""}${english ? ", 'en'" : ""}${agentId === null ? "" : ", @agentId"}${readOnly ? ", 1" : ""}${chosen ? ", @model, @reasoningEffort" : ""}${graph === undefined ? "" : ", @parentSessionId, @rootSessionId, @relation"}${workspacePath === undefined ? "" : ", @workspacePath"}${defaultTitle ? ", 'default'" : ""})`,
        ].join(" "),
      )
      .run({
        id,
        projectId: input.projectId,
        title: input.title,
        state,
        purpose: input.purpose ?? "general",
        approvalMode: storedMode(input.approvalMode ?? "ask", "ask"),
        now,
        ...(agentId === null ? {} : { agentId }),
        ...(chosen ? { model: input.model ?? null, reasoningEffort: input.reasoningEffort ?? null } : {}),
        ...(graph === undefined ? {} : graph),
        ...(workspacePath === undefined ? {} : { workspacePath }),
      });
    return requireSession(this.getById(id), id);
  }

  getById(id: string): SessionRecord | null {
    const row = this.database
      .prepare("SELECT * FROM sessions WHERE id = @id")
      .get<SessionRow>({ id });
    return row ? mapSession(row) : null;
  }

  /** 以某个会话为父会话的会话（接着做、委派等；不含已删除），按创建先后。 */
  listChildren(parentSessionId: string): SessionRecord[] {
    return this.database
      .prepare("SELECT * FROM sessions WHERE parent_session_id = @parentSessionId AND state != 'deleted' ORDER BY created_at ASC")
      .all<SessionRow>({ parentSessionId })
      .map(mapSession);
  }

  /** 某个会话往下的全部会话 ID（子、孙……；不含已删除与它自己），删除根会话时连带用。 */
  listDescendantIds(sessionId: string): string[] {
    return this.database
      .prepare(
        [
          "WITH RECURSIVE tree(id) AS (",
          "  SELECT id FROM sessions WHERE parent_session_id = @sessionId AND state != 'deleted'",
          "  UNION SELECT s.id FROM sessions s JOIN tree ON s.parent_session_id = tree.id WHERE s.state != 'deleted'",
          ") SELECT id FROM tree",
        ].join(" "),
      )
      .all<{ id: string }>({ sessionId })
      .map((row) => row.id);
  }

  /** 在某个独立工作目录里干活、还没归档或删除的会话 ID（并行试做清理时一并归档，多 Agent 协作 S10）。 */
  listActiveIdsByWorkspacePath(workspacePath: string): string[] {
    return this.database
      .prepare("SELECT id FROM sessions WHERE workspace_path = @workspacePath AND state = 'active'")
      .all<{ id: string }>({ workspacePath })
      .map((row) => row.id);
  }

  /** 全部会话 ID（含已删除；启动清理旧版现状文件目录用）。 */
  listAllIds(): string[] {
    return this.database
      .prepare("SELECT id FROM sessions")
      .all<{ id: string }>()
      .map((row) => row.id);
  }

  listByProject(projectId: string): SessionRecord[] {
    return this.database
      .prepare(
        "SELECT * FROM sessions WHERE project_id = @projectId ORDER BY last_activity_at DESC, updated_at DESC",
      )
      .all<SessionRow>({ projectId })
      .map(mapSession);
  }

  /**
   * 归属这个远程项目的普通会话：项目会话引用或需求会话引用指向它，且本机项目仍在用。
   * 排序与 listByProject 一致。
   */
  listByRemoteProject(remoteProjectId: string): SessionRecord[] {
    return this.database
      .prepare(
        [
          "SELECT s.* FROM sessions s",
          "JOIN projects p ON p.id = s.project_id AND p.state = 'active'",
          "WHERE s.kind = 'normal' AND (",
          "  s.id IN (SELECT session_id FROM v2_project_session_refs WHERE remote_project_id = @remoteProjectId)",
          "  OR s.id IN (SELECT session_id FROM v2_requirement_session_refs WHERE remote_project_id = @remoteProjectId)",
          ")",
          "ORDER BY s.last_activity_at DESC, s.updated_at DESC",
        ].join(" "),
      )
      .all<SessionRow>({ remoteProjectId })
      .map(mapSession);
  }

  /** 可以被别的会话读取的普通会话（跨会话读取的 scope=all，多 Agent 协作 S7）：不含房间任务与已删除，含已归档。 */
  listReadable(limit: number): SessionRecord[] {
    return this.database
      .prepare(
        [
          "SELECT * FROM sessions",
          "WHERE kind = 'normal' AND state != 'deleted'",
          "ORDER BY last_activity_at DESC, updated_at DESC, id ASC",
          "LIMIT @limit",
        ].join(" "),
      )
      .all<SessionRow>({ limit })
      .map(mapSession);
  }

  listActiveByLastActivity(limit: number): SessionRecord[] {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error("session list limit must be a positive safe integer");
    }
    return this.database
      .prepare(
        [
          "SELECT * FROM sessions",
          // 房间任务会话是隐藏的，不进工作台的「最近会话」。
          "WHERE state IN ('starting', 'active', 'error') AND kind = 'normal'",
          "ORDER BY last_activity_at DESC, updated_at DESC, id ASC",
          "LIMIT @limit",
        ].join(" "),
      )
      .all<SessionRow>({ limit })
      .map(mapSession);
  }

  hasActiveByProject(projectId: string): boolean {
    const row = this.database
      .prepare(
        [
          "SELECT COUNT(*) AS count FROM sessions",
          "WHERE project_id = @projectId",
          "AND state IN ('starting', 'active', 'error')",
        ].join(" "),
      )
      .get<{ count: number }>({ projectId });
    return (row?.count ?? 0) > 0;
  }

  /**
   * expectedVersion 为 null 时后写生效（ADR-0004）；传版本号时沿用旧客户端的比对语义。
   * model / reasoningEffort：undefined = 不改，null = 恢复跟随全局默认。
   */
  update(
    id: string,
    expectedVersion: number | null,
    input: {
      title?: string;
      state?: "active" | "archived";
      approvalMode?: SessionApprovalMode;
      purpose?: SessionPurpose;
      model?: string | null;
      reasoningEffort?: ReasoningEffort | null;
    },
    options: { error?: JsonValue | null; now?: number } = {},
  ): boolean {
    const current = this.getById(id);
    if (!current) {
      return false;
    }
    const now = options.now ?? Date.now();
    const title = input.title ?? current.title;
    const state = input.state ?? current.state;
    // 切到只读时 approval_mode 留着原来的档（只写 read_only）；切到其他档时两列都写。
    const approvalMode = input.approvalMode === undefined || input.approvalMode === "readonly" ? null : input.approvalMode;
    const readOnly = input.approvalMode === undefined ? null : input.approvalMode === "readonly" ? 1 : 0;
    const purpose = input.purpose ?? current.purpose;
    const model = input.model === undefined ? current.model : input.model;
    const reasoningEffort =
      input.reasoningEffort === undefined
        ? current.reasoningEffort
        : input.reasoningEffort;
    const archivedAt = archivedAtForState(current, state, now);
    const error = options.error === undefined ? current.error : options.error;
    return (
      this.database
        .prepare(
          [
            "UPDATE sessions SET",
            // 改名只来自人（会话头、列表里改名）：记为人改的名，之后自动命名不再碰（R2）。
            `title = @title,${input.title === undefined ? "" : " title_source = 'user',"} state = @state, purpose = @purpose,${approvalMode === null ? "" : " approval_mode = @approvalMode,"}${readOnly === null ? "" : " read_only = @readOnly,"}`,
            "model = @model, reasoning_effort = @reasoningEffort, updated_at = @now,",
            "last_activity_at = @now, archived_at = @archivedAt,",
            "deleted_at = NULL, error_json = @errorJson, version = version + 1",
            // 已删除是终态：后写生效路径不比对版本，也不能把并发删除的会话写回活动。
            "WHERE id = @id AND state <> 'deleted' AND (@expectedVersion IS NULL OR version = @expectedVersion)",
          ].join(" "),
        )
        .run({
          id,
          expectedVersion,
          title,
          state,
          ...(approvalMode === null ? {} : { approvalMode }),
          ...(readOnly === null ? {} : { readOnly }),
          purpose,
          model,
          reasoningEffort,
          now,
          archivedAt,
          errorJson: error === null ? null : serializeJson(error),
        }).changes === 1
    );
  }

  /**
   * 自动命名（需求「会话自动命名」）：标题来源还在 from 里时才写（人改过名、已有 Agent 起的名就不写，R2、R3）。
   * 派生数据：不改版本号、更新时间与最后活动时间（R5）。返回是否写入。
   */
  setAutoTitle(id: string, title: string, source: "first_message" | "agent", from: readonly SessionTitleSource[]): boolean {
    if (from.length === 0) return false;
    const allowed = from.map((_, index) => `@from${String(index)}`).join(", ");
    return (
      this.database
        .prepare(`UPDATE sessions SET title = @title, title_source = @source WHERE id = @id AND state <> 'deleted' AND title_source IN (${allowed})`)
        .run({ id, title, source, ...Object.fromEntries(from.map((value, index) => [`from${String(index)}`, value])) }).changes === 1
    );
  }

  /** 记一次向 Agent 要名字（R3）。派生数据：不改版本号与时间。 */
  countTitleAttempt(id: string): void {
    this.database.prepare("UPDATE sessions SET title_attempts = title_attempts + 1 WHERE id = @id").run({ id });
  }

  /** 还等着自动命名的普通会话（标题来源 default / first_message，不含已删除），最近活动的在前；启动补名用。 */
  listAwaitingTitle(limit: number): SessionRecord[] {
    return this.database
      .prepare(
        [
          "SELECT * FROM sessions",
          "WHERE kind = 'normal' AND state <> 'deleted' AND title_source IN ('default', 'first_message')",
          "ORDER BY last_activity_at DESC, updated_at DESC, id ASC",
          "LIMIT @limit",
        ].join(" "),
      )
      .all<SessionRow>({ limit })
      .map(mapSession);
  }

  /** 记下开场说明里注入的项目 AI 规范版本（建线程、重建线程、用户应用新版本时）。不改会话版本号与活动时间。 */
  setRulesVersion(sessionId: string, rulesVersion: number | null): void {
    this.database.prepare("UPDATE sessions SET rules_version = @rulesVersion WHERE id = @sessionId").run({ sessionId, rulesVersion });
  }

  /** 记下开场说明里带了哪些项目知识（JSON；建线程、重建线程时）。不改会话版本号与活动时间。 */
  setOpeningSummary(sessionId: string, summary: string | null): void {
    this.database.prepare("UPDATE sessions SET opening_summary = @summary WHERE id = @sessionId").run({ sessionId, summary });
  }

  /** 开场说明里带了哪些项目知识（JSON 原文，几 KB 之内）；没有记录为 null。接口上只有会话详情带它，会话列表的数据里没有。 */
  openingSummary(sessionId: string): string | null {
    const row = this.database.prepare("SELECT opening_summary FROM sessions WHERE id = @sessionId").get<{ opening_summary: string | null }>({ sessionId });
    return row?.opening_summary ?? null;
  }

  /**
   * 分工（主理与执行 4.12）：lead 且有执行 Agent 才算主理 + 执行，否则存为单独做。
   * briefState：中途切换时下一条消息要附的说明（undefined = 不动）。不改会话版本号与活动时间。
   */
  setWorkMode(sessionId: string, workMode: "solo" | "lead", workerAgentIds: readonly string[], briefState?: "pending_on" | "pending_off" | null): void {
    const lead = workMode === "lead" && workerAgentIds.length > 0;
    this.database
      .prepare(
        briefState === undefined
          ? "UPDATE sessions SET work_mode = @workMode, worker_agents_json = @workers WHERE id = @sessionId"
          : "UPDATE sessions SET work_mode = @workMode, worker_agents_json = @workers, lead_brief_state = @briefState WHERE id = @sessionId",
      )
      .run({
        sessionId,
        workMode: lead ? "lead" : null,
        workers: lead ? JSON.stringify([...new Set(workerAgentIds)]) : null,
        ...(briefState === undefined ? {} : { briefState }),
      });
  }

  /** 主理说明附给 Agent 之后清掉标记（R26）。 */
  clearLeadBriefState(sessionId: string): void {
    this.database.prepare("UPDATE sessions SET lead_brief_state = NULL WHERE id = @sessionId").run({ sessionId });
  }

  updateState(
    id: string,
    expectedVersion: number,
    state: SessionState,
    options: {
      error?: JsonValue | null;
      now?: number;
    } = {},
  ): boolean {
    const current = this.getById(id);
    if (!current) {
      return false;
    }
    const now = options.now ?? Date.now();
    const archivedAt = archivedAtForState(current, state, now);
    const deletedAt = state === "deleted" ? now : null;
    const error = options.error === undefined ? null : options.error;
    const result = this.database
      .prepare(
        [
          "UPDATE sessions SET",
          "state = @state, updated_at = @now, last_activity_at = @now,",
          "archived_at = @archivedAt, deleted_at = @deletedAt, error_json = @errorJson,",
          "version = version + 1",
          "WHERE id = @id AND version = @expectedVersion",
        ].join(" "),
      )
      .run({
        id,
        expectedVersion,
        state,
        now,
        archivedAt,
        deletedAt,
        errorJson: error === null ? null : serializeJson(error),
      });
    return result.changes === 1;
  }

  touchActivity(id: string, now = Date.now()): void {
    this.database
      .prepare(
        "UPDATE sessions SET last_activity_at = @now, updated_at = @now WHERE id = @id",
      )
      .run({ id, now });
  }

  /**
   * 入账时维护「最后一句话」预览（派生数据，不动 version / updated_at）。只接受更新的
   * 事件序号；同时把最后活动时间推到这句话的时间，助手回复完成也算会话活动。
   */
  recordLastMessage(
    id: string,
    preview: { role: "user" | "assistant"; text: string; seq: number; ts: number },
  ): void {
    this.database
      .prepare(
        [
          "UPDATE sessions SET",
          "last_message_role = @role, last_message_text = @text, last_message_seq = @seq,",
          "last_activity_at = MAX(COALESCE(last_activity_at, 0), @ts)",
          "WHERE id = @id AND (last_message_seq IS NULL OR last_message_seq < @seq)",
        ].join(" "),
      )
      .run({ id, role: preview.role, text: preview.text, seq: preview.seq, ts: preview.ts });
  }
}

function archivedAtForState(
  current: SessionRecord,
  state: SessionState,
  now: number,
): number | null {
  if (state !== "archived") return null;
  return current.state === "archived" ? current.archivedAt : now;
}

function storedMode(mode: SessionApprovalMode, fallback: StoredApprovalMode): StoredApprovalMode {
  return mode === "readonly" ? fallback : mode;
}

export function mapSession(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    state: row.state,
    purpose: row.purpose,
    approvalMode: row.read_only === 1 ? "readonly" : row.approval_mode,
    kind: row.kind === "room_task" ? "room_task" : "normal",
    locale: row.locale === "en" ? "en" : "zh-CN",
    agentId: row.agent_id ?? "codex",
    model: row.model,
    reasoningEffort: isReasoningEffort(row.reasoning_effort)
      ? row.reasoning_effort
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastOpenedAt: row.last_opened_at,
    lastActivityAt: row.last_activity_at,
    archivedAt: row.archived_at,
    deletedAt: row.deleted_at,
    error: row.error_json ? parseJson(row.error_json) : null,
    version: row.version,
    parentSessionId: row.parent_session_id ?? null,
    rootSessionId: row.root_session_id ?? null,
    relation: isRelation(row.relation) ? row.relation : null,
    workspacePath: row.workspace_path ?? null,
    rulesVersion: row.rules_version ?? null,
    lastMessageSeq: row.last_message_seq ?? null,
    titleSource: isTitleSource(row.title_source) ? row.title_source : "given",
    titleAttempts: row.title_attempts ?? 0,
    workMode: row.work_mode === "lead" ? "lead" : null,
    workerAgentIds: workerAgents(row.worker_agents_json),
    leadBriefState: row.lead_brief_state === "pending_on" || row.lead_brief_state === "pending_off" ? row.lead_brief_state : null,
  };
}

function workerAgents(json: string | null | undefined): string[] {
  if (json === null || json === undefined) return [];
  const value = parseJson(json);
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function isTitleSource(value: string | undefined): value is SessionTitleSource {
  return value === "default" || value === "first_message" || value === "agent" || value === "user" || value === "given";
}

function isRelation(value: string | null | undefined): value is SessionRelation {
  return value === "delegate" || value === "continue" || value === "review" || value === "trial";
}

function requireSession(
  session: SessionRecord | null,
  id: string,
): SessionRecord {
  if (!session) {
    throw new Error("session was not persisted: " + id);
  }
  return session;
}
