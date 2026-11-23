import { randomUUID } from "node:crypto";
import type {
  DelegationIssueDto,
  DelegationRecordFactsDto,
  DelegationTaskType,
  DelegationVerdict,
  ProfileEntryKind,
  ProfileEntrySource,
  ProfileEntryStatus,
  SupervisionTier,
  WorkMode,
} from "@suduo/client-contracts";
import type { DatabasePort } from "../database-port.js";

/** 委派记录（迁移 036 `delegation_records`，主理与执行 4.6）：不引用会话，发起会话删了照留。 */
export interface DelegationRecordRow {
  id: string;
  agentId: string;
  modelKey: string;
  reasoningEffort: string | null;
  agentVersion: string | null;
  projectId: string | null;
  projectName: string | null;
  requirementLabel: string | null;
  sessionTitle: string | null;
  task: string;
  taskType: DelegationTaskType;
  dirMode: "shared" | "worktree";
  verdict: DelegationVerdict;
  verdictBy: "agent" | "user";
  reworkRounds: number;
  issues: DelegationIssueDto[];
  facts: DelegationRecordFactsDto | null;
  durationMs: number | null;
  additions: number;
  deletions: number;
  excluded: boolean;
  redoOf: string | null;
  createdAt: number;
  decidedAt: number;
}

export interface ProfileRow {
  id: string;
  agentId: string;
  modelKey: string;
  inheritedFrom: string | null;
  createdAt: number;
}

export interface ProfileEntryRow {
  id: string;
  profileId: string;
  kind: ProfileEntryKind;
  taskType: DelegationTaskType | null;
  tier: SupervisionTier | null;
  content: string;
  projectId: string | null;
  source: ProfileEntrySource;
  status: ProfileEntryStatus;
  pinned: boolean;
  evidence: string[];
  /** 内容是谁写的（迁移 038）：`user` 的条目主理 Agent 只能提建议（R11 / R25）。 */
  owner: "user" | "lead";
  /** 这条针对哪几类问题（判断「对应问题有没有再出现」）。 */
  categories: string[];
  /** 人点了「让它试一次」的时间；没点为 null。 */
  trialAt: number | null;
  /** 从上一个模型的哪一条带过来的。 */
  inheritedEntry: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 条目历史的一行（迁移 038）：before 为 null 表示这次是新建。 */
export interface EntryHistoryRow {
  id: string;
  entryId: string;
  profileId: string;
  action: "create" | "update" | "retire" | "restore" | "status" | "inherit";
  actor: "user" | "lead" | "system";
  before: EntrySnapshot | null;
  after: EntrySnapshot;
  sessionId: string | null;
  note: string | null;
  createdAt: number;
}

/** 历史里记下的条目样子（只记会变的几项）。 */
export interface EntrySnapshot {
  content: string;
  tier: SupervisionTier | null;
  status: ProfileEntryStatus;
  source: ProfileEntrySource;
  owner: "user" | "lead";
  pinned: boolean;
  projectId: string | null;
  evidence: string[];
  categories: string[];
}

/** 主理 Agent 对人写的、钉住的条目留的修改建议（迁移 038）。 */
export interface SuggestionRow {
  id: string;
  entryId: string;
  profileId: string;
  action: "update" | "retire";
  content: string | null;
  tier: SupervisionTier | null;
  reason: string;
  evidence: string[];
  status: "pending" | "accepted" | "ignored";
  sessionId: string | null;
  createdAt: number;
  decidedAt: number | null;
}

interface RecordSql {
  id: string;
  agent_id: string;
  model_key: string;
  reasoning_effort: string | null;
  agent_version: string | null;
  project_id: string | null;
  project_name: string | null;
  requirement_label: string | null;
  session_title: string | null;
  task: string;
  task_type: string;
  dir_mode: "shared" | "worktree";
  verdict: DelegationVerdict;
  verdict_by: "agent" | "user";
  rework_rounds: number;
  issues_json: string;
  facts_json: string | null;
  duration_ms: number | null;
  additions: number;
  deletions: number;
  excluded: number;
  redo_of: string | null;
  created_at: number;
  decided_at: number;
}

interface EntrySql {
  id: string;
  profile_id: string;
  kind: ProfileEntryKind;
  task_type: string | null;
  tier: SupervisionTier | null;
  content: string;
  project_id: string | null;
  source: ProfileEntrySource;
  status: ProfileEntryStatus;
  pinned: number;
  evidence_json: string;
  owner: "user" | "lead";
  categories_json: string;
  trial_at: number | null;
  inherited_entry: string | null;
  created_at: number;
  updated_at: number;
}

/** 委派记录、Agent 画像、项目默认分工（迁移 036，都只在本机，R13）。 */
export class AgentProfileRepository {
  constructor(private readonly database: DatabasePort) {}

  /** 写一行委派记录：同一次委派再下结论就覆盖；「不计入画像」沿用原来的。 */
  upsertRecord(record: Omit<DelegationRecordRow, "excluded">, now = Date.now()): DelegationRecordRow {
    this.database
      .prepare(
        [
          "INSERT INTO delegation_records (id, agent_id, model_key, reasoning_effort, agent_version, project_id, project_name, requirement_label,",
          "session_title, task, task_type, dir_mode, verdict, verdict_by, rework_rounds, issues_json, facts_json, duration_ms, additions, deletions,",
          "redo_of, created_at, decided_at, updated_at)",
          "VALUES (@id, @agentId, @modelKey, @reasoningEffort, @agentVersion, @projectId, @projectName, @requirementLabel,",
          "@sessionTitle, @task, @taskType, @dirMode, @verdict, @verdictBy, @reworkRounds, @issues, @facts, @durationMs, @additions, @deletions,",
          "@redoOf, @createdAt, @decidedAt, @now)",
          // 模型也跟着更新：第一次下结论时子会话可能还没报模型（记的是估计的），之后报上来了要改成实际的。
          "ON CONFLICT(id) DO UPDATE SET model_key = excluded.model_key, reasoning_effort = excluded.reasoning_effort, agent_version = excluded.agent_version,",
          "verdict = excluded.verdict, verdict_by = excluded.verdict_by, rework_rounds = excluded.rework_rounds,",
          "issues_json = excluded.issues_json, facts_json = excluded.facts_json, duration_ms = excluded.duration_ms,",
          "additions = excluded.additions, deletions = excluded.deletions, decided_at = excluded.decided_at, updated_at = excluded.updated_at",
        ].join(" "),
      )
      .run({
        id: record.id,
        agentId: record.agentId,
        modelKey: record.modelKey,
        reasoningEffort: record.reasoningEffort,
        agentVersion: record.agentVersion,
        projectId: record.projectId,
        projectName: record.projectName,
        requirementLabel: record.requirementLabel,
        sessionTitle: record.sessionTitle,
        task: record.task,
        taskType: record.taskType,
        dirMode: record.dirMode,
        verdict: record.verdict,
        verdictBy: record.verdictBy,
        reworkRounds: record.reworkRounds,
        issues: JSON.stringify(record.issues),
        facts: record.facts === null ? null : JSON.stringify(record.facts),
        durationMs: record.durationMs,
        additions: record.additions,
        deletions: record.deletions,
        redoOf: record.redoOf,
        createdAt: record.createdAt,
        decidedAt: record.decidedAt,
        now,
      });
    return this.getRecord(record.id)!;
  }

  getRecord(id: string): DelegationRecordRow | null {
    const row = this.database.prepare("SELECT * FROM delegation_records WHERE id = @id").get<RecordSql>({ id });
    return row ? mapRecord(row) : null;
  }

  /** 按 Agent、模型、任务类型、结论筛（都可不给），新的在前。 */
  listRecords(filter: { agentId?: string; modelKey?: string; taskType?: string; verdict?: string; limit?: number } = {}): DelegationRecordRow[] {
    const where: string[] = [];
    const params: Record<string, string | number> = { limit: Math.min(Math.max(filter.limit ?? 200, 1), 1000) };
    if (filter.agentId !== undefined) {
      where.push("agent_id = @agentId");
      params["agentId"] = filter.agentId;
    }
    if (filter.modelKey !== undefined) {
      where.push("model_key = @modelKey");
      params["modelKey"] = filter.modelKey;
    }
    if (filter.taskType !== undefined) {
      where.push("task_type = @taskType");
      params["taskType"] = filter.taskType;
    }
    if (filter.verdict !== undefined) {
      where.push("verdict = @verdict");
      params["verdict"] = filter.verdict;
    }
    return this.database
      .prepare(`SELECT * FROM delegation_records ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`} ORDER BY decided_at DESC LIMIT @limit`)
      .all<RecordSql>(params)
      .map(mapRecord);
  }

  setRecordExcluded(id: string, excluded: boolean, now = Date.now()): void {
    this.database.prepare("UPDATE delegation_records SET excluded = @excluded, updated_at = @now WHERE id = @id").run({ id, excluded: excluded ? 1 : 0, now });
  }

  setRecordIssues(id: string, issues: readonly DelegationIssueDto[], now = Date.now()): void {
    this.database.prepare("UPDATE delegation_records SET issues_json = @issues, updated_at = @now WHERE id = @id").run({ id, issues: JSON.stringify(issues), now });
  }

  /** 这家 Agent 有记录的模型与条数（不计入画像的不算）。 */
  recordModels(agentId: string): Array<{ modelKey: string; total: number }> {
    return this.database
      .prepare("SELECT model_key AS modelKey, COUNT(*) AS total FROM delegation_records WHERE agent_id = @agentId AND excluded = 0 GROUP BY model_key")
      .all<{ modelKey: string; total: number }>({ agentId });
  }

  /**
   * 这个会话实际用的模型与推理档位：各家运行时自己报的（Codex 的 thread.started / thread.settings-updated，
   * Claude、ACP 的 thread.settings-updated），取最近一次。没报过为 null。
   */
  observedModel(sessionId: string): { model: string; effort: string | null } | null {
    const row = this.database
      .prepare(
        [
          "SELECT COALESCE(json_extract(payload_json, '$.threadSettings.model'), json_extract(payload_json, '$.thread.model')) AS model,",
          "COALESCE(json_extract(payload_json, '$.threadSettings.effort'), json_extract(payload_json, '$.threadSettings.reasoningEffort'), json_extract(payload_json, '$.thread.reasoningEffort')) AS effort",
          "FROM events WHERE session_id = @sessionId AND type IN ('thread.started', 'thread.settings-updated')",
          "AND COALESCE(json_extract(payload_json, '$.threadSettings.model'), json_extract(payload_json, '$.thread.model')) IS NOT NULL",
          "ORDER BY seq DESC LIMIT 1",
        ].join(" "),
      )
      .get<{ model: unknown; effort: unknown }>({ sessionId });
    return row === undefined || typeof row.model !== "string" || row.model === "" ? null : { model: row.model, effort: typeof row.effort === "string" && row.effort !== "" ? row.effort : null };
  }

  /**
   * 这家 Agent 最近几个「跟随默认」的会话里，实际用过的模型（新的在前，取第一个报过的）：
   * 下一次派给它、又不指定模型时，大概率还是这个。
   */
  latestObservedModel(agentId: string): { model: string; effort: string | null } | null {
    const sessions = this.database
      .prepare("SELECT id FROM sessions WHERE COALESCE(agent_id, 'codex') = @agentId AND model IS NULL ORDER BY COALESCE(last_activity_at, created_at) DESC LIMIT 8")
      .all<{ id: string }>({ agentId });
    for (const session of sessions) {
      const observed = this.observedModel(session.id);
      if (observed !== null) return observed;
    }
    return null;
  }

  findProfile(agentId: string, modelKey: string): ProfileRow | null {
    const row = this.database
      .prepare("SELECT id, agent_id AS agentId, model_key AS modelKey, inherited_from AS inheritedFrom, created_at AS createdAt FROM agent_profiles WHERE agent_id = @agentId AND model_key = @modelKey")
      .get<ProfileRow>({ agentId, modelKey });
    return row ?? null;
  }

  /** 这个模型的画像；没有就建一份空的（inheritedFrom = 条目从哪份画像带过来，模型更替时用）。 */
  ensureProfile(agentId: string, modelKey: string, now = Date.now(), inheritedFrom: string | null = null): ProfileRow {
    const existing = this.findProfile(agentId, modelKey);
    if (existing !== null) return existing;
    this.database
      .prepare(
        "INSERT INTO agent_profiles (id, agent_id, model_key, inherited_from, created_at) VALUES (@id, @agentId, @modelKey, @inheritedFrom, @now) ON CONFLICT(agent_id, model_key) DO NOTHING",
      )
      .run({ id: randomUUID(), agentId, modelKey, inheritedFrom, now });
    return this.findProfile(agentId, modelKey)!;
  }

  /** 画像换个模型名（同一个模型之前是按估计的叫法记的）。新名字已经有画像时不动。 */
  renameProfile(id: string, modelKey: string): void {
    this.database.prepare("UPDATE OR IGNORE agent_profiles SET model_key = @modelKey WHERE id = @id").run({ id, modelKey });
  }

  getProfile(id: string): ProfileRow | null {
    const row = this.database
      .prepare("SELECT id, agent_id AS agentId, model_key AS modelKey, inherited_from AS inheritedFrom, created_at AS createdAt FROM agent_profiles WHERE id = @id")
      .get<ProfileRow>({ id });
    return row ?? null;
  }

  /** 这家 Agent 每个模型最后一条委派记录的时间（挑「最近有动静的那份画像」用）。 */
  lastRecordAt(agentId: string): Map<string, number> {
    const rows = this.database
      .prepare("SELECT model_key AS modelKey, MAX(decided_at) AS at FROM delegation_records WHERE agent_id = @agentId GROUP BY model_key")
      .all<{ modelKey: string; at: number }>({ agentId });
    return new Map(rows.map((row) => [row.modelKey, row.at]));
  }

  listProfiles(agentId: string): ProfileRow[] {
    return this.database
      .prepare("SELECT id, agent_id AS agentId, model_key AS modelKey, inherited_from AS inheritedFrom, created_at AS createdAt FROM agent_profiles WHERE agent_id = @agentId ORDER BY created_at ASC")
      .all<ProfileRow>({ agentId });
  }

  listEntries(profileId: string): ProfileEntryRow[] {
    return this.database
      .prepare("SELECT * FROM agent_profile_entries WHERE profile_id = @profileId ORDER BY pinned DESC, updated_at DESC")
      .all<EntrySql>({ profileId })
      .map(mapEntry);
  }

  getEntry(id: string): ProfileEntryRow | null {
    const row = this.database.prepare("SELECT * FROM agent_profile_entries WHERE id = @id").get<EntrySql>({ id });
    return row ? mapEntry(row) : null;
  }

  createEntry(
    input: {
      profileId: string;
      kind: ProfileEntryKind;
      taskType?: DelegationTaskType | null;
      tier?: SupervisionTier | null;
      content: string;
      projectId?: string | null;
      source: ProfileEntrySource;
      /** 不给就按来源：主理 Agent 写的是 lead，其余是 user。 */
      owner?: "user" | "lead";
      status?: ProfileEntryStatus;
      pinned?: boolean;
      evidence?: readonly string[];
      categories?: readonly string[];
      inheritedEntry?: string | null;
    },
    now = Date.now(),
  ): ProfileEntryRow {
    const id = randomUUID();
    this.database
      .prepare(
        [
          "INSERT INTO agent_profile_entries (id, profile_id, kind, task_type, tier, content, project_id, source, status, pinned, evidence_json, owner, categories_json, inherited_entry, created_at, updated_at)",
          "VALUES (@id, @profileId, @kind, @taskType, @tier, @content, @projectId, @source, @status, @pinned, @evidence, @owner, @categories, @inheritedEntry, @now, @now)",
        ].join(" "),
      )
      .run({
        id,
        profileId: input.profileId,
        kind: input.kind,
        taskType: input.taskType ?? null,
        tier: input.tier ?? null,
        content: input.content,
        projectId: input.projectId ?? null,
        source: input.source,
        status: input.status ?? "active",
        pinned: input.pinned === true ? 1 : 0,
        evidence: JSON.stringify(input.evidence ?? []),
        owner: input.owner ?? (input.source === "lead" ? "lead" : "user"),
        categories: JSON.stringify(input.categories ?? []),
        inheritedEntry: input.inheritedEntry ?? null,
        now,
      });
    return this.getEntry(id)!;
  }

  updateEntry(
    id: string,
    patch: Partial<Pick<ProfileEntryRow, "content" | "projectId" | "pinned" | "status" | "tier" | "source" | "owner" | "evidence" | "categories" | "trialAt">>,
    now = Date.now(),
  ): ProfileEntryRow | null {
    const current = this.getEntry(id);
    if (current === null) return null;
    const next = { ...current, ...patch };
    this.database
      .prepare(
        [
          "UPDATE agent_profile_entries SET content = @content, project_id = @projectId, pinned = @pinned, status = @status, tier = @tier, source = @source,",
          "owner = @owner, evidence_json = @evidence, categories_json = @categories, trial_at = @trialAt, updated_at = @now WHERE id = @id",
        ].join(" "),
      )
      .run({
        id,
        content: next.content,
        projectId: next.projectId,
        pinned: next.pinned ? 1 : 0,
        status: next.status,
        tier: next.tier,
        source: next.source,
        owner: next.owner,
        evidence: JSON.stringify(next.evidence),
        categories: JSON.stringify(next.categories),
        trialAt: next.trialAt,
        now,
      });
    return this.getEntry(id);
  }

  /** 只改「待试」的时间：不动更新时间（它不是内容变化，也不该打乱「之后的委派」从哪算起）。 */
  setTrial(id: string, trialAt: number | null): void {
    this.database.prepare("UPDATE agent_profile_entries SET trial_at = @trialAt WHERE id = @id").run({ id, trialAt });
  }

  /** 某类任务现在的档位条目（一类一条，取最新的）。 */
  tierEntry(profileId: string, taskType: DelegationTaskType): ProfileEntryRow | null {
    const row = this.database
      .prepare("SELECT * FROM agent_profile_entries WHERE profile_id = @profileId AND kind = 'tier' AND task_type = @taskType ORDER BY updated_at DESC LIMIT 1")
      .get<EntrySql>({ profileId, taskType });
    return row ? mapEntry(row) : null;
  }

  addHistory(input: Omit<EntryHistoryRow, "id" | "createdAt">, now = Date.now()): void {
    this.database
      .prepare(
        [
          "INSERT INTO agent_profile_entry_history (id, entry_id, profile_id, action, actor, before_json, after_json, session_id, note, created_at)",
          "VALUES (@id, @entryId, @profileId, @action, @actor, @before, @after, @sessionId, @note, @now)",
        ].join(" "),
      )
      .run({
        id: randomUUID(),
        entryId: input.entryId,
        profileId: input.profileId,
        action: input.action,
        actor: input.actor,
        before: input.before === null ? null : JSON.stringify(input.before),
        after: JSON.stringify(input.after),
        sessionId: input.sessionId,
        note: input.note,
        now,
      });
  }

  /** 一条条目的历史，新的在前。 */
  listHistory(entryId: string, limit = 50): EntryHistoryRow[] {
    return this.database
      .prepare("SELECT * FROM agent_profile_entry_history WHERE entry_id = @entryId ORDER BY created_at DESC, rowid DESC LIMIT @limit")
      .all<HistorySql>({ entryId, limit })
      .map(mapHistory);
  }

  getHistory(id: string): EntryHistoryRow | null {
    const row = this.database.prepare("SELECT * FROM agent_profile_entry_history WHERE id = @id").get<HistorySql>({ id });
    return row ? mapHistory(row) : null;
  }

  createSuggestion(input: Omit<SuggestionRow, "id" | "status" | "createdAt" | "decidedAt">, now = Date.now()): SuggestionRow {
    const id = randomUUID();
    this.database
      .prepare(
        [
          "INSERT INTO agent_profile_suggestions (id, entry_id, profile_id, action, content, tier, reason, evidence_json, status, session_id, created_at)",
          "VALUES (@id, @entryId, @profileId, @action, @content, @tier, @reason, @evidence, 'pending', @sessionId, @now)",
        ].join(" "),
      )
      .run({
        id,
        entryId: input.entryId,
        profileId: input.profileId,
        action: input.action,
        content: input.content,
        tier: input.tier,
        reason: input.reason,
        evidence: JSON.stringify(input.evidence),
        sessionId: input.sessionId,
        now,
      });
    return this.getSuggestion(id)!;
  }

  getSuggestion(id: string): SuggestionRow | null {
    const row = this.database.prepare("SELECT * FROM agent_profile_suggestions WHERE id = @id").get<SuggestionSql>({ id });
    return row ? mapSuggestion(row) : null;
  }

  /** 这份画像里还没处理的建议，旧的在前。 */
  pendingSuggestions(profileId: string): SuggestionRow[] {
    return this.database
      .prepare("SELECT * FROM agent_profile_suggestions WHERE profile_id = @profileId AND status = 'pending' ORDER BY created_at ASC")
      .all<SuggestionSql>({ profileId })
      .map(mapSuggestion);
  }

  decideSuggestion(id: string, status: "accepted" | "ignored", now = Date.now()): void {
    this.database.prepare("UPDATE agent_profile_suggestions SET status = @status, decided_at = @now WHERE id = @id").run({ id, status, now });
  }

  projectWorkMode(projectId: string): { workMode: WorkMode; workerAgentIds: string[] } | null {
    const row = this.database
      .prepare("SELECT work_mode AS workMode, worker_agents_json AS workers FROM project_work_modes WHERE project_id = @projectId")
      .get<{ workMode: WorkMode; workers: string }>({ projectId });
    return row === undefined ? null : { workMode: row.workMode, workerAgentIds: strings(row.workers) };
  }

  setProjectWorkMode(projectId: string, workMode: WorkMode, workerAgentIds: readonly string[], now = Date.now()): void {
    this.database
      .prepare(
        [
          "INSERT INTO project_work_modes (project_id, work_mode, worker_agents_json, updated_at) VALUES (@projectId, @workMode, @workers, @now)",
          "ON CONFLICT(project_id) DO UPDATE SET work_mode = excluded.work_mode, worker_agents_json = excluded.worker_agents_json, updated_at = excluded.updated_at",
        ].join(" "),
      )
      .run({ projectId, workMode, workers: JSON.stringify([...new Set(workerAgentIds)]), now });
  }
}

function mapRecord(row: RecordSql): DelegationRecordRow {
  return {
    id: row.id,
    agentId: row.agent_id,
    modelKey: row.model_key,
    reasoningEffort: row.reasoning_effort,
    agentVersion: row.agent_version,
    projectId: row.project_id,
    projectName: row.project_name,
    requirementLabel: row.requirement_label,
    sessionTitle: row.session_title,
    task: row.task,
    taskType: row.task_type as DelegationTaskType,
    dirMode: row.dir_mode,
    verdict: row.verdict,
    verdictBy: row.verdict_by,
    reworkRounds: row.rework_rounds,
    issues: JSON.parse(row.issues_json) as DelegationIssueDto[],
    facts: row.facts_json === null ? null : (JSON.parse(row.facts_json) as DelegationRecordFactsDto),
    durationMs: row.duration_ms,
    additions: row.additions,
    deletions: row.deletions,
    excluded: row.excluded === 1,
    redoOf: row.redo_of,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

function mapEntry(row: EntrySql): ProfileEntryRow {
  return {
    id: row.id,
    profileId: row.profile_id,
    kind: row.kind,
    taskType: row.task_type as DelegationTaskType | null,
    tier: row.tier,
    content: row.content,
    projectId: row.project_id,
    source: row.source,
    status: row.status,
    pinned: row.pinned === 1,
    evidence: strings(row.evidence_json),
    owner: row.owner,
    categories: strings(row.categories_json),
    trialAt: row.trial_at,
    inheritedEntry: row.inherited_entry,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 条目现在的样子（记历史用）。 */
export function snapshotOf(entry: ProfileEntryRow): EntrySnapshot {
  return {
    content: entry.content,
    tier: entry.tier,
    status: entry.status,
    source: entry.source,
    owner: entry.owner,
    pinned: entry.pinned,
    projectId: entry.projectId,
    evidence: entry.evidence,
    categories: entry.categories,
  };
}

interface HistorySql {
  id: string;
  entry_id: string;
  profile_id: string;
  action: EntryHistoryRow["action"];
  actor: EntryHistoryRow["actor"];
  before_json: string | null;
  after_json: string;
  session_id: string | null;
  note: string | null;
  created_at: number;
}

function mapHistory(row: HistorySql): EntryHistoryRow {
  return {
    id: row.id,
    entryId: row.entry_id,
    profileId: row.profile_id,
    action: row.action,
    actor: row.actor,
    before: row.before_json === null ? null : (JSON.parse(row.before_json) as EntrySnapshot),
    after: JSON.parse(row.after_json) as EntrySnapshot,
    sessionId: row.session_id,
    note: row.note,
    createdAt: row.created_at,
  };
}

interface SuggestionSql {
  id: string;
  entry_id: string;
  profile_id: string;
  action: SuggestionRow["action"];
  content: string | null;
  tier: SupervisionTier | null;
  reason: string;
  evidence_json: string;
  status: SuggestionRow["status"];
  session_id: string | null;
  created_at: number;
  decided_at: number | null;
}

function mapSuggestion(row: SuggestionSql): SuggestionRow {
  return {
    id: row.id,
    entryId: row.entry_id,
    profileId: row.profile_id,
    action: row.action,
    content: row.content,
    tier: row.tier,
    reason: row.reason,
    evidence: strings(row.evidence_json),
    status: row.status,
    sessionId: row.session_id,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

function strings(json: string): string[] {
  const value: unknown = JSON.parse(json);
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
