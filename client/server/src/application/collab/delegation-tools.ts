import type { AgentDto, CriterionStatus, DelegationDto, DelegationVerdict } from "@suduo/client-contracts";
import { messagesFor, type ServerMessages } from "../../i18n/messages/index.js";
import type { DelegationRecord } from "../../infrastructure/db/repositories/delegation-repository.js";
import { ApiError } from "../api-error.js";
import { failure, textResult, type ToolResult } from "../session-tools/format.js";
import type { ToolSessionContext } from "../session-tools/requirement-tools.js";
import type { AgentProfileService } from "./agent-profile-service.js";
import { oneLine, type DelegationBriefInput, type DelegationService } from "./delegation-service.js";

/** 等待工具默认、最多等多久（秒）：比工具超时短，留出回包时间（技术设计 2.10「目标约 240 秒」）。 */
const DEFAULT_WAIT_SECONDS = 240;
const WAIT_MARGIN_SECONDS = 30;

/**
 * 委派工具（多 Agent 协作 S8）：agent_list / delegate_start / delegate_wait / delegate_send / delegate_cancel；
 * 主理与执行（ADR-0029）加 delegate_verdict（下验收结论）、agent_profile_read（读画像），子会话另有 delegate_submit（交回）。
 * 回包按调用方会话的语言；只能操作自己发起的委派。
 */
export class DelegationTools {
  constructor(
    private readonly deps: {
      service: DelegationService;
      /** 本机 Agent 与状态（配置表 + 检测缓存，不等检测）。 */
      agents(): AgentDto[];
      /** 这家 Agent 在本机运行中 / 排队中的回合数与上限。 */
      usage(agentId: string): { running: number; queued: number };
      /** 画像（主理与执行 4.7）：列 Agent 时带摘要、读全文；没接时不带。 */
      profiles?: Pick<AgentProfileService, "summaryLines" | "fullText" | "leadUpdate" | "modelLabel">;
      /** 会话所属的本机项目（画像里「只在本项目」的条目据此取）。 */
      projectOf?(sessionId: string): string | null;
      /** 当前会话的分工（决定本会话允许派工 / 请评审的执行 Agent；返回 null 或未勾选任何执行 Agent 时一律拒绝）。 */
      sessionWorkMode?(sessionId: string): { workMode: "solo" | "lead"; workerAgentIds: string[] } | null;
      /** 这家 Agent 已缓存的可选模型 ID 列表（供主理按难度选模型）。 */
      modelsOf?(agentId: string): string[];
    },
  ) {}

  agentList(ctx: ToolSessionContext): ToolResult {
    const t = messagesFor(ctx.locale);
    const r = t.delegation.reply;
    const allAgents = this.deps.agents();
    const usable = allAgents.filter(
      (agent) => agent.runtimeAvailable && agent.enabled && (agent.status === "ready" || agent.status === "installed" || agent.status === "checking"),
    );
    const modeInfo = this.deps.sessionWorkMode?.(ctx.sessionId) ?? null;
    const leadWorkerIds = modeInfo?.workMode === "lead" && modeInfo.workerAgentIds.length > 0 ? modeInfo.workerAgentIds : null;
    if (usable.length === 0 && leadWorkerIds === null) return textResult([t.acceptance.lead.soloAgentsNotice, "", r.noAgents].join("\n"));

    const projectId = this.deps.projectOf?.(ctx.sessionId) ?? null;
    // profile：单独做的会话不能派工，不附画像摘要（里面可能有「下次派一次试试」，和开头的说明矛盾）。
    const renderAgentDetail = (agent: AgentDto, profile = true): string[] => {
      const usage = this.deps.usage(agent.id);
      const statusText = r.agentStatus[agent.status] ?? r.agentStatus["unknown"]!;
      const out = [r.agentLine(agent.id, agent.displayName, statusText, usage.running, usage.queued)];
      const models = (this.deps.modelsOf?.(agent.id) ?? []).slice(0, 12);
      if (models.length > 0) out.push(t.acceptance.lead.modelsLine(models));
      // 画像摘要（每次给最新的，不写进开场）：统计、档位、派工须知条数、近期问题。
      if (profile && this.deps.profiles !== undefined) out.push(...this.deps.profiles.summaryLines(agent.id, ctx.locale, projectId));
      return out;
    };

    if (leadWorkerIds !== null) {
      const selectedSet = new Set(leadWorkerIds);
      const usableById = new Map(usable.map((agent) => [agent.id, agent]));
      const selectedUsable = leadWorkerIds.flatMap((id) => {
        const found = usableById.get(id);
        return found === undefined ? [] : [found];
      });
      const unavailableNames = leadWorkerIds
        .filter((id) => !usableById.has(id))
        .map((id) => allAgents.find((agent) => agent.id === id)?.displayName ?? id);
      const others = usable.filter((agent) => !selectedSet.has(agent.id));
      const lines: string[] = [t.acceptance.lead.selectedWorkersHeader];
      if (selectedUsable.length === 0) {
        if (unavailableNames.length === 0) lines.push(r.noAgents);
      } else {
        for (const agent of selectedUsable) lines.push(...renderAgentDetail(agent));
      }
      if (unavailableNames.length > 0) {
        lines.push(t.acceptance.lead.selectedWorkersUnavailable(unavailableNames));
      }
      if (others.length > 0) {
        lines.push("", t.acceptance.lead.otherAgentsHeader);
        for (const agent of others) {
          const statusText = r.agentStatus[agent.status] ?? r.agentStatus["unknown"]!;
          lines.push(t.acceptance.lead.otherAgentLine(agent.id, agent.displayName, statusText));
        }
      }
      if (this.deps.profiles !== undefined && selectedUsable.length > 0) {
        lines.push("", t.acceptance.profile.listHint);
      }
      return textResult(lines.join("\n"));
    }

    const lines = [t.acceptance.lead.soloAgentsNotice, "", r.agentsHeader];
    for (const agent of usable) {
      lines.push(...renderAgentDetail(agent, false));
    }
    return textResult(lines.join("\n"));
  }

  async start(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<ToolResult> {
    const t = messagesFor(ctx.locale);
    const r = t.delegation.reply;
    // 子会话、评审会话、试做会话不挂这个工具（建线程时已去掉），这里再拦一次。
    if (ctx.delegateChild === true || ctx.reviewer === true || ctx.trial === true) return failure(r.notMain);
    const agentId = typeof args["agentId"] === "string" ? args["agentId"].trim() : "";
    if (agentId === "") return failure(r.agentIdMissing);
    const allAgents = this.deps.agents();
    const targetAgent = allAgents.find((agent) => agent.id === agentId);
    if (targetAgent === undefined) return failure(r.unknownAgent(agentId));
    const task = typeof args["task"] === "string" ? args["task"] : "";
    if (task.trim() === "") return failure(r.taskMissing);
    const modeInfo = this.deps.sessionWorkMode?.(ctx.sessionId) ?? null;
    const selectedWorkerIds = modeInfo?.workMode === "lead" ? modeInfo.workerAgentIds : [];
    if (selectedWorkerIds.length === 0) {
      return failure(t.acceptance.lead.noSelectedWorkers(targetAgent.displayName));
    }
    if (!selectedWorkerIds.includes(agentId)) {
      const selectedNames = selectedWorkerIds.map((id) => allAgents.find((item) => item.id === id)?.displayName ?? id);
      return failure(t.acceptance.lead.notSelectedWorker(targetAgent.displayName, selectedNames));
    }
    const files = Array.isArray(args["files"]) ? args["files"].filter((file): file is string => typeof file === "string") : [];
    try {
      const delegation = await this.deps.service.start({
        parentSessionId: ctx.sessionId,
        agentId,
        task,
        files,
        ...(typeof args["autoHandback"] === "boolean" ? { autoHandback: args["autoHandback"] } : {}),
        origin: "agent",
        brief: briefFrom(args),
        ...(args["workspace"] === "isolated" || args["workspace"] === "shared" ? { workspace: args["workspace"] } : {}),
        ...(typeof args["model"] === "string" && args["model"].trim() !== "" ? { model: args["model"].trim() } : {}),
        ...(typeof args["reasoningEffort"] === "string" && args["reasoningEffort"].trim() !== "" ? { reasoningEffort: args["reasoningEffort"].trim() } : {}),
        ...(typeof args["redoOf"] === "string" && this.deps.service.ownedBy(ctx.sessionId, args["redoOf"].trim()) !== null ? { redoOf: args["redoOf"].trim() } : {}),
      });
      const lines = [r.started(delegation.id, delegation.agentName, r.status[delegation.status] ?? delegation.status)];
      if (delegation.error !== null) lines.push(r.error(delegation.error));
      if (delegation.childSessionId !== null) lines.push(r.childSession(delegation.childSessionId));
      return textResult(lines.join("\n"), delegation.status !== "failed");
    } catch (error) {
      return failure(error instanceof ApiError ? error.render(t) : String(error));
    }
  }

  async wait(ctx: ToolSessionContext, args: Record<string, unknown>, call: { signal?: AbortSignal; toolTimeoutSec?: number } = {}): Promise<ToolResult> {
    const t = messagesFor(ctx.locale);
    const r = t.delegation.reply;
    const record = this.owned(ctx, args);
    if ("contentItems" in record) return record;
    const cap = Math.max(5, (call.toolTimeoutSec ?? DEFAULT_WAIT_SECONDS + WAIT_MARGIN_SECONDS) - WAIT_MARGIN_SECONDS);
    const requested = typeof args["maxSeconds"] === "number" && args["maxSeconds"] > 0 ? args["maxSeconds"] : DEFAULT_WAIT_SECONDS;
    const seconds = Math.min(requested, cap, DEFAULT_WAIT_SECONDS);
    const { delegation, finished } = await this.deps.service.wait(record.id, seconds * 1000, call.signal);
    const current = this.deps.service.ownedBy(ctx.sessionId, record.id) ?? record;
    const lines = [r.header(delegation.agentName, oneLine(delegation.task, 80), r.status[delegation.status] ?? delegation.status)];
    if (delegation.childSessionId !== null) lines.push(r.childSession(delegation.childSessionId));
    lines.push("", finished ? this.deps.service.resultText(current, t) : this.deps.service.progressText(current, t));
    return textResult(lines.join("\n").trim());
  }

  async send(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<ToolResult> {
    const t = messagesFor(ctx.locale);
    const r = t.delegation.reply;
    const record = this.owned(ctx, args);
    if ("contentItems" in record) return record;
    const message = typeof args["message"] === "string" ? args["message"].trim() : "";
    if (message === "") return failure(r.messageMissing);
    try {
      const delegation = await this.deps.service.send(record.id, message);
      return textResult(r.header(delegation.agentName, oneLine(delegation.task, 80), r.status[delegation.status] ?? delegation.status));
    } catch (error) {
      return failure(error instanceof ApiError ? error.render(t) : String(error));
    }
  }

  async cancel(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<ToolResult> {
    const r = messagesFor(ctx.locale).delegation.reply;
    const record = this.owned(ctx, args);
    if ("contentItems" in record) return record;
    const delegation = await this.deps.service.cancel(record.id);
    return textResult([r.header(delegation.agentName, oneLine(delegation.task, 80), r.status[delegation.status] ?? delegation.status), r.cancelled].join("\n"));
  }

  /** 列出当前会话派出去的全部委派（7.1 D13）：统筹多个委派时用。 */
  list(ctx: ToolSessionContext): ToolResult {
    const t = messagesFor(ctx.locale);
    const a = t.acceptance.reply;
    const records = this.deps.service.listForLead(ctx.sessionId);
    if (records.length === 0) return textResult(a.listEmpty);
    const lines = [a.listHeader];
    for (const record of records.slice(-30)) {
      const finished = record.status !== "queued" && record.status !== "running";
      const extra = [
        record.verdict !== null ? a.listVerdict(t.acceptance.verdict[record.verdict] ?? record.verdict) : finished && record.status === "completed" ? a.listNoVerdict : "",
        record.reworkRounds > 0 ? a.listRounds(record.reworkRounds) : "",
        finished && record.facts !== null && record.facts.files.length > 0 ? a.listFiles(record.facts.files.length, record.facts.additions, record.facts.deletions) : "",
        finished && !record.delivered && record.status !== "cancelled" ? a.listUndelivered : "",
      ].join("");
      lines.push(a.listLine(record.id, this.deps.service.dto(record).agentName, oneLine(record.task, 60), t.delegation.reply.status[record.status] ?? record.status, extra));
    }
    return textResult(lines.join("\n"));
  }

  /** 下验收结论（主理与执行 4.4）。 */
  async verdict(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<ToolResult> {
    const t = messagesFor(ctx.locale);
    const a = t.acceptance.reply;
    const record = this.owned(ctx, args);
    if ("contentItems" in record) return record;
    const verdict = args["verdict"];
    if (verdict !== "adopt" && verdict !== "rework" && verdict !== "discard" && verdict !== "takeover") return failure(a.verdictInvalid);
    // 主理 Agent 不替人停掉还在跑的委派：没做完就不下结论（人可以，见本机接口）。
    if (record.status === "queued" || record.status === "running") return failure(a.notFinished);
    // 人已经下了结论、之后没有新一轮：主理 Agent 的不盖过人的（R6），告诉它人下的是什么。
    if (record.verdict !== null && record.verdictBy === "user") {
      return failure(a.userVerdictStands(t.acceptance.verdict[record.verdict] ?? record.verdict, record.verdictNote));
    }
    const issues = Array.isArray(args["issues"]) ? args["issues"].filter((item): item is Record<string, unknown> => item !== null && typeof item === "object") : [];
    if (verdict === "rework" && issues.length === 0) return failure(a.reworkNeedsIssues);
    try {
      const delegation = await this.deps.service.verdict(record.id, {
        verdict: verdict as DelegationVerdict,
        issues,
        note: typeof args["note"] === "string" ? args["note"] : null,
        by: "agent",
        ...(args["merge"] === false ? { merge: false } : {}),
      });
      const header = t.delegation.reply.header(delegation.agentName, oneLine(delegation.task, 80), t.acceptance.verdict[verdict] ?? verdict);
      // 独立目录：说清改动进没进发起会话的目录。
      const apart = delegation.workspace?.mode === "isolated";
      const current = this.deps.service.ownedBy(ctx.sessionId, record.id);
      const merge = current?.merge ?? null;
      const mergeLine =
        !apart || merge === null
          ? null
          : merge.state === "merged"
            ? merge.files === 0
              ? a.mergedNothing
              : a.merged(merge.files)
            : merge.state === "conflict"
              ? merge.partial === true
                ? a.mergePartial(merge.message, merge.patchPath)
                : a.mergeConflict(merge.conflicts, merge.patchPath)
              : args["merge"] === false
                ? a.mergeSkipped
                : a.mergeManual(merge.files, merge.patchPath);
      // 最终的结论（不是返工）而这次出过问题：顺带提醒它值得记就更新画像——问题刚发生、依据就在手边（需求 4.9）。
      const reminder = (lines: string[]): string => {
        const hint = verdict === "rework" ? null : profileHint(delegation, verdict as DelegationVerdict, t);
        return [...lines, ...(hint === null ? [] : ["", hint])].join("\n");
      };
      if ((verdict === "adopt" || verdict === "takeover") && mergeLine !== null) {
        const done = verdict === "adopt" ? a.adopted : a.takenOver;
        return textResult(reminder([header, done, mergeLine]), merge?.state !== "conflict");
      }
      if (verdict === "discard" && apart) return textResult(reminder([header, a.discarded, a.discardedIsolated(delegation.workspace?.branch ?? "")]));
      switch (verdict) {
        case "adopt":
          return textResult(reminder([header, a.adopted]));
        case "rework":
          // 子会话的 Agent 没就绪之类：问题清单没发出去，照实说。
          if (delegation.status === "failed") return failure([header, a.reworkNotSent(delegation.error ?? "")].join("\n"));
          return textResult([header, a.reworked(delegation.reworkRounds)].join("\n"));
        case "takeover":
          return textResult(reminder([header, a.takenOver]));
        default: {
          // 同目录：子会话的改动已经在这个目录里，丢弃只是记录，要不要改回由主理 Agent 自己做。
          const files = delegation.facts?.files.map((file) => file.path) ?? [];
          return textResult(reminder([header, a.discarded, ...(files.length === 0 ? [] : [a.discardFiles(files.slice(0, 50))])]));
        }
      }
    } catch (error) {
      return failure(error instanceof ApiError ? error.render(t) : String(error));
    }
  }

  /** 读一次委派实际改了什么（逐文件的 diff）：验收时读改动用，不用去翻它的目录。 */
  async diff(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<ToolResult> {
    const t = messagesFor(ctx.locale);
    const record = this.owned(ctx, args);
    if ("contentItems" in record) return record;
    const file = typeof args["file"] === "string" && args["file"].trim() !== "" ? args["file"].trim().replace(/^\.\//u, "") : null;
    try {
      return textResult(await this.deps.service.diffText(record.id, file, t));
    } catch (error) {
      return failure(error instanceof ApiError ? error.render(t) : String(error));
    }
  }

  /** 读一家 Agent 当前模型的画像全文（主理与执行 4.7）。 */
  profileRead(ctx: ToolSessionContext, args: Record<string, unknown>): ToolResult {
    const t = messagesFor(ctx.locale);
    const agentId = typeof args["agentId"] === "string" ? args["agentId"].trim() : "";
    if (agentId === "") return failure(t.delegation.reply.agentIdMissing);
    if (this.deps.profiles === undefined || !this.deps.agents().some((agent) => agent.id === agentId)) return failure(t.acceptance.reply.profileUnknownAgent(agentId));
    return textResult(this.deps.profiles.fullText(agentId, ctx.locale, { projectId: this.deps.projectOf?.(ctx.sessionId) ?? null, forLead: true }));
  }

  /** 主理 Agent 更新画像（主理与执行 4.9）：带依据；自己写的直接生效，人写的、钉住的留修改建议。 */
  profileUpdate(ctx: ToolSessionContext, args: Record<string, unknown>): ToolResult {
    const t = messagesFor(ctx.locale);
    const u = t.acceptance.profileUpdate;
    // 子会话、评审会话不挂这个工具，这里再拦一次。
    if (ctx.delegateChild === true || ctx.reviewer === true || ctx.trial === true) return failure(t.delegation.reply.notMain);
    const text = (key: string): string => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
    const list = (key: string): string[] => (Array.isArray(args[key]) ? (args[key] as unknown[]).filter((item): item is string => typeof item === "string") : []);
    const agentId = text("agentId");
    if (agentId === "") return failure(t.delegation.reply.agentIdMissing);
    if (this.deps.profiles === undefined || !this.deps.agents().some((agent) => agent.id === agentId)) return failure(t.acceptance.reply.profileUnknownAgent(agentId));
    const action = text("action");
    if (action !== "add" && action !== "update" && action !== "retire" && action !== "set_tier") return failure(u.actionInvalid);
    const result = this.deps.profiles.leadUpdate({
      sessionId: ctx.sessionId,
      agentId,
      action,
      ...(text("entryId") === "" ? {} : { entryId: text("entryId") }),
      ...(text("kind") === "" ? {} : { kind: text("kind") }),
      ...(text("content") === "" ? {} : { content: text("content") }),
      ...(text("taskType") === "" ? {} : { taskType: text("taskType") }),
      ...(text("tier") === "" ? {} : { tier: text("tier") }),
      evidence: list("evidence"),
      categories: list("categories"),
      projectId: text("scope") === "project" ? (this.deps.projectOf?.(ctx.sessionId) ?? null) : null,
      reason: text("reason"),
    });
    if (result.outcome === "rejected") return failure(result.reason(t));
    const entry = result.entry;
    const agent = this.deps.agents().find((item) => item.id === agentId)?.displayName ?? agentId;
    const what =
      action === "set_tier"
        ? u.whatTier(t.acceptance.taskType[text("taskType")] ?? text("taskType"), t.acceptance.tier[text("tier")] ?? text("tier"))
        : action === "add"
          ? u.whatAdd(u.kind[entry.kind] ?? entry.kind, entry.id)
          : action === "retire"
            ? u.whatRetire(entry.id)
            : u.whatUpdate(entry.id);
    return textResult(result.outcome === "suggested" ? u.suggested(agent, what) : u.applied(agent, this.deps.profiles.modelLabel(result.modelKey, ctx.locale), what));
  }

  /** 子会话交回（主理与执行 4.2）：只有委派的子会话能调。 */
  submit(ctx: ToolSessionContext, args: Record<string, unknown>): ToolResult {
    const a = messagesFor(ctx.locale).acceptance.reply;
    if (ctx.delegateChild !== true) return failure(a.submitNotChild);
    const strings = (value: unknown): string[] =>
      Array.isArray(value)
        ? value
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim().slice(0, 1000))
            .filter((item) => item !== "")
            .slice(0, 30)
        : [];
    const criteria = (Array.isArray(args["criteria"]) ? args["criteria"] : [])
      .filter((item): item is Record<string, unknown> => item !== null && typeof item === "object")
      .map((item) => ({
        index: typeof item["index"] === "number" && Number.isInteger(item["index"]) ? item["index"] : 0,
        status: (item["status"] === "done" || item["status"] === "partial" || item["status"] === "not_done" ? item["status"] : "not_done") as CriterionStatus,
        evidence: typeof item["evidence"] === "string" ? item["evidence"].trim().slice(0, 1000) : "",
      }))
      .filter((item) => item.index > 0)
      .slice(0, 30);
    const commands = (Array.isArray(args["commands"]) ? args["commands"] : [])
      .filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && typeof (item as Record<string, unknown>)["command"] === "string")
      .map((item) => ({ command: (item["command"] as string).trim().slice(0, 500), passed: item["passed"] === true }))
      .filter((item) => item.command !== "")
      .slice(0, 20);
    const stored = this.deps.service.submit(ctx.sessionId, {
      summary: typeof args["summary"] === "string" ? args["summary"].trim().slice(0, 4000) : "",
      criteria,
      notDone: strings(args["notDone"]),
      deviations: strings(args["deviations"]),
      assumptions: strings(args["assumptions"]),
      commands,
    });
    return stored === null ? failure(a.submitNoDelegation) : textResult(a.submitted);
  }

  private owned(ctx: ToolSessionContext, args: Record<string, unknown>): DelegationRecord | ToolResult {
    const r = messagesFor(ctx.locale).delegation.reply;
    const id = typeof args["delegationId"] === "string" ? args["delegationId"].trim() : "";
    if (id === "") return failure(r.delegationIdMissing);
    return this.deps.service.ownedBy(ctx.sessionId, id) ?? failure(r.notFound(id));
  }
}

/** 工具参数里的派工单字段（都可不给）。 */
function briefFrom(args: Record<string, unknown>): DelegationBriefInput {
  const list = (value: unknown): string[] | undefined => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined);
  const brief: DelegationBriefInput = {};
  if (typeof args["taskType"] === "string") brief.taskType = args["taskType"] as NonNullable<DelegationBriefInput["taskType"]>;
  for (const key of ["scope", "notDo", "acceptance", "verify", "references"] as const) {
    const value = list(args[key]);
    if (value !== undefined) brief[key] = value;
  }
  if (args["trial"] === true) brief.trial = true;
  return brief;
}

/**
 * 下了最终结论之后提醒主理 Agent 更新画像的那一句（需求 4.9；用户 2026-11-23 要的）。只在这次出过问题时说：
 * 返工过、列过执行方的问题、被丢弃或接手；「试一次」的委派总是说（试的目的就是更新画像）。顺利采用的不提，免得每次都多一段。
 * 只是提醒：记不记、记什么由它判断（一次性的不用记）。
 */
function profileHint(delegation: DelegationDto, verdict: DelegationVerdict, t: ServerMessages): string | null {
  const p = t.acceptance.profileHint;
  if (delegation.brief?.trial === true) return p.trial(delegation.agentName, delegation.id);
  // 「派工单没写清」算主理方的，不算执行方的问题。
  const issues = delegation.issues.filter((issue) => issue.category !== "brief_unclear");
  const reasons = [
    ...(delegation.reworkRounds > 0 ? [p.reworked(delegation.reworkRounds)] : []),
    ...(issues.length > 0 ? [p.issues(issues.length)] : []),
    ...(verdict === "discard" ? [p.discarded] : verdict === "takeover" ? [p.takenOver] : []),
  ];
  return reasons.length === 0 ? null : p.hint(delegation.agentName, reasons, delegation.id);
}
