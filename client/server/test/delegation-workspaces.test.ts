import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EventEnvelope, JsonValue, RuntimeApprovalMode, SessionDto } from "@suduo/client-contracts";
import { AgentProfileService } from "../src/application/collab/agent-profile-service.js";
import { DelegationService } from "../src/application/collab/delegation-service.js";
import { DelegationTools } from "../src/application/collab/delegation-tools.js";
import { DelegationWorkspaces, splitDiff } from "../src/application/collab/delegation-workspaces.js";
import { WorktreeManager } from "../src/application/collab/worktree-manager.js";
import type { ProjectedRound } from "../src/application/context/session-projection.js";
import { EventBroker } from "../src/application/event-broker.js";
import { stableClientTurnId } from "../src/application/message-service.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { AgentProfileRepository } from "../src/infrastructure/db/repositories/agent-profile-repository.js";
import { DelegationRepository } from "../src/infrastructure/db/repositories/delegation-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { messagesFor } from "../src/i18n/messages/index.js";

/**
 * 主理与执行第二步（ADR-0030）：委派的独立工作目录——从发起会话现在的样子建、按 git 量改动、采用才合回、
 * 对不上不动发起目录、撤回、下结论后收进分支、接着做时建回来。都用真实的 git 仓库。
 */

const cleanups: Array<() => void> = [];
afterEach(async () => {
  for (let index = 0; index < 6; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function repo() {
  // macOS 的临时目录是符号链接：git 报的路径是解析后的，这里先解析好。
  const root = realpathSync(mkdtempSync(join(tmpdir(), "suduo-deleg-main-")));
  const data = realpathSync(mkdtempSync(join(tmpdir(), "suduo-deleg-data-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }), () => rmSync(data, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Tester");
  git("config", "user.email", "tester@example.com");
  writeFileSync(join(root, ".gitignore"), "node_modules/\n");
  writeFileSync(join(root, "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(root, "keep.txt"), "keep\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return { root, data, git };
}

function setup(options: { mode?: RuntimeApprovalMode; lead?: boolean; git?: boolean; subdir?: string } = {}) {
  const { root, data, git } = options.git === false ? { root: realpathSync(mkdtempSync(join(tmpdir(), "suduo-deleg-plain-"))), data: realpathSync(mkdtempSync(join(tmpdir(), "suduo-deleg-data-"))), git: null } : repo();
  if (options.git === false) cleanups.push(() => rmSync(root, { recursive: true, force: true }), () => rmSync(data, { recursive: true, force: true }));
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  cleanups.push(() => database.close());
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const delegations = new DelegationRepository(database);
  // 项目目录可以只是仓库的一个子目录（单仓多项目）。
  const projectDir = options.subdir === undefined ? root : join(root, options.subdir);
  if (options.subdir !== undefined && git !== null) {
    mkdirSync(join(projectDir, "src"), { recursive: true });
    writeFileSync(join(projectDir, "src", "index.ts"), "export {};\n");
    git("add", "-A");
    git("commit", "-q", "-m", "add project");
  }
  const project = projects.create({ name: "订单中心", rootPath: projectDir, rootPathKey: projectDir });
  const parent = sessions.create({ projectId: project.id, title: "导出对账单", state: "active", agentId: "claude-code", approvalMode: (options.mode ?? "auto") as never });
  if (options.lead !== false) sessions.setWorkMode(parent.id, "lead", ["codex"]);
  const broker = new EventBroker();
  const sent: Array<{ sessionId: string; text: string }> = [];
  const rounds = new Map<string, ProjectedRound[]>();
  const worktrees = new WorktreeManager();
  const workspaces = new DelegationWorkspaces({ worktrees, root: join(data, "worktrees"), log: () => undefined });
  const checkpoints: string[] = [];
  let clock = 1_000;
  const profiles = new AgentProfileService({
    repository: new AgentProfileRepository(database),
    agents: () => [{ id: "codex", displayName: "Codex", version: "0.159.2" }],
    resolveModel: () => ({ model: "model-b", effort: null }),
    projectName: () => "订单中心",
    now: () => (clock += 1),
  });
  const service = new DelegationService({
    delegations,
    sessions,
    threads: { getPrimary: (sessionId) => ({ id: "binding-" + sessionId, threadRef: { runtimeId: "r", runtimeKind: "codex", threadId: "t-" + sessionId } }) as never },
    approvals: { countPendingBySession: () => 0 },
    ledger: { append: () => ({ seq: 1 }) as never } as never,
    broker,
    messages: {
      send: async (sessionId, input) => {
        const first = input.content[0];
        sent.push({ sessionId, text: first?.type === "text" ? first.text : "" });
        return { turnRef: { turnId: "turn-x" } };
      },
    },
    clientTurnId: stableClientTurnId,
    mergesIntoRunningTurn: () => false,
    interrupt: async () => undefined,
    scheduler: { sessionRunning: () => false, cancel: () => true, queuePosition: () => null },
    rounds: (sessionId) => rounds.get(sessionId) ?? [],
    createChild: async ({ parent: source, agentId, task, workspacePath }) => {
      const child = sessions.create({
        projectId: source.projectId,
        title: task,
        state: "active",
        agentId,
        graph: { parentSessionId: source.id, rootSessionId: source.id, relation: "delegate" },
        ...(workspacePath === undefined ? {} : { workspacePath }),
      });
      return { id: child.id } as SessionDto;
    },
    agentProblem: () => null,
    agentName: () => "Codex",
    profiles,
    workspaceRoot: (sessionId) => sessions.getById(sessionId)?.workspacePath ?? projectDir,
    recordContext: () => ({ projectName: "订单中心", requirementLabel: "REQ-120 导出对账单" }),
    workspaces,
    checkpointBeforeMerge: async (session) => {
      checkpoints.push(session.id);
    },
    projectName: () => "订单中心",
    now: () => (clock += 1),
    log: () => undefined,
  });
  const tools = new DelegationTools({ service, agents: () => [{ id: "codex", displayName: "Codex", runtimeAvailable: true, enabled: true, status: "ready" } as never], usage: () => ({ running: 0, queued: 0 }) });
  const ctx = { sessionId: parent.id, locale: "zh-CN" } as never;
  const textOf = (result: { contentItems: Array<{ type: string; text?: string }> }) => result.contentItems.map((item) => item.text ?? "").join("\n");
  /** 子会话这一轮做完；独立目录的改动要用 git 量，等它收尾。 */
  const finish = async (id: string) => {
    const child = service.get(id).childSessionId!;
    broker.publish({ seq: 1, eventId: "e", sessionId: child, source: "test", type: "turn.completed", payload: { turn: { id: "turn-x", status: "completed" } }, threadRef: null, turnRef: { threadId: "t", turnId: "turn-x" }, ts: 1 } as unknown as EventEnvelope<string, JsonValue>);
    for (let index = 0; index < 200 && service.get(id).status === "running"; index += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const start = (extra: Record<string, unknown> = {}) =>
    service.start({ parentSessionId: parent.id, agentId: "codex", task: "实现导出接口", origin: "agent", brief: { taskType: "implement", scope: ["src/**", "a.txt"], verify: [] }, ...extra });
  const workdir = (id: string) => delegations.getById(id)!.workspace!.path!;
  return { projectDir, root, data, git, database, service, sessions, delegations, project, parent, sent, rounds, worktrees, workspaces, checkpoints, tools, ctx, textOf, finish, start, workdir };
}

/** 执行方在它的目录里干活：改一个文件、加一个文件、删一个文件，还用 shell 之类运行时不上报的方式改。 */
function work(dir: string): void {
  writeFileSync(join(dir, "a.txt"), "one\ntwo\nthree\nfour from worker\n");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "export.ts"), "export const x = 1;\n");
  rmSync(join(dir, "keep.txt"));
}

describe("独立工作目录的底层能力", () => {
  it("快照带上没提交的改动与没跟踪的新文件（照 .gitignore），不动发起目录的索引、工作区与分支", async () => {
    const { root, git, workspaces, project } = setup();
    writeFileSync(join(root, "a.txt"), "one\nTWO\nthree\n");
    writeFileSync(join(root, "untracked.txt"), "new\n");
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "node_modules", "dep.js"), "x\n");
    git!("add", "keep.txt");
    const before = { status: git!("status", "--porcelain"), head: git!("rev-parse", "HEAD"), branches: git!("branch", "--list") };
    const created = await workspaces.create({ projectId: project.id, mainDir: root, delegationId: "d1", branchPrefix: "suduo/REQ-1-codex" });
    expect(created).toMatchObject({ root, branch: "suduo/REQ-1-codex" });
    expect(git!("status", "--porcelain")).toBe(before.status);
    expect(git!("rev-parse", "HEAD")).toBe(before.head);
    expect(readFileSync(join(created!.path, "a.txt"), "utf8")).toBe("one\nTWO\nthree\n");
    expect(readFileSync(join(created!.path, "untracked.txt"), "utf8")).toBe("new\n");
    expect(existsSync(join(created!.path, "node_modules"))).toBe(false);
    // 分支名被占用就加序号，不动别人的分支。
    const second = await workspaces.create({ projectId: project.id, mainDir: root, delegationId: "d2", branchPrefix: "suduo/REQ-1-codex" });
    expect(second?.branch).toBe("suduo/REQ-1-codex-2");
  });

  it("项目目录本身是一个 git 工作目录（不是主检出）：照样从它建、合回到它，主检出不动", async () => {
    const { root: origin, git, workspaces, project } = setup();
    const linked = join(realpathSync(mkdtempSync(join(tmpdir(), "suduo-deleg-linked-"))), "wt");
    cleanups.push(() => rmSync(join(linked, ".."), { recursive: true, force: true }));
    git!("worktree", "add", "-q", "-b", "feature", linked);
    writeFileSync(join(linked, "a.txt"), "one\nTWO\nthree\n");
    const created = await workspaces.create({ projectId: project.id, mainDir: linked, delegationId: "d-linked", branchPrefix: "suduo/REQ-9-codex" });
    expect(created).toMatchObject({ root: linked, subdir: "" });
    expect(readFileSync(join(created!.path, "a.txt"), "utf8")).toBe("one\nTWO\nthree\n");
    writeFileSync(join(created!.path, "new.txt"), "from worker\n");
    const record = { mode: "isolated" as const, ...created!, mergedTip: null, present: true, note: null };
    expect(await workspaces.merge(record, "d-linked", { apply: true })).toMatchObject({ ok: true, files: 1 });
    expect(readFileSync(join(linked, "new.txt"), "utf8")).toBe("from worker\n");
    expect(existsSync(join(origin, "new.txt"))).toBe(false);
    expect(readFileSync(join(origin, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    await workspaces.save(record, "SuDuo: test");
    expect(existsSync(created!.path)).toBe(false);
    expect(git!("show", "suduo/REQ-9-codex:new.txt")).toBe("from worker\n");
    // 人自己的这个工作目录还登记着。
    expect(git!("worktree", "list")).toContain(linked);
  });

  it("清工作目录的记录只清自己那一条：人自己的工作目录暂时不在（比如在没插上的盘里），它的记录不动", async () => {
    const { git, worktrees, root } = setup();
    const base = realpathSync(mkdtempSync(join(tmpdir(), "suduo-deleg-away-")));
    cleanups.push(() => rmSync(base, { recursive: true, force: true }));
    const theirs = join(base, "theirs");
    const ours = join(base, "ours");
    git!("worktree", "add", "-q", "-b", "their-branch", theirs);
    git!("worktree", "add", "-q", "-b", "suduo/x", ours);
    // 两个目录都「不在了」：一个是人的盘没插上，一个是 SuDuo 的被手动删了。
    rmSync(theirs, { recursive: true, force: true });
    rmSync(ours, { recursive: true, force: true });
    await worktrees.removeWorktree(root, ours);
    const listed = git!("worktree", "list", "--porcelain");
    expect(listed).toContain(theirs);
    expect(listed).not.toContain(ours);
    // 自己那条清掉了，分支才删得了。
    await worktrees.deleteBranch(root, "suduo/x", true);
    expect(git!("for-each-ref", "--format=%(refname:short)", "refs/heads").trim().split("\n").sort()).toEqual(["main", "their-branch"]);
  });

  it("按文件切 diff：改、增、删各一段；路径带空格也认得", () => {
    const text = [
      "diff --git a/a.txt b/a.txt",
      "index 1..2 100644",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1 +1,2 @@",
      " one",
      "+two",
      "diff --git a/my file.ts b/my file.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/my file.ts",
      "@@ -0,0 +1 @@",
      "+x",
      "diff --git a/gone.txt b/gone.txt",
      "deleted file mode 100644",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-bye",
      "",
    ].join("\n");
    const files = splitDiff(text);
    expect([...files.keys()]).toEqual(["a.txt", "my file.ts", "gone.txt"]);
    expect(files.get("a.txt")).toBe("@@ -1 +1,2 @@\n one\n+two\n");
    expect(files.get("gone.txt")).toContain("-bye");
  });
});

describe("委派进独立目录", () => {
  it("主理 + 执行的会话里要改文件的委派默认进独立目录：子会话在里面干活，改动按 git 量，发起目录不动", async () => {
    const context = setup();
    const delegation = await context.start();
    expect(delegation.workspace).toEqual({ mode: "isolated", branch: "suduo/REQ-120-codex", present: true, note: null });
    const dir = context.workdir(delegation.id);
    expect(context.sessions.getById(delegation.childSessionId!)?.workspacePath).toBe(dir);
    expect(context.sent[0]!.text).toContain("你在一个独立的工作目录里干活");
    work(dir);
    await context.finish(delegation.id);
    const done = context.service.get(delegation.id);
    // 运行时什么都没上报（它用 shell 改的）：照样量得出来。
    expect(done.facts?.files.map((file) => [file.path, file.kind, file.additions, file.deletions, file.outOfScope])).toEqual([
      ["a.txt", "update", 1, 0, false],
      ["keep.txt", "delete", 0, 1, true],
      ["src/export.ts", "add", 1, 0, false],
    ]);
    expect(readFileSync(join(context.root, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(existsSync(join(context.root, "src"))).toBe(false);
    const text = context.textOf(await context.tools.wait(context.ctx, { delegationId: delegation.id, maxSeconds: 5 }));
    expect(text).toContain("它的改动在独立目录里（分支 suduo/REQ-120-codex），还没进你的目录");
    expect(text).toContain("[核实结果 · SuDuo 量的（改动按 git 量）]");
    // 主理 Agent 读改动：不用去翻它的目录。
    const diff = context.textOf(await context.tools.diff(context.ctx, { delegationId: delegation.id }));
    expect(diff).toContain("=== a.txt（修改，+1 −0）");
    expect(diff).toContain("+four from worker");
    expect(diff).toContain("=== keep.txt（删除，+0 −1，超出范围）");
    expect(context.textOf(await context.tools.diff(context.ctx, { delegationId: delegation.id, file: "src/export.ts" }))).not.toContain("a.txt");
    expect(context.textOf(await context.tools.diff(context.ctx, { delegationId: delegation.id, file: "nope.ts" }))).toContain("没有改 nope.ts");
  });

  it("排查、只读复核在同目录；单独做的会话、人自己 @ 的也在同目录；可以明说要哪一种；不是 git 仓库就按同目录并说明", async () => {
    const lead = setup();
    expect((await lead.start({ brief: { taskType: "investigate" } })).workspace?.mode).toBe("shared");
    expect((await lead.start({ workspace: "shared" })).workspace?.mode).toBe("shared");
    const solo = setup({ lead: false });
    expect((await solo.start()).workspace?.mode).toBe("shared");
    expect((await solo.start({ workspace: "isolated" })).workspace?.mode).toBe("isolated");
    const plain = setup({ git: false });
    const delegation = await plain.start();
    expect(delegation.workspace).toMatchObject({ mode: "shared", note: "项目目录不是 git 仓库（或还没有提交），丢弃时它的改动没法自动撤回" });
    plain.service.submit(delegation.childSessionId!, { summary: "x", criteria: [], notDone: [], deviations: [], assumptions: [], commands: [] });
    await plain.finish(delegation.id);
    expect(plain.textOf(await plain.tools.wait(plain.ctx, { delegationId: delegation.id, maxSeconds: 5 }))).toContain("没能进独立目录，按同目录做的");
  });
});

describe("被 .gitignore 忽略的文件", () => {
  it("执行方在独立目录里弄出来的被忽略的东西不会合回、目录收起时会删：告诉主理 Agent 是哪些、在哪里，由它先搬", async () => {
    const context = setup();
    const delegation = await context.start();
    const dir = context.workdir(delegation.id);
    work(dir);
    mkdirSync(join(dir, "node_modules", "left-pad"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
    await context.finish(delegation.id);
    const facts = context.service.get(delegation.id).facts!;
    // 不算进改动，另外列出来（整个被忽略的目录收成一项）。
    expect(facts.files.map((file) => file.path)).toEqual(["a.txt", "keep.txt", "src/export.ts"]);
    expect(facts.left).toEqual({ dir, ignored: ["node_modules/"], nested: [] });
    const text = context.textOf(await context.tools.wait(context.ctx, { delegationId: delegation.id, maxSeconds: 5 }));
    expect(text).toContain(`要留的先从 ${dir} 搬过来再下结论）：node_modules/`);
    await context.service.verdict(delegation.id, { verdict: "adopt", by: "agent" });
    expect(existsSync(join(context.root, "node_modules"))).toBe(false);
    // 目录收起之后不再提（东西已经不在了）。
    expect(existsSync(dir)).toBe(false);
    expect(context.service.resultText(context.delegations.getById(delegation.id)!, messagesFor("zh-CN"))).not.toContain(".gitignore");
  });

  it("没有被忽略的东西就不带这一项", async () => {
    const context = setup();
    const delegation = await context.start();
    work(context.workdir(delegation.id));
    await context.finish(delegation.id);
    expect(context.service.get(delegation.id).facts?.left).toBeUndefined();
    expect(context.textOf(await context.tools.wait(context.ctx, { delegationId: delegation.id, maxSeconds: 5 }))).not.toContain(".gitignore");
  });
});

describe("工作目录收起之后子会话的「改动」面板", () => {
  it("按 git 给它改了什么（起点到分支），不把所有文件都算成已删除；目录还在时不接管", async () => {
    const context = setup();
    const delegation = await context.start();
    const child = delegation.childSessionId!;
    work(context.workdir(delegation.id));
    await context.finish(delegation.id);
    // 目录还在：照常比目录（这里返回 null 交还给原来的做法）。
    expect(await context.service.stowedChanges(child)).toBeNull();
    expect(await context.service.stowedDiff(child, "a.txt")).toBeNull();
    await context.service.verdict(delegation.id, { verdict: "discard", by: "agent" });
    expect(existsSync(context.workdir(delegation.id))).toBe(false);
    expect(await context.service.stowedChanges(child)).toEqual({
      items: [
        { path: "a.txt", kind: "modified", size: null, additions: 1, deletions: 0 },
        { path: "keep.txt", kind: "deleted", size: null, additions: 0, deletions: 1 },
        { path: "src/export.ts", kind: "created", size: null, additions: 1, deletions: 0 },
      ],
      additions: 2,
      deletions: 1,
    });
    expect(await context.service.stowedDiff(child, "a.txt")).toMatchObject({ kind: "modified", before: "one\ntwo\nthree\n", truncated: false });
    expect((await context.service.stowedDiff(child, "a.txt"))?.after).toContain("four from worker");
    expect(await context.service.stowedDiff(child, "src/export.ts")).toMatchObject({ kind: "created", before: "", after: "export const x = 1;\n" });
    expect(await context.service.stowedDiff(child, "keep.txt")).toMatchObject({ kind: "deleted", after: "" });
    await expect(context.service.stowedDiff(child, "nope.txt")).rejects.toMatchObject({ statusCode: 404 });
    // 不是委派的子会话：不接管。
    expect(await context.service.stowedChanges(context.parent.id)).toBeNull();
  });

  it("项目目录是仓库的子目录：路径相对项目目录，仓库里别处的文件也读得到", async () => {
    const context = setup({ subdir: "client" });
    const delegation = await context.start();
    const stored = context.delegations.getById(delegation.id)!.workspace!;
    writeFileSync(join(stored.path!, "client", "src", "export.ts"), "export const x = 1;\n");
    writeFileSync(join(stored.path!, "a.txt"), "changed outside the project\n");
    await context.finish(delegation.id);
    await context.service.verdict(delegation.id, { verdict: "discard", by: "agent" });
    const child = delegation.childSessionId!;
    expect((await context.service.stowedChanges(child))?.items.map((item) => [item.path, item.kind])).toEqual([
      ["../a.txt", "modified"],
      ["src/export.ts", "created"],
    ]);
    expect(await context.service.stowedDiff(child, "src/export.ts")).toMatchObject({ kind: "created", after: "export const x = 1;\n" });
    expect(await context.service.stowedDiff(child, "../a.txt")).toMatchObject({ kind: "modified", after: "changed outside the project\n" });
  });
});

describe("项目目录是仓库的子目录", () => {
  it("git 的事在仓库根上做，执行方落在工作目录里的同一个子目录；改动的路径相对项目目录；合回落在原处", async () => {
    const context = setup({ subdir: "client" });
    const delegation = await context.start();
    const stored = context.delegations.getById(delegation.id)!.workspace!;
    expect(stored).toMatchObject({ root: context.root, subdir: "client" });
    const child = context.sessions.getById(delegation.childSessionId!)!;
    expect(child.workspacePath).toBe(join(stored.path!, "client"));
    expect(existsSync(join(child.workspacePath!, "src", "index.ts"))).toBe(true);
    writeFileSync(join(child.workspacePath!, "src", "export.ts"), "export const x = 1;\n");
    // 它还动了项目目录之外（仓库里别处）的文件：看得见，算超出范围。
    writeFileSync(join(stored.path!, "a.txt"), "changed outside the project\n");
    await context.finish(delegation.id);
    expect(context.service.get(delegation.id).facts?.files.map((file) => [file.path, file.outOfScope])).toEqual([
      ["../a.txt", true],
      ["src/export.ts", false],
    ]);
    const diff = context.textOf(await context.tools.diff(context.ctx, { delegationId: delegation.id, file: "src/export.ts" }));
    expect(diff).toContain("=== src/export.ts（新增，+1 −0）");
    await context.service.verdict(delegation.id, { verdict: "adopt", by: "agent" });
    expect(readFileSync(join(context.projectDir, "src", "export.ts"), "utf8")).toBe("export const x = 1;\n");
    expect(readFileSync(join(context.root, "a.txt"), "utf8")).toBe("changed outside the project\n");
    await context.service.revertMerge(delegation.id);
    expect(existsSync(join(context.projectDir, "src", "export.ts"))).toBe(false);
    expect(readFileSync(join(context.root, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
  });
});

describe("收进分支", () => {
  it("执行方自己提交过、切到了别的分支：目录现在的样子照样收进 SuDuo 建的分支，再建回来还在", async () => {
    const context = setup();
    const delegation = await context.start();
    const dir = context.workdir(delegation.id);
    const inDir = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    writeFileSync(join(dir, "committed.txt"), "by worker\n");
    inDir("add", "-A");
    inDir("-c", "user.name=w", "-c", "user.email=w@w", "commit", "-q", "-m", "worker commit");
    inDir("checkout", "-q", "-b", "worker-own-branch");
    writeFileSync(join(dir, "uncommitted.txt"), "left in the folder\n");
    await context.finish(delegation.id);
    expect(context.service.get(delegation.id).facts?.files.map((file) => file.path)).toEqual(["committed.txt", "uncommitted.txt"]);
    await context.service.verdict(delegation.id, { verdict: "discard", by: "agent" });
    expect(existsSync(dir)).toBe(false);
    expect(context.git!("show", "suduo/REQ-120-codex:committed.txt")).toBe("by worker\n");
    expect(context.git!("show", "suduo/REQ-120-codex:uncommitted.txt")).toBe("left in the folder\n");
    await context.service.send(delegation.id, "接着做");
    expect(readFileSync(join(dir, "uncommitted.txt"), "utf8")).toBe("left in the folder\n");
  });
});

describe("采用才合回", () => {
  it("自动档：采用时把改动合进发起目录（不提交），合回前存检查点；目录收进分支，分支留着", async () => {
    const context = setup();
    const delegation = await context.start();
    const dir = context.workdir(delegation.id);
    work(dir);
    await context.finish(delegation.id);
    // 这期间发起会话自己也改了别的文件：不妨碍合回。
    writeFileSync(join(context.root, "lead.txt"), "lead\n");
    const reply = context.textOf(await context.tools.verdict(context.ctx, { delegationId: delegation.id, verdict: "adopt" }));
    expect(reply).toContain("已把 3 个文件的改动合进你的目录");
    expect(context.checkpoints).toEqual([context.parent.id]);
    expect(readFileSync(join(context.root, "a.txt"), "utf8")).toContain("four from worker");
    expect(readFileSync(join(context.root, "src", "export.ts"), "utf8")).toBe("export const x = 1;\n");
    expect(existsSync(join(context.root, "keep.txt"))).toBe(false);
    expect(readFileSync(join(context.root, "lead.txt"), "utf8")).toBe("lead\n");
    // 没有替人提交。
    expect(context.git!("log", "--oneline").trim().split("\n")).toHaveLength(1);
    // 合进来的那个提交被 SuDuo 建的分支引用着（之后「只合新的那一段」拿它当起点，不能被 git 回收）。
    expect(context.delegations.getById(delegation.id)!.workspace!.mergedTip).toBe(context.git!("rev-parse", "suduo/REQ-120-codex").trim());
    const done = context.service.get(delegation.id);
    expect(done).toMatchObject({ verdict: "adopt", merge: { state: "merged", files: 3, conflicts: [] }, workspace: { present: false, branch: "suduo/REQ-120-codex" } });
    expect(existsSync(dir)).toBe(false);
    expect(context.git!("show", "suduo/REQ-120-codex:src/export.ts")).toBe("export const x = 1;\n");
    expect(context.service.branches()).toMatchObject([{ id: delegation.id, branch: "suduo/REQ-120-codex", merged: true, active: false, projectName: "订单中心" }]);
  });

  it("对不上：发起目录一个文件都不动，告诉主理 Agent 是哪些文件，目录先留着；它自己搬过来后带 merge: false 再下结论", async () => {
    const context = setup();
    const delegation = await context.start();
    const dir = context.workdir(delegation.id);
    work(dir);
    await context.finish(delegation.id);
    writeFileSync(join(context.root, "a.txt"), "one\ntwo\nTHREE changed by lead\n");
    const reply = context.textOf(await context.tools.verdict(context.ctx, { delegationId: delegation.id, verdict: "adopt" }));
    expect(reply).toContain("合回对不上，你的目录没有动");
    expect(reply).toContain("a.txt");
    expect(readFileSync(join(context.root, "a.txt"), "utf8")).toBe("one\ntwo\nTHREE changed by lead\n");
    expect(existsSync(join(context.root, "src"))).toBe(false);
    expect(existsSync(join(context.root, "keep.txt"))).toBe(true);
    expect(context.service.get(delegation.id)).toMatchObject({ verdict: "adopt", merge: { state: "conflict" }, workspace: { present: true } });
    expect(existsSync(dir)).toBe(true);
    const again = context.textOf(await context.tools.verdict(context.ctx, { delegationId: delegation.id, verdict: "takeover", merge: false }));
    expect(again).toContain("按你说的没有合回");
    expect(context.service.get(delegation.id)).toMatchObject({ verdict: "takeover", merge: { state: "manual" }, workspace: { present: false } });
    expect(existsSync(dir)).toBe(false);
  });

  it("询问档：主理 Agent 采用不自动合，留下补丁由它用平常的方式应用；人自己点的采用直接合", async () => {
    const context = setup({ mode: "ask" });
    const delegation = await context.start();
    work(context.workdir(delegation.id));
    await context.finish(delegation.id);
    const reply = context.textOf(await context.tools.verdict(context.ctx, { delegationId: delegation.id, verdict: "adopt" }));
    expect(reply).toContain("这个会话的权限不能自动合回");
    expect(reply).toContain(".patch");
    expect(existsSync(join(context.root, "src"))).toBe(false);
    expect(context.service.get(delegation.id).merge).toMatchObject({ state: "manual", files: 3 });
    // 补丁能原样应用。
    const patch = /补丁在 (\S+\.patch)/u.exec(reply)![1]!;
    context.git!("apply", "--check", patch);

    const other = setup({ mode: "ask" });
    const second = await other.start();
    work(other.workdir(second.id));
    await other.finish(second.id);
    expect(await other.service.verdict(second.id, { verdict: "adopt", by: "user" })).toMatchObject({ merge: { state: "merged" } });
    expect(existsSync(join(other.root, "src", "export.ts"))).toBe(true);
  });

  it("丢弃：不收，发起目录不动；目录收进分支。之后又要它接着做，从分支把目录建回来，改动都在", async () => {
    const context = setup();
    const delegation = await context.start();
    const dir = context.workdir(delegation.id);
    work(dir);
    await context.finish(delegation.id);
    const reply = context.textOf(await context.tools.verdict(context.ctx, { delegationId: delegation.id, verdict: "discard" }));
    expect(reply).toContain("它的改动没有进你的目录（留在分支 suduo/REQ-120-codex 里");
    expect(existsSync(join(context.root, "src"))).toBe(false);
    expect(existsSync(dir)).toBe(false);
    expect(context.service.get(delegation.id)).toMatchObject({ verdict: "discard", merge: null, workspace: { present: false } });
    expect(context.service.branches()).toMatchObject([{ merged: false, active: false }]);
    // 人改主意，让它接着改。
    await context.service.verdict(delegation.id, { verdict: "rework", by: "user", note: "把注释补上" });
    expect(existsSync(join(dir, "src", "export.ts"))).toBe(true);
    expect(context.service.get(delegation.id)).toMatchObject({ status: "running", workspace: { present: true } });
    writeFileSync(join(dir, "src", "export.ts"), "// note\nexport const x = 1;\n");
    await context.finish(delegation.id);
    // 改动仍然从最初的起点量。
    expect(context.service.get(delegation.id).facts?.files.map((file) => file.path)).toEqual(["a.txt", "keep.txt", "src/export.ts"]);
    await context.service.verdict(delegation.id, { verdict: "adopt", by: "agent" });
    expect(readFileSync(join(context.root, "src", "export.ts"), "utf8")).toBe("// note\nexport const x = 1;\n");
  });

  it("合回之后又做了一轮再采用：只合新的那一段，不重复合", async () => {
    const context = setup();
    const delegation = await context.start();
    const dir = context.workdir(delegation.id);
    work(dir);
    await context.finish(delegation.id);
    await context.service.verdict(delegation.id, { verdict: "adopt", by: "agent" });
    await context.service.send(delegation.id, "再加一行");
    writeFileSync(join(dir, "src", "export.ts"), "export const x = 1;\nexport const y = 2;\n");
    await context.finish(delegation.id);
    const again = await context.service.verdict(delegation.id, { verdict: "adopt", by: "agent" });
    expect(again.merge).toMatchObject({ state: "merged", files: 1 });
    expect(readFileSync(join(context.root, "src", "export.ts"), "utf8")).toBe("export const x = 1;\nexport const y = 2;\n");
    expect(readFileSync(join(context.root, "a.txt"), "utf8")).toBe("one\ntwo\nthree\nfour from worker\n");
  });

  it("撤回合回：只撤这次合进来的，不碰之后别的改动；撤不干净时目录不动并说是哪些文件", async () => {
    const context = setup();
    const delegation = await context.start();
    work(context.workdir(delegation.id));
    await context.finish(delegation.id);
    await context.service.verdict(delegation.id, { verdict: "adopt", by: "agent" });
    writeFileSync(join(context.root, "later.txt"), "later\n");
    const reverted = await context.service.revertMerge(delegation.id);
    expect(reverted.merge).toMatchObject({ state: "reverted" });
    expect(readFileSync(join(context.root, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(existsSync(join(context.root, "src", "export.ts"))).toBe(false);
    expect(readFileSync(join(context.root, "keep.txt"), "utf8")).toBe("keep\n");
    expect(readFileSync(join(context.root, "later.txt"), "utf8")).toBe("later\n");
    expect(context.service.branches()).toMatchObject([{ merged: false }]);
    await expect(context.service.revertMerge(delegation.id)).rejects.toMatchObject({ statusCode: 400 });

    const other = setup();
    const second = await other.start();
    work(other.workdir(second.id));
    await other.finish(second.id);
    await other.service.verdict(second.id, { verdict: "adopt", by: "agent" });
    writeFileSync(join(other.root, "a.txt"), "rewritten after merge\n");
    await expect(other.service.revertMerge(second.id)).rejects.toMatchObject({ statusCode: 400 });
    expect(readFileSync(join(other.root, "a.txt"), "utf8")).toBe("rewritten after merge\n");
    expect(other.service.get(second.id).merge?.state).toBe("merged");
  });

  it("两个委派各在各的目录，采用时一个一个合", async () => {
    const context = setup();
    const first = await context.start();
    const second = await context.start({ task: "写说明" });
    expect(second.workspace?.branch).toBe("suduo/REQ-120-codex-2");
    writeFileSync(join(context.workdir(first.id), "one.txt"), "1\n");
    writeFileSync(join(context.workdir(second.id), "two.txt"), "2\n");
    await context.finish(first.id);
    await context.finish(second.id);
    const [a, b] = await Promise.all([context.service.verdict(first.id, { verdict: "adopt", by: "agent" }), context.service.verdict(second.id, { verdict: "adopt", by: "agent" })]);
    expect([a.merge?.state, b.merge?.state]).toEqual(["merged", "merged"]);
    expect(readFileSync(join(context.root, "one.txt"), "utf8")).toBe("1\n");
    expect(readFileSync(join(context.root, "two.txt"), "utf8")).toBe("2\n");
  });
});

describe("第二轮独立复核后的加固", () => {
  it("嵌套的 git 仓库（脚手架自己 git init 了）：里面的文件进不了改动——告诉主理 Agent，工作目录不删；设置里人确认后才删", async () => {
    const context = setup();
    const delegation = await context.start();
    const dir = context.workdir(delegation.id);
    work(dir);
    const nested = join(dir, "scaffold");
    mkdirSync(nested);
    writeFileSync(join(nested, "app.js"), "console.log('only here');\n");
    const inNested = (...args: string[]) => execFileSync("git", ["-c", "user.name=w", "-c", "user.email=w@w", ...args], { cwd: nested, encoding: "utf8" });
    inNested("init", "-q");
    inNested("add", "-A");
    inNested("commit", "-q", "-m", "scaffold");
    await context.finish(delegation.id);
    expect(context.service.get(delegation.id).facts?.left).toEqual({ dir, ignored: [], nested: ["scaffold/"] });
    expect(context.textOf(await context.tools.wait(context.ctx, { delegationId: delegation.id, maxSeconds: 5 }))).toContain("这些目录是嵌套的 git 仓库");
    await context.service.verdict(delegation.id, { verdict: "adopt", by: "agent" });
    // 别的改动照常合回；嵌套仓库里的文件还在工作目录里，没被删。
    expect(readFileSync(join(context.root, "src", "export.ts"), "utf8")).toBe("export const x = 1;\n");
    expect(readFileSync(join(nested, "app.js"), "utf8")).toBe("console.log('only here');\n");
    const done = context.delegations.getById(delegation.id)!;
    expect(done.workspace).toMatchObject({ present: true });
    expect(done.workspace!.note).toContain("工作目录留着没删");
    // 设置里看得到、标成「没合回」（删它会丢东西），人确认后才删。
    expect(context.service.branches()).toMatchObject([{ id: delegation.id, merged: false, active: false }]);
    await context.service.deleteBranches([delegation.id]);
    expect(existsSync(dir)).toBe(false);
  });

  it("嵌套的 git 仓库还没有任何提交（只 git init 了）：不让整次委派量不了、合不回——别的改动照常，它单独说明、目录不删", async () => {
    const context = setup();
    const delegation = await context.start();
    const dir = context.workdir(delegation.id);
    work(dir);
    mkdirSync(join(dir, "fresh"));
    writeFileSync(join(dir, "fresh", "main.py"), "print('only here')\n");
    execFileSync("git", ["init", "-q"], { cwd: join(dir, "fresh") });
    await context.finish(delegation.id);
    const facts = context.service.get(delegation.id).facts!;
    expect(facts.files.map((file) => file.path)).toEqual(["a.txt", "keep.txt", "src/export.ts"]);
    expect(facts.left).toEqual({ dir, ignored: [], nested: ["fresh/"] });
    await context.service.verdict(delegation.id, { verdict: "adopt", by: "agent" });
    expect(context.service.get(delegation.id)).toMatchObject({ merge: { state: "merged", files: 3 }, workspace: { present: true } });
    expect(readFileSync(join(dir, "fresh", "main.py"), "utf8")).toBe("print('only here')\n");
    expect(existsSync(join(context.root, "fresh"))).toBe(false);
  });

  it("不是 UTF-8 的文件（GBK）：合回去的字节和执行方写的一模一样", async () => {
    const context = setup();
    const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a, 0xb2, 0xe2, 0xca, 0xd4, 0x0a]);
    writeFileSync(join(context.root, "old-gbk.txt"), Buffer.from([0xbe, 0xc9, 0x0a]));
    const delegation = await context.start();
    const dir = context.workdir(delegation.id);
    writeFileSync(join(dir, "gbk.txt"), gbk);
    writeFileSync(join(dir, "old-gbk.txt"), Buffer.concat([Buffer.from([0xbe, 0xc9, 0x0a]), gbk]));
    await context.finish(delegation.id);
    await context.service.verdict(delegation.id, { verdict: "adopt", by: "agent" });
    expect(context.service.get(delegation.id)).toMatchObject({ merge: { state: "merged", files: 2 } });
    expect(readFileSync(join(context.root, "gbk.txt")).equals(gbk)).toBe(true);
    expect(readFileSync(join(context.root, "old-gbk.txt")).equals(Buffer.concat([Buffer.from([0xbe, 0xc9, 0x0a]), gbk]))).toBe(true);
    // 撤回也是原样。
    await context.service.revertMerge(delegation.id);
    expect(existsSync(join(context.root, "gbk.txt"))).toBe(false);
    expect(readFileSync(join(context.root, "old-gbk.txt")).equals(Buffer.from([0xbe, 0xc9, 0x0a]))).toBe(true);
  });

  it("不受用户 git 配置影响：diff.noprefix、diff.mnemonicPrefix、diff.external 都设了，改动照样落在原处", async () => {
    const context = setup({ subdir: "client" });
    context.git!("config", "diff.noprefix", "true");
    context.git!("config", "diff.mnemonicPrefix", "true");
    context.git!("config", "diff.external", "echo");
    const delegation = await context.start();
    const stored = context.delegations.getById(delegation.id)!.workspace!;
    writeFileSync(join(stored.path!, "client", "src", "index.ts"), "export const changed = true;\n");
    writeFileSync(join(stored.path!, "client", "src", "export.ts"), "export const x = 1;\n");
    await context.finish(delegation.id);
    const diff = context.textOf(await context.tools.diff(context.ctx, { delegationId: delegation.id }));
    expect(diff).toContain("=== src/export.ts（新增，+1 −0）");
    expect(diff).toContain("+export const changed = true;");
    await context.service.verdict(delegation.id, { verdict: "adopt", by: "agent" });
    expect(context.service.get(delegation.id)).toMatchObject({ merge: { state: "merged", files: 2 } });
    expect(readFileSync(join(context.projectDir, "src", "index.ts"), "utf8")).toBe("export const changed = true;\n");
    expect(readFileSync(join(context.projectDir, "src", "export.ts"), "utf8")).toBe("export const x = 1;\n");
    // 没有落到别处。
    expect(existsSync(join(context.root, "src"))).toBe(false);
    expect(existsSync(join(context.projectDir, "export.ts"))).toBe(false);
  });

  it("分支名不重用：分支清掉（设置里删的、或人手动删的）之后，新委派不会拿到同一个名字，旧委派也不会认到新委派的分支上", async () => {
    const context = setup();
    const first = await context.start();
    work(context.workdir(first.id));
    await context.finish(first.id);
    await context.service.verdict(first.id, { verdict: "discard", by: "agent" });
    await context.service.deleteBranches([first.id]);
    expect(context.delegations.getById(first.id)!.workspace).toMatchObject({ branch: null, present: false });
    const second = await context.start({ task: "另一件事" });
    expect(second.workspace?.branch).toBe("suduo/REQ-120-codex-2");
    writeFileSync(join(context.workdir(second.id), "second.txt"), "second\n");
    await context.finish(second.id);
    // 旧委派看不到新委派的改动，也不能接着做（说明分支已经清掉）。
    expect((await context.service.changes(first.id)).files).toEqual([]);
    expect(await context.service.stowedChanges(first.childSessionId!)).toEqual({ items: [], additions: 0, deletions: 0 });
    await expect(context.service.send(first.id, "接着做")).rejects.toMatchObject({ statusCode: 404 });
    // 人手动删了分支：名字照样不再用。
    await context.service.verdict(second.id, { verdict: "discard", by: "agent" });
    context.git!("branch", "-D", "suduo/REQ-120-codex-2");
    expect((await context.start({ task: "第三件事" })).workspace?.branch).toBe("suduo/REQ-120-codex-3");
  });

  it("同时派两个：各有各的分支与目录，都在独立目录里；工作目录没建成时不留下没登记的分支", async () => {
    const context = setup();
    const [one, two] = await Promise.all([context.start(), context.start({ task: "第二个" })]);
    expect([one.workspace?.mode, two.workspace?.mode]).toEqual(["isolated", "isolated"]);
    expect([one.workspace?.branch, two.workspace?.branch].sort()).toEqual(["suduo/REQ-120-codex", "suduo/REQ-120-codex-2"]);
    expect(context.workdir(one.id)).not.toBe(context.workdir(two.id));
    // 目标位置被占着（不是空目录）：建不成，刚建的分支删掉。
    const blocked = join(context.data, "worktrees", context.project.id, "delegations", "blocked");
    mkdirSync(blocked, { recursive: true });
    writeFileSync(join(blocked, "in-the-way.txt"), "x\n");
    await expect(context.workspaces.create({ projectId: context.project.id, mainDir: context.root, delegationId: "blocked", branchPrefix: "suduo/REQ-7-codex" })).rejects.toThrow();
    expect(context.git!("for-each-ref", "--format=%(refname:short)", "refs/heads/suduo/REQ-7-codex").trim()).toBe("");
  });

  it("检查通过了、应用到一半才失败（目录只读）：不说「没动」，说清楚可能已经改了一部分", async () => {
    const context = setup();
    mkdirSync(join(context.root, "ro"));
    writeFileSync(join(context.root, "ro", "x.txt"), "x\n");
    const delegation = await context.start();
    const dir = context.workdir(delegation.id);
    writeFileSync(join(dir, "a.txt"), "one\ntwo\nthree\nfour from worker\n");
    writeFileSync(join(dir, "ro", "x.txt"), "x\nchanged\n");
    await context.finish(delegation.id);
    chmodSync(join(context.root, "ro"), 0o555);
    cleanups.unshift(() => chmodSync(join(context.root, "ro"), 0o755));
    const reply = context.textOf(await context.tools.verdict(context.ctx, { delegationId: delegation.id, verdict: "adopt" }));
    expect(reply).toContain("合回到一半失败了");
    expect(reply).not.toContain("你的目录没有动");
    expect(context.service.get(delegation.id)).toMatchObject({ merge: { state: "conflict", partial: true }, workspace: { present: true } });
  });

  it("中文文件名、仓库里有和分支同名的路径：改动列表与 diff 都拿得到", async () => {
    const context = setup();
    mkdirSync(join(context.root, "suduo"));
    writeFileSync(join(context.root, "suduo", "REQ-120-codex"), "a path named like the branch\n");
    const delegation = await context.start();
    const dir = context.workdir(delegation.id);
    mkdirSync(join(dir, "文档"));
    writeFileSync(join(dir, "文档", "说明 一.md"), "# 说明\n");
    await context.finish(delegation.id);
    const changes = await context.service.changes(delegation.id);
    expect(changes.files.map((file) => [file.path, file.diff])).toEqual([["文档/说明 一.md", "@@ -0,0 +1 @@\n+# 说明\n"]]);
    expect(context.textOf(await context.tools.diff(context.ctx, { delegationId: delegation.id }))).toContain("=== 文档/说明 一.md（新增，+1 −0，超出范围）\n@@ -0,0 +1 @@\n+# 说明");
    await context.service.verdict(delegation.id, { verdict: "discard", by: "agent" });
    // 目录收起之后按分支量：分支名和路径同名也不混。
    expect((await context.service.stowedChanges(delegation.childSessionId!))?.items.map((item) => item.path)).toEqual(["文档/说明 一.md"]);
    expect(await context.service.stowedDiff(delegation.childSessionId!, "文档/说明 一.md")).toMatchObject({ kind: "created", after: "# 说明\n" });
  });

  it("补丁一轮一份：第二轮对不上不盖掉第一轮那份；重复下采用不盖掉上一次合回的记录；同时下两次采用只合一遍；没有改动的合回也撤得回", async () => {
    const context = setup();
    const delegation = await context.start();
    const dir = context.workdir(delegation.id);
    work(dir);
    await context.finish(delegation.id);
    // 人点采用的同时主理 Agent 也下了采用：只合一遍。
    await Promise.all([context.service.verdict(delegation.id, { verdict: "adopt", by: "agent" }), context.service.verdict(delegation.id, { verdict: "adopt", by: "user" })]);
    const merged = context.delegations.getById(delegation.id)!;
    expect(merged.merge).toMatchObject({ state: "merged", files: 3 });
    expect(readFileSync(join(context.root, "a.txt"), "utf8")).toBe("one\ntwo\nthree\nfour from worker\n");
    const firstPatch = merged.merge!.patchPath!;
    // 第二轮：和发起目录撞上了，对不上。
    await context.service.send(delegation.id, "再加一行");
    writeFileSync(join(dir, "a.txt"), "one\ntwo\nthree\nfour from worker\nfive from worker\n");
    await context.finish(delegation.id);
    writeFileSync(join(context.root, "a.txt"), "one\ntwo\nthree\nfour from worker\nfive from lead\n");
    await context.service.verdict(delegation.id, { verdict: "adopt", by: "agent" });
    const second = context.delegations.getById(delegation.id)!;
    expect(second.merge).toMatchObject({ state: "conflict" });
    expect(second.merge!.patchPath).not.toBe(firstPatch);
    expect(existsSync(firstPatch)).toBe(true);
    expect(readFileSync(firstPatch, "utf8")).toContain("+four from worker");
    // 第一轮那次因此还撤得回（用它那份补丁反向应用——这里发起目录后来又改过同一处，撤不干净会照实说，不会报「补丁没了」）。
    expect((await context.workspaces.revert(context.root, firstPatch)).ok).toBe(false);

    // 什么都没改的委派：采用是「没有改动要合回」，撤回不报错。
    const empty = await context.start({ task: "什么都没改" });
    await context.finish(empty.id);
    await context.service.verdict(empty.id, { verdict: "adopt", by: "agent" });
    expect(context.service.get(empty.id)).toMatchObject({ merge: { state: "merged", files: 0 } });
    expect(await context.service.revertMerge(empty.id)).toMatchObject({ merge: { state: "reverted" } });
  });
});

describe("收尾", () => {
  it("删发起会话：它的委派的工作目录收进分支后删掉，分支留着；设置里看得到、清得掉，工作目录还在用的不删", async () => {
    const context = setup();
    const done = await context.start();
    work(context.workdir(done.id));
    await context.finish(done.id);
    const running = await context.start({ task: "还在做" });
    const dirs = [context.workdir(done.id), context.workdir(running.id)];
    // 还在用的删不掉。
    expect((await context.service.deleteBranches([running.id])).map((branch) => branch.id)).toContain(running.id);
    expect(existsSync(dirs[1]!)).toBe(true);
    await context.service.beforeSessionsDeleted([context.parent.id]);
    expect(dirs.map((dir) => existsSync(dir))).toEqual([false, false]);
    context.database.prepare("DELETE FROM sessions WHERE parent_session_id = @id").run({ id: context.parent.id });
    context.database.prepare("DELETE FROM sessions WHERE id = @id").run({ id: context.parent.id });
    // 委派随会话删了，分支与登记还在，没合回的改动找得回。
    expect(context.delegations.getById(done.id)).toBeNull();
    expect(context.service.branches().map((branch) => [branch.branch, branch.merged, branch.active])).toEqual(
      expect.arrayContaining([
        ["suduo/REQ-120-codex", false, false],
        ["suduo/REQ-120-codex-2", false, false],
      ]),
    );
    expect(context.git!("show", "suduo/REQ-120-codex:src/export.ts")).toBe("export const x = 1;\n");
    const left = await context.service.deleteBranches([done.id]);
    expect(left.map((branch) => branch.id)).toEqual([running.id]);
    expect(context.git!("branch", "--list", "suduo/*").trim()).toBe("suduo/REQ-120-codex-2");
  });

  it("直接删子会话：它的工作目录收进分支（不留没人收的目录），主理 Agent 之后照样能采用、合回", async () => {
    const context = setup();
    const delegation = await context.start();
    const dir = context.workdir(delegation.id);
    work(dir);
    await context.finish(delegation.id);
    await context.service.beforeSessionsDeleted([delegation.childSessionId!]);
    expect(existsSync(dir)).toBe(false);
    expect(context.git!("show", "suduo/REQ-120-codex:src/export.ts")).toBe("export const x = 1;\n");
    expect(context.service.branches()).toMatchObject([{ id: delegation.id, active: false, merged: false }]);
    await context.service.verdict(delegation.id, { verdict: "adopt", by: "agent" });
    expect(readFileSync(join(context.root, "src", "export.ts"), "utf8")).toBe("export const x = 1;\n");
    expect(context.service.get(delegation.id)).toMatchObject({ merge: { state: "merged", files: 3 } });
  });

  it("做完了一直没人下结论：设置里清得掉（连同还留着的工作目录）；还在跑的清不掉", async () => {
    const context = setup();
    const done = await context.start();
    work(context.workdir(done.id));
    await context.finish(done.id);
    const running = await context.start({ task: "还在做" });
    expect(context.service.branches().map((branch) => [branch.id, branch.active]).sort()).toEqual(
      [
        [done.id, false],
        [running.id, true],
      ].sort(),
    );
    const left = await context.service.deleteBranches([done.id, running.id]);
    expect(left.map((branch) => branch.id)).toEqual([running.id]);
    expect(existsSync(context.workdir(done.id))).toBe(false);
    expect(existsSync(context.workdir(running.id))).toBe(true);
    expect(context.git!("for-each-ref", "--format=%(refname:short)", "refs/heads/suduo").trim()).toBe("suduo/REQ-120-codex-2");
    expect(context.service.get(done.id).workspace).toMatchObject({ present: false });
    // 发起目录没被动过。
    expect(existsSync(join(context.root, "src"))).toBe(false);
  });

  it("分支被人删了：不能接着做，说清楚可以重新派", async () => {
    const context = setup();
    const delegation = await context.start();
    work(context.workdir(delegation.id));
    await context.finish(delegation.id);
    await context.service.verdict(delegation.id, { verdict: "discard", by: "agent" });
    context.git!("branch", "-D", "suduo/REQ-120-codex");
    await expect(context.service.send(delegation.id, "接着做")).rejects.toMatchObject({ statusCode: 404 });
  });
});
