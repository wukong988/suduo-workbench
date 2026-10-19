import type { EventEnvelope, JsonValue, RuntimeRegistry } from "@suduo/client-contracts";
import type { EventLedger } from "./event-ledger.js";
import type { EventRepository } from "../infrastructure/db/repositories/event-repository.js";
import type { ProjectRepository } from "../infrastructure/db/repositories/project-repository.js";
import type { SessionRecord, SessionRepository, SessionTitleSource } from "../infrastructure/db/repositories/session-repository.js";
import type { SessionThreadRepository } from "../infrastructure/db/repositories/session-thread-repository.js";
import { cleanAgentTitle, messageText, titleExcerpt, titleSourceText } from "./session-title.js";
import { WorkspaceContextResolver } from "./workspace-context.js";

/** 最多向 Agent 要几次名字（R3；迁移 029 给老会话直接记满这个数）。 */
export const MAX_TITLE_ATTEMPTS = 2;
/** 向 Agent 要一次名字最多等多久（Codex 另开 app-server 调一次模型）。 */
const AGENT_TITLE_TIMEOUT_MS = 120_000;
/** 启动补名一次最多看多少个会话（4.4）。 */
const BACKFILL_LIMIT = 1_000;
/** 找第一条带文字的消息时看前几条（前几条可能只有图片）。 */
const FIRST_MESSAGES = 5;

/** 还能被自动改名的标题来源（R1）。 */
const AWAITING: readonly SessionTitleSource[] = ["default", "first_message"];

export interface SessionTitleServiceDeps {
  sessions: SessionRepository;
  events: Pick<EventRepository, "firstSubmittedContents">;
  projects: Pick<ProjectRepository, "getById">;
  threads: Pick<SessionThreadRepository, "getPrimary">;
  runtimes: Pick<RuntimeRegistry, "get">;
  ledger: Pick<EventLedger, "append">;
  workspaces?: WorkspaceContextResolver;
  log?(line: Record<string, unknown>): void;
}

/**
 * 会话自动命名（需求「会话自动命名」）：没给标题的会话，第一条带文字的消息入账时先用它占位；
 * 回合结束后向这家 Agent 要名字（Claude Code 读它起好的、Codex 另开临时线程起、ACP 用 Agent 发来的），拿到就换上。
 * 人改过的名字永远不碰（只在标题来源还是默认名 / 占位名时写，R2）；拿到 Agent 的名字后不再改，最多要两次（R3）。
 * 失败不报错、不打扰（R4）。
 */
export class SessionTitleService {
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly workspaces: WorkspaceContextResolver;
  /** 本机服务关闭：进行中的询问（Codex 另开的 app-server）一并取消，补名停下。 */
  private readonly closing = new AbortController();

  constructor(private readonly deps: SessionTitleServiceDeps) {
    this.workspaces = deps.workspaces ?? new WorkspaceContextResolver();
  }

  /** 入账事件（全局监听）：消息入账时占位，回合结束时向 Agent 要名字。 */
  onEvent(event: EventEnvelope<string, JsonValue>): void {
    if (event.type === "message.submitted") this.placeholder(event.sessionId);
    else if (event.type === "turn.completed") void this.askAgent(event.sessionId);
  }

  /**
   * 标题还是默认名时换成第一条带文字的消息的前 30 字。总取会话里的第一条（不是刚入账的这一条），
   * 与交给 Agent 起名的消息一致。
   */
  placeholder(sessionId: string, options: { announce?: boolean } = {}): void {
    const session = this.awaiting(sessionId);
    if (session === null || session.titleSource !== "default") return;
    const excerpt = titleExcerpt(this.firstText(sessionId), { continued: session.relation === "continue" });
    if (excerpt === null) return;
    if (this.deps.sessions.setAutoTitle(sessionId, excerpt, "first_message", ["default"]) && options.announce !== false) {
      this.announce(sessionId, excerpt, "first_message");
    }
  }

  /**
   * 向 Agent 要名字（回合结束时；同一会话同时只问一次）。有文字可交给 Agent 时才记次数，记满两次不再问（R3）。
   * mayGenerate=false 时只取 Agent 已经起好的，不另调模型、不记次数（启动补名）。返回的 Promise 在这次询问结束后完成。
   */
  askAgent(sessionId: string, options: { mayGenerate?: boolean; announce?: boolean } = {}): Promise<void> {
    const running = this.inflight.get(sessionId);
    if (running !== undefined) return running;
    const mayGenerate = options.mayGenerate !== false;
    const session = this.awaiting(sessionId);
    if (session === null) return Promise.resolve();
    if (mayGenerate && (session.titleAttempts ?? 0) >= MAX_TITLE_ATTEMPTS) return Promise.resolve();
    const task = this.ask(session, mayGenerate, options.announce !== false).finally(() => this.inflight.delete(sessionId));
    this.inflight.set(sessionId, task);
    return task;
  }

  /**
   * 启动补名（4.4）：还等着起名的会话先用第一条消息占位，再取 Agent 已经起好的名字（Claude Code 的会话记录、
   * 这次启动里 ACP 发来的）；不另调模型（老会话的次数在迁移里已记满）。不发标题变更事件（界面打开时会重新取）。
   */
  async backfill(limit = BACKFILL_LIMIT): Promise<void> {
    for (const session of this.deps.sessions.listAwaitingTitle(limit)) {
      if (this.closing.signal.aborted) return;
      try {
        this.placeholder(session.id, { announce: false });
        await this.askAgent(session.id, { mayGenerate: false, announce: false });
      } catch (error) {
        this.log({ event: "session_title.backfill_failed", sessionId: session.id, message: messageOf(error) });
      }
    }
  }

  /** 本机服务关闭时调用。 */
  close(): void {
    this.closing.abort();
  }

  private async ask(session: SessionRecord, mayGenerate: boolean, announce: boolean): Promise<void> {
    try {
      const binding = this.deps.threads.getPrimary(session.id);
      if (binding === null) return;
      const runtime = this.deps.runtimes.get(binding.threadRef.runtimeId);
      if (runtime.sessionTitle === undefined) return;
      const project = this.deps.projects.getById(session.projectId);
      if (project === null || this.closing.signal.aborted) return;
      const firstMessage = titleSourceText(this.firstText(session.id), { continued: session.relation === "continue" });
      // 只有带着文字去问才可能另调模型：这时才记次数（只发了图片时 Codex 不调用，不该把次数用掉）。
      if (mayGenerate && firstMessage.trim() !== "") this.deps.sessions.countTitleAttempt(session.id);
      const raw = await runtime.sessionTitle({
        sessionId: session.id,
        threadRef: binding.threadRef,
        cwd: this.workspaces.forSession(project, session.id).executionRoot,
        firstMessage,
        model: session.model,
        mayGenerate,
        signal: AbortSignal.any([AbortSignal.timeout(AGENT_TITLE_TIMEOUT_MS), this.closing.signal]),
      });
      if (this.closing.signal.aborted) return;
      const title = raw === null ? null : cleanAgentTitle(raw);
      if (title === null) {
        if (mayGenerate) this.log({ event: "session_title.agent_none", sessionId: session.id, agentId: session.agentId });
        return;
      }
      if (this.deps.sessions.setAutoTitle(session.id, title, "agent", AWAITING) && announce) this.announce(session.id, title, "agent");
    } catch (error) {
      this.log({ event: "session_title.agent_failed", sessionId: session.id, agentId: session.agentId, message: messageOf(error) });
    }
  }

  /** 会话里第一条带文字的用户消息（看前几条）；没有为空串。 */
  private firstText(sessionId: string): string {
    return this.deps.events.firstSubmittedContents(sessionId, FIRST_MESSAGES).map((content) => messageText(content)).find((text) => text !== "") ?? "";
  }

  /** 还等着自动命名的普通会话；不是就 null。 */
  private awaiting(sessionId: string): SessionRecord | null {
    const session = this.deps.sessions.getById(sessionId);
    if (session === null || session.kind !== "normal" || session.state === "deleted") return null;
    return AWAITING.includes(session.titleSource ?? "given") ? session : null;
  }

  /** 标题变更事件：正在看这个会话的页面据此重取会话、刷新列表。 */
  private announce(sessionId: string, title: string, source: "first_message" | "agent"): void {
    const binding = this.deps.threads.getPrimary(sessionId);
    try {
      this.deps.ledger.append({
        sessionId,
        sessionThreadId: binding?.id ?? null,
        event: {
          source: "suduo:title",
          type: "session.title-updated",
          payload: { title, source },
          threadRef: binding?.threadRef ?? null,
          turnRef: null,
          ts: Date.now(),
          dedupeKey: `title:${sessionId}:${source}`,
        },
      });
    } catch (error) {
      this.log({ event: "session_title.announce_failed", sessionId, message: messageOf(error) });
    }
  }

  private log(line: Record<string, unknown>): void {
    if (this.deps.log !== undefined) this.deps.log(line);
    else console.info(JSON.stringify(line));
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
