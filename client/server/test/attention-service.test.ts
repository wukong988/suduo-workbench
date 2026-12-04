import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EventEnvelope, JsonValue } from "@suduo/client-contracts";
import { ROOM_SSE_EVENT_NAME, type ChangeProposalDto, type RoomEventDto, type RoomMessageDto } from "@suduo/cloud-contracts";
import {
  AttentionService,
  evaluateApprovalDirectAction,
  type AttentionChangeEvent,
} from "../src/application/attention/attention-service.js";
import { EventBroker } from "../src/application/event-broker.js";
import type { RemoteEventsListener } from "../src/application/remote-events-hub.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ApprovalRepository } from "../src/infrastructure/db/repositories/approval-repository.js";
import { DelegationRepository } from "../src/infrastructure/db/repositories/delegation-repository.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { ReviewRepository } from "../src/infrastructure/db/repositories/review-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";

const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createHarness(options: { currentUserId?: () => string | null; now?: () => number } = {}) {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const threads = new SessionThreadRepository(database);
  const events = new EventRepository(database);
  const approvals = new ApprovalRepository(database);
  const delegations = new DelegationRepository(database);
  const reviews = new ReviewRepository(database);
  const broker = new EventBroker();

  const remoteListeners = new Set<RemoteEventsListener>();
  const remoteEvents = {
    subscribe(listener: RemoteEventsListener) {
      remoteListeners.add(listener);
      return () => remoteListeners.delete(listener);
    },
    emitRoomEvent(roomEvent: RoomEventDto) {
      for (const listener of [...remoteListeners]) {
        listener({
          type: "event",
          event: { event: ROOM_SSE_EVENT_NAME, id: String(roomEvent.id), data: JSON.stringify(roomEvent) },
        });
      }
    },
  };

  const workspaceDir = mkdtempSync(join(tmpdir(), "suduo-attention-ws-"));
  cleanupDirs.push(workspaceDir);
  const project = projects.create({ id: "proj-1", name: "SuDuo", rootPath: workspaceDir, rootPathKey: workspaceDir });
  const session = sessions.create({
    id: "sess-1",
    projectId: project.id,
    title: "订单导出",
    state: "active",
    approvalMode: "ask",
    agentId: "codex",
  });
  const thread = threads.attach({
    sessionId: session.id,
    threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "t-1" },
    primary: true,
  });

  let userId: string | null = "user-me";
  const createService = () =>
    new AttentionService({
      broker,
      remoteEvents,
      sessions,
      projects,
      approvals,
      events,
      delegations,
      reviews,
      currentUserId: options.currentUserId ?? (() => userId),
      agentName: (id) => (id === "codex" ? "Codex" : id === "agy" ? "Antigravity" : id),
      ...(options.now === undefined ? {} : { now: options.now }),
    });

  let seq = 0;
  function publish(sessionId: string, type: string, payload: JsonValue, ts = 1_700_000_000_000): void {
    seq += 1;
    const envelope: EventEnvelope<string, JsonValue> = {
      schemaVersion: 1,
      seq,
      eventId: `ev-${String(seq)}`,
      sessionId,
      source: "test",
      type,
      payload,
      threadRef: thread.threadRef,
      turnRef: { threadId: "t-1", turnId: `turn-${String(seq)}` },
      ts,
    };
    broker.publish(envelope);
  }

  return {
    database,
    projects,
    sessions,
    threads,
    events,
    approvals,
    delegations,
    reviews,
    broker,
    remoteEvents,
    workspaceDir,
    project,
    session,
    thread,
    setUserId: (next: string | null) => {
      userId = next;
    },
    createService,
    publish,
  };
}

describe("AttentionService", () => {
  it("跟踪 6 类事件的出现与消失，并按约定生成深链和订阅通知", () => {
    const h = createHarness();
    const service = h.createService();
    const changes: AttentionChangeEvent[] = [];
    service.subscribe((ev) => changes.push(ev));

    // 1. 待批准：approval.requested -> approval.resolved
    h.publish(h.session.id, "approval.requested", {
      approvalId: "appr-1",
      kind: "command",
      display: { command: "pnpm test" },
    }, 1000);
    expect(service.list().count).toBe(1);
    expect(service.list().items[0]).toMatchObject({
      id: "approval:appr-1",
      kind: "approval",
      url: `/sessions/${h.session.id}`,
      sessionId: h.session.id,
      approvalId: "appr-1",
      directAction: "approve",
    });
    expect(changes.at(-1)?.type).toBe("added");

    h.publish(h.session.id, "approval.resolved", { approvalId: "appr-1", decision: "accept" }, 1100);
    expect(service.list().count).toBe(0);
    expect(changes.at(-1)).toMatchObject({ type: "removed", id: "approval:appr-1" });

    // 2. 回合失败：turn.completed(failed) 与 turn.start-failed -> turn.started
    h.publish(h.session.id, "turn.completed", { turn: { status: "failed", error: { message: "rate limit" } } }, 2000);
    expect(service.list().items[0]).toMatchObject({
      id: `failed_turn:${h.session.id}`,
      kind: "failed_turn",
      url: `/sessions/${h.session.id}`,
      directAction: null,
    });
    expect(service.list().items[0]?.summary).toContain("rate limit");

    h.publish(h.session.id, "turn.started", {}, 2100);
    expect(service.list().count).toBe(0);

    h.publish(h.session.id, "turn.start-failed", { error: { message: "spawn ENOENT" } }, 2200);
    expect(service.list().items[0]?.kind).toBe("failed_turn");
    h.publish(h.session.id, "turn.started", {}, 2300);
    expect(service.list().count).toBe(0);

    // 3. 委派待验收：delegation.updated(completed, verdict=null) -> verdict="adopt"
    h.publish(h.session.id, "delegation.updated", {
      id: "del-1",
      parentSessionId: h.session.id,
      agentId: "agy",
      agentName: "Antigravity",
      task: "实现网页推送服务",
      status: "completed",
      verdict: null,
      finishedAt: 3000,
    }, 3000);
    expect(service.list().items[0]).toMatchObject({
      id: "delegation_verdict:del-1",
      kind: "delegation_verdict",
      url: `/sessions/${h.session.id}`,
      directAction: null,
    });

    h.publish(h.session.id, "delegation.updated", {
      id: "del-1",
      parentSessionId: h.session.id,
      agentId: "agy",
      agentName: "Antigravity",
      task: "实现网页推送服务",
      status: "completed",
      verdict: "adopt",
      finishedAt: 3000,
    }, 3100);
    expect(service.list().count).toBe(0);

    // 4. 评审意见待处理：review.updated(submitted, findings>0, applied=0) -> applied>0
    h.publish(h.session.id, "review.updated", {
      id: "rev-1",
      targetSessionId: h.session.id,
      agentId: "codex",
      agentName: "Codex",
      status: "submitted",
      findings: [{ id: "f1", title: "边界检查" }, { id: "f2", title: "错误码" }],
      appliedFindingIds: [],
      finishedAt: 4000,
    }, 4000);
    expect(service.list().items[0]).toMatchObject({
      id: "review:rev-1",
      kind: "review",
      title: "评审有 2 条意见",
      url: `/sessions/${h.session.id}`,
      directAction: null,
    });

    h.publish(h.session.id, "review.updated", {
      id: "rev-1",
      targetSessionId: h.session.id,
      agentId: "codex",
      agentName: "Codex",
      status: "submitted",
      findings: [{ id: "f1", title: "边界检查" }, { id: "f2", title: "错误码" }],
      appliedFindingIds: ["f1"],
      finishedAt: 4000,
    }, 4100);
    expect(service.list().count).toBe(0);

    // 5. 讨论里 @ 我：room.message -> markRoomRead
    const message: RoomMessageDto = {
      id: "msg-1",
      roomId: "room-1",
      seq: 5,
      clientId: null,
      authorKind: "user",
      author: { id: "user-other", displayName: "陈思远" },
      agent: null,
      body: "@我 帮忙看一下订单导出接口的返回字段",
      mentions: [{ kind: "user", id: "user-me", label: "小苏" }],
      threadRootId: null,
      files: [],
      thread: null,
      runs: [],
      createdAt: "2026-12-03T10:00:00.000Z",
    };
    h.remoteEvents.emitRoomEvent({
      id: 10,
      type: "room.message",
      projectId: "rp-1",
      roomId: "room-1",
      room: {
        id: "room-1",
        projectId: "rp-1",
        kind: "project_default",
        name: "订单中心",
        requirement: null,
        lastSeq: 5,
        archivedAt: null,
        createdBy: null,
        createdAt: "2026-12-01T00:00:00.000Z",
        memberCount: 3,
        viewer: { joined: true, lastReadSeq: 2, unreadCount: 3, mentionCount: 1 },
        lastMessage: null,
      },
      message,
      occurredAt: "2026-12-03T10:00:00.000Z",
    });
    expect(service.list().items[0]).toMatchObject({
      id: "room_mention:room-1:msg-1",
      kind: "room_mention",
      title: "陈思远 在「订单中心」@ 了你",
      url: "/p/rp-1/rooms/room-1?message=msg-1",
      roomId: "room-1",
      directAction: null,
    });

    service.markRoomRead("room-1", 5);
    expect(service.list().count).toBe(0);

    // 6. 改动提案待确认：room.change_proposal(pending) -> applied / dismissed
    const proposal: ChangeProposalDto = {
      id: "prop-1",
      roomId: "room-1",
      runId: "run-1",
      replyMessageId: "msg-9",
      externalItemId: "ext-1",
      agent: {
        id: "agent-1",
        kind: "codex",
        owner: { id: "user-other", displayName: "陈思远" },
        deviceName: "Mac",
        label: "陈思远's Codex",
      },
      operation: "update",
      recordId: "rec-1",
      title: "修改状态",
      fields: [],
      validated: true,
      createdAt: "2026-12-03T10:05:00.000Z",
      status: "pending",
      decisions: [],
    };
    h.remoteEvents.emitRoomEvent({
      id: 11,
      type: "room.change_proposal",
      projectId: "rp-1",
      roomId: "room-1",
      proposal,
      occurredAt: "2026-12-03T10:05:00.000Z",
    });
    expect(service.list().items[0]).toMatchObject({
      id: "change_proposal:prop-1",
      kind: "change_proposal",
      url: "/p/rp-1/rooms/room-1?message=msg-9",
      roomId: "room-1",
      directAction: null,
    });

    // 自己发起的提案不产生提醒
    h.remoteEvents.emitRoomEvent({
      id: 12,
      type: "room.change_proposal",
      projectId: "rp-1",
      roomId: "room-1",
      proposal: {
        ...proposal,
        id: "prop-mine",
        agent: { ...proposal.agent, owner: { id: "user-me", displayName: "小苏" } },
      },
      occurredAt: "2026-12-03T10:06:00.000Z",
    });
    expect(service.list().count).toBe(1);

    h.remoteEvents.emitRoomEvent({
      id: 13,
      type: "room.change_proposal",
      projectId: "rp-1",
      roomId: "room-1",
      proposal: { ...proposal, status: "applied" },
      occurredAt: "2026-12-03T10:07:00.000Z",
    });
    expect(service.list().count).toBe(0);

    service.dispose();
  });

  it("未登录时不产生讨论 @ 我和改动提案项", () => {
    const h = createHarness();
    h.setUserId(null);
    const service = h.createService();

    h.remoteEvents.emitRoomEvent({
      id: 1,
      type: "room.message",
      projectId: "rp-1",
      roomId: "room-1",
      message: {
        id: "msg-anon",
        roomId: "room-1",
        seq: 1,
        clientId: null,
        authorKind: "user",
        author: { id: "user-other", displayName: "同事" },
        agent: null,
        body: "@everyone 请看下",
        mentions: [{ kind: "all", id: null, label: "everyone" }],
        threadRootId: null,
        files: [],
        thread: null,
        runs: [],
        createdAt: "2026-12-03T10:00:00.000Z",
      },
      occurredAt: "2026-12-03T10:00:00.000Z",
    });
    expect(service.list().count).toBe(0);
    service.dispose();
  });

  it("启动时从数据库恢复待审批、失败回合、待验收委派与已提交评审，且不触发新增推送事件", () => {
    const now = 1_700_000_000_000;
    const h = createHarness({ now: () => now });

    // 待审批
    const apprEvent = h.events.append({
      sessionId: h.session.id,
      sessionThreadId: h.thread.id,
      source: "codex",
      type: "approval.requested",
      payload: { kind: "command", display: { command: "git status" } },
      threadRef: h.thread.threadRef,
      turnRef: null,
      ts: now - 5_000,
      dedupeKey: "appr-recover-1",
    });
    h.approvals.createPending({
      id: "appr-recover-1",
      sessionId: h.session.id,
      sessionThreadId: h.thread.id,
      source: "codex",
      kind: "command",
      runtimeConnectionId: "conn-1",
      runtimeRequestId: "req-1",
      runtimeApprovalRef: "ref-1",
      dedupeKey: "appr-recover-1",
      requestPayload: { kind: "command", display: { command: "git status" } },
      requestEventSeq: apprEvent.event.seq,
      requestedAt: now - 5_000,
    });

    // 失败回合（另一个会话）
    const failedSession = h.sessions.create({
      id: "sess-failed",
      projectId: h.project.id,
      title: "构建修复",
      state: "active",
      approvalMode: "ask",
      now: now - 4_000,
    });
    h.events.append({
      sessionId: failedSession.id,
      sessionThreadId: null,
      source: "codex",
      type: "turn.completed",
      payload: { turn: { status: "failed" } },
      threadRef: null,
      turnRef: { threadId: "t-2", turnId: "turn-2" },
      ts: now - 3_000,
    });

    // 待验收委派
    const delegation = h.delegations.create({
      parentSessionId: h.session.id,
      agentId: "agy",
      task: "补齐单测",
      origin: "agent",
      autoHandback: true,
      now: now - 2_000,
    });
    h.delegations.update(delegation.id, { status: "completed", finishedAt: now - 1_500 }, now - 1_500);

    // 已提交未处理的评审
    const review = h.reviews.create({
      targetSessionId: h.session.id,
      agentId: "codex",
      origin: "user",
      focus: ["correctness"],
      note: null,
      now: now - 1_000,
    });
    h.reviews.update(
      review.id,
      {
        status: "submitted",
        findings: [
          {
            id: "f1",
            severity: "high",
            file: "a.ts",
            line: 10,
            title: "空指针风险",
            detail: "检查 null",
            suggestion: "补判空",
          },
        ],
        summary: "发现 1 处问题",
        finishedAt: now - 500,
      },
      now - 500,
    );

    const service = h.createService();
    const addedEvents: AttentionChangeEvent[] = [];
    service.subscribe((ev) => addedEvents.push(ev));

    const snapshot = service.list();
    expect(snapshot.count).toBe(4);
    expect(snapshot.items.map((item) => item.kind)).toEqual([
      "approval",
      "failed_turn",
      "delegation_verdict",
      "review",
    ]);
    // 英文渲染也可用
    expect(service.list("en").items[0]?.title).toContain("wants to run a command");
    expect(addedEvents).toHaveLength(0);
    service.dispose();
  });

  it("directAction 严格按 R12 判定", () => {
    const root = mkdtempSync(join(tmpdir(), "suduo-r12-ws-"));
    const outside = mkdtempSync(join(tmpdir(), "suduo-r12-out-"));
    cleanupDirs.push(root, outside);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "export {};\n");
    writeFileSync(join(outside, "secret.txt"), "top-secret\n");
    symlinkSync(outside, join(root, "ext-link"));
    symlinkSync(join(outside, "missing-target"), join(root, "dangling-link"));

    // 命令 + 白名单审批档（ask / auto / readonly）-> approve
    for (const mode of ["ask", "auto", "readonly"] as const) {
      expect(
        evaluateApprovalDirectAction({
          kind: "command",
          payload: { kind: "command", display: { command: "pnpm test", cwd: join(root, "src") } },
          approvalMode: mode,
          workspaceRoot: root,
        }),
      ).toBe("approve");
    }

    // 工作目录内文件改动（相对路径、绝对路径与带合法 cwd 的相对路径）-> approve
    expect(
      evaluateApprovalDirectAction({
        kind: "file-change",
        payload: { kind: "file-change", display: { paths: ["src/a.ts", join(root, "src/b.ts")] } },
        approvalMode: "auto",
        workspaceRoot: root,
      }),
    ).toBe("approve");
    expect(
      evaluateApprovalDirectAction({
        kind: "file-change",
        payload: { kind: "file-change", display: { cwd: join(root, "src"), paths: ["new-file.ts"] } },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBe("approve");

    // 符号链接逃逸（已有文件、不存在的新文件、悬空软链、命令 cwd/paths）-> null
    expect(
      evaluateApprovalDirectAction({
        kind: "file-change",
        payload: { kind: "file-change", display: { paths: ["ext-link/secret.txt"] } },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();
    expect(
      evaluateApprovalDirectAction({
        kind: "file-change",
        payload: { kind: "file-change", display: { paths: ["ext-link/nested/new.txt"] } },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();
    expect(
      evaluateApprovalDirectAction({
        kind: "file-change",
        payload: { kind: "file-change", display: { paths: ["dangling-link/file.txt"] } },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();
    // 带 `..` 段的路径一律不直接批准（软链后接 `..` 且目标不存在时只能按字面解析；在工作目录内的也保守处理）
    for (const dotted of ["ext-link/../new.txt", "src/../src/a.ts"]) {
      expect(
        evaluateApprovalDirectAction({
          kind: "file-change",
          payload: { kind: "file-change", display: { paths: [dotted] } },
          approvalMode: "ask",
          workspaceRoot: root,
        }),
      ).toBeNull();
    }
    expect(
      evaluateApprovalDirectAction({
        kind: "command",
        payload: { kind: "command", display: { command: "ls", cwd: join(root, "ext-link") } },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();

    // ~ 开头路径（~ / ~/ / ~\ / ~user）-> null
    for (const tildePath of ["~/.ssh/config", "~", "~/", "~\\secret.txt", "~root/.bashrc"]) {
      expect(
        evaluateApprovalDirectAction({
          kind: "file-change",
          payload: { kind: "file-change", display: { paths: [tildePath] } },
          approvalMode: "ask",
          workspaceRoot: root,
        }),
      ).toBeNull();
      expect(
        evaluateApprovalDirectAction({
          kind: "command",
          payload: { kind: "command", display: { command: "cat", paths: [tildePath] } },
          approvalMode: "ask",
          workspaceRoot: root,
        }),
      ).toBeNull();
    }

    // 目录外文件改动（.. 越界、外部绝对路径、多文件混一个在外）-> null
    expect(
      evaluateApprovalDirectAction({
        kind: "file-change",
        payload: { kind: "file-change", display: { paths: ["../secret.txt"] } },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();
    expect(
      evaluateApprovalDirectAction({
        kind: "file-change",
        payload: { kind: "file-change", display: { paths: [join(outside, "secret.txt")] } },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();
    expect(
      evaluateApprovalDirectAction({
        kind: "file-change",
        payload: { kind: "file-change", display: { paths: ["src/a.ts", "/etc/hosts"] } },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();
    expect(
      evaluateApprovalDirectAction({
        kind: "file-change",
        payload: { kind: "file-change", display: { cwd: join(root, "src"), paths: ["../../outside.txt"] } },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();

    // workspaceRoot 为空或不存在时，命令与文件改动都返回 null
    for (const badRoot of [null, "", "   ", join(outside, "does-not-exist")]) {
      expect(
        evaluateApprovalDirectAction({
          kind: "command",
          payload: { kind: "command", display: { command: "pnpm test" } },
          approvalMode: "ask",
          workspaceRoot: badRoot,
        }),
      ).toBeNull();
      expect(
        evaluateApprovalDirectAction({
          kind: "file-change",
          payload: { kind: "file-change", display: { paths: ["src/a.ts"] } },
          approvalMode: "ask",
          workspaceRoot: badRoot,
        }),
      ).toBeNull();
    }

    // 命令带项目外 cwd / display.paths / request.paths / request.path / 额外权限字段 -> null
    expect(
      evaluateApprovalDirectAction({
        kind: "command",
        payload: { kind: "command", display: { command: "ls", cwd: outside } },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();
    expect(
      evaluateApprovalDirectAction({
        kind: "command",
        payload: { kind: "command", request: { command: "ls", cwd: outside } },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();
    expect(
      evaluateApprovalDirectAction({
        kind: "command",
        payload: { kind: "command", display: { command: "cat /etc/hosts", paths: ["/etc/hosts"] } },
        approvalMode: "auto",
        workspaceRoot: root,
      }),
    ).toBeNull();
    expect(
      evaluateApprovalDirectAction({
        kind: "command",
        payload: { kind: "command", request: { command: "rm", paths: ["src/a.ts", "../outside"] } },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();
    expect(
      evaluateApprovalDirectAction({
        kind: "command",
        payload: { kind: "command", request: { command: "cat", path: join(outside, "secret.txt") } },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();
    expect(
      evaluateApprovalDirectAction({
        kind: "command",
        payload: {
          kind: "command",
          display: { command: "pnpm test" },
          request: { additionalPermissions: { fileSystem: { write: [outside] } } },
        },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();
    expect(
      evaluateApprovalDirectAction({
        kind: "command",
        payload: {
          kind: "command",
          display: { command: "curl https://example.com" },
          request: { networkApprovalContext: { host: "example.com" } },
        },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();
    expect(
      evaluateApprovalDirectAction({
        kind: "command",
        payload: {
          kind: "command",
          display: { command: "pnpm test" },
          request: { grantRoot: outside },
        },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();
    // 命令带项目内 display.paths 仍然允许直接批准
    expect(
      evaluateApprovalDirectAction({
        kind: "command",
        payload: { kind: "command", display: { command: "cat src/a.ts", paths: ["src/a.ts"] } },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBe("approve");

    // 文件改动缺少路径 -> 保守 null
    expect(
      evaluateApprovalDirectAction({
        kind: "file-change",
        payload: { kind: "file-change", request: { itemId: "item-1" } },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();

    // 审批档为 full、缺失或未知值 -> 一律 null
    const badModes: Array<Parameters<typeof evaluateApprovalDirectAction>[0]["approvalMode"]> = [
      "full",
      null,
      undefined,
      "unknown" as unknown as "ask",
    ];
    for (const badMode of badModes) {
      expect(
        evaluateApprovalDirectAction({
          kind: "command",
          payload: { kind: "command", display: { command: "pnpm test" } },
          approvalMode: badMode,
          workspaceRoot: root,
        }),
      ).toBeNull();
      expect(
        evaluateApprovalDirectAction({
          kind: "file-change",
          payload: { kind: "file-change", display: { paths: ["src/a.ts"] } },
          approvalMode: badMode,
          workspaceRoot: root,
        }),
      ).toBeNull();
    }

    // 运维工具 / SuDuo 写工具 / 权限申请 / 任意 MCP 前缀运维与生产工具（含 request.tool）-> null
    expect(
      evaluateApprovalDirectAction({
        kind: "other",
        payload: {
          kind: "other",
          toolCall: {
            tool: "mysql_execute",
            upstreamTool: null,
            source: { kind: "suduo" },
            risk: "write",
            arguments: { sql: "DELETE FROM orders" },
            agentId: "codex",
            agentName: "Codex",
            channel: "agent",
            expiresAt: null,
          },
        },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();
    expect(
      evaluateApprovalDirectAction({
        kind: "command",
        payload: {
          kind: "command",
          display: { toolName: "suduo_ssh_exec", command: "ls" },
        },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();
    for (const opsTool of [
      "mcp__db__mysql_execute",
      "mcp__bastion__ssh_run",
      "mcp__infra__ops_restart",
      "mcp__svc__deploy_prod",
      "release-production",
    ]) {
      expect(
        evaluateApprovalDirectAction({
          kind: "command",
          payload: {
            kind: "command",
            request: { tool: opsTool },
            display: { command: "run" },
          },
          approvalMode: "ask",
          workspaceRoot: root,
        }),
      ).toBeNull();
    }
    expect(
      evaluateApprovalDirectAction({
        kind: "permissions",
        payload: { kind: "permissions" },
        approvalMode: "ask",
        workspaceRoot: root,
      }),
    ).toBeNull();
  });
});
