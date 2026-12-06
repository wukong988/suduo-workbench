import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import type * as acp from "@agentclientprotocol/sdk";
import {
  SUDUO_MCP_SERVER_NAME,
  toolCallArguments,
  type AgentRuntime,
  type ApprovalDecision,
  type ApprovalOption,
  type ApproveInput,
  type ApproveResult,
  type BackgroundTaskItem,
  type BackgroundTasksUpdatedPayload,
  type InterruptInput,
  type JsonValue,
  type RuntimeApprovalMode,
  type RuntimeEventDraft,
  type RuntimeInput,
  type RuntimeNoticePayload,
  type RuntimeSubscribeOptions,
  type RuntimeToolServer,
  type SessionTitleInput,
  type StartThreadInput,
  type StartThreadResult,
  type StartTurnInput,
  type StartTurnResult,
  type ThreadRef,
} from "@suduo/client-contracts";
import { withLoopbackNoProxy } from "../../mcp/loopback-no-proxy.js";
import { toolCardExtras, toolCardPreviews, toolGateLabel, toolVerdictAsync, type SuDuoToolGate, type ToolCardExtras, type ToolGateEntry } from "../../mcp/tool-gate.js";
import { AgentNotReadyError } from "../agent-not-ready.js";
import { EventChannel } from "../event-channel.js";
import { formatAttachedPathHint, formatAttachedTextBlock, tryReadInlineUtf8 } from "../file-input-helper.js";
import { acpProfile, pickMode, type AcpProfile } from "./acp-profiles.js";
import { AcpTurnTranslator, editPaths, externalMcpPermissionTool, suDuoPermissionTool, type TranslatedEvent } from "./acp-translator.js";

export const ACP_RUNTIME_KIND = "acp";

export function acpRuntimeId(agentId: string): string {
  return "acp-" + agentId;
}

export interface AcpRuntimeOptions {
  agentId: string;
  /** 时间线上不认识的工具显示成「调用 <名字> · 工具」。 */
  agentName: string;
  /** 启动这家 Agent 的命令（配置表的启动参数）；没装为 null。 */
  launch(): { file: string; args: string[] } | null;
  /** 交给 Agent 的环境（已去掉父会话标识、带上出网代理设置）。 */
  env(): Record<string, string>;
  profile?: AcpProfile;
  /** Agent 报需要登录时回调（把这家 Agent 标成需要登录）。 */
  onAuthRequired?(): void;
  /** 正常建好或续接上会话时回调（之前记的「需要登录」作废）。 */
  onReady?(): void;
  /**
   * 新建会话时 Agent 报的模型配置项（A4）：没有模型类配置项时也报（两项都为 null），
   * 记成「这家 Agent 上一次的列表」（开工对话框据此区分「开工后可选」与「这家不提供模型选择」）。
   */
  onModelConfig?(config: AcpModelConfig): void;
  /** 没有回合在跑多久后关掉进程（下次用到时再启动并续接）；默认 10 分钟。 */
  idleMs?: number;
  /** 有后台子 Agent / 后台任务在跑时的闲置上限；默认 6 小时（与 Claude 对齐）。 */
  backgroundIdleMaxMs?: number;
  /** 回合外收到响应式唤醒更新后，静默多久自动收口该唤醒回合；默认 12000ms（覆盖多工具间模型思考首包延迟）。 */
  reactiveIdleMs?: number;
  /** 最后一个后台子 Agent 结束到响应式唤醒首包到达之间的保活等待上限；默认 20000ms（与 Claude 对齐）。 */
  reactiveFollowupMs?: number;
  /** 启动、建会话的超时；默认 90 秒（Node 写的 CLI 首次启动慢）。 */
  startTimeoutMs?: number;
  /**
   * 工具调用前确认的闸门（能力层一期 C1-2，ADR-0020）：SuDuo 工具的只读 / 写、来源与本会话是否已完全同意。
   * 不传时按令牌授予的 SuDuo 工具当只读放行。
   */
  toolGate?: SuDuoToolGate;
  log?(line: Record<string, unknown>): void;
}

interface AgentProcess {
  child: ChildProcess;
  connection: acp.ClientSideConnection;
  init: acp.InitializeResponse;
  connectionId: string;
  stderr: string[];
  closed: boolean;
  /** 按档位加的环境（改档位要重启进程）。 */
  envKey: string;
}

/** 会话配置项里的一个下拉（模型或思考档位）：可选值与当前值。 */
export interface AcpConfigSelect {
  configId: string;
  current: string;
  values: Array<{ value: string; name: string }>;
}

/** 会话配置项里与模型有关的两项（技术设计 D-T6）：category 为 model、thought_level 的下拉；没有为 null。 */
export interface AcpModelConfig {
  model: AcpConfigSelect | null;
  effort: AcpConfigSelect | null;
}

/** 回合的设置：档位、模型与推理强度都在回合真正开始时才生效（不改正在跑的回合，与 Codex 按回合下发一致）。 */
interface QueuedTurn {
  turnId: string;
  input: RuntimeInput[];
  approvalMode: RuntimeApprovalMode;
  /** undefined = 不管；null = 跟随默认（ACP 没有「恢复默认」，保持当前值）；字符串 = 指定。 */
  model: string | null | undefined;
  effort: string | null | undefined;
}

interface PendingPermission {
  resolve(response: acp.RequestPermissionResponse): void;
  options: acp.PermissionOption[];
  toolCallId: string;
  connectionId: string;
  /** SuDuo 工具的调用前确认卡（C1-2）：同意只回「允许一次」（Qwen 的「总是允许」会写进用户仓库，ADR-0020 第 3 条）。 */
  toolCall?: true;
  /** 用户本机外部 MCP 工具键：点选「本会话允许 / 始终允许」后在当前会话内自动放行同名工具。 */
  externalMcpKey?: string;
}

interface AcpSession {
  sessionId: string;
  /** = Agent 的会话 ID。 */
  threadId: string;
  cwd: string;
  approvalMode: RuntimeApprovalMode;
  /** 房间任务（ADR-0026）：启动环境另带「读不到 SuDuo 数据目录」的规则（OpenCode：禁止访问项目以外的目录）。 */
  roomTask: boolean;
  /** 这个会话还没把 SuDuo 的说明交给 Agent（ACP 没有系统提示参数，放在第一条消息前）。 */
  instructions: string | null;
  toolServer: RuntimeToolServer | null;
  process: AgentProcess | null;
  translator: AcpTurnTranslator;
  activeTurnId: string | null;
  queued: QueuedTurn[];
  approvals: Map<string, PendingPermission>;
  /** 当前会话内已按「本会话允许 / 始终允许」记住的外部 MCP 工具键。 */
  allowedTools: Set<string>;
  /** 正在备卡（出卡前的补充还没回来）的权限请求：取消回合时叫醒它们，答成取消（X4 复核）。 */
  preparing: Set<() => void>;
  modes: { kind: "modes" | "config"; configId: string | null; available: string[] } | null;
  appliedMode: string | null;
  /** 模型与思考档位的配置项（Agent 支持时，A4）；当前值随 Agent 的回报更新。 */
  modelConfig: AcpModelConfig;
  /** 进程正在启动并续接（同一会话只启动一个，并发的回合等它）。 */
  loading: Promise<AgentProcess> | null;
  restartBeforeNextTurn: boolean;
  idleTimer: NodeJS.Timeout | null;
  reactiveTimer: NodeJS.Timeout | null;
  followupTimer: NodeJS.Timeout | null;
  reactiveTurn: boolean;
  replayingHistory: boolean;
  liveSubagents: Map<string, BackgroundTaskItem>;
  lastBackgroundJson: string;
  /** Agent 经 session_info_update 发来的会话名（会话自动命名）；没发过为 null。只在内存里。 */
  title: string | null;
}

/** Agent 发来的像默认名的会话名（各家的「新会话」「New session - 时间」「Untitled」）：不当作起好的名字。 */
const PLACEHOLDER_TITLE = /^(?:new (?:session|chat|conversation)|untitled|新会话|新对话)(?:\s*[-–—:：(（]\s*.*|\s*\d.*)?$/iu;

/** ACP 的审批选项 → SuDuo 的决策。 */
const DECISION_BY_KIND: Record<acp.PermissionOptionKind, ApprovalDecision> = {
  allow_once: "accept",
  allow_always: "acceptAlways",
  reject_once: "decline",
  reject_always: "declineAlways",
};

/**
 * 标准 ACP 运行时（ADR-0014，技术设计 4.1、4.2；S0 实测）：每个 Agent 一个运行时实例，每个 SuDuo 会话一个
 * Agent 进程（会话之间互不影响，ADR-0017），闲置时关掉、用到时再启动并续接（`session/load` 或 `session/resume`）。
 * 线程 ID 就是 Agent 的会话 ID：建线程时就启动进程并 `session/new`，没登录在这一步就报出来。
 */
export class AcpRuntime implements AgentRuntime {
  readonly runtimeId: string;
  readonly runtimeKind = ACP_RUNTIME_KIND;
  readonly agentId: string;
  readonly supportsToolServer = true;

  private readonly sessions = new Map<string, AcpSession>();
  /** ACP `subagent_update` 宣告的子会话 ID → 所属父 AcpSession，使子会话权限请求与状态归入原会话。 */
  private readonly childSessions = new Map<string, AcpSession>();
  private readonly channel = new EventChannel<RuntimeEventDraft>();
  private readonly instanceId = randomUUID().slice(0, 8);
  private readonly profile: AcpProfile;
  private ordinal = 0;
  private sdkPromise: Promise<typeof acp> | null = null;

  constructor(private readonly options: AcpRuntimeOptions) {
    this.agentId = options.agentId;
    this.runtimeId = acpRuntimeId(options.agentId);
    this.profile = options.profile ?? acpProfile(options.agentId);
  }

  async startThread(input: StartThreadInput): Promise<StartThreadResult> {
    if (input.mode === "resume") {
      const existing = this.sessions.get(input.threadRef.threadId);
      if (existing !== undefined) {
        if (input.approvalMode !== existing.approvalMode) {
          existing.approvalMode = input.approvalMode;
          existing.appliedMode = null;
        }
        if (input.toolServer !== undefined && input.toolServer.token !== existing.toolServer?.token) {
          // 令牌重签了：ACP 只在建会话 / 续接时收 MCP 配置，下个回合重启进程续接。
          existing.toolServer = input.toolServer;
          this.restartLater(existing);
        }
        return this.threadResult(existing);
      }
      const session = this.newSession(input.sessionId, input.threadRef.threadId, input, null);
      this.sessions.set(session.threadId, session);
      return this.threadResult(session);
    }
    const launched = await this.startProcess(input.projectRoot, input.approvalMode, input.roomTask === true);
    try {
      const created = await this.timed(
        launched.connection.newSession({ cwd: input.projectRoot, mcpServers: this.mcpServers(launched, input.toolServer ?? null) }),
        "session/new",
      );
      this.options.onReady?.();
      const session = this.newSession(input.sessionId, created.sessionId, input, input.developerInstructions ?? null);
      session.process = launched;
      session.modes = modesOf(created);
      this.sessions.set(session.threadId, session);
      await this.applyMode(session);
      this.emit(session, [{ type: "thread.started", payload: { thread: { id: session.threadId } } }]);
      this.updateModelConfig(session, created.configOptions ?? []);
      this.options.onModelConfig?.(session.modelConfig);
      this.warnIfNoTools(session, launched);
      this.scheduleIdle(session);
      return this.threadResult(session);
    } catch (error) {
      this.kill(launched);
      throw this.explain(error, launched);
    }
  }

  async startTurn(input: StartTurnInput): Promise<StartTurnResult> {
    const session = this.sessionOf(input.threadRef);
    const turn: QueuedTurn = { turnId: randomUUID(), input: input.input, approvalMode: input.approvalMode, model: input.model, effort: input.reasoningEffort };
    if (session.activeTurnId !== null && session.reactiveTurn && session.reactiveTimer !== null) {
      // 用户发来新消息时，若当前是后台唤醒的自动回合且已空闲等待防抖收口，先收口再跑用户消息；若唤醒回合仍在跑工具则自然入队。
      this.closeReactiveTurnIfOpen(session);
    }
    if (session.activeTurnId === null) {
      this.dispatch(session, turn);
    } else {
      session.queued.push(turn);
    }
    return { turnRef: { threadId: session.threadId, turnId: turn.turnId }, acceptedAt: Date.now() };
  }

  async setApprovalMode(input: { threadRef: ThreadRef; approvalMode: RuntimeApprovalMode }): Promise<void> {
    const session = this.sessions.get(input.threadRef.threadId);
    if (session === undefined || session.approvalMode === input.approvalMode) return;
    const envChanged = this.envKey(input.approvalMode, session.roomTask) !== this.envKey(session.approvalMode, session.roomTask);
    session.approvalMode = input.approvalMode;
    session.appliedMode = null;
    for (const queued of session.queued) queued.approvalMode = input.approvalMode;
    const busy =
      session.activeTurnId !== null ||
      session.liveSubagents.size > 0 ||
      session.followupTimer !== null ||
      session.approvals.size > 0 ||
      session.preparing.size > 0;
    if (envChanged && session.process !== null) {
      if (!busy) this.kill(session.process);
      else session.restartBeforeNextTurn = true;
    }
    if (session.process !== null && !session.process.closed) {
      await this.applyMode(session);
    }
  }

  async approve(input: ApproveInput): Promise<ApproveResult> {
    const session = this.sessionOf(input.threadRef);
    const pending = session.approvals.get(input.approvalRef);
    if (pending === undefined) {
      throw new Error("ACP permission request is not pending: " + input.approvalRef);
    }
    session.approvals.delete(input.approvalRef);
    if (pending.toolCall === true && input.decision !== "cancel") {
      // 同意 / 完全同意都只回「允许一次」（完全同意由 SuDuo 记住）；拒绝回「拒绝一次」，Agent 没给这个选项就按取消回。
      const accepted = input.decision === "accept" || input.decision === "acceptForSession" || input.decision === "acceptAlways";
      const option = pending.options.find((candidate) => candidate.kind === (accepted ? "allow_once" : "reject_once"));
      if (!accepted) session.translator.markDeclined(pending.toolCallId);
      pending.resolve(option === undefined ? { outcome: { outcome: "cancelled" } } : { outcome: { outcome: "selected", optionId: option.optionId } });
      if (session.reactiveTurn) this.armReactiveClose(session);
      return { acknowledged: true };
    }
    if (input.decision === "cancel") {
      session.translator.markDeclined(pending.toolCallId);
      session.translator.markInterruptRequested();
      pending.resolve({ outcome: { outcome: "cancelled" } });
      await this.cancel(session);
      return { acknowledged: true };
    }
    const option = pending.options.find((candidate) => candidate.optionId === input.optionId) ?? optionFor(pending.options, input.decision);
    if (option === undefined) {
      throw new Error("no ACP permission option for decision " + input.decision);
    }
    if (
      pending.externalMcpKey !== undefined &&
      (input.decision === "acceptForSession" || input.decision === "acceptAlways" || option.kind === "allow_always")
    ) {
      session.allowedTools.add(pending.externalMcpKey);
    }
    if (option.kind === "reject_once" || option.kind === "reject_always") {
      session.translator.markDeclined(pending.toolCallId);
    }
    pending.resolve({ outcome: { outcome: "selected", optionId: option.optionId } });
    if (session.reactiveTurn) this.armReactiveClose(session);
    return { acknowledged: true };
  }

  async interrupt(input: InterruptInput): Promise<void> {
    const session = this.sessionOf(input.threadRef);
    if (session.activeTurnId !== input.turnId) {
      const queued = session.queued.find((entry) => entry.turnId === input.turnId);
      if (queued === undefined) {
        // 不认识的回合（已结束，或本机服务重启前的回合）：按「已经停了」报，中断服务据此补终态。
        throw new Error("no active turn " + input.turnId);
      }
      session.queued = session.queued.filter((entry) => entry !== queued);
      this.emitRaw(session, { type: "turn.interrupted", payload: { threadId: session.threadId, turn: { id: queued.turnId, status: "interrupted", error: null } } });
      return;
    }
    session.translator.markInterruptRequested();
    await this.cancel(session);
  }

  async stopBackgroundTasks(input: { sessionId: string; threadRef: ThreadRef }): Promise<void> {
    const session = this.sessions.get(input.threadRef.threadId);
    if (session === undefined) return;
    this.clearFollowup(session);
    this.closeReactiveTurnIfOpen(session, true);
    if (session.process !== null) {
      this.kill(session.process);
    } else {
      this.backgroundEnded(session);
    }
  }

  liveProcessCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) if (session.process !== null && !session.process.closed) count += 1;
    return count;
  }

  backgroundOnlySessions(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.process === null || session.process.closed) continue;
      if (session.activeTurnId === null && (session.liveSubagents.size > 0 || session.followupTimer !== null)) count += 1;
    }
    return count;
  }

  subscribe(options: RuntimeSubscribeOptions): AsyncIterable<RuntimeEventDraft> {
    return this.channel.iterate(options.signal);
  }

  close(): void {
    for (const session of this.sessions.values()) {
      if (session.idleTimer !== null) clearTimeout(session.idleTimer);
      if (session.reactiveTimer !== null) clearTimeout(session.reactiveTimer);
      this.clearFollowup(session);
      if (session.process !== null) this.kill(session.process);
    }
  }

  private dispatch(session: AcpSession, turn: QueuedTurn): void {
    if (session.idleTimer !== null) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    this.clearFollowup(session);
    const turnId = turn.turnId;
    const current = () => session.activeTurnId === turnId;
    session.activeTurnId = turnId;
    this.emitBackgroundState(session);
    this.emit(session, session.translator.beginTurn(turnId));
    void (async () => {
      if (turn.approvalMode !== session.approvalMode) {
        const envChanged = this.envKey(turn.approvalMode, session.roomTask) !== this.envKey(session.approvalMode, session.roomTask);
        session.approvalMode = turn.approvalMode;
        session.appliedMode = null;
        // 启动环境随档位变（OpenCode 的权限规则）：这时没有回合在跑，直接重启进程。
        if (envChanged && session.process !== null) this.kill(session.process);
      }
      const agent = await this.ensureLoaded(session);
      if (!current()) return;
      await this.applyMode(session);
      if (!current()) return;
      await this.applyModelChoice(session, turn);
      if (!current()) return;
      const prompt = await promptBlocks(turn.input, session.instructions, agent.init);
      // 每个等待之后都看一眼：启动或续接期间被中断的回合，消息不再发出（否则 Agent 会在时间线外干活）。
      if (!current()) return;
      session.instructions = null;
      const response = await agent.connection.prompt({ sessionId: session.threadId, prompt });
      // 排空与 prompt 回包同一轮到达的尾帧 session/update 通知，避免最后一段消息或工具完成事件落在 finishTurn 之后。
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (!current()) return;
      this.finishTurn(session, session.translator.finishTurn(response.stopReason, (response.usage ?? null) as JsonValue));
    })().catch((error: unknown) => {
      if (!current()) return;
      this.finishTurn(session, session.translator.abortTurn(messageOf(this.explain(error, session.process, "prompt"))));
    });
  }

  private finishTurn(session: AcpSession, events: TranslatedEvent[]): void {
    if (session.reactiveTimer !== null) {
      clearTimeout(session.reactiveTimer);
      session.reactiveTimer = null;
    }
    session.reactiveTurn = false;
    this.emitBackgroundState(session, true);
    this.emit(session, events);
    session.activeTurnId = null;
    this.emitBackgroundState(session);
    if (session.restartBeforeNextTurn) {
      session.restartBeforeNextTurn = false;
      if (session.process !== null) this.kill(session.process);
    }
    const next = session.queued.shift();
    if (next !== undefined) {
      this.dispatch(session, next);
    } else {
      this.scheduleIdle(session);
    }
  }

  /**
   * 进程没在跑、或当前进程的启动参数/环境与本回合档位不符时，启动（或重启）并续接这个会话；
   * 即使上一回合在续接途中被中断并切换了档位，也会核对 `loaded.envKey` 后重起正确配置的进程。
   */
  private async ensureLoaded(session: AcpSession): Promise<AgentProcess> {
    for (;;) {
      const wantedKey = this.envKey(session.approvalMode, session.roomTask);
      if (session.process !== null && !session.process.closed) {
        if (session.process.envKey === wantedKey) return session.process;
        this.kill(session.process);
      }
      session.loading ??= this.load(session).finally(() => {
        session.loading = null;
      });
      const loaded = await session.loading;
      if (!loaded.closed && loaded.envKey === this.envKey(session.approvalMode, session.roomTask)) {
        return loaded;
      }
      if (!loaded.closed) this.kill(loaded);
    }
  }

  private async load(session: AcpSession): Promise<AgentProcess> {
    const agent = await this.startProcess(session.cwd, session.approvalMode, session.roomTask);
    try {
      const capabilities = agent.init.agentCapabilities;
      const mcpServers = this.mcpServers(agent, session.toolServer);
      let response: { modes?: acp.SessionModeState | null; configOptions?: acp.SessionConfigOption[] | null };
      session.replayingHistory = true;
      try {
        if (capabilities?.loadSession === true) {
          // 续接时 Agent 会把历史回放成 session/update：先排空回放尾帧再挂上 session.process，回放不会串入当前回合账本。
          response = (await this.timed(agent.connection.loadSession({ sessionId: session.threadId, cwd: session.cwd, mcpServers }), "session/load")) ?? {};
        } else if (capabilities?.sessionCapabilities?.resume !== undefined && capabilities.sessionCapabilities.resume !== null) {
          response = await this.timed(agent.connection.resumeSession({ sessionId: session.threadId, cwd: session.cwd, mcpServers }), "session/resume");
        } else {
          throw new Error(`${this.options.agentName} can't resume a previous session`);
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      } finally {
        session.replayingHistory = false;
      }
      this.options.onReady?.();
      session.process = agent;
      session.modes = modesOf(response);
      session.appliedMode = null;
      this.updateModelConfig(session, response.configOptions);
      this.warnIfNoTools(session, agent);
      return agent;
    } catch (error) {
      this.kill(agent);
      throw error;
    }
  }

  private async startProcess(cwd: string, mode: RuntimeApprovalMode, roomTask: boolean): Promise<AgentProcess> {
    const launch = this.options.launch();
    if (launch === null) {
      throw new AgentNotReadyError(this.agentId, this.options.agentName, "not_installed", "not on PATH");
    }
    const sdk = await this.sdk();
    const extraArgs = this.profile.args?.(mode, { roomTask }) ?? [];
    const launchArgs = [...launch.args, ...extraArgs];
    const extraEnv = this.profile.env?.(mode, { roomTask }) ?? {};
    const env = { ...withLoopbackNoProxy(this.options.env()), ...extraEnv };
    const windowsScript = process.platform === "win32" && /\.(cmd|bat)$/i.test(launch.file);
    // cmd.exe 的 /s 会去掉整行首尾各一个引号：整行外面再包一层，路径里有空格也不会被拆开。
    const child = windowsScript
      ? spawn("cmd.exe", ["/d", "/s", "/c", `"${[launch.file, ...launchArgs].map(quoteWindows).join(" ")}"`], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: true })
      : spawn(launch.file, launchArgs, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const connectionId = randomUUID();
    const stderr: string[] = [];
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr.push(chunk);
      if (stderr.length > 40) stderr.shift();
    });
    const stream = sdk.ndJsonStream(Writable.toWeb(child.stdin!), Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>);
    const connection = new sdk.ClientSideConnection(() => this.client(connectionId), stream);
    const agent: AgentProcess = { child, connection, init: { protocolVersion: sdk.PROTOCOL_VERSION }, connectionId, stderr, closed: false, envKey: this.envKey(mode, roomTask) };
    const exited = new Promise<never>((_, reject) => {
      child.once("error", (error) => reject(error));
      child.once("exit", (code, signal) => reject(new Error(`${this.options.agentName} exited (${String(code ?? signal)})`)));
    });
    exited.catch(() => undefined);
    child.once("exit", () => this.onExit(agent));
    child.once("error", () => this.onExit(agent));
    agent.init = await this.timed(
      Promise.race([
        connection.initialize({
          protocolVersion: sdk.PROTOCOL_VERSION,
          // 文件与终端由 Agent 自己处理（SuDuo 不代读写）；权限请求照常交给 SuDuo。
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: "suduo", title: "SuDuo", version: "0" },
        }),
        exited,
      ]),
      "initialize",
    ).catch((error: unknown) => {
      this.kill(agent);
      throw this.explain(error, agent);
    });
    return agent;
  }

  /** Agent 不支持经 HTTP 接 MCP：这个会话用不了 SuDuo 的需求工具，说一声（原因写英文，只给诊断）。 */
  private warnIfNoTools(session: AcpSession, agent: AgentProcess): void {
    if (session.toolServer === null || this.supportsMcpHttp(agent)) return;
    this.emitRaw(session, { type: "runtime.warning", payload: { message: `SuDuo tools unavailable: ${this.options.agentName} does not support MCP over HTTP`, code: "suduo-tools-unavailable" } });
  }

  private client(connectionId: string): acp.Client {
    return {
      sessionUpdate: async (notification) => {
        const session = this.resolveSession(notification.sessionId);
        if (session === undefined || session.process?.connectionId !== connectionId) return;
        const rawUpdate = notification.update as unknown as Record<string, unknown>;
        const updateKind = rawUpdate["sessionUpdate"];
        if (updateKind === "config_option_update") {
          // Agent 自己改了配置（例如换模型后思考档位跟着变）：更新当前值。
          if (notification.sessionId === session.threadId) {
            this.updateModelConfig(session, (notification.update as { configOptions?: acp.SessionConfigOption[] }).configOptions);
          }
          return;
        }
        if (updateKind === "session_info_update") {
          if (notification.sessionId === session.threadId) {
            // Agent 给会话起的名（会话自动命名）：记下，回合结束后 SuDuo 来取；null 是清掉。不进时间线。
            const title = rawUpdate["title"];
            if (typeof title === "string") session.title = title.trim() === "" ? null : title;
            else if (title === null) session.title = null;
          }
          return;
        }
        if (session.replayingHistory) return;
        if (updateKind === "subagent_update") {
          this.onSubagentUpdate(session, rawUpdate);
          return;
        }
        if (updateKind === "state_update" && notification.sessionId !== session.threadId) {
          this.onSubagentUpdate(session, { sessionId: notification.sessionId, state: rawUpdate });
          return;
        }
        if (notification.sessionId !== session.threadId) return;
        const wakeupUpdate = isReactiveWakeupUpdate(rawUpdate);
        if (wakeupUpdate) {
          this.clearFollowup(session);
        }
        if (session.activeTurnId === null && wakeupUpdate) {
          if (session.idleTimer !== null) {
            clearTimeout(session.idleTimer);
            session.idleTimer = null;
          }
          const wakeupTurnId = randomUUID();
          session.activeTurnId = wakeupTurnId;
          session.reactiveTurn = true;
          this.emit(session, session.translator.beginTurn(wakeupTurnId, "agent"));
          this.emitBackgroundState(session);
        }
        this.emit(session, session.translator.translate(notification.update as unknown as JsonValue));
        if (session.reactiveTurn) {
          this.armReactiveClose(session);
        }
      },
      requestPermission: (request) => this.requestPermission(connectionId, request),
    };
  }

  /** 档位策略能直接答的就答（只读拒写、完全访问放行、自动档放行编辑）；其余交给用户。 */
  private async requestPermission(connectionId: string, request: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    const session = this.resolveSession(request.sessionId);
    const cancelled: acp.RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
    if (session === undefined || session.process?.connectionId !== connectionId) {
      return Promise.resolve(cancelled);
    }
    if (session.reactiveTimer !== null) {
      clearTimeout(session.reactiveTimer);
      session.reactiveTimer = null;
    }
    const rearmReactiveIfIdle = () => {
      if (session.reactiveTurn && session.approvals.size === 0 && session.preparing.size === 0) {
        this.armReactiveClose(session);
      }
    };
    const kind = request.toolCall.kind ?? "other";
    const readKinds = new Set(["read", "search", "fetch", "think"]);
    // 自动档只放行工作目录里的编辑（越界照样问；看不出改哪些文件也问）。
    const touched = editPaths(request.toolCall, session.cwd);
    const insideCwd = touched.length > 0 && touched.every((target) => isInside(session.cwd, target));
    const allow = optionFor(request.options, "accept") ?? request.options.find((option) => option.kind === "allow_always");
    const reject = optionFor(request.options, "decline") ?? request.options.find((option) => option.kind === "reject_always");
    const answer = (option: acp.PermissionOption | undefined) => {
      rearmReactiveIfIdle();
      return Promise.resolve(option === undefined ? cancelled : { outcome: { outcome: "selected" as const, optionId: option.optionId } });
    };
    // SuDuo 工具服务的工具（C1-2，ADR-0020；严格认：工具类型为 other、标题是 SuDuo 的写法、且在这个会话被授予的工具里）。
    const suDuoTool = suDuoPermissionTool(request.toolCall);
    if (suDuoTool !== null) {
      const handled = await this.suDuoPermission(session, connectionId, request, suDuoTool);
      if (handled !== null) {
        rearmReactiveIfIdle();
        return handled;
      }
    }
    const externalMcp = externalMcpPermissionTool(request.toolCall, this.agentId);
    switch (session.approvalMode) {
      case "readonly":
        // 只读会话里认得出、在授予清单里的 SuDuo 工具已在上面放行；这里只放行读类工具。
        if (readKinds.has(kind)) return answer(allow);
        session.translator.markDeclined(request.toolCall.toolCallId);
        return answer(reject);
      case "full":
        return answer(allow);
      case "auto":
        if (readKinds.has(kind) || (kind === "edit" && insideCwd) || (!session.roomTask && externalMcp !== null)) return answer(allow);
        break;
      case "ask":
        if (externalMcp !== null && session.allowedTools.has(externalMcp.key)) return answer(allow);
        break;
    }
    const approvalRef = randomUUID();
    const described = describeAcpPermission(request, session.cwd, this.agentId);
    const mappedOptions: ApprovalOption[] = request.options.map((option) => ({
      id: option.optionId,
      decision: DECISION_BY_KIND[option.kind],
      label: option.name,
    }));
    if (externalMcp !== null && !mappedOptions.some((option) => option.decision === "acceptForSession")) {
      const acceptIdx = mappedOptions.findIndex((option) => option.decision === "accept");
      if (acceptIdx !== -1) {
        mappedOptions.splice(acceptIdx + 1, 0, { id: "suduo_session_allow", decision: "acceptForSession" });
      }
    }
    const choices: ApprovalOption[] = [...mappedOptions, { id: "cancel", decision: "cancel" }];
    return new Promise<acp.RequestPermissionResponse>((resolve) => {
      session.approvals.set(approvalRef, {
        resolve,
        options: request.options,
        toolCallId: request.toolCall.toolCallId,
        connectionId,
        ...(externalMcp === null ? {} : { externalMcpKey: externalMcp.key }),
      });
      this.emit(session, [
        {
          type: "approval.requested",
          payload: {
            kind: described.kind,
            approvalRef,
            connectionId,
            requestId: request.toolCall.toolCallId,
            nativeMethod: "session/request_permission",
            request: described.request,
            subject: described.subject,
            options: choices as unknown as JsonValue,
            display: described.display,
          },
        },
      ]);
    });
  }

  /**
   * SuDuo 工具的权限请求（C1-2）：只读回「允许一次」（Agent 没给这个选项时退回「总是允许」——只读工具，复核低 5a）；
   * 只读档里的写拒绝（只回「拒绝一次」，先于完全同意，复核中 1）；本会话已完全同意的写回「允许一次」；其余弹 SuDuo 的确认卡。
   * 写从不回「总是允许 / 总是拒绝」（Qwen 会写进用户仓库的 .qwen/settings.json）。认不出（不在授予的工具里）返回 null，走通用审批。
   */
  private async suDuoPermission(
    session: AcpSession,
    connectionId: string,
    request: acp.RequestPermissionRequest,
    tool: string,
  ): Promise<acp.RequestPermissionResponse | null> {
    const verdict = await toolVerdictAsync(this.options.toolGate, session.sessionId, session.toolServer, tool, session.approvalMode === "readonly");
    if (verdict.entry === null) return null;
    const option = (kind: acp.PermissionOptionKind) => request.options.find((candidate) => candidate.kind === kind);
    const select = (chosen: acp.PermissionOption | undefined): acp.RequestPermissionResponse =>
      chosen === undefined ? { outcome: { outcome: "cancelled" } } : { outcome: { outcome: "selected", optionId: chosen.optionId } };
    if (verdict.verdict === "allow") {
      if (verdict.reason === "read") return select(option("allow_once") ?? option("allow_always"));
      if (option("allow_once") === undefined) this.log({ event: "acp.suduo_tool_no_allow_once", agent: this.agentId });
      return select(option("allow_once"));
    }
    if (verdict.verdict === "deny") {
      session.translator.markDeclined(request.toolCall.toolCallId);
      return select(option("reject_once"));
    }
    // 出卡前的补充（K10、K11、K22，见 tool-gate.ts）：不出卡时回「允许一次」，由工具调用本身说明。
    const turnId = session.activeTurnId;
    let wake: () => void = () => undefined;
    const cancelled = new Promise<"cancelled">((resolve) => {
      wake = () => resolve("cancelled");
      session.preparing.add(wake);
    });
    const rawInput = this.suDuoToolRawInput(request.toolCall.rawInput ?? null, verdict.entry);
    const extras = await Promise.race([toolCardExtras(this.options.toolGate, session.sessionId, verdict.entry.tool, rawInput), cancelled]);
    session.preparing.delete(wake);
    // 备卡期间回合已取消、结束或当前子进程已断开（X4 复核）：不出卡，答成取消。
    // 备卡前就不在回合里（turnId 为 null）时不按 turnId 取消，但连接已换或断开时仍不出孤儿卡。
    if (extras === "cancelled" || session.process?.connectionId !== connectionId || (turnId !== null && session.activeTurnId !== turnId)) {
      return { outcome: { outcome: "cancelled" } };
    }
    if (extras.skip === true) return select(option("allow_once"));
    return this.suDuoToolCard(session, connectionId, request, verdict.entry, extras, rawInput);
  }

  /** SuDuo 写工具的调用前确认卡（C1-2）：与 Codex、Claude 同一种卡；决定后在 approve 里回「允许一次」/「拒绝一次」。 */
  private suDuoToolCard(
    session: AcpSession,
    connectionId: string,
    request: acp.RequestPermissionRequest,
    entry: ToolGateEntry,
    extras: Exclude<ToolCardExtras, { skip: true }>,
    rawInput: unknown,
  ): Promise<acp.RequestPermissionResponse> {
    const approvalRef = randomUUID();
    const args = toolCallArguments(rawInput);
    return new Promise<acp.RequestPermissionResponse>((resolve) => {
      session.approvals.set(approvalRef, { resolve, options: request.options, toolCallId: request.toolCall.toolCallId, connectionId, toolCall: true });
      this.emit(session, [
        {
          type: "approval.requested",
          payload: {
            kind: "other",
            approvalRef,
            connectionId,
            requestId: request.toolCall.toolCallId,
            nativeMethod: "session/request_permission",
            request: { itemId: request.toolCall.toolCallId, tool: entry.tool, arguments: args },
            subject: "tool",
            options: extras.options as unknown as JsonValue,
            display: { toolName: toolGateLabel(entry, entry.tool) },
            toolCall: {
              tool: entry.tool,
              upstreamTool: entry.upstreamTool,
              source: entry.source as unknown as JsonValue,
              risk: "write",
              arguments: args,
              agentId: this.agentId,
              agentName: this.options.agentName,
              channel: "agent",
              expiresAt: null,
              ...toolCardPreviews(extras),
            },
          },
        },
      ]);
    });
  }

  /** 取消当前回合：ACP 要求先把还在等的权限请求都答成 cancelled。 */
  private async cancel(session: AcpSession): Promise<void> {
    this.clearFollowup(session);
    for (const wake of [...session.preparing]) wake();
    session.preparing.clear();
    for (const [approvalRef, pending] of session.approvals) {
      session.approvals.delete(approvalRef);
      pending.resolve({ outcome: { outcome: "cancelled" } });
      this.emitRaw(session, { type: "approval.withdrawn", payload: { approvalRef, reason: "the turn was cancelled" } });
    }
    const agent = session.process;
    if (agent === null || agent.closed) {
      if (session.reactiveTimer !== null) {
        clearTimeout(session.reactiveTimer);
        session.reactiveTimer = null;
      }
      session.reactiveTurn = false;
      if (session.activeTurnId !== null) this.finishTurn(session, session.translator.abortTurn("cancelled before the agent started"));
      return;
    }
    const targets = [session.threadId, ...session.liveSubagents.keys()];
    await Promise.all(
      targets.map((sessionId) =>
        agent.connection.cancel({ sessionId }).catch((error: unknown) => this.log({ event: "acp.cancel_failed", agent: this.agentId, message: messageOf(error) })),
      ),
    );
    if (session.reactiveTurn && session.activeTurnId !== null) {
      if (session.reactiveTimer !== null) {
        clearTimeout(session.reactiveTimer);
        session.reactiveTimer = null;
      }
      session.reactiveTurn = false;
      this.finishTurn(session, session.translator.finishTurn("cancelled"));
    }
  }

  private async applyMode(session: AcpSession): Promise<void> {
    const agent = session.process;
    if (agent === null || session.modes === null) return;
    const wanted = pickMode(session.modes.available, this.profile.modes[session.approvalMode]);
    if (wanted === null || wanted === session.appliedMode) return;
    try {
      if (session.modes.kind === "modes") {
        await agent.connection.setSessionMode({ sessionId: session.threadId, modeId: wanted });
      } else if (session.modes.configId !== null) {
        await this.timed(agent.connection.setSessionConfigOption({ sessionId: session.threadId, configId: session.modes.configId, value: wanted }), "session/set_config_option");
      }
      session.appliedMode = wanted;
    } catch (error) {
      this.log({ event: "acp.set_mode_failed", agent: this.agentId, mode: wanted, message: messageOf(error) });
    }
  }

  /**
   * 回合开始前按会话选的模型与推理强度切换（技术设计 D-T6，与切模式同一时机）：先模型、后思考档位
   * （换模型后可选的档位可能跟着变）。Agent 没有这类配置项、选的值它没列出、或切换失败：照常开跑，
   * 用 Agent 当前的（模型芯片显示的是实际值），不拦这次发送；选的值用不上时在会话里说一声（ADR-0004 告知，A4 复核）。
   * 切换有超时，Agent 不回包也不会把回合卡住。
   */
  private async applyModelChoice(session: AcpSession, turn: QueuedTurn): Promise<void> {
    await this.setConfigValue(session, "model", turn.model);
    await this.setConfigValue(session, "effort", turn.effort);
  }

  private async setConfigValue(session: AcpSession, key: keyof AcpModelConfig, wanted: string | null | undefined): Promise<void> {
    const agent = session.process;
    const option = session.modelConfig[key];
    if (agent === null || option === null || typeof wanted !== "string" || wanted === option.current) return;
    if (!option.values.some((entry) => entry.value === wanted)) {
      this.log({ event: "acp.config_value_unavailable", agent: this.agentId, option: key, value: wanted });
      this.modelSwitchFailed(session, wanted);
      return;
    }
    try {
      const response = await this.timed(
        agent.connection.setSessionConfigOption({ sessionId: session.threadId, configId: option.configId, value: wanted }),
        "session/set_config_option",
      );
      // 回包是全部配置项的新状态；老 Agent 回空时按刚设的值记。
      if (Array.isArray(response?.configOptions) && response.configOptions.length > 0) this.updateModelConfig(session, response.configOptions);
      else this.updateModelConfig(session, null, { ...session.modelConfig, [key]: { ...option, current: wanted } });
    } catch (error) {
      this.log({ event: "acp.set_config_failed", agent: this.agentId, option: key, value: wanted, message: messageOf(error) });
      this.modelSwitchFailed(session, wanted);
    }
  }

  private modelSwitchFailed(session: AcpSession, value: string): void {
    // 前端按 code 用看的人的语言渲染；message 是给旧客户端的英文兜底。
    this.emitRaw(session, {
      type: "runtime.warning",
      payload: {
        code: "model-switch-failed",
        message: `${this.options.agentName} couldn't switch to ${value}; this turn uses its current setting (the model chip shows what is actually in use).`,
        params: { agent: this.options.agentName, value },
      } satisfies RuntimeNoticePayload,
    });
  }

  /** 记下模型与思考档位配置项的新状态；当前值变了就报一条线程设置（模型芯片显示实际值，A4）。 */
  private updateModelConfig(session: AcpSession, options: acp.SessionConfigOption[] | null | undefined, parsed?: AcpModelConfig): void {
    const next = parsed ?? modelConfigOf(options);
    if (parsed === undefined && (options === null || options === undefined)) return;
    const before = session.modelConfig;
    session.modelConfig = next;
    if (before.model?.current === next.model?.current && before.effort?.current === next.effort?.current) return;
    if (next.model === null && next.effort === null) return;
    this.emitRaw(session, {
      type: "thread.settings-updated",
      payload: { threadId: session.threadId, threadSettings: { model: next.model?.current ?? null, effort: next.effort?.current ?? null } },
    });
  }

  private onExit(agent: AgentProcess): void {
    if (agent.closed) return;
    agent.closed = true;
    for (const session of this.sessions.values()) {
      if (session.process !== agent) continue;
      session.process = null;
      for (const [childId, parent] of this.childSessions) {
        if (parent === session) this.childSessions.delete(childId);
      }
      for (const [approvalRef, pending] of session.approvals) {
        if (pending.connectionId === agent.connectionId) session.approvals.delete(approvalRef);
      }
      if (session.reactiveTimer !== null) {
        clearTimeout(session.reactiveTimer);
        session.reactiveTimer = null;
      }
      if (session.reactiveTurn && session.activeTurnId !== null) {
        session.reactiveTurn = false;
        this.finishTurn(session, session.translator.abortTurn(`${this.options.agentName} exited`));
      }
      this.clearFollowup(session);
      this.emitRaw(session, { type: "runtime.connection-closed", payload: { connectionId: agent.connectionId } });
      this.backgroundEnded(session);
      // 正在跑的回合由 prompt 的报错收口（见 dispatch）。
    }
  }

  private mcpServers(agent: AgentProcess, toolServer: RuntimeToolServer | null): acp.McpServer[] {
    if (toolServer === null || !this.supportsMcpHttp(agent)) return [];
    return [{ type: "http", name: SUDUO_MCP_SERVER_NAME, url: toolServer.url, headers: [{ name: "Authorization", value: `Bearer ${toolServer.token}` }] }];
  }

  private supportsMcpHttp(agent: AgentProcess): boolean {
    return agent.init.agentCapabilities?.mcpCapabilities?.http === true || this.profile.mcpHttp === true;
  }

  private restartLater(session: AcpSession): void {
    if (session.process === null) return;
    if (session.activeTurnId === null) this.kill(session.process);
    else session.restartBeforeNextTurn = true;
  }

  private scheduleIdle(session: AcpSession): void {
    if (session.idleTimer !== null) clearTimeout(session.idleTimer);
    session.idleTimer = null;
    if (session.process === null || session.process.closed) return;
    const background = session.liveSubagents.size > 0 || session.followupTimer !== null;
    session.idleTimer = setTimeout(
      () => {
        session.idleTimer = null;
        if (session.activeTurnId === null && session.process !== null) this.kill(session.process);
      },
      background ? (this.options.backgroundIdleMaxMs ?? 6 * 60 * 60_000) : (this.options.idleMs ?? 10 * 60_000),
    );
    session.idleTimer.unref?.();
  }

  private resolveSession(acpSessionId: string): AcpSession | undefined {
    return this.sessions.get(acpSessionId) ?? this.childSessions.get(acpSessionId);
  }

  private onSubagentUpdate(session: AcpSession, update: Record<string, unknown>): void {
    const subId =
      typeof update["sessionId"] === "string" && update["sessionId"] !== ""
        ? update["sessionId"]
        : typeof update["subagentId"] === "string" && update["subagentId"] !== ""
          ? update["subagentId"]
          : null;
    if (subId === null) return;
    this.childSessions.set(subId, session);
    const rawState = update["state"];
    const state =
      rawState === null
        ? "idle"
        : typeof rawState === "string"
          ? rawState.toLowerCase()
          : typeof rawState === "object" && rawState !== undefined && typeof (rawState as Record<string, unknown>)["state"] === "string"
            ? ((rawState as Record<string, unknown>)["state"] as string).toLowerCase()
            : "running";
    const terminal =
      state === "idle" ||
      state === "unknown" ||
      state === "completed" ||
      state === "done" ||
      state === "failed" ||
      state === "error" ||
      state === "cancelled" ||
      state === "canceled" ||
      state === "stopped" ||
      state === "killed";
    const hadSubagents = session.liveSubagents.size > 0;
    if (terminal) {
      session.liveSubagents.delete(subId);
      if (hadSubagents && session.liveSubagents.size === 0 && session.process !== null && !session.process.closed) {
        this.armFollowup(session);
      }
    } else {
      this.clearFollowup(session);
      const prev = session.liveSubagents.get(subId);
      const title =
        typeof update["title"] === "string" && update["title"].trim() !== ""
          ? update["title"].trim()
          : (prev?.title ?? subId);
      const detail =
        typeof update["description"] === "string" && update["description"].trim() !== ""
          ? update["description"].trim()
          : prev?.detail;
      session.liveSubagents.set(subId, {
        taskId: subId,
        kind: "agent",
        title,
        ...(detail === undefined ? {} : { detail }),
        startedAt: prev?.startedAt ?? Date.now(),
      });
    }
    this.emitBackgroundState(session);
    if (session.activeTurnId === null) {
      this.scheduleIdle(session);
    }
  }

  private armFollowup(session: AcpSession): void {
    this.clearFollowup(session);
    session.followupTimer = setTimeout(() => {
      session.followupTimer = null;
      this.emitBackgroundState(session);
      if (session.activeTurnId === null) this.scheduleIdle(session);
    }, this.options.reactiveFollowupMs ?? 20_000);
    session.followupTimer.unref?.();
  }

  private clearFollowup(session: AcpSession): void {
    if (session.followupTimer !== null) {
      clearTimeout(session.followupTimer);
      session.followupTimer = null;
    }
  }

  private emitBackgroundState(session: AcpSession, closingTurn = false): void {
    const idleForeground = session.activeTurnId === null || closingTurn;
    const awaitingFollowup = session.liveSubagents.size === 0 && idleForeground && session.followupTimer !== null;
    const payload: BackgroundTasksUpdatedPayload = {
      tasks: [...session.liveSubagents.values()],
      ...(awaitingFollowup ? { awaitingFollowup: true } : {}),
    };
    const serialized = JSON.stringify(payload);
    if (serialized === session.lastBackgroundJson) return;
    session.lastBackgroundJson = serialized;
    this.emitRaw(session, {
      type: "background.tasks-updated",
      payload: payload as unknown as JsonValue,
    });
  }

  private backgroundEnded(session: AcpSession): void {
    const count = session.liveSubagents.size;
    session.liveSubagents.clear();
    this.clearFollowup(session);
    this.emitBackgroundState(session);
    if (count === 0) return;
    this.log({ event: "acp.background_tasks_ended", agent: this.agentId, sessionId: session.sessionId, tasks: count });
    this.emitRaw(session, {
      type: "runtime.warning",
      payload: {
        code: "agent-background-tasks-ended",
        message: `${this.options.agentName}'s process ended (restarted or exited), so the ${String(count)} background task(s) it was running were stopped.`,
        params: { agent: this.options.agentName, count },
      } satisfies RuntimeNoticePayload,
    });
  }

  private armReactiveClose(session: AcpSession): void {
    if (session.reactiveTimer !== null) {
      clearTimeout(session.reactiveTimer);
      session.reactiveTimer = null;
    }
    if (!session.reactiveTurn || session.activeTurnId === null) return;
    if (session.translator.hasOpenTools || session.approvals.size > 0 || session.preparing.size > 0) return;
    const expectedTurnId = session.activeTurnId;
    session.reactiveTimer = setTimeout(() => {
      session.reactiveTimer = null;
      if (!session.reactiveTurn || session.activeTurnId !== expectedTurnId) return;
      if (session.translator.hasOpenTools || session.approvals.size > 0 || session.preparing.size > 0) return;
      this.finishTurn(session, session.translator.finishTurn("end_turn"));
    }, this.options.reactiveIdleMs ?? 12_000);
    session.reactiveTimer.unref?.();
  }

  private closeReactiveTurnIfOpen(session: AcpSession, interrupted = false): void {
    if (session.reactiveTimer !== null) {
      clearTimeout(session.reactiveTimer);
      session.reactiveTimer = null;
    }
    if (!session.reactiveTurn || session.activeTurnId === null) return;
    session.reactiveTurn = false;
    if (interrupted) session.translator.markInterruptRequested();
    this.emit(session, session.translator.finishTurn(interrupted ? "cancelled" : "end_turn"));
    session.activeTurnId = null;
  }

  private kill(agent: AgentProcess): void {
    if (!agent.closed) {
      if (process.platform === "win32" && agent.child.pid !== undefined) {
        // 经 cmd.exe 启动时只杀 cmd.exe 杀不到 Agent 本身：连同子进程一起结束。
        spawn("taskkill", ["/pid", String(agent.child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => undefined);
      } else {
        agent.child.kill("SIGTERM");
      }
    }
    this.onExit(agent);
  }

  private envKey(mode: RuntimeApprovalMode, roomTask: boolean): string {
    return JSON.stringify({
      args: this.profile.args?.(mode, { roomTask }) ?? [],
      env: this.profile.env?.(mode, { roomTask }) ?? {},
    });
  }

  /**
   * Antigravity CLI 在权限请求的 rawInput 里会注入自身展示字段 toolSummary，向 /mcp 发 tools/call 时会去掉它：
   * 先剥掉以对齐确认卡展示与参数绑定通行票；若「我的 MCP」上游工具自身的 inputSchema 声明了合法的 toolSummary 参数则保留。
   */
  private suDuoToolRawInput(raw: unknown, entry: ToolGateEntry): unknown {
    if (this.agentId !== "agy" || entry.declaresToolSummary === true || raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const record = raw as Record<string, unknown>;
    if (!("toolSummary" in record)) return raw;
    const rest = { ...record };
    delete rest["toolSummary"];
    return rest;
  }

  /**
   * 报错里带上 Agent 的错误输出；认出需要登录时回调并给出「没登录」。回合中的报错只认协议的
   * auth_required 错误码（说明文字里带「key」「login」的可能是额度之类，不能当成没登录）。
   */
  private explain(error: unknown, agent: AgentProcess | null, phase: "start" | "prompt" = "start"): Error {
    if (error instanceof AgentNotReadyError) return error;
    const message = messageOf(error);
    const detail = agent === null ? "" : agent.stderr.join("").trim().split("\n").slice(-5).join("\n");
    const full = [message, detail].filter((part) => part !== "").join("\n");
    if (phase === "prompt" ? errorCode(error) === -32000 : isAuthError(error)) {
      this.options.onAuthRequired?.();
      return new AgentNotReadyError(this.agentId, this.options.agentName, "auth_required", full);
    }
    return new Error(full);
  }

  private timed<T>(promise: Promise<T>, label: string): Promise<T> {
    const ms = this.options.startTimeoutMs ?? 90_000;
    let timer: NodeJS.Timeout | null = null;
    return Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${this.options.agentName}: ${label} timed out after ${String(Math.round(ms / 1000))}s`)), ms);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer !== null) clearTimeout(timer);
    });
  }

  private newSession(sessionId: string, threadId: string, input: StartThreadInput, instructions: string | null): AcpSession {
    return {
      sessionId,
      threadId,
      cwd: input.projectRoot,
      approvalMode: input.approvalMode,
      roomTask: input.roomTask === true,
      instructions,
      toolServer: input.toolServer ?? null,
      process: null,
      translator: new AcpTurnTranslator({ threadId, cwd: input.projectRoot, agentName: this.options.agentName, agentId: this.agentId }),
      activeTurnId: null,
      queued: [],
      approvals: new Map(),
      allowedTools: new Set(),
      preparing: new Set(),
      modes: null,
      appliedMode: null,
      modelConfig: { model: null, effort: null },
      loading: null,
      restartBeforeNextTurn: false,
      idleTimer: null,
      reactiveTimer: null,
      followupTimer: null,
      reactiveTurn: false,
      replayingHistory: false,
      liveSubagents: new Map(),
      lastBackgroundJson: '{"tasks":[]}',
      title: null,
    };
  }

  /**
   * 会话名（会话自动命名）：只用 Agent 自己发来的（session_info_update），不另调模型。像默认名的（有的 Agent 先发
   * 「New session - 时间」之类的临时名、之后才换成起好的名）不算，等下次回合结束再取（独立复核建议）。
   */
  sessionTitle(input: SessionTitleInput): Promise<string | null> {
    const title = this.sessions.get(input.threadRef.threadId)?.title ?? null;
    return Promise.resolve(title === null || PLACEHOLDER_TITLE.test(title.trim()) ? null : title);
  }

  private threadResult(session: AcpSession): StartThreadResult {
    const thread = { threadRef: this.threadRef(session.threadId), role: "primary", metadata: { agentId: this.agentId, cwd: session.cwd } };
    return { primaryThread: thread, threads: [thread] };
  }

  private sessionOf(threadRef: ThreadRef): AcpSession {
    const session = this.sessions.get(threadRef.threadId);
    if (session === undefined) {
      throw new Error(`${this.options.agentName} thread is not loaded: ${threadRef.threadId}`);
    }
    return session;
  }

  private threadRef(threadId: string): ThreadRef {
    return { runtimeId: this.runtimeId, runtimeKind: this.runtimeKind, threadId };
  }

  private emit(session: AcpSession, events: TranslatedEvent[]): void {
    for (const event of events) this.emitRaw(session, event);
  }

  private emitRaw(session: AcpSession, event: TranslatedEvent): void {
    this.ordinal += 1;
    const turnId = event.type === "background.tasks-updated" ? null : (turnIdOf(event.payload) ?? session.activeTurnId);
    this.channel.push({
      source: "runtime:" + this.runtimeId,
      type: event.type,
      payload: event.payload,
      threadRef: this.threadRef(session.threadId),
      turnRef: turnId === null ? null : { threadId: session.threadId, turnId },
      ts: Date.now(),
      dedupeKey: `${this.runtimeId}:${this.instanceId}:${String(this.ordinal)}`,
      sessionHint: session.sessionId,
    });
  }

  private sdk(): Promise<typeof acp> {
    this.sdkPromise ??= import("@agentclientprotocol/sdk");
    return this.sdkPromise;
  }

  private log(line: Record<string, unknown>): void {
    this.options.log?.(line);
  }
}

/** 审批卡的内容：沿用 Codex 审批的 request 字段，另给中立字段。 */
export function describeAcpPermission(
  request: acp.RequestPermissionRequest,
  cwd: string,
  agentId?: string,
): { kind: "command" | "file-change" | "other"; subject: "command" | "file" | "tool"; request: JsonValue; display: JsonValue } {
  const tool = request.toolCall;
  const raw = (tool.rawInput ?? {}) as Record<string, unknown>;
  const title = tool.title ?? "";
  const externalMcp = externalMcpPermissionTool(tool, agentId);
  if (externalMcp !== null) {
    const command = title || externalMcp.displayName;
    return {
      kind: "other",
      subject: "tool",
      request: { command, toolName: externalMcp.displayName },
      display: { toolName: externalMcp.displayName, command },
    };
  }
  if (tool.kind === "execute") {
    const command = commandFromInput(raw) ?? title;
    return { kind: "command", subject: "command", request: { command, cwd, reason: title }, display: { command, cwd, reason: title } };
  }
  if (tool.kind === "edit" || tool.kind === "delete" || tool.kind === "move") {
    const paths = editPaths(tool, cwd);
    return {
      kind: "file-change",
      subject: "file",
      request: { itemId: tool.toolCallId, ...(paths[0] === undefined ? {} : { path: paths[0] }), reason: title },
      display: { paths, reason: title },
    };
  }
  return { kind: "other", subject: "tool", request: { command: title, toolName: tool.kind ?? "other" }, display: { toolName: tool.kind ?? "other", command: title } };
}

function commandFromInput(raw: Record<string, unknown>): string | null {
  for (const key of ["command", "CommandLine", "cmd"]) {
    const value = raw[key];
    if (typeof value === "string" && value.trim() !== "") return value;
    if (Array.isArray(value) && value.length > 0) return value.map(String).join(" ");
  }
  return null;
}

function optionFor(options: readonly acp.PermissionOption[], decision: ApprovalDecision): acp.PermissionOption | undefined {
  const kind: acp.PermissionOptionKind | undefined =
    decision === "accept" || decision === "acceptForSession"
      ? "allow_once"
      : decision === "acceptAlways"
        ? "allow_always"
        : decision === "decline"
          ? "reject_once"
          : decision === "declineAlways"
            ? "reject_always"
            : undefined;
  return kind === undefined ? undefined : options.find((option) => option.kind === kind);
}

function modesOf(response: { modes?: acp.SessionModeState | null; configOptions?: acp.SessionConfigOption[] | null } | null | undefined): AcpSession["modes"] {
  const modes = response?.modes;
  if (modes !== undefined && modes !== null && modes.availableModes.length > 0) {
    return { kind: "modes", configId: null, available: modes.availableModes.map((mode) => mode.id) };
  }
  const option = (response?.configOptions ?? []).find((candidate) => candidate.category === "mode");
  if (option !== undefined && option.type === "select") {
    const values = option.options.flatMap((entry) => ("value" in entry ? [entry.value] : "options" in entry ? entry.options.map((inner) => inner.value) : []));
    return { kind: "config", configId: option.id, available: values };
  }
  return null;
}

/**
 * 会话配置项里与模型有关的两项（技术设计 D-T6）：category 为 model / thought_level 的下拉，可选值展开分组。
 * 其他类别（mode 由 modesOf 处理）与开关类配置项不管。
 */
export function modelConfigOf(options: readonly acp.SessionConfigOption[] | null | undefined): AcpModelConfig {
  const select = (category: string): AcpConfigSelect | null => {
    const option = (options ?? []).find((candidate) => candidate.category === category && candidate.type === "select");
    if (option === undefined || option.type !== "select") return null;
    const values = option.options.flatMap((entry) =>
      "value" in entry ? [{ value: entry.value, name: entry.name }] : "options" in entry ? entry.options.map((inner) => ({ value: inner.value, name: inner.name })) : [],
    );
    return { configId: option.id, current: option.currentValue, values };
  };
  return { model: select("model"), effort: select("thought_level") };
}

/** SuDuo 的输入 → ACP 的消息内容块；第一条消息前放 SuDuo 的说明（ACP 没有系统提示参数）。 */
async function promptBlocks(inputs: readonly RuntimeInput[], instructions: string | null, init: acp.InitializeResponse): Promise<acp.ContentBlock[]> {
  const blocks: acp.ContentBlock[] = [];
  if (instructions !== null && instructions.trim() !== "") {
    blocks.push({ type: "text", text: `<suduo_context>\n${instructions}\n</suduo_context>` });
  }
  const images = init.agentCapabilities?.promptCapabilities?.image === true;
  for (const input of inputs) {
    switch (input.type) {
      case "text":
        blocks.push({ type: "text", text: input.text });
        break;
      case "local-image":
        if (images) {
          const data = await readFile(input.path);
          blocks.push({ type: "image", data: data.toString("base64"), mimeType: imageMimeType(input.path) });
        } else {
          blocks.push({ type: "text", text: `(Image attached at ${input.path}; this agent can't view images directly.)` });
        }
        break;
      case "local-file": {
        blocks.push({
          type: "resource_link",
          uri: pathToFileURL(input.path).href,
          name: input.fileName,
          mimeType: input.mediaType,
          size: input.size,
        });
        const inlineText = tryReadInlineUtf8(input);
        blocks.push({
          type: "text",
          text: inlineText !== null ? formatAttachedTextBlock(input, inlineText) : formatAttachedPathHint(input),
        });
        break;
      }
      case "image-url": {
        const match = /^data:(image\/[a-z+.-]+);base64,(.*)$/is.exec(input.url);
        if (images && match) blocks.push({ type: "image", data: match[2]!, mimeType: match[1]! });
        else blocks.push({ type: "text", text: `(Image: ${input.url.startsWith("data:") ? "attached" : input.url})` });
        break;
      }
      case "skill":
        blocks.push({ type: "text", text: `Use the "${input.name}" skill: read ${input.path} and follow it.` });
        break;
    }
  }
  return blocks;
}

function imageMimeType(file: string): string {
  switch (path.extname(file).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      return "image/png";
  }
}

/** ACP 的「需要登录」：错误码 -32000（auth_required）或说明里带登录、密钥字样（S0：Gemini、Qwen、Copilot）。 */
export function isAuthError(error: unknown): boolean {
  if (errorCode(error) === -32000) return true;
  return /authenticat|log ?in|api key|credential|unauthori[sz]ed/i.test(messageOf(error));
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : null;
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function turnIdOf(payload: JsonValue): string | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (typeof payload["turnId"] === "string") return payload["turnId"];
  const turn = payload["turn"];
  if (turn !== null && typeof turn === "object" && !Array.isArray(turn) && typeof turn["id"] === "string") return turn["id"];
  return null;
}

function isReactiveWakeupUpdate(update: Record<string, unknown>): boolean {
  const kind = update["sessionUpdate"];
  return (
    kind === "agent_message_chunk" ||
    kind === "agent_thought_chunk" ||
    kind === "tool_call" ||
    kind === "tool_call_update" ||
    kind === "plan"
  );
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error && typeof (error as { message: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return String(error);
}

function quoteWindows(value: string): string {
  return /[\s"&|<>^]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

