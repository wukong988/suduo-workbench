import { randomUUID } from "node:crypto";
import type {
  DelegationBriefDto,
  DelegationFactsDto,
  DelegationIssueDto,
  DelegationResultDto,
  DelegationStatus,
  DelegationSubmissionDto,
  DelegationVerdict,
  SessionDelegationSummaryDto,
} from "@suduo/client-contracts";
import type { DatabasePort } from "../database-port.js";
import { parseJson, serializeJson } from "./repository-json.js";

/** 委派（迁移 023 `delegations`，多 Agent 协作 S8；迁移 036 加验收相关的列，主理与执行）。 */
export interface DelegationRecord {
  id: string;
  parentSessionId: string;
  childSessionId: string | null;
  agentId: string;
  task: string;
  origin: "agent" | "user";
  status: DelegationStatus;
  autoHandback: boolean;
  delivered: boolean;
  result: DelegationResultDto | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  /** 以下为迁移 036（主理与执行）：派工单、派工须知与模型、交回单、核实结果、验收结论与问题、返工轮数、重派自。 */
  brief: DelegationBriefDto | null;
  notice: string[];
  modelKey: string | null;
  reasoningEffort: string | null;
  agentVersion: string | null;
  submission: DelegationSubmissionDto | null;
  facts: DelegationFactsDto | null;
  verdict: DelegationVerdict | null;
  verdictBy: "agent" | "user" | null;
  verdictAt: number | null;
  verdictNote: string | null;
  issues: DelegationIssueDto[];
  reworkRounds: number;
  redoOf: string | null;
  /** 以下为迁移 037（独立工作目录）。 */
  workspace: DelegationWorkspaceRecord | null;
  merge: DelegationMergeRecord | null;
}

/** 委派在哪个目录做（迁移 037）。同目录也记一条（mode = shared，其余为空），老委派为 null。 */
export interface DelegationWorkspaceRecord {
  mode: "shared" | "isolated";
  /** 发起会话所在仓库的根（合回、撤回都在这里做）。 */
  root: string | null;
  /** SuDuo 建的 git worktree（整个仓库的一份检出）。 */
  path: string | null;
  /** 发起会话的目录在仓库里的相对位置（就是仓库根时为空串）；执行方落在工作目录里的同一个位置。 */
  subdir?: string | null;
  branch: string | null;
  /** 派工那一刻发起会话目录的快照（提交对象）：量改动、给人看的 diff 都拿它当起点。 */
  base: string | null;
  /** 上一次合回时合到了哪（提交对象）：之后又做了一轮再合回，补丁从这里起算，不重复合。没合回过为 null。 */
  mergedTip: string | null;
  /** 工作目录还在不在。 */
  present: boolean;
  /** 要了独立目录却没建成时的说明。 */
  note: string | null;
}

/** 合回的情况（迁移 037）。 */
export interface DelegationMergeRecord {
  state: "merged" | "conflict" | "manual" | "reverted";
  at: number;
  files: number;
  conflicts: string[];
  message: string | null;
  /** 这次合回用的补丁文件（撤回、询问档手动合回时用）；不给界面。 */
  patchPath: string | null;
  /** 检查通过了、应用到一半才失败：发起目录可能已经改了一部分。 */
  partial?: boolean;
  /** 这次合回之前的 mergedTip（撤回时改回去）。 */
  previousTip: string | null;
}

interface DelegationRow {
  id: string;
  parent_session_id: string;
  child_session_id: string | null;
  agent_id: string;
  task: string;
  origin: "agent" | "user";
  status: DelegationStatus;
  auto_handback: number;
  delivered: number;
  result_json: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
  brief_json?: string | null;
  notice_json?: string | null;
  model_key?: string | null;
  reasoning_effort?: string | null;
  agent_version?: string | null;
  submission_json?: string | null;
  facts_json?: string | null;
  verdict?: DelegationVerdict | null;
  verdict_by?: "agent" | "user" | null;
  verdict_at?: number | null;
  verdict_note?: string | null;
  issues_json?: string | null;
  rework_rounds?: number;
  redo_of?: string | null;
  workspace_json?: string | null;
  merge_json?: string | null;
}

type Patch = Partial<
  Pick<
    DelegationRecord,
    | "childSessionId"
    | "status"
    | "delivered"
    | "result"
    | "error"
    | "finishedAt"
    | "submission"
    | "facts"
    | "verdict"
    | "verdictBy"
    | "verdictAt"
    | "verdictNote"
    | "issues"
    | "reworkRounds"
    | "modelKey"
    | "reasoningEffort"
    | "workspace"
    | "merge"
  >
>;

export class DelegationRepository {
  constructor(private readonly database: DatabasePort) {}

  create(input: {
    parentSessionId: string;
    agentId: string;
    task: string;
    origin: "agent" | "user";
    autoHandback: boolean;
    brief?: DelegationBriefDto | null;
    notice?: readonly string[];
    modelKey?: string | null;
    reasoningEffort?: string | null;
    agentVersion?: string | null;
    redoOf?: string | null;
    now?: number;
  }): DelegationRecord {
    const id = randomUUID();
    const now = input.now ?? Date.now();
    this.database
      .prepare(
        [
          "INSERT INTO delegations (id, parent_session_id, agent_id, task, origin, status, auto_handback, created_at, updated_at,",
          "brief_json, notice_json, model_key, reasoning_effort, agent_version, redo_of)",
          "VALUES (@id, @parentSessionId, @agentId, @task, @origin, 'queued', @autoHandback, @now, @now,",
          "@brief, @notice, @modelKey, @reasoningEffort, @agentVersion, @redoOf)",
        ].join(" "),
      )
      .run({
        id,
        parentSessionId: input.parentSessionId,
        agentId: input.agentId,
        task: input.task,
        origin: input.origin,
        autoHandback: input.autoHandback ? 1 : 0,
        now,
        brief: input.brief === undefined || input.brief === null ? null : serializeJson(input.brief as never),
        notice: input.notice === undefined || input.notice.length === 0 ? null : JSON.stringify(input.notice),
        modelKey: input.modelKey ?? null,
        reasoningEffort: input.reasoningEffort ?? null,
        agentVersion: input.agentVersion ?? null,
        redoOf: input.redoOf ?? null,
      });
    return this.require(id);
  }

  getById(id: string): DelegationRecord | null {
    const row = this.database.prepare("SELECT * FROM delegations WHERE id = @id").get<DelegationRow>({ id });
    return row ? mapRow(row) : null;
  }

  getByChild(childSessionId: string): DelegationRecord | null {
    const row = this.database
      .prepare("SELECT * FROM delegations WHERE child_session_id = @childSessionId ORDER BY created_at DESC LIMIT 1")
      .get<DelegationRow>({ childSessionId });
    return row ? mapRow(row) : null;
  }

  listByParent(parentSessionId: string): DelegationRecord[] {
    return this.database
      .prepare("SELECT * FROM delegations WHERE parent_session_id = @parentSessionId ORDER BY created_at ASC")
      .all<DelegationRow>({ parentSessionId })
      .map(mapRow);
  }

  /** 一页会话的委派摘要（主理会话成员栏 R2）：只有派过工的会话出现在结果里。 */
  summarizeByParents(parentIds: readonly string[]): Map<string, SessionDelegationSummaryDto> {
    const unique = [...new Set(parentIds)];
    if (unique.length === 0) return new Map();
    const parameters: Record<string, string> = {};
    const placeholders = unique.map((parentId, index) => {
      const name = `parentId${String(index)}`;
      parameters[name] = parentId;
      return `@${name}`;
    });
    const rows = this.database
      .prepare(
        [
          "SELECT parent_session_id, agent_id, status, verdict, model_key FROM delegations",
          `WHERE parent_session_id IN (${placeholders.join(", ")})`,
          "ORDER BY created_at ASC, rowid ASC",
        ].join(" "),
      )
      .all<{
        parent_session_id: string;
        agent_id: string;
        status: DelegationStatus;
        verdict: DelegationVerdict | null;
        model_key: string | null;
      }>(parameters);
    const summaries = new Map<string, { agents: Set<string>; running: number; awaiting: number }>();
    for (const row of rows) {
      let entry = summaries.get(row.parent_session_id);
      if (entry === undefined) {
        entry = { agents: new Set(), running: 0, awaiting: 0 };
        summaries.set(row.parent_session_id, entry);
      }
      entry.agents.add(row.agent_id);
      if (row.status === "queued" || row.status === "running") {
        entry.running += 1;
      } else if (row.status === "completed" && row.verdict === null && row.model_key !== null && row.model_key !== "") {
        entry.awaiting += 1;
      }
    }
    return new Map(
      [...summaries.entries()].map(([parentId, entry]) => [
        parentId,
        { agentIds: [...entry.agents], running: entry.running, awaiting: entry.awaiting },
      ]),
    );
  }

  /** 还没结束的（排队中、运行中）：本机服务启动时收尾。 */
  listUnfinished(): DelegationRecord[] {
    return this.database
      .prepare("SELECT * FROM delegations WHERE status IN ('queued', 'running') ORDER BY created_at ASC")
      .all<DelegationRow>()
      .map(mapRow);
  }

  /** 已完成交回、尚未下验收结论的委派（AttentionService 启动恢复用）。 */
  listAwaitingVerdict(limit = 100): DelegationRecord[] {
    return this.database
      .prepare(
        "SELECT * FROM delegations WHERE status = 'completed' AND verdict IS NULL " +
          "ORDER BY COALESCE(finished_at, updated_at) DESC LIMIT @limit",
      )
      .all<DelegationRow>({ limit })
      .map(mapRow);
  }

  update(id: string, patch: Patch, now = Date.now()): DelegationRecord {
    const current = this.require(id);
    const next = { ...current, ...patch };
    this.database
      .prepare(
        [
          "UPDATE delegations SET child_session_id = @childSessionId, status = @status, delivered = @delivered,",
          "result_json = @result, error = @error, finished_at = @finishedAt, submission_json = @submission, facts_json = @facts,",
          "verdict = @verdict, verdict_by = @verdictBy, verdict_at = @verdictAt, verdict_note = @verdictNote,",
          "issues_json = @issues, rework_rounds = @reworkRounds, model_key = @modelKey, reasoning_effort = @reasoningEffort,",
          "workspace_json = @workspace, merge_json = @merge, updated_at = @now WHERE id = @id",
        ].join(" "),
      )
      .run({
        id,
        childSessionId: next.childSessionId,
        status: next.status,
        delivered: next.delivered ? 1 : 0,
        result: next.result === null ? null : serializeJson(next.result as never),
        error: next.error,
        finishedAt: next.finishedAt,
        submission: next.submission === null ? null : serializeJson(next.submission as never),
        facts: next.facts === null ? null : serializeJson(next.facts as never),
        verdict: next.verdict,
        verdictBy: next.verdictBy,
        verdictAt: next.verdictAt,
        verdictNote: next.verdictNote,
        issues: next.issues.length === 0 ? null : serializeJson(next.issues as never),
        reworkRounds: next.reworkRounds,
        modelKey: next.modelKey,
        reasoningEffort: next.reasoningEffort,
        workspace: next.workspace === null ? null : JSON.stringify(next.workspace),
        merge: next.merge === null ? null : JSON.stringify(next.merge),
        now,
      });
    return this.require(id);
  }

  /** 登记 SuDuo 为委派建的分支（迁移 037 `delegation_branches`，R22）。 */
  registerBranch(input: { id: string; projectId: string; root: string; path: string; branch: string; base: string; agentId: string; task: string }, now = Date.now()): void {
    this.database
      .prepare(
        [
          "INSERT INTO delegation_branches (id, project_id, root, path, branch, base, agent_id, task, state, merged, created_at, updated_at)",
          "VALUES (@id, @projectId, @root, @path, @branch, @base, @agentId, @task, 'active', 0, @now, @now)",
          "ON CONFLICT(id) DO UPDATE SET state = 'active', updated_at = excluded.updated_at",
        ].join(" "),
      )
      .run({ ...input, now });
  }

  updateBranch(id: string, patch: { state?: DelegationBranchRecord["state"]; merged?: boolean }, now = Date.now()): void {
    const current = this.getBranch(id);
    if (current === null) return;
    this.database
      .prepare("UPDATE delegation_branches SET state = @state, merged = @merged, updated_at = @now WHERE id = @id")
      .run({ id, state: patch.state ?? current.state, merged: (patch.merged ?? current.merged) ? 1 : 0, now });
  }

  getBranch(id: string): DelegationBranchRecord | null {
    const row = this.database.prepare("SELECT * FROM delegation_branches WHERE id = @id").get<BranchRow>({ id });
    return row ? mapBranch(row) : null;
  }

  /** 登记过的全部分支名（含已经删掉的）：新委派起名时避开，旧委派还记着的名字不会指到别人的分支上。 */
  branchNames(): string[] {
    return this.database
      .prepare("SELECT DISTINCT branch FROM delegation_branches")
      .all<{ branch: string }>()
      .map((row) => row.branch);
  }

  /** 还在的分支（没删的），新的在前。 */
  listBranches(): DelegationBranchRecord[] {
    return this.database.prepare("SELECT * FROM delegation_branches WHERE state != 'deleted' ORDER BY updated_at DESC").all<BranchRow>().map(mapBranch);
  }

  private require(id: string): DelegationRecord {
    const record = this.getById(id);
    if (record === null) throw new Error("delegation was not persisted: " + id);
    return record;
  }
}

function mapRow(row: DelegationRow): DelegationRecord {
  return {
    id: row.id,
    parentSessionId: row.parent_session_id,
    childSessionId: row.child_session_id,
    agentId: row.agent_id,
    task: row.task,
    origin: row.origin,
    status: row.status,
    autoHandback: row.auto_handback === 1,
    delivered: row.delivered === 1,
    result: row.result_json === null ? null : (parseJson(row.result_json) as unknown as DelegationResultDto),
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
    brief: json<DelegationBriefDto>(row.brief_json),
    notice: json<string[]>(row.notice_json) ?? [],
    modelKey: row.model_key ?? null,
    reasoningEffort: row.reasoning_effort ?? null,
    agentVersion: row.agent_version ?? null,
    submission: json<DelegationSubmissionDto>(row.submission_json),
    facts: json<DelegationFactsDto>(row.facts_json),
    verdict: row.verdict ?? null,
    verdictBy: row.verdict_by ?? null,
    verdictAt: row.verdict_at ?? null,
    verdictNote: row.verdict_note ?? null,
    issues: json<DelegationIssueDto[]>(row.issues_json) ?? [],
    reworkRounds: row.rework_rounds ?? 0,
    redoOf: row.redo_of ?? null,
    workspace: json<DelegationWorkspaceRecord>(row.workspace_json),
    merge: json<DelegationMergeRecord>(row.merge_json),
  };
}

export interface DelegationBranchRecord {
  id: string;
  projectId: string;
  root: string;
  path: string;
  branch: string;
  base: string;
  agentId: string;
  task: string;
  state: "active" | "saved" | "deleted";
  merged: boolean;
  createdAt: number;
  updatedAt: number;
}

interface BranchRow {
  id: string;
  project_id: string;
  root: string;
  path: string;
  branch: string;
  base: string;
  agent_id: string;
  task: string;
  state: DelegationBranchRecord["state"];
  merged: number;
  created_at: number;
  updated_at: number;
}

function mapBranch(row: BranchRow): DelegationBranchRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    root: row.root,
    path: row.path,
    branch: row.branch,
    base: row.base,
    agentId: row.agent_id,
    task: row.task,
    state: row.state,
    merged: row.merged === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function json<T>(text: string | null | undefined): T | null {
  return text === null || text === undefined ? null : (parseJson(text) as unknown as T);
}
