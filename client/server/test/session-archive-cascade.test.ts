import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeSupervisor } from "../src/application/runtime-supervisor.js";
import { SessionService } from "../src/application/session-service.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";

/** 成员栏二期 R7.2：归档 / 取消归档主理会话时带上它的委派与评审子会话。 */

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

function setup() {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  closers.push(() => database.close());
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const threads = new SessionThreadRepository(database);
  const project = projects.create({ name: "p", rootPath: "/tmp/suduo-archive-cascade", rootPathKey: "/tmp/suduo-archive-cascade" });
  const notReady = new Set<string>();
  const supervisor = {
    ensureReady: async ({ session }: { session: { id: string } }) => {
      if (notReady.has(session.id)) throw new Error("workspace gone");
    },
  } as unknown as RuntimeSupervisor;
  const service = new SessionService(database, projects, sessions, threads, supervisor);
  const make = (title: string, graph?: { parent: string; relation: "delegate" | "review" | "continue" }) => {
    const session = sessions.create({
      projectId: project.id,
      title,
      state: "active",
      ...(graph === undefined ? {} : { graph: { parentSessionId: graph.parent, rootSessionId: graph.parent, relation: graph.relation } }),
    });
    threads.attach({ sessionId: session.id, threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: `t-${session.id}` } });
    return session;
  };
  const state = (id: string) => sessions.getById(id)?.state;
  return { service, sessions, make, state, notReady };
}

describe("归档主理会话带上子会话（成员栏二期 R7.2）", () => {
  it("归档时委派与评审子会话一起归档，接着做的不动；还在干活的留着；取消归档一起回来，恢复不了的、人早先单独归档的留在归档里", async () => {
    const { service, sessions, make, state, notReady } = setup();
    const lead = make("主理");
    // 人早先单独归档的子会话：取消归档上级时不被拉回来。
    const earlier = make("早先单独归档的委派", { parent: lead.id, relation: "delegate" });
    sessions.updateState(earlier.id, earlier.version, "archived", { now: 1 });
    const done = make("做完的委派", { parent: lead.id, relation: "delegate" });
    const review = make("评审", { parent: lead.id, relation: "review" });
    const busy = make("还在跑的委派", { parent: lead.id, relation: "delegate" });
    const continued = make("接着做", { parent: lead.id, relation: "continue" });
    service.setChildBusy((id) => id === busy.id);

    await service.update(lead.id, null, { state: "archived" });
    expect([lead, done, review, busy, continued].map((session) => state(session.id))).toEqual(["archived", "archived", "archived", "active", "active"]);

    notReady.add(review.id);
    await service.update(lead.id, null, { state: "active" });
    expect([lead, done, review, busy, earlier].map((session) => state(session.id))).toEqual(["active", "active", "archived", "active", "archived"]);
  });

  it("归档子会话自己不牵动上级", async () => {
    const { service, make, state } = setup();
    const lead = make("主理");
    const child = make("委派", { parent: lead.id, relation: "delegate" });
    await service.update(child.id, null, { state: "archived" });
    expect([state(lead.id), state(child.id)]).toEqual(["active", "archived"]);
  });
});
