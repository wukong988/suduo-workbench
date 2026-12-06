import { afterEach, describe, expect, it } from "vitest";
import type { DelegationIssueCategory, DelegationIssueDto, DelegationTaskType, DelegationVerdict } from "@suduo/client-contracts";
import { AgentProfileService } from "../src/application/collab/agent-profile-service.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { AgentProfileRepository } from "../src/infrastructure/db/repositories/agent-profile-repository.js";
import { messagesFor } from "../src/i18n/messages/index.js";

/**
 * 主理与执行第三步（技术设计 8b）：主理 Agent 更新画像（带依据、直接生效留历史、对人写的只能提建议）、
 * 模型更替时带条目过来、按委派记录改状态（有效 / 可能已不成立）、试一次。
 */
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup(options: { model?: string } = {}) {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  cleanups.push(() => database.close());
  const repository = new AgentProfileRepository(database);
  const state = { model: options.model ?? "model-a", clock: 1_000, seq: 0 };
  const service = new AgentProfileService({
    repository,
    agents: () => [
      { id: "codex", displayName: "Codex", version: "0.159.2" },
      { id: "claude-code", displayName: "Claude Code", version: "2.1.0" },
    ],
    resolveModel: (agentId) => ({ model: agentId === "codex" ? state.model : null, effort: null }),
    projectName: (projectId) => (projectId === "p1" ? "订单中心" : null),
    now: () => (state.clock += 10),
  });
  /** 写一行委派记录（下结论时委派服务做的事）。 */
  const record = (
    input: {
      taskType?: DelegationTaskType;
      verdict?: DelegationVerdict;
      rework?: number;
      issues?: DelegationIssueCategory[];
      model?: string;
      agentId?: string;
      projectId?: string | null;
      trial?: boolean;
      humanJoined?: boolean;
    } = {},
  ): string => {
    const id = `d-${String((state.seq += 1))}`;
    const at = (state.clock += 10);
    service.writeRecord(
      {
        id,
        agentId: input.agentId ?? "codex",
        modelKey: input.model ?? state.model,
        reasoningEffort: null,
        agentVersion: null,
        projectId: input.projectId === undefined ? "p1" : input.projectId,
        projectName: "订单中心",
        requirementLabel: null,
        sessionTitle: null,
        task: `任务 ${id}`,
        taskType: input.taskType ?? "implement",
        dirMode: "worktree",
        verdict: input.verdict ?? "adopt",
        verdictBy: "agent",
        reworkRounds: input.rework ?? 0,
        issues: (input.issues ?? []).map(
          (category, index): DelegationIssueDto => ({ id: `${id}-i${String(index)}`, category, file: null, line: null, problem: "问题", suggestion: null, round: 0, by: "agent", phase: "verdict" as DelegationIssueDto["phase"], addressed: false }),
        ),
        facts: null,
        durationMs: null,
        additions: 0,
        deletions: 0,
        redoOf: null,
        createdAt: at,
        decidedAt: at,
      },
      { trial: input.trial === true, humanJoined: input.humanJoined === true },
    );
    return id;
  };
  const lead = (input: Partial<Parameters<AgentProfileService["leadUpdate"]>[0]> & { action: "add" | "update" | "retire" | "set_tier" }) =>
    service.leadUpdate({ sessionId: "s-lead", agentId: "codex", evidence: [], projectId: null, reason: "", ...input });
  const text = (result: ReturnType<AgentProfileService["leadUpdate"]>) => (result.outcome === "rejected" ? result.reason(messagesFor("zh-CN")) : "");
  return { database, repository, service, state, record, lead, text };
}

describe("主理 Agent 更新画像", () => {
  it("必须带依据，依据得是这家 Agent 已经下过结论的委派；写进去的条目来源是主理 Agent，留一行历史", () => {
    const context = setup();
    const noEvidence = context.lead({ action: "add", kind: "notice", content: "派工时写明不要加新依赖" });
    expect(context.text(noEvidence)).toContain("要带依据");
    const other = context.record({ agentId: "claude-code", model: "x" });
    expect(context.text(context.lead({ action: "add", kind: "notice", content: "x", evidence: ["nope", other] }))).toContain(`这些不是这家 Agent 已经下过结论的委派：nope、${other}`);
    expect(context.service.profile("codex").entries).toEqual([]);

    const evidence = context.record({ issues: ["over_design", "brief_unclear"] });
    const added = context.lead({ action: "add", kind: "notice", content: "  派工时写明不要加新依赖  ", evidence: [evidence], reason: "两次都自己加了依赖" });
    expect(added.outcome).toBe("applied");
    const [entry] = context.service.profile("codex").entries;
    // 问题类别没给：取依据的委派里出现过的（「派工单没写清」算主理方的，不取）。
    expect(entry).toMatchObject({ kind: "notice", content: "派工时写明不要加新依赖", source: "lead", owner: "lead", status: "active", evidence: [evidence], categories: ["over_design"], suggestions: [] });
    expect(context.service.entryHistory(entry!.id)).toMatchObject([{ action: "create", actor: "lead", before: null, note: "两次都自己加了依赖" }]);
    // 派工须知下次派工时照常附带。
    expect(context.service.notices("codex", "model-a", "p1")).toEqual(["派工时写明不要加新依赖"]);
    expect(context.text(context.lead({ action: "add", kind: "tier", content: "x", evidence: [evidence] }))).toContain("add 要给 kind");
    expect(context.text(context.lead({ action: "update", entryId: "missing", content: "x", evidence: [evidence] }))).toContain("没有条目 missing");
  });

  it("自己写的条目直接改、直接撤（撤要写原因），每次留历史，人可以恢复到某一版", () => {
    const context = setup();
    const first = context.record({ issues: ["over_design"] });
    const second = context.record({ issues: ["over_defensive"] });
    context.lead({ action: "add", kind: "observation", content: "第一版", evidence: [first] });
    const id = context.service.profile("codex").entries[0]!.id;
    expect(context.lead({ action: "update", entryId: id, content: "第二版", evidence: [second] }).outcome).toBe("applied");
    expect(context.service.profile("codex").entries[0]).toMatchObject({ content: "第二版", evidence: [second, first], categories: ["over_design", "over_defensive"] });
    expect(context.text(context.lead({ action: "retire", entryId: id }))).toContain("retire 要写 reason");
    expect(context.lead({ action: "retire", entryId: id, reason: "已经不这样了" }).outcome).toBe("applied");
    expect(context.service.profile("codex").entries[0]).toMatchObject({ status: "retired" });
    const history = context.service.entryHistory(id);
    expect(history.map((row) => [row.action, row.actor, row.after.content, row.after.status])).toEqual([
      ["retire", "lead", "第二版", "retired"],
      ["update", "lead", "第二版", "active"],
      ["create", "lead", "第一版", "active"],
    ]);
    // 人恢复到第一版：内容、状态回去；人恢复的算人的。
    const restored = context.service.restoreEntry(id, history[2]!.id);
    expect(restored).toMatchObject({ content: "第一版", status: "active", source: "user", owner: "user", evidence: [first] });
    expect(context.service.entryHistory(id)[0]).toMatchObject({ action: "restore", actor: "user" });
  });

  it("人写的、钉住的条目不改：留一条修改建议，人接受才生效（仍算人的），忽略就不再显示；新的建议取代没处理的旧建议", () => {
    const context = setup();
    const evidence = context.record({ issues: ["ui_look"] });
    const mine = context.service.createEntry("codex", { modelKey: "model-a", kind: "notice", content: "我写的要求" });
    expect(context.lead({ action: "update", entryId: mine.id, content: "它想改成这样", evidence: [evidence], reason: "原来的说法太宽" }).outcome).toBe("suggested");
    expect(context.lead({ action: "update", entryId: mine.id, content: "它又想改成那样", evidence: [evidence], reason: "再想了想" }).outcome).toBe("suggested");
    let entry = context.service.profile("codex").entries[0]!;
    expect(entry).toMatchObject({ content: "我写的要求", owner: "user" });
    expect(entry.suggestions).toMatchObject([{ action: "update", content: "它又想改成那样", reason: "再想了想", evidence: [evidence] }]);
    // 忽略：不再显示，条目不变。
    context.service.decideSuggestion(entry.suggestions[0]!.id, false);
    expect(context.service.profile("codex").entries[0]).toMatchObject({ content: "我写的要求", suggestions: [] });
    // 再提一条，这次接受。
    context.lead({ action: "update", entryId: mine.id, content: "接受的版本", evidence: [evidence], reason: "x" });
    entry = context.service.profile("codex").entries[0]!;
    const accepted = context.service.decideSuggestion(entry.suggestions[0]!.id, true);
    expect(accepted).toMatchObject({ content: "接受的版本", owner: "user", source: "user", evidence: [evidence], suggestions: [] });
    expect(context.service.entryHistory(mine.id)[0]).toMatchObject({ action: "update", actor: "user", note: "x" });

    // 主理 Agent 自己写的条目被人钉住之后，它也只能提建议；建议撤掉的，人接受了才撤。
    context.lead({ action: "add", kind: "observation", content: "它写的", evidence: [evidence] });
    const its = context.service.profile("codex").entries.find((item) => item.content === "它写的")!;
    context.service.updateEntry(its.id, { pinned: true });
    expect(context.lead({ action: "retire", entryId: its.id, reason: "不成立了" }).outcome).toBe("suggested");
    const pending = context.service.profile("codex").entries.find((item) => item.id === its.id)!;
    expect(pending).toMatchObject({ status: "active", suggestions: [{ action: "retire" }] });
    expect(context.service.decideSuggestion(pending.suggestions[0]!.id, true)).toMatchObject({ status: "retired" });
  });

  it("档位：主理 Agent 可以直接设；人设过的它只能提建议（R25）", () => {
    const context = setup();
    const evidence = context.record({ taskType: "ui", verdict: "discard", issues: ["ui_look"] });
    expect(context.lead({ action: "set_tier", taskType: "ui", tier: "none", evidence: [evidence], reason: "界面两次都丢弃" }).outcome).toBe("applied");
    let profile = context.service.profile("codex");
    expect(profile.tiers.ui).toBe("none");
    expect(profile.tierEntries).toMatchObject([{ taskType: "ui", tier: "none", source: "lead", owner: "lead", evidence: [evidence] }]);
    // 人改成严管：算人的。
    context.service.setTier("codex", { modelKey: "model-a", taskType: "ui", tier: "strict" });
    expect(context.lead({ action: "set_tier", taskType: "ui", tier: "free", evidence: [evidence] }).outcome).toBe("suggested");
    profile = context.service.profile("codex");
    expect(profile.tiers.ui).toBe("strict");
    expect(profile.tierEntries[0]).toMatchObject({ owner: "user", source: "user", suggestions: [{ action: "update", tier: "free" }] });
    context.service.decideSuggestion(profile.tierEntries[0]!.suggestions[0]!.id, true);
    expect(context.service.profile("codex").tiers.ui).toBe("free");
    expect(context.text(context.lead({ action: "set_tier", taskType: "nope", tier: "none", evidence: [evidence] }))).toContain("档位或任务类型不对");
  });

  it("给主理 Agent 的画像全文带每条的 ID、标记与最近的委派（引用作依据）；导出给人的不带", () => {
    const context = setup();
    const evidence = context.record({ taskType: "ui", verdict: "takeover", rework: 1, issues: ["ui_look"] });
    context.lead({ action: "add", kind: "notice", content: "界面照着现有组件写", evidence: [evidence] });
    const mine = context.service.createEntry("codex", { modelKey: "model-a", kind: "observation", content: "我的观察" });
    const its = context.service.profile("codex").entries.find((item) => item.kind === "notice")!;
    const forLead = context.service.fullText("codex", "zh-CN", { forLead: true });
    expect(forLead).toContain(`- 界面照着现有组件写 [${its.id}]`);
    expect(forLead).toContain(`- 我的观察 [${mine.id}]（用户写的或钉住的，你只能提建议）`);
    expect(forLead).toContain("## 最近的委派（更新画像时引用它们的 ID 作依据）");
    expect(forLead).toContain(`- ${evidence} · 界面 · 接手 · 返工 1 轮 · 问题：界面外观`);
    const exported = context.service.fullText("codex", "zh-CN", { modelKey: "model-a" });
    expect(exported).not.toContain(its.id);
    expect(exported).not.toContain("最近的委派");
  });
});

describe("按委派记录改条目的状态", () => {
  it("派工须知：对应类别的问题连续 5 次没再出现 → 可能已不成立（照常附带）；又出现 → 回到有效", () => {
    const context = setup();
    const evidence = context.record({ issues: ["over_design"] });
    context.lead({ action: "add", kind: "notice", content: "不要过度设计", evidence: [evidence] });
    const id = context.service.profile("codex").entries[0]!.id;
    for (let index = 0; index < 4; index += 1) context.record({ issues: ["hard_to_read"] });
    expect(context.service.profile("codex").entries[0]).toMatchObject({ status: "active" });
    context.record();
    expect(context.service.profile("codex").entries[0]).toMatchObject({ status: "stale" });
    expect(context.service.entryHistory(id)[0]).toMatchObject({ action: "status", actor: "system", after: { status: "stale" } });
    // 只是标记：派工须知照常附带，给主理 Agent 的全文里写明。
    expect(context.service.notices("codex", "model-a", "p1")).toEqual(["不要过度设计"]);
    expect(context.service.fullText("codex", "zh-CN", { forLead: true })).toContain(`- 不要过度设计 [${id}]（可能已不成立）`);
    // 又出现了：回到有效，依据加上这一次。
    const again = context.record({ issues: ["over_design"] });
    expect(context.service.profile("codex").entries[0]).toMatchObject({ status: "active", evidence: [again, evidence] });
  });

  it("没有问题类别的派工须知、观察、常规与放手的档位不判断；标了「不计入画像」的记录不看", () => {
    const context = setup();
    context.service.createEntry("codex", { modelKey: "model-a", kind: "notice", content: "人写的，没有类别" });
    context.service.setTier("codex", { modelKey: "model-a", taskType: "implement", tier: "free" });
    context.service.setTier("codex", { modelKey: "model-a", taskType: "ui", tier: "strict" });
    // 3 次干净的界面任务，其中一次被标了「不计入画像」；再来 2 次：算数的只有 4 次，还不标。
    const ids = [0, 1, 2].map(() => context.record({ taskType: "ui" }));
    context.service.updateRecord(ids[1]!, { excluded: true });
    for (let index = 0; index < 2; index += 1) context.record({ taskType: "ui" });
    for (let index = 0; index < 6; index += 1) context.record({ taskType: "implement" });
    const profile = context.service.profile("codex");
    expect(profile.entries[0]).toMatchObject({ status: "active" });
    expect(profile.tierEntries.map((entry) => [entry.taskType, entry.status]).sort()).toEqual([
      ["implement", "active"],
      ["ui", "active"],
    ]);
    // 再来一次干净的界面任务（第 5 次算数的）：严管标成可能已不成立。
    context.record({ taskType: "ui" });
    expect(context.service.profile("codex").tierEntries.find((entry) => entry.taskType === "ui")).toMatchObject({ tier: "strict", status: "stale" });
  });
});

describe("模型更替", () => {
  it("新模型第一次用到时新建画像：有效、未验证与钉住的条目带过来并标未验证；放手不带；可能已不成立的、已撤的不带；旧画像原样留着", () => {
    const context = setup();
    const evidence = context.record({ taskType: "ui", verdict: "discard", issues: ["ui_look"] });
    context.lead({ action: "add", kind: "notice", content: "界面照着现有组件写", evidence: [evidence] });
    const mine = context.service.createEntry("codex", { modelKey: "model-a", kind: "notice", content: "我写的要求" });
    const retired = context.service.createEntry("codex", { modelKey: "model-a", kind: "observation", content: "已撤的" });
    context.service.updateEntry(retired.id, { status: "retired" });
    context.service.setTier("codex", { modelKey: "model-a", taskType: "ui", tier: "none" });
    context.service.setTier("codex", { modelKey: "model-a", taskType: "bulk", tier: "free" });
    context.service.setTier("codex", { modelKey: "model-a", taskType: "docs", tier: "strict" });

    // 换模型了：主理 Agent 在第一次派给它之前，列 Agent 时就看得到带过来的条目。
    context.state.model = "model-b";
    const summary = context.service.summaryLines("codex", "zh-CN", "p1").join("\n");
    expect(summary).toContain("模型 model-b · 还没有委派记录");
    expect(summary).toContain("界面=不派（未验证）");
    expect(summary).toContain("文档=严管（未验证）");
    expect(summary).not.toContain("批量改动");
    expect(summary).toContain("派工须知 2 条");

    const next = context.service.profile("codex");
    expect(next).toMatchObject({ modelKey: "model-b", inheritedFrom: "model-a" });
    expect(next.tiers).toMatchObject({ ui: "none", docs: "strict", bulk: "normal" });
    expect(next.entries.map((entry) => [entry.content, entry.source, entry.status, entry.owner]).sort()).toEqual([
      // 没有问题类别的派工须知没法按委派记录判断：带过来不标未验证（标了就永远转不了正）。
      ["我写的要求", "inherited", "active", "user"],
      ["界面照着现有组件写", "inherited", "unverified", "lead"],
    ]);
    expect(context.service.entryHistory(next.entries[0]!.id)).toMatchObject([{ action: "inherit", actor: "system", note: "model-a" }]);
    // 人写的带过来之后主理 Agent 仍然只能提建议。
    const carried = next.entries.find((entry) => entry.content === "我写的要求")!;
    const record = context.record({ taskType: "implement" });
    expect(context.lead({ action: "update", entryId: carried.id, content: "改", evidence: [record] }).outcome).toBe("suggested");
    // 旧模型的画像原样留着，可以切回去看。
    const old = context.service.profile("codex", "model-a");
    expect(old.entries.find((entry) => entry.id === mine.id)).toMatchObject({ status: "active", source: "user" });
    expect(old.tiers).toMatchObject({ ui: "none", bulk: "free" });
    expect(next.models.map((model) => model.modelKey)).toEqual(["model-b", "model-a"]);
  });

  it("带过来的条目在新模型上：问题又出现 → 转为有效、依据换成新模型的委派；连续 5 次没出现 → 可能已不成立", () => {
    const context = setup();
    const old = context.record({ taskType: "ui", verdict: "discard", issues: ["ui_look"] });
    context.lead({ action: "set_tier", taskType: "ui", tier: "none", evidence: [old] });
    context.lead({ action: "add", kind: "notice", content: "不要过度防御", evidence: [context.record({ issues: ["over_defensive"] })], categories: ["over_defensive"] });
    context.state.model = "model-b";
    // 新模型上界面任务又没做好（人自己 @ 出去的）：不派转正，依据换成这次。
    const hit = context.record({ taskType: "ui", verdict: "takeover", issues: ["ui_look"] });
    let profile = context.service.profile("codex");
    expect(profile.tierEntries[0]).toMatchObject({ tier: "none", status: "active", source: "inherited", evidence: [hit] });
    expect(profile.entries[0]).toMatchObject({ content: "不要过度防御", status: "unverified" });
    // 派工须知针对的问题连续 5 次没出现。
    for (let index = 0; index < 5; index += 1) context.record({ taskType: "implement" });
    profile = context.service.profile("codex");
    expect(profile.entries[0]).toMatchObject({ status: "stale" });
    expect(profile.tierEntries[0]).toMatchObject({ status: "active" });
  });

  it("认不出模型（unknown）的不继承；没有上一份画像时不为新模型建空画像", () => {
    const context = setup({ model: "model-a" });
    expect(context.service.profile("codex")).toMatchObject({ modelKey: "model-a", entries: [], inheritedFrom: null });
    expect(context.repository.findProfile("codex", "model-a")).toBeNull();
    context.service.createEntry("codex", { modelKey: "model-a", kind: "notice", content: "要求" });
    context.record({ model: "unknown" });
    expect(context.repository.findProfile("codex", "unknown")).toBeNull();
  });
});

describe("试一次", () => {
  it("人对「不派」的档位点试一次：主理 Agent 在摘要里看得到；那次委派下了结论后「待试」清掉，并照常参与状态判断", () => {
    const context = setup();
    const evidence = context.record({ taskType: "ui", verdict: "discard", issues: ["ui_look"] });
    context.lead({ action: "set_tier", taskType: "ui", tier: "none", evidence: [evidence] });
    const tier = context.service.profile("codex").tierEntries[0]!;
    expect(context.service.trialPending("codex", "model-a", "ui")).toBe(false);
    expect(context.service.setTrial(tier.id, true).trialAt).not.toBeNull();
    expect(context.service.trialPending("codex", "model-a", "ui")).toBe(true);
    expect(context.service.trialPending("codex", "model-a", "implement")).toBe(false);
    const summary = context.service.summaryLines("codex", "zh-CN", "p1").join("\n");
    expect(summary).toContain('用户想让它在「界面」类任务上试一次');
    expect(summary).toContain('taskType: "ui"、trial: true');
    expect(context.service.fullText("codex", "zh-CN", { forLead: true })).toContain("用户想让它试一次");
    // 别的任务类型的委派不清；这类任务的「试一次」下了结论才清。
    context.record({ taskType: "implement", trial: true });
    expect(context.service.trialPending("codex", "model-a", "ui")).toBe(true);
    context.record({ taskType: "ui", trial: true });
    expect(context.service.trialPending("codex", "model-a", "ui")).toBe(false);
    expect(context.service.profile("codex").tierEntries[0]).toMatchObject({ trialAt: null, tier: "none", status: "active" });
    // 再点、再取消。
    context.service.setTrial(tier.id, true);
    expect(context.service.setTrial(tier.id, false).trialAt).toBeNull();
  });

  it("只有「不派」的档位、或未验证的条目能试；别的条目点了说明原因", () => {
    const context = setup();
    const evidence = context.record({ issues: ["over_design"] });
    context.lead({ action: "add", kind: "notice", content: "有效的要求", evidence: [evidence] });
    const entry = context.service.profile("codex").entries[0]!;
    expect(() => context.service.setTrial(entry.id, true)).toThrowError(expect.objectContaining({ statusCode: 400 }));
    context.state.model = "model-b";
    const carried = context.service.profile("codex").entries[0]!;
    expect(carried.status).toBe("unverified");
    expect(context.service.setTrial(carried.id, true).trialAt).not.toBeNull();
    expect(context.service.summaryLines("codex", "zh-CN", null).join("\n")).toContain("用户想让它试一次，验证这条还成不成立：有效的要求");
  });
});

describe("第三步独立复核后的加固", () => {
  it("试一次：派工时按估计的模型查、下结论按实际上报的模型记——「待试」照样清掉，不会之后每次都被当成试一次", () => {
    const context = setup({ model: "alias" });
    const first = context.record({ taskType: "ui", verdict: "discard", issues: ["ui_look"] });
    context.lead({ action: "set_tier", taskType: "ui", tier: "none", evidence: [first] });
    context.service.setTrial(context.service.profile("codex").tierEntries[0]!.id, true);
    expect(context.service.trialPending("codex", "alias", "ui")).toBe(true);
    // 那次委派实际上报的是真名。
    context.record({ taskType: "ui", model: "real-name", trial: true });
    expect(context.service.trialPending("codex", "alias", "ui")).toBe(false);
  });

  it("人撤掉、改了适用范围的条目算人的：主理 Agent 不能改回来、不能再撤，只能另加；人撤掉的档位它重新设时另起一条", () => {
    const context = setup();
    const evidence = context.record({ issues: ["over_design"] });
    context.lead({ action: "add", kind: "notice", content: "它写的", evidence: [evidence] });
    const its = context.service.profile("codex").entries[0]!;
    expect(context.service.updateEntry(its.id, { status: "retired" })).toMatchObject({ status: "retired", owner: "user" });
    expect(context.text(context.lead({ action: "update", entryId: its.id, content: "想改回来", evidence: [evidence] }))).toContain("已经撤掉了，不能再改");
    expect(context.text(context.lead({ action: "retire", entryId: its.id, reason: "x" }))).toContain("已经撤掉了");
    expect(context.service.profile("codex").entries[0]).toMatchObject({ status: "retired", content: "它写的" });
    // 只是钉住 / 取消钉住不算人改了内容。
    context.lead({ action: "add", kind: "observation", content: "另一条", evidence: [evidence] });
    const other = context.service.profile("codex").entries.find((entry) => entry.content === "另一条")!;
    context.service.updateEntry(other.id, { pinned: true });
    expect(context.service.updateEntry(other.id, { pinned: false })).toMatchObject({ owner: "lead" });
    // 改了适用范围：算人的。
    expect(context.service.updateEntry(other.id, { projectId: "p1" })).toMatchObject({ owner: "user" });
    expect(context.lead({ action: "update", entryId: other.id, content: "改", evidence: [evidence] }).outcome).toBe("suggested");

    // 档位：主理 Agent 建议撤掉人设的「严管」，人接受了；之后它重新设，是新的一条，人撤掉的那条不动。
    context.service.setTier("codex", { modelKey: "model-a", taskType: "docs", tier: "strict" });
    const tier = context.service.profile("codex").tierEntries.find((entry) => entry.taskType === "docs")!;
    context.lead({ action: "retire", entryId: tier.id, reason: "连续干净" });
    context.service.decideSuggestion(context.service.profile("codex").tierEntries.find((entry) => entry.id === tier.id)!.suggestions[0]!.id, true);
    expect(context.service.profile("codex").tiers.docs).toBe("normal");
    expect(context.lead({ action: "set_tier", taskType: "docs", tier: "none", evidence: [evidence] }).outcome).toBe("applied");
    const now = context.service.profile("codex").tierEntries.find((entry) => entry.taskType === "docs")!;
    expect(now).toMatchObject({ tier: "none", owner: "lead" });
    expect(now.id).not.toBe(tier.id);
    expect(context.repository.getEntry(tier.id)).toMatchObject({ status: "retired", owner: "user", tier: "strict" });
  });

  it("依据：标了「不计入画像」的不算；没指定模型时写进依据所在模型的画像，不是「现在估计会用的」那份", () => {
    const context = setup();
    const excluded = context.record({ issues: ["over_design"] });
    context.service.updateRecord(excluded, { excluded: true });
    expect(context.text(context.lead({ action: "add", kind: "notice", content: "x", evidence: [excluded] }))).toContain("这些不是这家 Agent 已经下过结论的委派");
    const onOther = context.record({ model: "model-x", issues: ["over_design"] });
    expect(context.lead({ action: "add", kind: "notice", content: "写在它实际跑的模型上", evidence: [onOther] })).toMatchObject({ outcome: "applied", modelKey: "model-x" });
    expect(context.service.profile("codex", "model-x").entries.map((entry) => entry.content)).toEqual(["写在它实际跑的模型上"]);
    expect(context.service.profile("codex", "model-x").entries[0]).toMatchObject({ source: "lead", status: "active" });
  });

  it("上一份画像从没有过委派记录：是同一个模型换了叫法——整份挪过来，条目原样（不变未验证、「放手」不丢）", () => {
    const context = setup({ model: "alias" });
    context.service.createEntry("codex", { modelKey: "alias", kind: "notice", content: "我刚写的" });
    context.service.setTier("codex", { modelKey: "alias", taskType: "bulk", tier: "free" });
    // 第一次委派，它报出了真名。
    context.state.model = "real-name";
    context.record({ model: "real-name", taskType: "bulk" });
    const profile = context.service.profile("codex");
    expect(profile).toMatchObject({ modelKey: "real-name", inheritedFrom: null });
    expect(profile.tiers.bulk).toBe("free");
    expect(profile.entries.map((entry) => [entry.content, entry.source, entry.status])).toEqual([["我刚写的", "user", "active"]]);
    expect(context.repository.findProfile("codex", "alias")).toBeNull();
  });

  it("事后补记问题也会让条目的状态跟着变", () => {
    const context = setup();
    const old = context.record({ issues: ["over_defensive"] });
    context.lead({ action: "add", kind: "notice", content: "不要过度防御", evidence: [old], categories: ["over_defensive"] });
    for (let index = 0; index < 5; index += 1) context.record();
    expect(context.service.profile("codex").entries[0]).toMatchObject({ status: "stale" });
    // 采用之后才发现最近那次其实又犯了：补记一条，条目回到有效。
    const late = context.record();
    expect(context.service.profile("codex").entries[0]).toMatchObject({ status: "stale" });
    context.service.updateRecord(late, { addIssue: { category: "over_defensive", problem: "又加了没要求的兜底" } });
    expect(context.service.profile("codex").entries[0]).toMatchObject({ status: "active" });
  });
});

describe("人在子会话里插过话（成员栏二期 R8）", () => {
  it("第一次写记录时默认不计入画像；人改回计入后，再下结论也不被改回去；没插话的照常计入", () => {
    const context = setup();
    const joined = context.record({ humanJoined: true });
    expect(context.repository.getRecord(joined)?.excluded).toBe(true);
    context.service.updateRecord(joined, { excluded: false });
    // 同一次委派再下结论（返工后）：覆盖这一行，但不再动人改过的「计入」。
    context.service.writeRecord({ ...context.repository.getRecord(joined)!, verdict: "adopt" }, { humanJoined: true });
    expect(context.repository.getRecord(joined)?.excluded).toBe(false);
    const plain = context.record();
    expect(context.repository.getRecord(plain)?.excluded).toBe(false);
  });
});
