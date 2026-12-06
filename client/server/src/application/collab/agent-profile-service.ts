import {
  DELEGATION_ISSUE_CATEGORIES,
  DELEGATION_TASK_TYPES,
  SUPERVISION_TIERS,
  type AgentProfileDto,
  type AgentProfileEntryDto,
  type AgentProfileStatsDto,
  type CreateProfileEntryRequest,
  type DelegationIssueCategory,
  type DelegationIssueDto,
  type DelegationIssueInput,
  type DelegationRecordDto,
  type DelegationTaskType,
  type DelegationVerdict,
  type Locale,
  type ProfileEntryHistoryDto,
  type ProfileSuggestionDto,
  type ProjectWorkModeDto,
  type SetProfileTierRequest,
  type SupervisionTier,
  type UpdateDelegationRecordRequest,
  type UpdateProfileEntryRequest,
} from "@suduo/client-contracts";
import { randomUUID } from "node:crypto";
import { messagesFor, type ServerMessages } from "../../i18n/messages/index.js";
import {
  snapshotOf,
  type AgentProfileRepository,
  type DelegationRecordRow,
  type EntryHistoryRow,
  type EntrySnapshot,
  type ProfileEntryRow,
  type ProfileRow,
  type SuggestionRow,
} from "../../infrastructure/db/repositories/agent-profile-repository.js";
import { ApiError } from "../api-error.js";

/** 派工须知附带的上限（技术设计 4.1）：最多 8 条、合计 1200 字；超出时钉住的、新改的在前。 */
const NOTICE_MAX_ITEMS = 8;
const NOTICE_MAX_CHARS = 1200;
/** 单条条目的长度上限。 */
const ENTRY_MAX_CHARS = 600;
/** 算数字时最多看多少条记录。 */
const STATS_LIMIT = 1000;
/** 「对应问题」连续这么多次相关委派都没再出现，就标「可能已不成立」（需求 4.9、4.10；默认值，设置里不开放）。 */
const STALE_AFTER = 5;
/** 一个模型下主理 Agent 写的有效条目最多多少条（超了让它先撤或合并）。 */
const LEAD_ENTRY_MAX = 30;
/** 一条条目最多记多少个依据。 */
const EVIDENCE_MAX = 20;
const REASON_MAX = 500;
/** 给主理 Agent 的画像全文里列最近多少次委派（供它引用作依据）。 */
const RECENT_RECORDS = 10;

/** 主理 Agent 更新画像（`suduo_agent_profile_update`）。 */
export interface LeadProfileUpdate {
  sessionId: string;
  agentId: string;
  modelKey?: string;
  action: "add" | "update" | "retire" | "set_tier";
  entryId?: string;
  kind?: string;
  content?: string;
  taskType?: string;
  tier?: string;
  /** 依据的委派 ID（必须是这家 Agent 已经下过结论的委派）。 */
  evidence: string[];
  categories?: string[];
  /** 只在这个本机项目里适用；null = 所有项目。 */
  projectId: string | null;
  reason: string;
}

export type LeadProfileResult =
  /** applied = 直接生效；suggested = 目标是人写的或钉住的，留了一条修改建议。 */
  | { outcome: "applied" | "suggested"; entry: ProfileEntryRow; modelKey: string }
  | { outcome: "rejected"; reason: (t: ServerMessages) => string };

/**
 * Agent 画像与委派记录（主理与执行 4.6–4.9，ADR-0029）：
 * - 委派记录：每次下结论时由委派服务调 `writeRecord` 写一行，不经 AI（R9）。
 * - 画像：按「Agent + 模型」；数字从记录现算，条目（监督档位、派工须知、观察）第一步只由人写。
 * - 给 Agent 的：`suduo_agent_list` 的摘要、`suduo_agent_profile_read` 的全文、派工时附带的派工须知。
 * 全部只在本机（R13）；后写生效，不比版本（ADR-0004）。
 */
export class AgentProfileService {
  constructor(
    private readonly deps: {
      repository: AgentProfileRepository;
      /** 本机 Agent（id、名字、命令行版本）。 */
      agents(): Array<{ id: string; displayName: string; version: string | null }>;
      /** 这家 Agent 的会话「跟随默认」时实际会用的模型与推理档位（与发回合时同一解析）。 */
      resolveModel(agentId: string): { model: string | null; effort: string | null };
      projectName(projectId: string): string | null;
      now?: () => number;
    },
  ) {}

  /**
   * 现在派给这家 Agent 会用的模型（技术设计 3.4）。先看它自己最近报过什么（最近几个「跟随默认」的会话里运行时上报的模型，
   * 是真实的模型名，不是别名）；没报过再按 SuDuo 里的默认解析；都没有就按命令行版本；版本也没有记 unknown。
   */
  modelKey(agentId: string): { modelKey: string; effort: string | null; version: string | null } {
    const version = this.deps.agents().find((agent) => agent.id === agentId)?.version ?? null;
    const observed = this.deps.repository.latestObservedModel(agentId);
    if (observed !== null) return { modelKey: observed.model, effort: observed.effort, version };
    const resolved = this.deps.resolveModel(agentId);
    return {
      modelKey: resolved.model !== null && resolved.model !== "" ? resolved.model : version !== null && version !== "" ? `cli:${version}` : "unknown",
      effort: resolved.effort,
      version,
    };
  }

  /** 这个会话（委派的子会话）实际用的模型：运行时报过就以它为准（需求 4.6「实际使用的模型」）。 */
  observedModel(sessionId: string): { modelKey: string; effort: string | null } | null {
    const observed = this.deps.repository.observedModel(sessionId);
    return observed === null ? null : { modelKey: observed.model, effort: observed.effort };
  }

  /** 派给这家 Agent 时附带的派工须知：这个模型的有效条目里，适用所有项目的加上适用本项目的。 */
  notices(agentId: string, modelKey: string, projectId: string | null): string[] {
    const profile = this.inherited(agentId, modelKey);
    if (profile === null) return [];
    const picked: string[] = [];
    let chars = 0;
    for (const entry of this.deps.repository.listEntries(profile.id)) {
      if (entry.kind !== "notice" || entry.status === "retired" || entry.content.trim() === "") continue;
      if (entry.projectId !== null && entry.projectId !== projectId) continue;
      if (picked.length >= NOTICE_MAX_ITEMS || chars + entry.content.length > NOTICE_MAX_CHARS) break;
      picked.push(entry.content.trim());
      chars += entry.content.length;
    }
    return picked;
  }

  /**
   * 写一行委派记录（下结论时）。同一次委派再下结论会覆盖这一行，但事后补记的问题（「采用后发现」，只记在记录上）要留着。
   */
  writeRecord(input: Omit<DelegationRecordRow, "excluded">, options: { trial?: boolean; humanJoined?: boolean } = {}): void {
    const existing = this.deps.repository.getRecord(input.id);
    const late = existing === null ? [] : existing.issues.filter((issue) => issue.phase === "late" && !input.issues.some((item) => item.id === issue.id));
    // 这个模型第一次有记录：先把上一个模型的条目带过来（时间记在这次结论之前），再按这条记录看它们。
    this.inherited(input.agentId, input.modelKey, input.decidedAt);
    this.deps.repository.upsertRecord({ ...input, issues: [...input.issues, ...late] }, this.now());
    // 人在子会话里插过话（成员栏二期 R8）：第一次写记录时默认不计入画像；之后人改过就以人的为准。
    if (existing === null && options.humanJoined === true) this.deps.repository.setRecordExcluded(input.id, true, this.now());
    if (options.trial === true) this.trialDone(input.agentId, input.taskType);
    this.reassess(input.agentId, input.modelKey);
  }

  profile(agentId: string, modelKey?: string): AgentProfileDto {
    const agent = this.agent(agentId);
    const current = this.modelKey(agentId).modelKey;
    const key = modelKey === undefined || modelKey === "" ? current : modelKey;
    const profile = key === current ? this.inherited(agentId, key) : this.deps.repository.findProfile(agentId, key);
    const entries = profile === null ? [] : this.deps.repository.listEntries(profile.id);
    const suggestions = profile === null ? [] : this.deps.repository.pendingSuggestions(profile.id);
    const from = profile === null || profile.inheritedFrom === null ? null : this.deps.repository.getProfile(profile.inheritedFrom);
    const counts = new Map(this.deps.repository.recordModels(agentId).map((item) => [item.modelKey, item.total]));
    const keys = new Set<string>([current, key, ...counts.keys(), ...this.deps.repository.listProfiles(agentId).map((item) => item.modelKey)]);
    return {
      agentId,
      agentName: agent.displayName,
      modelKey: key,
      currentModelKey: current,
      models: [...keys].map((item) => ({ modelKey: item, total: counts.get(item) ?? 0, current: item === current })).sort((left, right) => Number(right.current) - Number(left.current) || right.total - left.total),
      tiers: tiersOf(entries),
      tierEntries: tierEntriesOf(entries).map((entry) => this.entryDto(entry, suggestions)),
      entries: entries.filter((entry) => entry.kind !== "tier").map((entry) => this.entryDto(entry, suggestions)),
      stats: this.stats(agentId, key),
      inheritedFrom: from?.modelKey ?? null,
    };
  }

  setTier(agentId: string, input: SetProfileTierRequest): AgentProfileDto {
    this.agent(agentId);
    if (!isTaskType(input.taskType) || !isTier(input.tier) || typeof input.modelKey !== "string" || input.modelKey === "") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.acceptance.errors.tierInvalid);
    }
    const profile = this.deps.repository.ensureProfile(agentId, input.modelKey, this.now());
    // 人改的算人的（R25）：来源、作者都记为我，之后主理 Agent 只能提建议。
    const existing = this.deps.repository.tierEntry(profile.id, input.taskType);
    if (existing === null) {
      const created = this.deps.repository.createEntry({ profileId: profile.id, kind: "tier", taskType: input.taskType, tier: input.tier, content: "", source: "user" }, this.now());
      this.history(null, created, "create", "user", null, null);
    } else {
      const updated = this.deps.repository.updateEntry(existing.id, { tier: input.tier, source: "user", owner: "user", status: "active" }, this.now());
      if (updated !== null) this.history(existing, updated, "update", "user", null, null);
    }
    return this.profile(agentId, input.modelKey);
  }

  createEntry(agentId: string, input: CreateProfileEntryRequest): AgentProfileEntryDto {
    this.agent(agentId);
    const content = typeof input.content === "string" ? input.content.trim().slice(0, ENTRY_MAX_CHARS) : "";
    if (content === "" || (input.kind !== "notice" && input.kind !== "observation") || typeof input.modelKey !== "string" || input.modelKey === "") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.acceptance.errors.entryContentMissing);
    }
    const profile = this.deps.repository.ensureProfile(agentId, input.modelKey, this.now());
    const created = this.deps.repository.createEntry({ profileId: profile.id, kind: input.kind, content, projectId: input.projectId ?? null, source: "user" }, this.now());
    this.history(null, created, "create", "user", null, null);
    return this.entryDto(created);
  }

  /** 人改条目（R25）：来源记为「我改的」；撤掉只改状态，不删。 */
  updateEntry(id: string, input: UpdateProfileEntryRequest): AgentProfileEntryDto {
    const current = this.deps.repository.getEntry(id);
    if (current === null) throw new ApiError(404, "NOT_FOUND", (t) => t.acceptance.errors.entryNotFound);
    if (input.content !== undefined && typeof input.content !== "string") throw new ApiError(400, "VALIDATION_ERROR", (t) => t.acceptance.errors.entryContentMissing);
    const content = input.content === undefined ? undefined : input.content.trim().slice(0, ENTRY_MAX_CHARS);
    if (content === "") throw new ApiError(400, "VALIDATION_ERROR", (t) => t.acceptance.errors.entryContentMissing);
    const updated = this.deps.repository.updateEntry(
      id,
      {
        ...(content === undefined ? {} : { content, source: "user" as const, owner: "user" as const }),
        // 人撤掉 / 恢复、改适用范围，也算人的决定（R25）：之后主理 Agent 只能提建议，不能把它改回来。只是钉住 / 取消钉住不算。
        ...(input.projectId === undefined ? {} : { projectId: input.projectId, owner: "user" as const }),
        ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
        ...(input.status === "active" || input.status === "retired" ? { status: input.status, owner: "user" as const } : {}),
      },
      this.now(),
    );
    if (updated !== null) {
      const action = input.status === "retired" ? "retire" : input.status === "active" && current.status !== "active" ? "restore" : "update";
      this.history(current, updated, action, "user", null, null);
    }
    return this.entryDto(updated ?? current);
  }

  /**
   * 主理 Agent 更新画像（需求 4.9，技术设计 8b.2）。必须带依据（R10）；它自己写的条目直接生效并留历史（D5）；
   * 人写的、钉住的不改，留一条修改建议（R11 / R25）。
   */
  leadUpdate(input: LeadProfileUpdate): LeadProfileResult {
    const repository = this.deps.repository;
    const reject = (reason: (t: ServerMessages) => string): LeadProfileResult => ({ outcome: "rejected", reason });
    if (!this.deps.agents().some((agent) => agent.id === input.agentId)) return reject((t) => t.acceptance.reply.profileUnknownAgent(input.agentId));
    const evidence = [...new Set(input.evidence.map((id) => id.trim()).filter((id) => id !== ""))].slice(0, EVIDENCE_MAX);
    const records = evidence.map((id) => repository.getRecord(id));
    // 依据得是这家 Agent 的、算数的委派记录（标了「不计入画像」的不算）。
    const bad = evidence.filter((_, index) => records[index] === null || records[index]!.agentId !== input.agentId || records[index]!.excluded);
    // 写进哪个模型的画像：指定了就按指定的；否则是依据所在的模型（最近的那次），没有依据再按现在会用的模型。
    const latest = records.filter((record): record is DelegationRecordRow => record !== null).sort((left, right) => right.decidedAt - left.decidedAt)[0];
    const modelKey = input.modelKey !== undefined && input.modelKey !== "" ? input.modelKey : (latest?.modelKey ?? this.modelKey(input.agentId).modelKey);
    if (bad.length > 0) return reject((t) => t.acceptance.profileUpdate.badEvidence(bad));
    if (input.action !== "retire" && evidence.length === 0) return reject((t) => t.acceptance.profileUpdate.evidenceRequired);
    const reason = input.reason.trim().slice(0, REASON_MAX);
    // 这条针对哪几类问题：没给就取依据的委派里出现过的（「派工单没写清」算主理方的，不取）。
    const given = (input.categories ?? []).filter(isCategory);
    const derived: string[] = [...new Set(records.flatMap((record) => (record === null ? [] : record.issues.map((issue): string => issue.category))))].filter((category) => category !== "brief_unclear");
    const categories = given.length > 0 ? given : derived;
    const now = this.now();
    const profileOf = (): ProfileRow => this.inherited(input.agentId, modelKey) ?? repository.ensureProfile(input.agentId, modelKey, now);
    const suggest = (entry: ProfileEntryRow, action: "update" | "retire", content: string | null, tier: SupervisionTier | null): LeadProfileResult => {
      // 同一条上一条没处理的建议被这条取代（不堆着）。
      for (const old of repository.pendingSuggestions(entry.profileId)) if (old.entryId === entry.id) repository.decideSuggestion(old.id, "ignored", now);
      repository.createSuggestion({ entryId: entry.id, profileId: entry.profileId, action, content, tier, reason, evidence, sessionId: input.sessionId }, now);
      return { outcome: "suggested", entry, modelKey };
    };

    if (input.action === "add") {
      const content = (input.content ?? "").trim().slice(0, ENTRY_MAX_CHARS);
      if (content === "" || (input.kind !== "notice" && input.kind !== "observation")) return reject((t) => t.acceptance.profileUpdate.addInvalid);
      const profile = profileOf();
      const mine = repository.listEntries(profile.id).filter((entry) => entry.owner === "lead" && entry.kind !== "tier" && entry.status !== "retired").length;
      if (mine >= LEAD_ENTRY_MAX) return reject((t) => t.acceptance.profileUpdate.tooMany(LEAD_ENTRY_MAX));
      const created = repository.createEntry({ profileId: profile.id, kind: input.kind, content, projectId: input.projectId, source: "lead", evidence, categories }, now);
      this.history(null, created, "create", "lead", input.sessionId, reason === "" ? null : reason);
      return { outcome: "applied", entry: created, modelKey };
    }

    if (input.action === "set_tier") {
      if (!isTaskType(input.taskType) || !isTier(input.tier)) return reject((t) => t.acceptance.errors.tierInvalid);
      const profile = profileOf();
      const found = repository.tierEntry(profile.id, input.taskType);
      // 已撤的那一条不动（可能是人撤的）：当作没设过，新建一条。
      const existing = found !== null && found.status === "retired" ? null : found;
      if (existing !== null && isProtected(existing)) return suggest(existing, "update", null, input.tier);
      if (existing === null) {
        const created = repository.createEntry({ profileId: profile.id, kind: "tier", taskType: input.taskType, tier: input.tier, content: "", source: "lead", evidence }, now);
        this.history(null, created, "create", "lead", input.sessionId, reason === "" ? null : reason);
        return { outcome: "applied", entry: created, modelKey };
      }
      const updated = repository.updateEntry(existing.id, { tier: input.tier, source: "lead", owner: "lead", status: "active", evidence }, now)!;
      this.history(existing, updated, "update", "lead", input.sessionId, reason === "" ? null : reason);
      return { outcome: "applied", entry: updated, modelKey };
    }

    const entry = input.entryId === undefined ? null : repository.getEntry(input.entryId.trim());
    const owner = entry === null ? null : repository.getProfile(entry.profileId);
    if (entry === null || owner === null || owner.agentId !== input.agentId) return reject((t) => t.acceptance.profileUpdate.entryNotFound(input.entryId ?? ""));
    // 已撤的条目不改、不再撤（不让它把人撤掉的条目改回来）：要的话新增一条。
    if (entry.status === "retired") return reject((t) => t.acceptance.profileUpdate.entryRetired(entry.id));
    if (input.action === "retire") {
      if (reason === "") return reject((t) => t.acceptance.profileUpdate.reasonRequired);
      if (isProtected(entry)) return suggest(entry, "retire", null, null);
      const updated = repository.updateEntry(entry.id, { status: "retired" }, now)!;
      this.history(entry, updated, "retire", "lead", input.sessionId, reason);
      return { outcome: "applied", entry: updated, modelKey: owner.modelKey };
    }
    // update：档位用 set_tier 改。
    const content = (input.content ?? "").trim().slice(0, ENTRY_MAX_CHARS);
    if (content === "" || entry.kind === "tier") return reject((t) => t.acceptance.profileUpdate.updateInvalid);
    if (isProtected(entry)) return suggest(entry, "update", content, null);
    const updated = repository.updateEntry(
      entry.id,
      { content, source: "lead", status: "active", evidence: [...new Set([...evidence, ...entry.evidence])].slice(0, EVIDENCE_MAX), categories: given.length > 0 ? given : [...new Set([...entry.categories, ...derived])] },
      now,
    )!;
    this.history(entry, updated, "update", "lead", input.sessionId, reason === "" ? null : reason);
    return { outcome: "applied", entry: updated, modelKey: owner.modelKey };
  }

  /** 人处理一条修改建议：接受 = 照建议改（仍算我的条目）；忽略 = 不再显示。 */
  decideSuggestion(id: string, accept: boolean): AgentProfileEntryDto {
    const repository = this.deps.repository;
    const suggestion = repository.getSuggestion(id);
    const entry = suggestion === null ? null : repository.getEntry(suggestion.entryId);
    if (suggestion === null || entry === null) throw new ApiError(404, "NOT_FOUND", (t) => t.acceptance.errors.suggestionNotFound);
    if (suggestion.status !== "pending") return this.entryDto(entry);
    const now = this.now();
    repository.decideSuggestion(id, accept ? "accepted" : "ignored", now);
    if (!accept) return this.entryDto(entry);
    const updated = repository.updateEntry(
      entry.id,
      suggestion.action === "retire"
        ? { status: "retired" }
        : {
            ...(suggestion.content === null ? {} : { content: suggestion.content }),
            ...(suggestion.tier === null ? {} : { tier: suggestion.tier }),
            status: "active",
            evidence: [...new Set([...suggestion.evidence, ...entry.evidence])].slice(0, EVIDENCE_MAX),
          },
      now,
    )!;
    this.history(entry, updated, suggestion.action === "retire" ? "retire" : "update", "user", suggestion.sessionId, suggestion.reason === "" ? null : suggestion.reason);
    return this.entryDto(updated);
  }

  /** 一条条目的历史（新的在前）。 */
  entryHistory(entryId: string): ProfileEntryHistoryDto[] {
    if (this.deps.repository.getEntry(entryId) === null) throw new ApiError(404, "NOT_FOUND", (t) => t.acceptance.errors.entryNotFound);
    return this.deps.repository.listHistory(entryId).map(historyDto);
  }

  /** 恢复到历史里的某一版（那一行「改之后」的样子）。人恢复的算人的（R25）。 */
  restoreEntry(entryId: string, historyId: string): AgentProfileEntryDto {
    const entry = this.deps.repository.getEntry(entryId);
    const row = this.deps.repository.getHistory(historyId);
    if (entry === null || row === null || row.entryId !== entryId) throw new ApiError(404, "NOT_FOUND", (t) => t.acceptance.errors.entryNotFound);
    const version = row.after;
    const updated = this.deps.repository.updateEntry(
      entryId,
      { content: version.content, tier: version.tier, status: version.status, pinned: version.pinned, projectId: version.projectId, evidence: version.evidence, categories: version.categories, source: "user", owner: "user" },
      this.now(),
    )!;
    this.history(entry, updated, "restore", "user", null, null);
    return this.entryDto(updated);
  }

  /**
   * 让它试一次 / 取消（需求 4.11）：只对「不派」的档位、或未验证的条目有意义。记在条目上，
   * 主理 Agent 在画像摘要里看到，下次遇到这类任务时额外派一次。
   */
  setTrial(entryId: string, on: boolean): AgentProfileEntryDto {
    const entry = this.deps.repository.getEntry(entryId);
    if (entry === null) throw new ApiError(404, "NOT_FOUND", (t) => t.acceptance.errors.entryNotFound);
    if (on && !canTry(entry)) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.acceptance.errors.trialNotApplicable);
    this.deps.repository.setTrial(entryId, on ? this.now() : null);
    return this.entryDto(this.deps.repository.getEntry(entryId)!);
  }

  /** 这类任务上有没有等着试的条目（派工时主理 Agent 没写 trial，也按试一次算）。 */
  trialPending(agentId: string, modelKey: string, taskType: string): boolean {
    const profile = this.deps.repository.findProfile(agentId, modelKey);
    if (profile === null) return false;
    return this.deps.repository.listEntries(profile.id).some((entry) => entry.trialAt !== null && entry.status !== "retired" && entry.kind === "tier" && entry.taskType === taskType);
  }

  records(filter: { agentId?: string; modelKey?: string; taskType?: string; verdict?: string; limit?: number }): DelegationRecordDto[] {
    return this.deps.repository.listRecords(filter).map((row) => this.recordDto(row));
  }

  /** 事后改记录（R24）：标「不计入画像」、补记问题（「采用后发现」）。记录本身不删。 */
  updateRecord(id: string, input: UpdateDelegationRecordRequest): DelegationRecordDto {
    const current = this.deps.repository.getRecord(id);
    if (current === null) throw new ApiError(404, "NOT_FOUND", (t) => t.acceptance.errors.recordNotFound);
    if (typeof input.excluded === "boolean") this.deps.repository.setRecordExcluded(id, input.excluded, this.now());
    if (input.addIssue !== undefined) {
      const issue = issueFrom(input.addIssue, { round: current.reworkRounds, by: "user", phase: "late" });
      if (issue === null) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.acceptance.errors.issueInvalid);
      this.deps.repository.setRecordIssues(id, [...current.issues, issue], this.now());
    }
    // 记录变了（补记了问题、不再算数）：照新的记录再看一遍条目的状态。已经标上的不回头改。
    this.reassess(current.agentId, current.modelKey);
    return this.recordDto(this.deps.repository.getRecord(id)!);
  }

  projectWorkMode(projectId: string): ProjectWorkModeDto {
    return this.deps.repository.projectWorkMode(projectId) ?? { workMode: "solo", workerAgentIds: [] };
  }

  setProjectWorkMode(projectId: string, input: ProjectWorkModeDto): ProjectWorkModeDto {
    const workers = Array.isArray(input.workerAgentIds) ? input.workerAgentIds.filter((id): id is string => typeof id === "string") : [];
    this.deps.repository.setProjectWorkMode(projectId, input.workMode === "lead" && workers.length > 0 ? "lead" : "solo", workers, this.now());
    return this.projectWorkMode(projectId);
  }

  /** `suduo_agent_list` 里每家 Agent 多出来的几行：统计、档位、派工须知条数、近期问题。 */
  summaryLines(agentId: string, locale: Locale, projectId: string | null): string[] {
    const t = messagesFor(locale).acceptance;
    const p = t.profile;
    const key = this.modelKey(agentId).modelKey;
    const model = this.modelLabel(key, locale);
    const stats = this.stats(agentId, key);
    const profile = this.inherited(agentId, key);
    const entries = profile === null ? [] : this.deps.repository.listEntries(profile.id);
    const tiers = tiersOf(entries);
    const tierMeta = new Map(tierEntriesOf(entries).map((entry) => [entry.taskType, entry]));
    const lines: string[] = [];
    lines.push(
      stats.total === 0
        ? p.listNoRecords(model)
        : p.listStats(model, stats.total, stats.verdicts.adopt, stats.verdicts.takeover, stats.verdicts.discard, stats.averageRework.toFixed(1)),
    );
    const special = DELEGATION_TASK_TYPES.filter((type) => tiers[type] !== "normal").map((type) => {
      const status = tierMeta.get(type)?.status;
      return p.pair(t.taskType[type] ?? type, (t.tier[tiers[type]] ?? tiers[type]) + (status === "unverified" || status === "stale" ? p.mark(p.status[status] ?? status) : ""));
    });
    lines.push(special.length === 0 ? p.listTiersDefault : p.listTiers(special));
    // 用户想让它试一次的（需求 4.11）。
    for (const entry of entries) {
      if (entry.trialAt === null || entry.status === "retired") continue;
      lines.push(entry.kind === "tier" && entry.taskType !== null ? p.listTrialTier(t.taskType[entry.taskType] ?? entry.taskType, entry.taskType) : p.listTrialEntry(oneLineOf(entry.content, 80)));
    }
    const notices = this.notices(agentId, key, projectId).length;
    if (notices > 0) lines.push(p.listNotices(notices));
    const issues = topIssues(stats).map(([category, count]) => p.pair(t.category[category] ?? category, count));
    if (issues.length > 0) lines.push(p.listIssues(issues));
    return lines;
  }

  /** 画像全文（`suduo_agent_profile_read`、导出 Markdown）。 */
  fullText(agentId: string, locale: Locale, options: { modelKey?: string; projectId?: string | null; forLead?: boolean } = {}): string {
    const agent = this.agent(agentId);
    const t = messagesFor(locale).acceptance;
    const p = t.profile;
    const key = options.modelKey === undefined || options.modelKey === "" ? this.modelKey(agentId).modelKey : options.modelKey;
    const stats = this.stats(agentId, key);
    const profile = options.modelKey === undefined || options.modelKey === "" ? this.inherited(agentId, key) : this.deps.repository.findProfile(agentId, key);
    const forLead = options.forLead === true;
    // 给主理 Agent 的：每条带 ID 与标记（它改条目、撤条目要用；人写的、钉住的它只能提建议）。
    const marks = (entry: ProfileEntryRow): string[] => [
      ...(entry.status === "unverified" || entry.status === "stale" ? [p.status[entry.status] ?? entry.status] : []),
      ...(entry.source === "inherited" ? [p.inherited] : []),
      ...(isProtected(entry) ? [p.protectedMark] : []),
      ...(entry.trialAt !== null ? [p.trialMark] : []),
    ];
    const entries = (profile === null ? [] : this.deps.repository.listEntries(profile.id)).filter(
      (entry) => entry.status !== "retired" && (options.projectId === undefined || entry.projectId === null || entry.projectId === options.projectId),
    );
    const tiers = tiersOf(entries);
    const tierMeta = new Map(tierEntriesOf(entries).map((entry) => [entry.taskType, entry]));
    const lines = [p.title(agent.displayName, this.modelLabel(key, locale)), "", p.statsHeading];
    const rework = stats.verdicts.rework;
    lines.push(stats.total === 0 ? p.noRecords : p.stats(stats.total, stats.verdicts.adopt, stats.verdicts.takeover, stats.verdicts.discard, rework, stats.averageRework.toFixed(1)));
    lines.push("", p.tiersHeading);
    for (const type of DELEGATION_TASK_TYPES) {
      const count = stats.byTaskType[type];
      const meta = tierMeta.get(type);
      lines.push(p.tierLine(t.taskType[type] ?? type, t.tier[tiers[type]] ?? tiers[type], count?.total ?? 0, count?.adopted ?? 0) + (forLead && meta !== undefined ? p.meta(meta.id, marks(meta)) : ""));
    }
    const section = (heading: string, kind: "notice" | "observation") => {
      const items = entries.filter((entry) => entry.kind === kind && entry.content.trim() !== "");
      lines.push("", heading);
      if (items.length === 0) lines.push(p.none);
      for (const entry of items) {
        lines.push(p.entry(entry.content.trim(), entry.projectId === null ? null : (this.deps.projectName(entry.projectId) ?? entry.projectId)) + (forLead ? p.meta(entry.id, marks(entry)) : ""));
      }
    };
    section(p.noticesHeading, "notice");
    section(p.observationsHeading, "observation");
    const issues = DELEGATION_ISSUE_CATEGORIES.filter((category) => category !== "brief_unclear" && (stats.issues[category] ?? 0) > 0);
    if (issues.length > 0 || (stats.issues.brief_unclear ?? 0) > 0) {
      lines.push("", p.issuesHeading);
      for (const category of issues) lines.push(p.issueLine(t.category[category] ?? category, stats.issues[category] ?? 0));
      if ((stats.issues.brief_unclear ?? 0) > 0) lines.push(p.briefUnclear(stats.issues.brief_unclear ?? 0));
    }
    if (forLead) {
      const recent = this.deps.repository.listRecords({ agentId, modelKey: key, limit: RECENT_RECORDS });
      lines.push("", p.recentHeading);
      if (recent.length === 0) lines.push(p.none);
      for (const record of recent) {
        const categories = [...new Set(record.issues.map((issue) => t.category[issue.category] ?? issue.category))];
        lines.push(p.recentLine(record.id, t.taskType[record.taskType] ?? record.taskType, t.verdict[record.verdict] ?? record.verdict, record.reworkRounds, categories, oneLineOf(record.task, 60)));
      }
      lines.push("", p.updateHint);
    }
    return lines.join("\n");
  }

  /** 模型键给人看的写法。 */
  modelLabel(modelKey: string, locale: Locale): string {
    const p = messagesFor(locale).acceptance.profile;
    if (modelKey === "unknown") return p.unknownModel;
    return modelKey.startsWith("cli:") ? p.cliModel(modelKey.slice(4)) : modelKey;
  }

  private stats(agentId: string, modelKey: string): AgentProfileStatsDto {
    const records = this.deps.repository.listRecords({ agentId, modelKey, limit: STATS_LIMIT }).filter((record) => !record.excluded);
    const verdicts: Record<DelegationVerdict, number> = { adopt: 0, rework: 0, discard: 0, takeover: 0 };
    const issues: Partial<Record<DelegationIssueCategory, number>> = {};
    const byTaskType: AgentProfileStatsDto["byTaskType"] = {};
    let rework = 0;
    for (const record of records) {
      verdicts[record.verdict] += 1;
      rework += record.reworkRounds;
      for (const issue of record.issues) issues[issue.category] = (issues[issue.category] ?? 0) + 1;
      const bucket = byTaskType[record.taskType] ?? { total: 0, adopted: 0 };
      bucket.total += 1;
      if (record.verdict === "adopt") bucket.adopted += 1;
      byTaskType[record.taskType] = bucket;
    }
    return {
      total: records.length,
      verdicts,
      averageRework: records.length === 0 ? 0 : Math.round((rework / records.length) * 10) / 10,
      issues,
      byTaskType,
      lastAt: records[0]?.decidedAt ?? null,
    };
  }

  /**
   * 这个模型的画像。没有时：是个认得出的模型、而且这家 Agent 有别的画像，就新建并从最近有动静的那份带条目过来
   * （需求 4.10，技术设计 8b.4）；否则返回 null（不为没有任何条目的模型建空画像）。
   */
  private inherited(agentId: string, modelKey: string, before?: number): ProfileRow | null {
    const repository = this.deps.repository;
    const existing = repository.findProfile(agentId, modelKey);
    if (existing !== null || modelKey === "unknown") return existing;
    const lastRecord = repository.lastRecordAt(agentId);
    const previous = repository
      .listProfiles(agentId)
      .filter((profile) => profile.modelKey !== "unknown")
      .map((profile) => ({ profile, at: Math.max(profile.createdAt, lastRecord.get(profile.modelKey) ?? 0) }))
      .sort((left, right) => right.at - left.at)[0]?.profile;
    if (previous === undefined) return null;
    // 上一份画像从来没有过委派记录：那不是「上一个模型」，是同一个模型之前估计的叫法（没设默认模型时按别名、按命令行版本估的，
    // 第一次跑起来才报出真名）。整份挪过来，条目原样——不然人刚写的条目会无故变成「未验证」、「放手」会丢。
    if (!lastRecord.has(previous.modelKey)) {
      repository.renameProfile(previous.id, modelKey);
      return repository.findProfile(agentId, modelKey);
    }
    // 带什么：有效的、未验证的，加上钉住的；可能已不成立的、已撤的不带。「放手」不带（回到常规）。
    const carried = repository
      .listEntries(previous.id)
      .filter((entry) => entry.status === "active" || entry.status === "unverified" || (entry.pinned && entry.status !== "retired"))
      .filter((entry) => entry.kind !== "tier" || entry.tier === "none" || entry.tier === "strict");
    if (carried.length === 0) return null;
    // before：这次带过来是因为刚写了一条委派记录——条目的时间要早于那次结论，那条记录才算「之后的委派」。
    const now = before === undefined ? this.now() : Math.min(this.now(), before - carried.length - 1);
    const profile = repository.ensureProfile(agentId, modelKey, now, previous.id);
    // 列表按更新时间新的在前：倒着建，带过来之后先后顺序不变。
    for (const [index, entry] of [...carried].reverse().entries()) {
      const created = repository.createEntry(
        {
          profileId: profile.id,
          kind: entry.kind,
          taskType: entry.taskType,
          tier: entry.tier,
          content: entry.content,
          projectId: entry.projectId,
          source: "inherited",
          owner: entry.owner,
          // 没法按委派记录判断的条目（观察、没有问题类别的派工须知）不标未验证：标了就永远转不了正。
          status: judgeOf(entry) === null ? "active" : "unverified",
          pinned: entry.pinned,
          evidence: entry.evidence,
          categories: entry.categories,
          inheritedEntry: entry.id,
        },
        now + index,
      );
      this.history(null, created, "inherit", "system", null, previous.modelKey);
    }
    return profile;
  }

  /**
   * 按委派记录看条目的状态（需求 4.9、4.10，技术设计 8b.3）：对应问题又出现 → 有效；连续若干次没出现 → 可能已不成立。
   * 只是标记，条目照常起作用；撤不撤由人或主理 Agent 决定。
   */
  private reassess(agentId: string, modelKey: string): void {
    const repository = this.deps.repository;
    const profile = repository.findProfile(agentId, modelKey);
    if (profile === null) return;
    const records = repository.listRecords({ agentId, modelKey, limit: 200 }).filter((record) => !record.excluded);
    for (const entry of repository.listEntries(profile.id)) {
      if (entry.status === "retired") continue;
      const judge = judgeOf(entry);
      if (judge === null) continue;
      // 条目上次变动之后的相关委派，新的在前。
      const related = records.filter((record) => record.decidedAt >= entry.updatedAt && judge.related(record));
      if (related.length === 0) continue;
      const firstHit = related.findIndex((record) => judge.hit(record));
      const clean = firstHit < 0 ? related.length : firstHit;
      if (firstHit >= 0 && clean < STALE_AFTER && (entry.status === "unverified" || entry.status === "stale")) {
        const hits: string[] = related.filter((record) => judge.hit(record)).map((record) => record.id);
        // 从上一个模型带过来的：依据换成这个模型上的委派。
        const evidence = entry.source === "inherited" && entry.status === "unverified" ? hits : [...new Set([...hits, ...entry.evidence])];
        const updated = repository.updateEntry(entry.id, { status: "active", evidence: evidence.slice(0, EVIDENCE_MAX) }, this.now());
        if (updated !== null) this.history(entry, updated, "status", "system", null, hits[0] ?? null);
      } else if (clean >= STALE_AFTER && (entry.status === "active" || entry.status === "unverified")) {
        const updated = repository.updateEntry(entry.id, { status: "stale" }, this.now());
        if (updated !== null) this.history(entry, updated, "status", "system", null, null);
      }
    }
  }

  /** 「试一次」的委派下了结论：这家 Agent 这类任务的档位条目、以及等着试的其他条目，「待试」清掉。 */
  private trialDone(agentId: string, taskType: string): void {
    // 按 Agent 清，不按模型：派工时查的是估计的模型，下结论记的是它实际上报的模型，两边可能不是同一份画像。
    for (const profile of this.deps.repository.listProfiles(agentId)) {
      for (const entry of this.deps.repository.listEntries(profile.id)) {
        if (entry.trialAt === null) continue;
        if (entry.kind !== "tier" || entry.taskType === taskType) this.deps.repository.setTrial(entry.id, null);
      }
    }
  }

  private history(before: ProfileEntryRow | null, after: ProfileEntryRow, action: EntryHistoryRow["action"], actor: EntryHistoryRow["actor"], sessionId: string | null, note: string | null): void {
    this.deps.repository.addHistory(
      { entryId: after.id, profileId: after.profileId, action, actor, before: before === null ? null : snapshotOf(before), after: snapshotOf(after), sessionId, note },
      this.now(),
    );
  }

  private entryDto(entry: ProfileEntryRow, suggestions?: readonly SuggestionRow[]): AgentProfileEntryDto {
    const pending = (suggestions ?? this.deps.repository.pendingSuggestions(entry.profileId)).filter((item) => item.entryId === entry.id);
    return {
      id: entry.id,
      kind: entry.kind,
      taskType: entry.taskType,
      tier: entry.tier,
      content: entry.content,
      projectId: entry.projectId,
      projectName: entry.projectId === null ? null : this.deps.projectName(entry.projectId),
      source: entry.source,
      status: entry.status,
      pinned: entry.pinned,
      evidence: entry.evidence,
      owner: entry.owner,
      categories: entry.categories.filter(isCategory),
      trialAt: entry.trialAt,
      suggestions: pending.map(suggestionDto),
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    };
  }

  private recordDto(row: DelegationRecordRow): DelegationRecordDto {
    return { ...row, agentName: this.deps.agents().find((agent) => agent.id === row.agentId)?.displayName ?? row.agentId };
  }

  private agent(agentId: string): { id: string; displayName: string } {
    const agent = this.deps.agents().find((item) => item.id === agentId);
    if (agent === undefined) throw new ApiError(404, "NOT_FOUND", (t) => t.acceptance.reply.profileUnknownAgent(agentId));
    return agent;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}

/** 每类任务的档位：没设的是常规（需求 4.8）；撤掉的条目不算。 */
function tiersOf(entries: readonly ProfileEntryRow[]): Record<DelegationTaskType, SupervisionTier> {
  const tiers = Object.fromEntries(DELEGATION_TASK_TYPES.map((type) => [type, "normal"])) as Record<DelegationTaskType, SupervisionTier>;
  // 列表按更新时间新的在前：同一类只认最新的一条。
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "tier" || entry.taskType === null || entry.tier === null || entry.status === "retired" || seen.has(entry.taskType)) continue;
    seen.add(entry.taskType);
    if (isTaskType(entry.taskType)) tiers[entry.taskType] = entry.tier;
  }
  return tiers;
}

/** 每类任务现在生效的档位条目（一类一条，取最新的；撤掉的不算）。 */
function tierEntriesOf(entries: readonly ProfileEntryRow[]): ProfileEntryRow[] {
  const seen = new Set<string>();
  const picked: ProfileEntryRow[] = [];
  for (const entry of entries) {
    if (entry.kind !== "tier" || entry.taskType === null || entry.tier === null || entry.status === "retired" || seen.has(entry.taskType)) continue;
    seen.add(entry.taskType);
    picked.push(entry);
  }
  return picked;
}

/** 人写的、钉住的条目：主理 Agent 只能提建议（R11 / R25）。 */
function isProtected(entry: ProfileEntryRow): boolean {
  return entry.owner === "user" || entry.pinned;
}

/** 能不能「让它试一次」：「不派」的档位，或未验证的条目（需求 4.11）。 */
function canTry(entry: ProfileEntryRow): boolean {
  return entry.status !== "retired" && ((entry.kind === "tier" && entry.tier === "none") || entry.status === "unverified");
}

/**
 * 一条条目怎么看「相关委派」与「对应问题又出现」（技术设计 8b.3）。不判断的返回 null：
 * 观察、档位是常规或放手的、没有问题类别的派工须知（不知道它针对什么）。
 */
function judgeOf(entry: ProfileEntryRow): { related(record: DelegationRecordRow): boolean; hit(record: DelegationRecordRow): boolean } | null {
  if (entry.kind === "tier") {
    if (entry.taskType === null || (entry.tier !== "none" && entry.tier !== "strict")) return null;
    return {
      related: (record) => record.taskType === entry.taskType,
      // 不是「一次采用、没返工、没问题」就算又出现了（「派工单没写清」算主理方的，不看）。
      hit: (record) => record.verdict !== "adopt" || record.reworkRounds > 0 || record.issues.some((issue) => issue.category !== "brief_unclear"),
    };
  }
  if (entry.kind !== "notice" || entry.categories.length === 0) return null;
  return {
    related: (record) => entry.projectId === null || record.projectId === entry.projectId,
    hit: (record) => record.issues.some((issue) => entry.categories.includes(issue.category)),
  };
}

function isCategory(value: unknown): value is DelegationIssueCategory {
  return typeof value === "string" && (DELEGATION_ISSUE_CATEGORIES as readonly string[]).includes(value);
}

function oneLineOf(text: string, max: number): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function suggestionDto(row: SuggestionRow): ProfileSuggestionDto {
  return { id: row.id, entryId: row.entryId, action: row.action, content: row.content, tier: row.tier, reason: row.reason, evidence: row.evidence, createdAt: row.createdAt };
}

function snapshotDto(snapshot: EntrySnapshot): ProfileEntryHistoryDto["after"] {
  return { content: snapshot.content, tier: snapshot.tier, status: snapshot.status, source: snapshot.source, pinned: snapshot.pinned, projectId: snapshot.projectId, evidence: snapshot.evidence };
}

function historyDto(row: EntryHistoryRow): ProfileEntryHistoryDto {
  return { id: row.id, action: row.action, actor: row.actor, before: row.before === null ? null : snapshotDto(row.before), after: snapshotDto(row.after), note: row.note, createdAt: row.createdAt };
}

/** 条数最多的三类问题（「派工单没写清」不算执行方的，不列）。 */
function topIssues(stats: AgentProfileStatsDto): Array<[DelegationIssueCategory, number]> {
  return (Object.entries(stats.issues) as Array<[DelegationIssueCategory, number]>)
    .filter(([category, count]) => category !== "brief_unclear" && count > 0)
    .sort((left, right) => right[1] - left[1])
    .slice(0, 3);
}

export function isTaskType(value: unknown): value is DelegationTaskType {
  return typeof value === "string" && (DELEGATION_TASK_TYPES as readonly string[]).includes(value);
}

function isTier(value: unknown): value is SupervisionTier {
  return typeof value === "string" && (SUPERVISION_TIERS as readonly string[]).includes(value);
}

/** 把传进来的问题补全（id、轮数、谁提的、阶段）；类别不认识或没写问题的不要。 */
export function issueFrom(
  input: DelegationIssueInput | Record<string, unknown>,
  meta: { round: number; by: "agent" | "user"; phase: DelegationIssueDto["phase"] },
): DelegationIssueDto | null {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  const category = raw["category"];
  const problem = typeof raw["problem"] === "string" ? raw["problem"].trim() : "";
  if (typeof category !== "string" || !(DELEGATION_ISSUE_CATEGORIES as readonly string[]).includes(category) || problem === "") return null;
  const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, 500) : typeof value === "number" ? String(value) : null);
  return {
    id: randomUUID(),
    category: category as DelegationIssueCategory,
    file: text(raw["file"]),
    line: text(raw["line"]),
    problem: problem.slice(0, 2000),
    suggestion: text(raw["suggestion"]),
    round: meta.round,
    by: meta.by,
    phase: meta.phase,
    addressed: false,
  };
}
