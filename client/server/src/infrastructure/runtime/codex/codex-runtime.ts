import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import type {
  RuntimeToolServer,
  AgentRuntime,
  ApproveInput,
  ApproveResult,
  BackgroundTaskItem,
  BackgroundTasksUpdatedPayload,
  CodexModelOptionDto,
  CodexTransportFactory,
  InterruptInput,
  JsonRpcId,
  JsonValue,
  Locale,
  RespondToolCallInput,
  RpcConnection,
  RpcInbound,
  RuntimeEventDraft,
  RuntimeNoticePayload,
  RuntimeSecurityPolicy,
  RuntimeSkill,
  RuntimeSkillMount,
  RuntimeSubscribeOptions,
  SessionTitleInput,
  StartThreadInput,
  StartThreadResult,
  StartTurnInput,
  StartTurnResult,
  ThreadRef,
} from "@suduo/client-contracts";
import { RUNTIME_APPROVAL_MODE_POLICIES, SUDUO_MCP_SERVER_NAME, toolCallArguments } from "@suduo/client-contracts";
import { toolCardExtras, toolCardPreviews, toolGateLabel, toolVerdict, type SuDuoToolGate } from "../../mcp/tool-gate.js";
import {
  isApprovalServerRequest,
  mapApprovalDecision,
  normalizeApprovalRequest,
  type PendingNativeApproval,
} from "./codex-approval-mapper.js";
import {
  extractThreadRef,
  extractTurnRef,
  normalizeCodexNotification,
} from "./codex-event-normalizer.js";
import { mapRuntimeInputs } from "./codex-input-mapper.js";
import { withLoopbackNoProxy } from "../../mcp/loopback-no-proxy.js";
import { codexDenyPathForms } from "../../platform/real-path.js";
import {
  CodexThreadModelTracker,
  createCodexModelDefaults,
  parseCodexModelCatalog,
  type CodexModelDefaults,
} from "./codex-model-overrides.js";
import { initializeCodexConnection } from "../../transport/stdio-codex-transport.js";
import { StdioRpcConnection } from "../../transport/rpc-connection.js";
import { messagesFor } from "../../../i18n/messages/index.js";
import { isManagedSkillPath, skillMountKey, skillRootForms, skillsConfigOverride } from "./codex-skills.js";
import { CODEX_TITLE_INSTRUCTIONS, codexTitlePrompt, runCodexTitleTurn } from "./codex-session-title.js";

/**
 * Windows 下 PowerShell 5.1 的 Get-Content/Out-File 默认按系统 ANSI 代码页读写，
 * 读 UTF-8 中文文件会得到乱码（模型连自己的 SKILL.md 都会读花）。
 * 这里通过 developerInstructions 让模型显式指定 UTF-8，避免要求用户改系统区域设置。
 * 和需求卡一样按会话的语言写（中英双语 S7）；不是 Windows 时为 null。
 */
export function windowsEncodingInstructions(locale: Locale, platform: NodeJS.Platform = process.platform): string | null {
  return platform === "win32" ? messagesFor(locale).roomPrompt.runtime.windowsEncoding : null;
}

/**
 * 会话记下的语言查不到时用中文：迁移 017 之前的会话都是中文（与 sessions.locale 的默认值一致），
 * 也是未注入 `sessionLocale` 时（测试）的旧行为。
 */
const DEFAULT_SESSION_LOCALE: Locale = "zh-CN";

/** 用户配置里没写 model_provider 时 Codex 用的服务商。 */
const CODEX_DEFAULT_PROVIDER_ID = "openai";
/** 当前连接上的线程接入不一致（忙时按新接入建过线程）：和任何接入都不相等，下次空闲必换 app-server。 */
const MIXED_ACCESS = "<mixed>";

/** 接入的指纹（只用来比较是否变了）：内存里不留令牌明文。 */
function accessFingerprint(access: CodexThreadAccess | null): string {
  return createHash("sha256").update(JSON.stringify(access)).digest("hex");
}

/** 全局默认模型 / 强度的缓存时长；配置写入与重连会提前清空。 */
const MODEL_DEFAULTS_TTL_MS = 60_000;

/** 会影响「全局默认模型 / 推理强度」的配置键前缀（model、model_reasoning_effort、model_provider(s)、profile(s)）。 */
const MODEL_DEFAULT_KEY_PREFIXES = ["model", "profile"] as const;

export interface CodexRuntimeOptions {
  transport: CodexTransportFactory;
  codexBin: string;
  env?: Record<string, string>;
  runtimeId?: string;
  /**
   * 会话的语言（`sessions.locale`）：回给 Codex 的说明（Windows 编码说明、「不支持」的报错）按它写。
   * 不传或查不到时按中文。
   */
  sessionLocale?: (sessionId: string) => Locale | null;
  /** 本机平台，默认 `process.platform`（测试用）。 */
  platform?: NodeJS.Platform;
  /**
   * 接入（Agent 接入整合 A2）：用 SuDuo 保管的 Key 时的线程级服务商、配置覆盖（令牌在里面）与模型名；
   * 用 Codex 自己的登录或配置时为 null。每次建线程、续接、开回合时取当时的值。
   */
  access?: () => CodexThreadAccess | null;
  /**
   * 工具调用前确认的闸门（能力层一期 C1-2，ADR-0020）：SuDuo 工具服务的写调用 Codex 会发征求同意请求，
   * 据此判断只读 / 写、来源与本会话是否已完全同意。不传时按令牌授予的 SuDuo 工具当只读放行。
   */
  toolGate?: SuDuoToolGate;
  /**
   * 房间任务拒读的目录与文件（ADR-0026 第 1 条：SuDuo 数据目录、Agent 的登录文件与会话记录，见 room-deny-list.ts）。
   * 房间任务的线程用 SuDuo 定义的权限配置：整盘可读、这些路径拒读（写法按平台，见 codexDenyPathForms）、可联网；建线程、续接、每回合都带上。
   * 每次建线程 / 续接时取当时的值。不传 = 不拒读任何路径（测试）。
   */
  roomDenyList?: () => { dirs: readonly string[]; files: readonly string[] };
  /** 房间任务权限配置名的生成（测试固定下来用）；默认 newRoomPermissionProfile。 */
  roomProfileName?: () => string;
}

/** 房间任务线程的权限配置名的前缀（ADR-0026）：后面接每次建线程 / 续接随机生成的一段，见 newRoomPermissionProfile。 */
export const ROOM_PERMISSION_PROFILE_PREFIX = "suduo_room_";

/** Codex 征求同意请求的方法名（`default_tools_approval_mode = "writes"` 时，写工具调用前发来）。 */
const ELICITATION_METHOD = "mcpServer/elicitation/request";

/** 线程级接入（application/agents/launch-access.ts 的 codexAccess 生成）：服务商、配置覆盖（令牌在里面）、可选的模型名。 */
export interface CodexThreadAccess {
  modelProvider: string;
  config: Record<string, JsonValue>;
  model?: string;
}

export class CodexRuntime implements AgentRuntime {
  readonly runtimeId: string;
  readonly runtimeKind = "codex";
  /** 能接 SuDuo 本机 MCP 工具服务（ADR-0015，S0 实测：线程级配置覆盖注入、续接换令牌都成立）。 */
  readonly supportsToolServer = true;
  private readonly transport: CodexTransportFactory;
  private readonly codexBin: string;
  private readonly env: Record<string, string>;
  private readonly connectionAbort = new AbortController();
  private readonly sessionLocale: ((sessionId: string) => Locale | null) | null;
  private readonly platform: NodeJS.Platform;
  private readonly access: () => CodexThreadAccess | null;
  private readonly threadSessions = new Map<string, string>();
  /**
   * Codex `CollabAgent`（`spawnAgent`）在同一 app-server 连接上派生的子线程：
   * 子线程 ID → 父线程与会话归属，用于绑定子线程审批、汇总后台运行态并避免子线程流式消息串入主对话。
   */
  private readonly childThreads = new Map<
    string,
    {
      parentThreadId: string;
      sessionId: string;
      nickname: string | null;
      role: string | null;
      activeTurnId: string | null;
      startedAt: number;
    }
  >();
  private readonly lastSessionBackground = new Map<string, string>();
  /**
   * 这条连接上已加载的线程，与它们建线程 / 续接时的参数（多 Agent S5）。Codex 对已加载的线程再 resume
   * 不会套用新的线程级配置（实测：令牌、关掉 MCP 都不生效），要先 thread/unsubscribe 让它卸载再 resume。
   */
  private readonly loadedThreads = new Map<
    string,
    {
      connectionId: string;
      input: StartThreadInput;
      readonly: boolean;
      /** 用 SuDuo 保管的 Key 时设的模型名：「跟随默认」要回到它，而不是 Codex 配置里的全局默认。 */
      accessModel: string | null;
      /** 建线程 / 续接时的接入指纹：和现在的不一样，说明这个线程还用着之前的接入（等空闲换 app-server）。 */
      accessJson: string;
      /** 房间任务：这次建线程 / 续接时定义并核对过的权限配置名，开回合用它；不是房间任务为 null。 */
      permissionProfile: string | null;
    }
  >();
  /** 被我们卸载、还没续接成功的线程（续接失败时下个回合再续）：线程 id → 连接 id 与续接参数。 */
  private readonly unloadedThreads = new Map<string, { connectionId: string; input: StartThreadInput }>();
  /**
   * 接入变了、换了 app-server 后要在用到时续接的线程（A2 第二轮复核）：线程 id → 续接参数，不论连接。
   * 换连接是本运行时自己做的，监督器不知道（不走「连接断开 → 全量恢复」），所以续接放到这个线程下一次开回合时。
   */
  private readonly resumeOnUse = new Map<string, StartThreadInput>();
  /**
   * 建当前连接时的接入（JSON，只在内存里比较、不进日志）；和现在的接入不一样就要换一个 app-server。
   * 忙时按新接入在旧连接上建过、续接过线程，记为 MIXED：之后接入改回原样也照样换一次（那些线程带着中间那份接入）。
   */
  private connectionAccess = "";
  /**
   * 当前连接上有回合在跑的线程：开回合通知、开回合回包记上，这个线程的结束通知或「不在运行」的状态通知清掉。
   * 按线程记、不按回合 id：并入进行中回合的那次 turn/start 回包给的 id 不会再出现（第三轮复核）。
   */
  private readonly busyThreads = new Set<string>();
  /** 刚结束的回合 id（防「结束」通知比开回合的回包先到时把线程又记成忙）。 */
  private readonly finishedTurns = new Set<string>();
  /** 正在用当前连接建线程、续接、开回合的调用数：不为 0 时不换连接（换了正在用的连接，结果就不确定了）。 */
  private inflight = 0;
  /** 正在换 app-server（换的期间其他调用先等它）。 */
  private swapping: Promise<void> | null = null;
  /** 开回合时要告诉会话的提示（如接入改动还没生效）：订阅收到下一条消息时一并发出。 */
  private readonly pendingNotices: RuntimeEventDraft[] = [];
  /** 因为换接入而主动关掉的连接：它的消息流结束不算断线，不发错误、不触发恢复。 */
  private readonly swappedConnections = new Set<string>();
  private readonly pendingApprovals = new Map<string, PendingNativeApproval>();
  /**
   * 正在准备确认卡的征求同意（X4：Lark 写工具出卡前要读当前值，不能卡住所有会话共用的消息循环）：
   * `连接 id + 请求 id` → 是否已被 Codex 撤回（serverRequest/resolved）。撤回了就不再出卡。
   */
  private readonly preparingElicitations = new Map<string, { withdrawn: boolean }>();
  /**
   * 进行中的 SuDuo 工具调用（Codex 的 mcpToolCall 条目，服务 suduo）：线程 → 调用。征求同意请求里没有工具名与 callId，
   * 用同一线程进行中的调用按参数对上（C1-2，2026-10-12 实测）。
   */
  private readonly suDuoCalls = new Map<string, Array<{ itemId: string; turnId: string | null; tool: string; arguments: JsonValue; claimed: boolean }>>();
  private readonly toolGate: SuDuoToolGate | undefined;
  private readonly roomDenyList: () => { dirs: readonly string[]; files: readonly string[] };
  private readonly roomProfileName: () => string;
  /** 还没回包的客户端自定义工具调用（ADR-0008），按 callRef 索引。 */
  private readonly pendingToolCalls = new Map<string, PendingToolCall>();
  private connection: RpcConnection | null = null;
  private extraSkillRoots: string[] = [];
  /**
   * SuDuo 能力库的 Skill 根目录（能力层 C1-3）：第一次有线程带着能力库的 Skill 建 / 续接时登记，与成员个人的 Skill 根一起下发
   * （extraRoots 整组替换），重连后重放。null = 还没登记。
   */
  private managedSkillRoot: string | null = null;
  /** 正在登记能力库根目录（并发建线程的等它登记完再建，免得先建的线程看不到 Skill）。 */
  private managedRootReady: Promise<void> | null = null;
  /**
   * 能力库或项目启用变了、要带新的 Skill 清单重新续接的线程（C1-3 复核）：线程 id → 该带的挂载。有回合在跑时不动，
   * 空闲时由监督器（isThreadLoaded 报 false）或开回合时续接。
   */
  private readonly staleSkills = new Map<string, RuntimeSkillMount>();
  /** 在本运行时里开过回合的线程（有 Codex 会话记录，卸载后能续接）。 */
  private readonly threadsWithTurns = new Set<string>();
  private connectionPromise: Promise<RpcConnection> | null = null;
  private pendingSessionId: string | null = null;
  private inboundOrdinal = 0;
  /** 会话级模型 / 推理强度的粘性覆盖追踪（按线程记上次实际下发的值）。 */
  private readonly threadModels = new CodexThreadModelTracker();
  private modelDefaultsCache: {
    key: string;
    at: number;
    value: Promise<CodexModelDefaults | null>;
  } | null = null;

  constructor(options: CodexRuntimeOptions) {
    this.runtimeId = options.runtimeId ?? "codex-local";
    this.transport = options.transport;
    this.codexBin = options.codexBin;
    this.env = options.env ?? currentEnvironment();
    this.sessionLocale = options.sessionLocale ?? null;
    this.platform = options.platform ?? process.platform;
    this.access = options.access ?? (() => null);
    this.toolGate = options.toolGate;
    this.roomDenyList = options.roomDenyList ?? (() => ({ dirs: [], files: [] }));
    this.roomProfileName = options.roomProfileName ?? newRoomPermissionProfile;
  }

  async startThread(input: StartThreadInput): Promise<StartThreadResult> {
    const security = RUNTIME_APPROVAL_MODE_POLICIES[input.approvalMode];
    assertM1SecurityPolicy(security);
    // 建线程、续接前：接入变了且空闲就先换 app-server（开回合里续接时自己算在忙里，不会在这儿换）。
    await this.swapIfStale();
    await this.enter();
    try {
      return await this.startThreadOn(input, security);
    } finally {
      this.leave();
    }
  }

  private async startThreadOn(
    input: StartThreadInput,
    security: (typeof RUNTIME_APPROVAL_MODE_POLICIES)[keyof typeof RUNTIME_APPROVAL_MODE_POLICIES],
  ): Promise<StartThreadResult> {
    const connection = await this.ensureConnection();
    if (input.mode === "resume" && this.loadedThreads.get(input.threadRef.threadId)?.connectionId === connection.connectionId) {
      // 这条连接上已加载：先卸载，新的令牌与 MCP 开关才会生效。
      await connection.request("thread/unsubscribe", { threadId: input.threadRef.threadId }, { timeoutMs: 10_000 }).catch((error: unknown) => {
        console.warn(JSON.stringify({ event: "codex.thread_unsubscribe_failed", threadId: input.threadRef.threadId, message: String(error) }));
      });
      this.loadedThreads.delete(input.threadRef.threadId);
      this.unloadedThreads.set(input.threadRef.threadId, { connectionId: connection.connectionId, input });
    }
    this.pendingSessionId = input.sessionId;
    try {
      // 上层业务指令（如需求包摘要）与本机环境指令（Windows 编码，按会话的语言）合并下发。
      const developerInstructions = [
        input.developerInstructions,
        windowsEncodingInstructions(this.localeOfSession(input.sessionId), this.platform),
      ]
        .filter((part): part is string => typeof part === "string" && part !== "")
        .join("\n\n");
      // 接入（A2）：用 SuDuo 保管的 Key 时按线程指定服务商与令牌；建线程与续接都要带，不写用户的 config.toml。
      // 续接一律显式传服务商：线程记着建它时的服务商，切回 Codex 自己的之后不传的话，重连后的 app-server 找不到
      // `suduo_key`（续接失败），没重连时还会带着内存里的旧令牌打到旧地址（A2 复核，2026-10-12 实测）。
      // 用 Codex 自己的时传它配置里的 model_provider。
      const access = this.access();
      if (access !== null) {
        console.info(JSON.stringify({ event: "launch.assembled", agent: "codex", access: "suduo_key", mode: input.mode, sessionId: input.sessionId }));
      }
      const provider = access !== null ? access.modelProvider : input.mode === "resume" ? await this.configuredProvider(connection, input.projectRoot) : null;
      const room = input.roomTask === true;
      // 房间任务（ADR-0026）：权限配置名每次建线程 / 续接都随机生成——固定的名字会被受信任项目的 .codex/config.toml 定义同名配置、
      // 按子路径把拒读的目录改回可读（2026-10-25 复核实测，配置深合并）。
      const roomProfile = room ? this.roomProfileName() : null;
      const common = {
        cwd: input.projectRoot,
        runtimeWorkspaceRoots: input.workspaceRoots,
        approvalPolicy: security.approvalPolicy,
        approvalsReviewer: security.approvalsReviewer,
        // 房间任务（ADR-0026）：用 SuDuo 的权限配置，不传 sandbox（同传报错；只传 sandbox 会顶掉权限配置，2026-10-25 实测）。
        // 续接也必须同时重传配置名与配置本身，否则回到 :read-only。
        ...(roomProfile !== null ? { permissions: roomProfile } : { sandbox: security.sandbox.mode }),
        ...(developerInstructions === "" ? {} : { developerInstructions }),
        ...(provider === null ? {} : { modelProvider: provider }),
        ...(access?.model === undefined ? {} : { model: access.model }),
        // 房间 Agent 档（关掉所有者的 MCP）、房间任务的权限配置与 SuDuo 工具服务：建线程与续接都要带（续接不带的话 MCP 会重新启动）。
        ...threadConfig(
          input.approvalMode === "readonly" ? await this.externalToolsOff(connection, input.projectRoot, roomProfile) : null,
          input.toolServer ?? null,
          access?.config ?? null,
          roomProfile !== null ? roomPermissionsConfig(roomProfile, this.roomDenyList(), this.platform) : null,
        ),
      };
      // SuDuo 托管的 Skills（C1-3）：登记能力库根目录，本会话没启用的按 SKILL.md 路径关掉（建线程与续接都要带）。
      const skillsConfig = await this.mountSkills(connection, input);
      if (skillsConfig !== null) common.config = { ...(common.config ?? {}), ...skillsConfig };
      const result = await connection.request(
        input.mode === "create" ? "thread/start" : "thread/resume",
        input.mode === "create"
          ? { ...common, ...dynamicToolsParam(input.dynamicTools) }
          : {
              ...common,
              threadId: input.threadRef.threadId,
              initialTurnsPage: {
                limit: 10,
                itemsView: "summary",
              },
            },
        {
          timeoutMs: 30_000,
        },
      );
      const resultObject = requireObject(result, "thread response");
      const thread = requireObject(resultObject["thread"], "thread");
      const threadId = requireString(thread["id"], "thread.id");
      if (roomProfile !== null) await this.confirmRoomProfile(connection, threadId, resultObject, roomProfile);
      const threadRef = this.threadRef(threadId);
      this.threadSessions.set(threadId, input.sessionId);
      this.loadedThreads.set(threadId, {
        connectionId: connection.connectionId,
        input,
        readonly: input.approvalMode === "readonly",
        accessModel: access?.model ?? null,
        accessJson: accessFingerprint(access),
        permissionProfile: roomProfile,
      });
      this.unloadedThreads.delete(threadId);
      this.resumeOnUse.delete(threadId);
      this.staleSkills.delete(threadId);
      // 忙时没换成 app-server、按新接入在旧连接上建 / 续接了线程：下次空闲时必须换。
      if (this.connection === connection && accessFingerprint(access) !== this.connectionAccess) this.connectionAccess = MIXED_ACCESS;
      // thread/start|resume 回报线程当前生效的模型与推理强度，作为粘性覆盖判断的起点。
      this.threadModels.recordThreadStart({
        connectionId: connection.connectionId,
        threadId,
        mode: input.mode,
        model: nonEmptyString(resultObject["model"]),
        effort: nonEmptyString(resultObject["reasoningEffort"]),
      });
      const runtimeThread = {
        threadRef,
        role: "primary",
        metadata: thread,
      };
      return {
        primaryThread: runtimeThread,
        threads: [runtimeThread],
      };
    } finally {
      this.pendingSessionId = null;
    }
  }

  /**
   * 发消息时监督器先调这里：接入变了且空闲就在这时换 app-server，换下来的线程由 isThreadLoaded 报给监督器，
   * 由监督器续接——续接失败（从没跑过回合的线程 Codex 不写会话记录，换 app-server 后报 no rollout found，2026-10-12 实测）
   * 就按既有规则重建线程，而不是到开回合时才失败。
   * 有回合在跑（含审批挂着、委派出去等子回合的父回合）时不等、不换：这一回合照旧用旧接入，下次空闲时再换
   * （第三轮复核：全局等空闲会让 Codex 委派给 Codex 互等、让别的会话的发消息请求一直挂着；ADR-0004 不拒绝也不挂起）。
   */
  async prepareTurn(): Promise<void> {
    await this.swapIfStale();
    await this.ensureConnection();
  }

  isThreadLoaded(threadRef: ThreadRef): boolean {
    // Skill 清单待重载（C1-3 复核）、没回合在跑、且有 Codex 会话记录（跑过回合或续接来的）：报「没加载」，监督器重新组装后续接。
    // 还没跑过回合的不报：卸载后续接不上（no rollout found），只走 ensureReady 的路径（例如恢复归档）会一直失败；
    // 发消息时由监督器直接重建（聚焦复核低 1）。
    const id = threadRef.threadId;
    const staleSkills = this.staleSkills.has(id) && !this.busyThreads.has(id) && this.hasRollout(id);
    return !this.resumeOnUse.has(id) && !staleSkills;
  }

  /** 这个线程有 Codex 会话记录吗：续接来的，或在本运行时里开过回合。 */
  private hasRollout(threadId: string): boolean {
    const input = this.loadedThreads.get(threadId)?.input ?? this.unloadedThreads.get(threadId)?.input ?? this.resumeOnUse.get(threadId);
    return input?.mode === "resume" || this.threadsWithTurns.has(threadId);
  }

  async startTurn(input: StartTurnInput): Promise<StartTurnResult> {
    const security = RUNTIME_APPROVAL_MODE_POLICIES[input.approvalMode];
    assertM1SecurityPolicy(security);
    // 开回合不换 app-server（换在 prepareTurn / 建线程时、空闲时做）；从进来起算在忙里，换连接等它开完。
    await this.enter();
    try {
      return await this.startTurnOn(input, security);
    } finally {
      this.leave();
    }
  }

  private async startTurnOn(
    input: StartTurnInput,
    security: (typeof RUNTIME_APPROVAL_MODE_POLICIES)[keyof typeof RUNTIME_APPROVAL_MODE_POLICIES],
  ): Promise<StartTurnResult> {
    let connection = await this.ensureConnection();
    if (await this.reloadStaleSkills(input)) connection = await this.ensureConnection();
    const loaded = this.loadedThreads.get(input.threadRef.threadId);
    const unloaded = this.unloadedThreads.get(input.threadRef.threadId);
    const room = input.roomTask === true;
    const reload =
      loaded !== undefined &&
      loaded.connectionId === connection.connectionId &&
      // 跨了只读，或房间任务的权限配置对不上（没定义过：例如老版本建的线程）：卸载后带着该有的配置重新续接。
      (loaded.readonly !== (input.approvalMode === "readonly") || (loaded.permissionProfile !== null) !== room)
        ? loaded.input
        : unloaded !== undefined && unloaded.connectionId === connection.connectionId
          ? unloaded.input
          : (this.resumeOnUse.get(input.threadRef.threadId) ?? null);
    if (reload !== null) {
      // 跨了只读：所有者的 MCP 与连接器在只读时要关、回来要开，这是线程级配置，只能卸载后重新续接才生效。
      // 上次卸载后续接失败的线程也在这里续上。
      // 接入（A2）改了：同一个 app-server 里线程还在内存中，卸载再续接换不掉服务商与令牌（2026-10-12 实测），
      // 所以空闲时换了一个 app-server，原来加载着的线程记在 resumeOnUse 里。发消息时监督器在 prepareTurn 之后
      // 已经续接过；这里兜的是监督器检查之后、开回合之前别的会话触发了换连接（或在本机队列里等过）的情况。
      // Skill 清单待重载的（C1-3 聚焦复核）：带该挂的续接，不用记下的旧清单。
      const skills = this.staleSkills.get(input.threadRef.threadId) ?? reload.skills;
      await this.startThread({ ...reload, mode: "resume", threadRef: input.threadRef, approvalMode: input.approvalMode, roomTask: room, ...(skills === undefined ? {} : { skills }) });
      connection = await this.ensureConnection();
    }
    // 房间任务的回合用这个线程建 / 续接时定义并核对过的权限配置名（ADR-0026）；没有就不开回合（宁可不执行，也不按只读沙箱读整盘）。
    const roomProfile = this.loadedThreads.get(input.threadRef.threadId)?.permissionProfile ?? null;
    if (room && roomProfile === null) {
      throw new Error("This room task thread isn't loaded with SuDuo's permission profile, so the turn wasn't started (ADR-0026)");
    }
    const accessModel = this.loadedThreads.get(input.threadRef.threadId)?.accessModel ?? null;
    this.threadSessions.set(input.threadRef.threadId, input.sessionId);
    const modelPlan = await this.threadModels.plan({
      connectionId: connection.connectionId,
      threadId: input.threadRef.threadId,
      model: input.model,
      effort: input.reasoningEffort,
      // 用 SuDuo 保管的 Key 且设了模型名：「跟随默认」回到这个模型名（Codex 配置里的全局默认是另一个服务商的）。
      loadDefaults: async () => withAccessModel(await this.resolveModelDefaults(connection, input.projectRoot), accessModel),
    });
    for (const warning of modelPlan.warnings) {
      console.warn(JSON.stringify({
        event: "codex.turn_model_default_unresolved",
        sessionId: input.sessionId,
        threadId: input.threadRef.threadId,
        message: warning,
      }));
    }
    const overrides = modelPlan.overrides;
    let result: JsonValue;
    try {
      result = await connection.request(
        "turn/start",
        {
          threadId: input.threadRef.threadId,
          clientUserMessageId: input.clientTurnId,
          input: mapRuntimeInputs(input.input),
          cwd: input.projectRoot,
          runtimeWorkspaceRoots: input.workspaceRoots,
          // 审批与沙箱每回合都显式下发，粘性覆盖始终等于会话当前审批档。
          approvalPolicy: security.approvalPolicy,
          approvalsReviewer: security.approvalsReviewer,
          // 房间任务（ADR-0026）：回合传权限配置名、不传 sandboxPolicy（两者同传报错；回合里的 sandboxPolicy 设了不联网会一直关着）。
          ...(room && roomProfile !== null
            ? { permissions: roomProfile }
            : {
                sandboxPolicy:
                  security.sandbox.mode === "danger-full-access"
                    ? { type: "dangerFullAccess" }
                    : {
                        type: sandboxPolicyType(security.sandbox.mode),
                        networkAccess: security.sandbox.networkAccess,
                      },
              }),
          // 模型 / 推理强度只在需要改变线程现值时下发（见 CodexThreadModelTracker）。
          ...(overrides.model === undefined ? {} : { model: overrides.model }),
          ...(overrides.effort === undefined ? {} : { effort: overrides.effort }),
        },
        {
          timeoutMs: 180_000,
        },
      );
    } catch (error) {
      this.threadModels.markUncertain(
        connection.connectionId,
        input.threadRef.threadId,
        overrides,
      );
      throw error;
    }
    this.threadModels.recordSent(
      connection.connectionId,
      input.threadRef.threadId,
      overrides,
    );
    const turn = requireObject(
      requireObject(result, "turn response")["turn"],
      "turn",
    );
    const turnId = requireString(turn["id"], "turn.id");
    this.threadsWithTurns.add(input.threadRef.threadId);
    // 开回合通知可能比回包晚到：回包说回合还在进行时先把线程记成忙（并入进行中回合时线程本来就忙，结束通知照样清掉）；
    // 回包已是终态（completed / interrupted / failed）的不记。
    const turnStatus = turn["status"];
    if (this.connection === connection && !this.finishedTurns.has(turnId) && (turnStatus === undefined || turnStatus === "inProgress")) {
      this.busyThreads.add(input.threadRef.threadId);
    }
    // 这个线程还用着之前的接入（有别的回合在跑，没换成 app-server）：告诉会话，免得以为新接入已经生效（ADR-0004 告知）。
    const loadedAccess = this.loadedThreads.get(input.threadRef.threadId)?.accessJson;
    if (loadedAccess !== undefined && loadedAccess !== accessFingerprint(this.access())) {
      this.pendingNotices.push({
        source: "runtime:" + this.runtimeId,
        type: "runtime.warning",
        payload: {
          code: "access-change-pending",
          message:
            "Codex's access change hasn't taken effect yet: other Codex turns are still running, so this turn uses the previous access. Messages sent after they finish use the new access.",
          params: { agent: "Codex" },
        } satisfies RuntimeNoticePayload,
        threadRef: input.threadRef,
        turnRef: { threadId: input.threadRef.threadId, turnId },
        ts: Date.now(),
        dedupeKey: "access-change-pending:" + turnId,
        sessionHint: input.sessionId,
      });
    }
    return {
      turnRef: {
        threadId: input.threadRef.threadId,
        turnId,
      },
      acceptedAt: Date.now(),
    };
  }

  async approve(input: ApproveInput): Promise<ApproveResult> {
    const connection = await this.ensureConnection();
    const pending = this.pendingApprovals.get(input.approvalRef);
    if (!pending) {
      throw new Error("Codex approvalRef is not pending: " + input.approvalRef);
    }
    if (pending.connectionId !== connection.connectionId) {
      throw new Error("Codex approval belongs to a stale connection");
    }
    if (pending.threadRef.threadId !== input.threadRef.threadId) {
      throw new Error("Codex approval thread mismatch");
    }
    // 征求同意：先摘掉再回包——Codex 收到回包后会发 serverRequest/resolved，不能再被当成「撤回」。
    if (pending.nativeMethod === ELICITATION_METHOD) this.pendingApprovals.delete(input.approvalRef);
    await connection.respond(
      pending.requestId,
      mapApprovalDecision(pending.nativeMethod, input.decision, pending.requestedPermissions),
    );
    this.pendingApprovals.delete(input.approvalRef);
    return { acknowledged: true };
  }

  isToolCallPending(callRef: string): boolean {
    const pending = this.pendingToolCalls.get(callRef);
    return pending !== undefined && this.connection?.connectionId === pending.connectionId;
  }

  async respondToolCall(input: RespondToolCallInput): Promise<{ delivered: boolean }> {
    const pending = this.pendingToolCalls.get(input.callRef);
    if (!pending) {
      return { delivered: false };
    }
    // 先摘掉再回包：Codex 收到回包后会发 serverRequest/resolved，不能再被当成「撤回」。
    this.pendingToolCalls.delete(input.callRef);
    const connection = this.connection;
    if (!connection || connection.connectionId !== pending.connectionId) {
      return { delivered: false };
    }
    await connection.respond(pending.requestId, {
      contentItems: input.contentItems,
      success: input.success,
    });
    return { delivered: true };
  }

  async interrupt(input: InterruptInput): Promise<void> {
    const connection = await this.ensureConnection();
    await connection.request(
      "turn/interrupt",
      {
        threadId: input.threadRef.threadId,
        turnId: input.turnId,
      },
      {
        timeoutMs: 20_000,
      },
    );
  }

  async stopBackgroundTasks(input: { sessionId: string; threadRef: ThreadRef }): Promise<void> {
    const connection = this.connection;
    if (connection !== null) {
      await connection
        .request("thread/backgroundTerminals/clean", { threadId: input.threadRef.threadId }, { timeoutMs: 10_000 })
        .catch(() => undefined);
      const childInterrupts: Promise<unknown>[] = [];
      for (const [childId, child] of this.childThreads) {
        if (child.sessionId !== input.sessionId) continue;
        this.busyThreads.delete(childId);
        if (child.activeTurnId !== null) {
          const turnId = child.activeTurnId;
          child.activeTurnId = null;
          childInterrupts.push(
            connection.request("turn/interrupt", { threadId: childId, turnId }, { timeoutMs: 10_000 }).catch(() => undefined),
          );
        }
      }
      await Promise.all(childInterrupts);
    }
    this.lastSessionBackground.set(input.sessionId, '{"tasks":[]}');
  }

  backgroundOnlySessions(): number {
    const activeSessions = new Set<string>();
    const foregroundBusySessions = new Set<string>();
    for (const threadId of this.busyThreads) {
      const child = this.childThreads.get(threadId);
      if (child !== undefined) {
        activeSessions.add(child.sessionId);
        continue;
      }
      const sessionId = this.threadSessions.get(threadId);
      if (sessionId !== undefined) foregroundBusySessions.add(sessionId);
    }
    let count = 0;
    for (const sessionId of activeSessions) {
      if (!foregroundBusySessions.has(sessionId)) count += 1;
    }
    return count;
  }

  async *subscribe(
    options: RuntimeSubscribeOptions,
  ): AsyncIterable<RuntimeEventDraft> {
    // 换接入时本运行时自己换了 app-server：接着读新连接，对上层像什么都没发生（不发错误、不触发全量恢复）。
    for (;;) {
      const connection = await this.ensureConnection();
      yield* this.subscribeConnection(connection, options);
      if (!this.swappedConnections.delete(connection.connectionId) || options.signal.aborted) return;
    }
  }

  private async *subscribeConnection(
    connection: RpcConnection,
    options: RuntimeSubscribeOptions,
  ): AsyncIterable<RuntimeEventDraft> {
    let connectionFailed = false;
    // 异步备好的事件（征求同意的确认卡）：备好就插进来，不等 Codex 的下一条消息。
    const late = new LateEvents();
    try {
      for await (const next of withLateEvents(connection.messages({ signal: options.signal }), late)) {
        if ("event" in next) {
          yield next.event;
          continue;
        }
        const message = next.message;
        for (const notice of this.pendingNotices.splice(0)) yield notice;
        this.inboundOrdinal += 1;
        if (message.kind === "response") {
          continue;
        }
        if (message.kind === "notification") {
          for (const attached of this.trackChildThreads(connection, message.method, message.params)) {
            yield attached;
          }
          this.trackTurn(connection, message.method, message.params);
          this.trackSuDuoCall(message.method, message.params);
          for (const bgEvent of this.flushBackgroundDiff(connection, message.params)) {
            yield bgEvent;
          }
        }
        if (message.kind === "server-request" && message.method === ELICITATION_METHOD && isSuDuoToolElicitation(message.params)) {
          // 不在这里等（X4 复核）：出卡前的补充（Lark 写入的预览）要访问 Lark 与云端，所有 Codex 会话共用这一条消息循环。
          // 同步部分（对上进行中的调用、只读 / 已同意直接回包）照旧按到达顺序做；卡片备好后插进事件流。
          const key = connection.connectionId + ":" + String(message.id);
          const ordinal = this.inboundOrdinal;
          this.preparingElicitations.set(key, { withdrawn: false });
          void this.suDuoToolElicitation(connection, message.id, message.params, ordinal)
            .then((card) => {
              const state = this.preparingElicitations.get(key);
              this.preparingElicitations.delete(key);
              if (card === null) return;
              // 备卡期间 Codex 已撤回（回合中断），或这条连接已断开 / 换了接入（待决定已清过，Codex 那边也不再等）：不出卡。
              if (state?.withdrawn === true || this.connection !== connection) {
                // 备卡期间 Codex 已撤回（回合中断）：不出卡，登记的待决定也摘掉。
                const approvalRef = approvalRefOf(card);
                if (approvalRef !== null) this.pendingApprovals.delete(approvalRef);
                return;
              }
              late.push(card);
            })
            .catch(async (error: unknown) => {
              this.preparingElicitations.delete(key);
              // 备卡出错：按拒绝回包，免得 Codex 一直等（Codex 把拒绝交回模型）。
              await connection.respond(message.id, { action: "decline" }).catch(() => undefined);
              late.push(
                // 异步出的错误事件用自己的去重键：不占消息序号，免得与随后那条消息的事件撞上。
                this.runtimeErrorEvent(connection.connectionId, "tool confirmation failed: " + (error instanceof Error ? error.message : String(error)), `${key}:prep-error`),
              );
            });
          continue;
        }
        if (isApprovalServerRequest(message)) {
          const threadRef = extractThreadRef(this.runtimeId, message.params);
          if (!threadRef) {
            // 同样要回包，免得 Codex 一直等：认不出属于哪个会话的审批按拒绝处理。
            // 认不出会话也就拿不到会话的语言，写英文。
            await answerWithError(connection, message.id, -32602, "SuDuo can't tell which session this approval request belongs to");
            yield this.runtimeErrorEvent(
              connection.connectionId,
              "approval request missing thread reference",
            );
            continue;
          }
          const approvalRef = randomUUID();
          const normalized = normalizeApprovalRequest({
            message,
            approvalRef,
            connectionId: connection.connectionId,
          });
          this.pendingApprovals.set(approvalRef, {
            approvalRef,
            connectionId: connection.connectionId,
            requestId: message.id,
            nativeMethod: message.method,
            threadRef,
            ...(message.method === "item/permissions/requestApproval"
              ? { requestedPermissions: asRecord(message.params)["permissions"] ?? {} }
              : {}),
          });
          yield {
            source: "runtime:" + this.runtimeId,
            type: "approval.requested",
            payload: normalized.payload,
            threadRef,
            turnRef: extractTurnRef(message.params),
            ts: Date.now(),
            dedupeKey:
              connection.connectionId + ":" + String(this.inboundOrdinal),
            ...this.sessionHintFor(threadRef.threadId),
          };
          continue;
        }
        if (message.kind === "server-request" && message.method === "item/tool/call") {
          const params = asRecord(message.params);
          const threadRef = extractThreadRef(this.runtimeId, message.params);
          if (!threadRef) {
            await answerWithError(connection, message.id, -32602, "SuDuo can't tell which session this tool call belongs to");
            yield this.runtimeErrorEvent(
              connection.connectionId,
              "tool call request missing thread reference",
            );
            continue;
          }
          const callRef = randomUUID();
          const turnId = typeof params["turnId"] === "string" ? params["turnId"] : null;
          this.pendingToolCalls.set(callRef, {
            callRef,
            connectionId: connection.connectionId,
            requestId: message.id,
            threadRef,
          });
          yield {
            source: "runtime:" + this.runtimeId,
            type: "tool.call-requested",
            payload: {
              callRef,
              connectionId: connection.connectionId,
              requestId: String(message.id),
              callId: typeof params["callId"] === "string" ? params["callId"] : callRef,
              turnId,
              tool: typeof params["tool"] === "string" ? params["tool"] : "",
              arguments: params["arguments"] ?? null,
            },
            threadRef,
            turnRef: extractTurnRef(message.params),
            ts: Date.now(),
            dedupeKey: connection.connectionId + ":" + String(this.inboundOrdinal),
            ...this.sessionHintFor(threadRef.threadId),
          };
          continue;
        }
        if (message.kind === "server-request") {
          const requestThreadRef = extractThreadRef(this.runtimeId, message.params);
          const answered = await answerServerRequest(
            connection,
            message.id,
            message.method,
            this.localeOfThread(requestThreadRef?.threadId),
          );
          if (!answered) {
            // 回了「不支持」：在时间线上说一声，免得用户不知道 Codex 的提问 / 确认被跳过了。
            // 前端按 code + 方法名用看的人的语言渲染；message 是给旧客户端的英文兜底。
            yield {
              source: "runtime:" + this.runtimeId,
              type: "runtime.warning",
              payload: {
                code: "unsupported-request",
                message: unsupportedRequestNotice(message.method),
                params: { method: message.method },
              } satisfies RuntimeNoticePayload,
              threadRef: requestThreadRef,
              turnRef: extractTurnRef(message.params),
              ts: Date.now(),
              dedupeKey: connection.connectionId + ":" + String(this.inboundOrdinal) + ":unsupported",
              ...this.sessionHintFor(requestThreadRef?.threadId),
            };
          }
          yield {
            source: "runtime:" + this.runtimeId,
            type: "runtime.unknown",
            payload: {
              nativeType: message.method,
              requestId: String(message.id),
              params: message.params ?? null,
            },
            threadRef: extractThreadRef(this.runtimeId, message.params),
            turnRef: extractTurnRef(message.params),
            ts: Date.now(),
            dedupeKey:
              connection.connectionId + ":" + String(this.inboundOrdinal),
            ...this.sessionHintFor(
              extractThreadRef(this.runtimeId, message.params)?.threadId,
            ),
          };
          continue;
        }
        const threadRef = extractThreadRef(this.runtimeId, message.params);
        if (message.method === "serverRequest/resolved") {
          // Codex 撤回了一个还没回包的工具调用（回合被中断等）：通知上层作废确认卡。
          const requestId = String(asRecord(message.params)["requestId"] ?? "");
          // 还在备卡的征求同意（X4）：记下已撤回，备好后不出卡。
          const preparing = this.preparingElicitations.get(connection.connectionId + ":" + requestId);
          if (preparing !== undefined) preparing.withdrawn = true;
          // 还没决定的工具调用前确认卡（征求同意）：Codex 已不再等（回合中断），撤卡（C1-2；迟到的同意 Codex 也会忽略）。
          for (const [approvalRef, pending] of this.pendingApprovals) {
            if (pending.nativeMethod !== ELICITATION_METHOD || pending.connectionId !== connection.connectionId || String(pending.requestId) !== requestId) continue;
            this.pendingApprovals.delete(approvalRef);
            // 卡已备好、还排在队里没交出去（X4）：直接丢掉，不先出卡再撤。
            if (late.discard((event) => approvalRefOf(event) === approvalRef)) continue;
            yield {
              source: "runtime:" + this.runtimeId,
              type: "approval.withdrawn",
              payload: { approvalRef, reason: "Codex withdrew this confirmation request (the turn ended)" },
              threadRef: pending.threadRef,
              turnRef: null,
              ts: Date.now(),
              dedupeKey: connection.connectionId + ":" + String(this.inboundOrdinal) + ":approval-withdrawn",
              ...this.sessionHintFor(pending.threadRef.threadId),
            };
          }
          for (const [callRef, pending] of this.pendingToolCalls) {
            if (
              pending.connectionId === connection.connectionId &&
              String(pending.requestId) === requestId
            ) {
              this.pendingToolCalls.delete(callRef);
              yield {
                source: "runtime:" + this.runtimeId,
                type: "tool.call-cancelled",
                // 原因只记进账本（approval.orphaned），界面不显示。
                payload: { callRef, reason: "Codex withdrew this tool call" },
                threadRef: pending.threadRef,
                turnRef: null,
                ts: Date.now(),
                dedupeKey: connection.connectionId + ":" + String(this.inboundOrdinal) + ":tool-cancelled",
                ...this.sessionHintFor(pending.threadRef.threadId),
              };
            }
          }
        }
        if (message.method === "thread/settings/updated" && threadRef) {
          const settings = asRecord(asRecord(message.params)["threadSettings"]);
          this.threadModels.recordSettings({
            connectionId: connection.connectionId,
            threadId: threadRef.threadId,
            model: settings["model"],
            effort: settings["effort"],
          });
        }
        if (threadRef !== null && this.childThreads.has(threadRef.threadId)) {
          // 子线程内部的回合与流式消息不混进主会话顶层时间线；其运行状态已由上方 background.tasks-updated 投影，审批请求已在上方 server-request 分支发出。
          continue;
        }
        yield normalizeCodexNotification({
          runtimeId: this.runtimeId,
          connectionId: connection.connectionId,
          ordinal: this.inboundOrdinal,
          message,
          ...this.sessionHintFor(threadRef?.threadId, !THREADLESS_NOTIFICATIONS.has(message.method)),
        });
      }
    } catch (error) {
      if (this.swappedConnections.has(connection.connectionId)) {
        // 换接入主动关掉的：不是断线。
        return;
      }
      connectionFailed = true;
      if (!options.signal.aborted) {
        yield this.runtimeErrorEvent(
          connection.connectionId,
          error instanceof Error ? error.message : String(error),
        );
        // 连接异常断开（如 codex 进程被杀）：对每个受影响会话补发恢复事件（跳过子线程，避免同一会话重复横幅），并清零子线程后台状态。
        const notifiedSessions = new Set<string>();
        for (const [threadId, sessionId] of this.threadSessions) {
          if (this.childThreads.has(threadId) || notifiedSessions.has(sessionId)) continue;
          notifiedSessions.add(sessionId);
          if (this.lastSessionBackground.get(sessionId) !== undefined && this.lastSessionBackground.get(sessionId) !== '{"tasks":[]}') {
            this.lastSessionBackground.set(sessionId, '{"tasks":[]}');
            this.inboundOrdinal += 1;
            yield {
              source: "runtime:" + this.runtimeId,
              type: "background.tasks-updated",
              payload: { tasks: [] },
              threadRef: this.threadRef(threadId),
              turnRef: null,
              ts: Date.now(),
              dedupeKey: connection.connectionId + ":" + String(this.inboundOrdinal) + ":bg-reset",
              sessionHint: sessionId,
            };
          }
          this.inboundOrdinal += 1;
          yield {
            source: "runtime:" + this.runtimeId,
            type: "runtime.recovery-required",
            // 前端按 code 用看的人的语言渲染；message 是给旧客户端的英文兜底。
            payload: {
              code: "connection-rebuilt",
              message: "The connection to Codex dropped and was re-established. A turn in progress may have been interrupted.",
            } satisfies RuntimeNoticePayload,
            threadRef: this.threadRef(threadId),
            turnRef: null,
            ts: Date.now(),
            dedupeKey:
              connection.connectionId + ":" + String(this.inboundOrdinal),
            sessionHint: sessionId,
          };
        }
      }
    } finally {
      if (
        connectionFailed &&
        this.connection === connection &&
        !options.signal.aborted
      ) {
        this.connection = null;
        this.pendingApprovals.clear();
        this.pendingToolCalls.clear();
        this.clearTurns();
      }
    }
  }

  /** 记下进行中的 SuDuo 工具调用（item/started mcpToolCall，服务 suduo），完成时去掉（C1-2）。 */
  private trackSuDuoCall(method: string, params: JsonValue | undefined): void {
    if (method !== "item/started" && method !== "item/completed") return;
    const object = asRecord(params);
    const item = asRecord(object["item"]);
    if (item["type"] !== "mcpToolCall" || item["server"] !== SUDUO_MCP_SERVER_NAME || typeof item["id"] !== "string") return;
    const threadId = extractThreadRef(this.runtimeId, params)?.threadId;
    if (threadId === undefined) return;
    const calls = (this.suDuoCalls.get(threadId) ?? []).filter((call) => call.itemId !== item["id"]);
    if (method === "item/started" && typeof item["tool"] === "string") {
      calls.push({ itemId: item["id"], turnId: extractTurnRef(params)?.turnId ?? null, tool: item["tool"], arguments: item["arguments"] ?? null, claimed: false });
    }
    if (calls.length === 0) this.suDuoCalls.delete(threadId);
    else this.suDuoCalls.set(threadId, calls.slice(-50));
  }

  /**
   * SuDuo 工具调用前的征求同意（C1-2，ADR-0020；`default_tools_approval_mode = "writes"`）：用同一线程进行中的调用
   * 按参数对上是哪个工具（请求里只有英文说明带工具名），问闸门——只读或本会话已完全同意的直接回 accept；其余弹确认卡，
   * 用户决定后由 approve 回 accept / decline（不回 persist：完全同意由 SuDuo 记住，不交给 Codex）。
   */
  private async suDuoToolElicitation(connection: RpcConnection, id: JsonRpcId, rawParams: JsonValue | undefined, ordinal: number = this.inboundOrdinal): Promise<RuntimeEventDraft | null> {
    const params = asRecord(rawParams);
    const threadRef = extractThreadRef(this.runtimeId, rawParams);
    if (threadRef === null) {
      // 认不出属于哪个会话：拒绝（Codex 把拒绝交回模型）。
      await connection.respond(id, { action: "decline" }).catch(() => undefined);
      return this.runtimeErrorEvent(connection.connectionId, "tool confirmation request missing thread reference", `${connection.connectionId}:${String(ordinal)}:no-thread`);
    }
    const meta = asRecord(params["_meta"]);
    const turnId = typeof params["turnId"] === "string" ? params["turnId"] : null;
    const located = this.locateSuDuoCall(threadRef.threadId, turnId, meta["tool_params"]);
    const toolName = located?.tool ?? toolNameFromMessage(params["message"]) ?? "";
    const sessionId = this.threadSessions.get(threadRef.threadId) ?? null;
    const loadedThread =
      this.loadedThreads.get(threadRef.threadId) ??
      (sessionId === null ? undefined : this.loadedPrimaryForSession(sessionId));
    const verdict =
      sessionId === null
        ? ({ verdict: "ask", entry: null } as const)
        : toolVerdict(this.toolGate, sessionId, loadedThread?.input.toolServer ?? null, toolName, loadedThread?.readonly === true);
    if (verdict.verdict === "allow" || verdict.verdict === "deny") {
      // 只读档的写（Codex 在 never 档本来就自动拒，不会来问；万一来了）直接拒，不出卡。
      await connection.respond(id, { action: verdict.verdict === "allow" ? "accept" : "decline" }).catch(() => undefined);
      return null;
    }
    const entry = verdict.entry;
    const rawArgs = meta["tool_params"] ?? located?.arguments ?? null;
    // 出卡前的补充（K10）：选项（删除 Lark 的行没有「完全同意」）与 Lark 写入的预览；Lark 不能用或输入不对时不出卡，
    // 放行这一次（不发通行票），由工具调用本身说明（K22）。
    const extras = await toolCardExtras(this.toolGate, sessionId, entry?.tool ?? toolName, rawArgs);
    if (extras.skip === true) {
      await connection.respond(id, { action: "accept" }).catch(() => undefined);
      return null;
    }
    const approvalRef = randomUUID();
    const args = toolCallArguments(rawArgs);
    this.pendingApprovals.set(approvalRef, { approvalRef, connectionId: connection.connectionId, requestId: id, nativeMethod: ELICITATION_METHOD, threadRef });
    const label = toolGateLabel(entry, toolName);
    return {
      source: "runtime:" + this.runtimeId,
      type: "approval.requested",
      payload: {
        kind: "other",
        approvalRef,
        connectionId: connection.connectionId,
        requestId: String(id),
        nativeMethod: ELICITATION_METHOD,
        request: { threadId: threadRef.threadId, turnId, itemId: located?.itemId ?? null, tool: entry?.tool ?? toolName, arguments: args },
        subject: "tool",
        options: extras.options as unknown as JsonValue,
        display: { toolName: label },
        toolCall: {
          tool: entry?.tool ?? toolName,
          upstreamTool: entry?.upstreamTool ?? null,
          source: (entry?.source ?? { kind: "suduo" }) as unknown as JsonValue,
          risk: "write",
          arguments: args,
          agentId: "codex",
          agentName: "Codex",
          channel: "agent",
          expiresAt: null,
          ...toolCardPreviews(extras),
        },
        extensions: { codex: { nativeType: ELICITATION_METHOD } },
      },
      threadRef,
      turnRef: turnId === null ? null : { threadId: threadRef.threadId, turnId },
      ts: Date.now(),
      dedupeKey: connection.connectionId + ":" + String(ordinal),
      ...this.sessionHintFor(threadRef.threadId),
    };
  }

  /** 同一线程（同一回合）进行中、还没对上过的 SuDuo 调用里，参数一致的最近一个；对不上时取最近一个还没对上的。 */
  private locateSuDuoCall(threadId: string, turnId: string | null, toolParams: JsonValue | undefined): { itemId: string; tool: string; arguments: JsonValue } | null {
    const calls = (this.suDuoCalls.get(threadId) ?? []).filter((call) => !call.claimed && (turnId === null || call.turnId === null || call.turnId === turnId));
    const wanted = canonicalJson(toolParams ?? null);
    const match = [...calls].reverse().find((call) => canonicalJson(call.arguments) === wanted) ?? (calls.length === 1 ? calls[0] : undefined);
    if (match === undefined) return null;
    match.claimed = true;
    return { itemId: match.itemId, tool: match.tool, arguments: match.arguments };
  }

  /** 哪些线程有回合在跑（换 app-server 只在都没有时做）：开回合通知记上；结束通知、「不在运行」的状态通知、线程关闭清掉。 */
  private trackTurn(connection: RpcConnection, method: string, params: JsonValue | undefined): void {
    if (connection !== this.connection) return;
    const threadId = extractThreadRef(this.runtimeId, params)?.threadId;
    if (threadId === undefined) return;
    if (method === "thread/closed") {
      this.busyThreads.delete(threadId);
      const child = this.childThreads.get(threadId);
      if (child !== undefined) child.activeTurnId = null;
      return;
    }
    if (method === "thread/status/changed") {
      const status = params !== null && typeof params === "object" && !Array.isArray(params) ? params["status"] : null;
      const type = status !== null && typeof status === "object" && !Array.isArray(status) ? status["type"] : null;
      if (type === "active") this.busyThreads.add(threadId);
      else if (typeof type === "string") {
        this.busyThreads.delete(threadId);
        const child = this.childThreads.get(threadId);
        if (child !== undefined) child.activeTurnId = null;
      }
      return;
    }
    const turnId = extractTurnRef(params)?.turnId;
    if (turnId === undefined) return;
    if (method === "turn/started") {
      if (!this.finishedTurns.has(turnId)) {
        this.busyThreads.add(threadId);
        const child = this.childThreads.get(threadId);
        if (child !== undefined) child.activeTurnId = turnId;
      }
    } else if (method === "turn/completed") {
      this.busyThreads.delete(threadId);
      const child = this.childThreads.get(threadId);
      if (child !== undefined && child.activeTurnId === turnId) child.activeTurnId = null;
      this.finishedTurns.add(turnId);
      // 只留最近一些，够防「结束通知比回包先到」就行。
      if (this.finishedTurns.size > 500) this.finishedTurns.delete(this.finishedTurns.values().next().value!);
    }
  }

  /** 识别 Codex `CollabAgent` 派生出的子线程，记录会话归属并发出 `thread.subagent-attached` 以便绑定审批。 */
  private trackChildThreads(connection: RpcConnection, method: string, params: JsonValue | undefined): RuntimeEventDraft[] {
    if (connection !== this.connection) return [];
    const record = asRecord(params);
    const attached: RuntimeEventDraft[] = [];
    const register = (childId: string, parentId: string, nickname: string | null, role: string | null) => {
      if (childId === "" || parentId === "" || childId === parentId || this.childThreads.has(childId)) return;
      const sessionId = this.threadSessions.get(parentId) ?? this.childThreads.get(parentId)?.sessionId;
      if (sessionId === undefined) return;
      this.childThreads.set(childId, {
        parentThreadId: parentId,
        sessionId,
        nickname,
        role,
        activeTurnId: null,
        startedAt: Date.now(),
      });
      this.threadSessions.set(childId, sessionId);
      this.inboundOrdinal += 1;
      attached.push({
        source: "runtime:" + this.runtimeId,
        type: "thread.subagent-attached",
        payload: {
          parentThreadId: parentId,
          agentNickname: nickname,
          agentRole: role,
        },
        threadRef: this.threadRef(childId),
        turnRef: null,
        ts: Date.now(),
        dedupeKey: `${connection.connectionId}:subagent:${childId}`,
        sessionHint: sessionId,
      });
    };

    if (method === "thread/started") {
      const thread = asRecord(record["thread"]);
      const childId = typeof thread["id"] === "string" ? thread["id"] : "";
      const spawnSource = asRecord(asRecord(thread["source"])["subAgent"]);
      const threadSpawn = asRecord(spawnSource["threadSpawn"] ?? spawnSource["thread_spawn"]);
      const parentId =
        typeof thread["parentThreadId"] === "string"
          ? thread["parentThreadId"]
          : typeof thread["parent_thread_id"] === "string"
            ? thread["parent_thread_id"]
            : typeof threadSpawn["parentThreadId"] === "string"
              ? threadSpawn["parentThreadId"]
              : typeof threadSpawn["parent_thread_id"] === "string"
                ? threadSpawn["parent_thread_id"]
                : "";
      const nickname =
        typeof thread["agentNickname"] === "string"
          ? thread["agentNickname"]
          : typeof threadSpawn["agentNickname"] === "string"
            ? threadSpawn["agentNickname"]
            : typeof threadSpawn["agent_nickname"] === "string"
              ? threadSpawn["agent_nickname"]
              : null;
      const role =
        typeof thread["agentRole"] === "string"
          ? thread["agentRole"]
          : typeof threadSpawn["agentRole"] === "string"
            ? threadSpawn["agentRole"]
            : typeof threadSpawn["agent_role"] === "string"
              ? threadSpawn["agent_role"]
              : null;
      register(childId, parentId, nickname, role);
    } else if (method === "item/started" || method === "item/completed") {
      const item = asRecord(record["item"]);
      if (item["type"] === "collabAgentToolCall") {
        const sender =
          typeof item["senderThreadId"] === "string"
            ? item["senderThreadId"]
            : (extractThreadRef(this.runtimeId, params)?.threadId ?? "");
        const receivers = Array.isArray(item["receiverThreadIds"])
          ? item["receiverThreadIds"]
          : Array.isArray(item["receiver_thread_ids"])
            ? item["receiver_thread_ids"]
            : [];
        const role = typeof item["agentRole"] === "string" ? item["agentRole"] : null;
        for (const rawReceiver of receivers) {
          if (typeof rawReceiver === "string") register(rawReceiver, sender, null, role);
        }
      }
    }
    return attached;
  }

  private flushBackgroundDiff(connection: RpcConnection, params: JsonValue | undefined): RuntimeEventDraft[] {
    const threadId = extractThreadRef(this.runtimeId, params)?.threadId;
    if (threadId === undefined) return [];
    const sessionId = this.threadSessions.get(threadId);
    if (sessionId === undefined) return [];
    const primaryThreadId = this.primaryThreadForSession(sessionId);
    if (primaryThreadId === null) return [];
    const tasks: BackgroundTaskItem[] = [];
    for (const [childId, child] of this.childThreads) {
      if (child.sessionId !== sessionId || !this.busyThreads.has(childId)) continue;
      const labelParts = [child.nickname, child.role].filter((part): part is string => typeof part === "string" && part.trim() !== "");
      tasks.push({
        taskId: childId,
        kind: "agent",
        title: labelParts.length > 0 ? labelParts.join(" · ") : childId,
        startedAt: child.startedAt,
      });
    }
    const payload: BackgroundTasksUpdatedPayload = { tasks };
    const serialized = JSON.stringify(payload);
    const previous = this.lastSessionBackground.get(sessionId) ?? '{"tasks":[]}';
    if (serialized === previous) return [];
    this.lastSessionBackground.set(sessionId, serialized);
    this.inboundOrdinal += 1;
    return [
      {
        source: "runtime:" + this.runtimeId,
        type: "background.tasks-updated",
        payload: payload as unknown as JsonValue,
        threadRef: this.threadRef(primaryThreadId),
        turnRef: null,
        ts: Date.now(),
        dedupeKey: `${connection.connectionId}:${String(this.inboundOrdinal)}:bg`,
        sessionHint: sessionId,
      },
    ];
  }

  private primaryThreadForSession(sessionId: string): string | null {
    let fallback: string | null = null;
    for (const [threadId, mapped] of this.threadSessions) {
      if (mapped !== sessionId || this.childThreads.has(threadId)) continue;
      if (this.loadedThreads.has(threadId)) return threadId;
      fallback = threadId;
    }
    return fallback;
  }

  private loadedPrimaryForSession(sessionId: string) {
    const primary = this.primaryThreadForSession(sessionId);
    return primary === null ? undefined : this.loadedThreads.get(primary);
  }

  private async enter(): Promise<void> {
    // 等正在换的连接换完再记数；记数是同步的，换连接只在计数为 0 时开始，两者不会交错。
    while (this.swapping !== null) await this.swapping.catch(() => undefined);
    this.inflight += 1;
  }

  private leave(): void {
    this.inflight -= 1;
  }

  private idle(): boolean {
    return this.busyThreads.size === 0 && this.inflight === 0;
  }

  /** 接入变了且空闲（没有回合在跑、没有正在建线程 / 开回合的调用）：换 app-server。忙时什么也不做。 */
  private async swapIfStale(): Promise<void> {
    while (this.swapping !== null) await this.swapping.catch(() => undefined);
    if (this.connection !== null && this.idle() && this.accessChanged()) await this.swapConnection();
  }

  private clearTurns(): void {
    this.busyThreads.clear();
    this.finishedTurns.clear();
    for (const [childId] of this.childThreads) {
      this.threadSessions.delete(childId);
    }
    this.childThreads.clear();
  }

  private accessChanged(): boolean {
    return accessFingerprint(this.access()) !== this.connectionAccess;
  }

  /**
   * 接入变了（方式、Key、地址、模型名）：关掉当前 app-server、起一个新的（建连接时记下新的接入）。只在空闲时调用。
   * 原来加载着的线程在新 app-server 里没有加载，记进 resumeOnUse（isThreadLoaded 报给监督器），用到时带着新的接入续接；
   * 不全量恢复。
   */
  private swapConnection(): Promise<void> {
    this.swapping ??= (async () => {
      const old = this.connection;
      this.connection = null;
      if (old !== null) {
        for (const [threadId, loaded] of this.loadedThreads) {
          if (loaded.connectionId !== old.connectionId) continue;
          this.resumeOnUse.set(threadId, loaded.input);
          this.loadedThreads.delete(threadId);
        }
        for (const [threadId, unloaded] of this.unloadedThreads) {
          if (unloaded.connectionId !== old.connectionId) continue;
          this.resumeOnUse.set(threadId, unloaded.input);
          this.unloadedThreads.delete(threadId);
        }
        this.swappedConnections.add(old.connectionId);
      }
      this.pendingApprovals.clear();
      this.pendingToolCalls.clear();
      this.modelDefaultsCache = null;
      this.clearTurns();
      console.info(JSON.stringify({ event: "codex.connection_swapped", reason: "access changed", threads: this.resumeOnUse.size }));
      if (old !== null) await old.close("codex access changed").catch(() => undefined);
      await this.createConnection();
    })().finally(() => {
      this.swapping = null;
    });
    return this.swapping;
  }

  restoreThreadBinding(threadRef: ThreadRef, sessionId: string): void {
    if (threadRef.runtimeId !== this.runtimeId) {
      throw new Error("cannot restore binding for another runtime");
    }
    this.threadSessions.set(threadRef.threadId, sessionId);
  }

  async close(): Promise<void> {
    this.connectionAbort.abort();
    const connection = this.connection;
    this.connection = null;
    if (connection) {
      await connection.close("CodexRuntime close");
    }
  }

  /**
   * 关闭当前连接但不终止 runtime（与 close 不同）：
   * 消费循环会自愈重建连接，新 codex 进程重读 CODEX_HOME 配置。
   * 用于模型服务配置变更后热生效；进行中的回合会被中断。
   */
  async restartConnection(reason: string): Promise<void> {
    const connection = this.connection;
    this.connection = null;
    this.pendingApprovals.clear();
    this.pendingToolCalls.clear();
    this.modelDefaultsCache = null;
    this.clearTurns();
    if (connection) {
      await connection.close(reason);
    }
  }

  /**
   * 房间 Agent 档的线程配置覆盖（ADR-0009「只问答与规划、不挂写工具」）：所有者配置的 MCP server 不受
   * 只读沙箱限制，房间成员不能借共享 Agent 免审批调用它们，逐个关掉；连接器（apps）默认关，
   * 配置里单独开着的也逐个关。按生效配置（含项目级配置）取名字，用嵌套对象覆盖（Codex 深合并，
   * 名字里有点号也不会拆错；已用真实 Codex 0.159.2 验证建线程与续接都生效）。
   * 读不到配置就不建线程：确认不了已关掉，宁可这次任务失败（红线：不可逆对外副作用）。
   */
  /**
   * 只读档（房间任务、评审）关掉所有者的 MCP 与连接器：按生效配置逐个 `enabled = false`（ADR-0009）。
   * 房间任务另外核对（ADR-0026）：所有配置层（用户、项目、系统、托管）里都没有定义这次要用的权限配置名——有就说明有人能改写它，不建线程。
   */
  private async externalToolsOff(connection: RpcConnection, cwd: string, roomProfile: string | null = null): Promise<Record<string, JsonValue>> {
    let servers: Record<string, JsonValue>;
    let apps: Record<string, JsonValue>;
    let layers: JsonValue | undefined;
    try {
      const result = requireObject(
        await connection.request("config/read", { includeLayers: roomProfile !== null, cwd }, { timeoutMs: 20_000 }),
        "config/read response",
      );
      const config = requireObject(result["config"], "config/read config");
      servers = objectOrEmpty(config["mcp_servers"]);
      apps = objectOrEmpty(config["apps"]);
      layers = result["layers"];
    } catch (error) {
      throw new Error(`Couldn't read the Codex config to confirm the owner's MCP tools are turned off: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
    if (roomProfile !== null) {
      if (!Array.isArray(layers)) {
        throw new Error("Couldn't read the Codex config layers to confirm nothing overrides SuDuo's permission profile for room tasks (ADR-0026)");
      }
      for (const layer of layers) {
        const record = objectOrEmpty(layer);
        if (objectOrEmpty(objectOrEmpty(record["config"])["permissions"])[roomProfile] !== undefined) {
          throw new Error(`A Codex config layer (${JSON.stringify(record["name"] ?? null)}) defines SuDuo's room permission profile, so the room task wasn't started (ADR-0026)`);
        }
      }
    }
    const off = (names: string[]) => Object.fromEntries(names.map((name) => [name, { enabled: false }]));
    return {
      mcp_servers: off(Object.keys(servers)),
      apps: off(["_default", ...Object.keys(apps).filter((name) => name !== "_default")]),
    };
  }

  /**
   * 房间任务（ADR-0026）：建线程 / 续接回报的生效权限配置必须就是这次下发的（名字一样、没有 extends）。对不上（被别的配置顶掉、
   * Codex 不认）就卸载这个线程并报错，房间任务不执行——宁可不执行，也不按别的配置读整盘。
   */
  private async confirmRoomProfile(connection: RpcConnection, threadId: string, response: Record<string, JsonValue>, roomProfile: string): Promise<void> {
    const active = objectOrEmpty(response["activePermissionProfile"]);
    if (active["id"] === roomProfile && (active["extends"] ?? null) === null) return;
    await connection.request("thread/unsubscribe", { threadId }, { timeoutMs: 10_000 }).catch(() => undefined);
    this.loadedThreads.delete(threadId);
    throw new Error(
      `Codex didn't apply SuDuo's permission profile for this room task (active: ${JSON.stringify(response["activePermissionProfile"] ?? null)}), so it wasn't started (ADR-0026)`,
    );
  }

  /**
   * 会话名（需求「会话自动命名」）：app-server 模式下 Codex 不自己起名，SuDuo 另开一个 app-server、建不落盘的临时线程调一次模型
   * ——只读、不审批、不挂工具，所有者的 MCP 与连接器关掉，Codex 的长系统提示换成起名说明，工作目录用系统临时目录（不读项目的
   * AGENTS.md）；接入（中转站、SuDuo 保管的 Key）与会话的模型照常用。不用主连接：主连接把认不出会话的线程通知挂到正在建的会话
   * 或唯一的会话上，临时线程的通知会混进别人的时间线。只取已有名字时（启动补名）不调用。失败返回 null，不抛错。
   */
  async sessionTitle(input: SessionTitleInput): Promise<string | null> {
    if (input.mayGenerate === false || input.firstMessage.trim() === "") return null;
    const signal = input.signal ?? AbortSignal.timeout(120_000);
    let connection: RpcConnection | null = null;
    try {
      connection = await this.transport.connect({ codexBin: this.codexBin, env: withLoopbackNoProxy(this.env), signal });
      await initializeCodexConnection(connection, { clientName: "suduo", clientTitle: "SuDuo", clientVersion: "0.1.0", signal });
      const access = this.access();
      const cwd = tmpdir();
      // 读不到配置就不起名：确认不了所有者的 MCP 已关掉，而这个线程不审批（独立复核 M2，同 externalToolsOff 的红线）。
      const off = await this.externalToolsOff(connection, cwd);
      const model = input.model ?? access?.model ?? null;
      return await runCodexTitleTurn(connection, {
        thread: {
          cwd,
          ephemeral: true,
          approvalPolicy: "never",
          sandbox: "read-only",
          baseInstructions: CODEX_TITLE_INSTRUCTIONS,
          ...(access === null ? {} : { modelProvider: access.modelProvider }),
          ...(model === null ? {} : { model }),
          ...threadConfig(off, null, access?.config ?? null),
        },
        prompt: codexTitlePrompt(input.firstMessage),
        effort: "low",
        signal,
      });
    } catch (error) {
      console.warn(JSON.stringify({ event: "codex.session_title_failed", sessionId: input.sessionId, message: error instanceof Error ? error.message : String(error) }));
      return null;
    } finally {
      await connection?.close("session title done").catch(() => undefined);
    }
  }

  /** 官方 config/read 面；调用方可保留配置层与字段来源，而不是解析 config.toml。 */
  async configRead(input: {
    includeLayers: boolean;
    cwd?: string;
  }): Promise<{
    config: Record<string, JsonValue>;
    origins: Record<string, JsonValue>;
    layers: Array<{ name: JsonValue; version: string; config: JsonValue }>;
  }> {
    const connection = await this.ensureConnection();
    const result = requireObject(
      await connection.request(
        "config/read",
        {
          includeLayers: input.includeLayers,
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        },
        { timeoutMs: 20_000 },
      ),
      "config/read response",
    );
    const config = requireObject(result["config"], "config/read config");
    const origins = requireObject(result["origins"], "config/read origins");
    const layersValue = result["layers"];
    const layers = Array.isArray(layersValue)
      ? layersValue.map((layer) => {
          const item = requireObject(layer, "config/read layer");
          const version = requireString(item["version"], "config/read layer.version");
          if (!("name" in item) || !("config" in item)) {
            throw new Error("invalid Codex config/read layer");
          }
          return { name: item["name"], version, config: item["config"] };
        })
      : [];
    return { config, origins, layers };
  }

  /** 官方 config/batchWrite 面；带了 expectedVersion 时 Codex 按版本号保护并发写入（MCP 写入带，A2 的还原不带）。 */
  async configBatchWrite(input: {
    edits: Array<{
      keyPath: string;
      mergeStrategy: "replace" | "upsert";
      value: JsonValue;
    }>;
    expectedVersion?: string | null;
    reloadUserConfig: boolean;
  }): Promise<{
    status: "ok" | "okOverridden";
    version: string;
    overriddenMetadata: {
      effectiveValue: JsonValue;
      message: string;
      overridingLayer: JsonValue;
    } | null;
  }> {
    const connection = await this.ensureConnection();
    const touchesModelDefaults = input.edits.some((edit) =>
      MODEL_DEFAULT_KEY_PREFIXES.some((prefix) => edit.keyPath.startsWith(prefix)),
    );
    let response: JsonValue;
    try {
      response = await connection.request(
        "config/batchWrite",
        input,
        { timeoutMs: 20_000 },
      );
    } finally {
      // 写入前后都可能有回合解析过默认值：写完（含失败 / 超时）再清，避免把旧配置缓存下来。
      this.modelDefaultsCache = null;
      if (touchesModelDefaults) {
        this.threadModels.markAllUnknown(connection.connectionId);
      }
    }
    const result = requireObject(response, "config/batchWrite response");
    const status = result["status"];
    if (status !== "ok" && status !== "okOverridden") {
      throw new Error("invalid Codex config/batchWrite status");
    }
    const overridden = result["overriddenMetadata"];
    let overriddenMetadata: {
      effectiveValue: JsonValue;
      message: string;
      overridingLayer: JsonValue;
    } | null = null;
    if (overridden !== null && overridden !== undefined) {
      const metadata = requireObject(
        overridden,
        "config/batchWrite overriddenMetadata",
      );
      const message = requireString(
        metadata["message"],
        "config/batchWrite overriddenMetadata.message",
      );
      if (!("effectiveValue" in metadata) || !("overridingLayer" in metadata)) {
        throw new Error("invalid Codex config/batchWrite overriddenMetadata");
      }
      overriddenMetadata = {
        effectiveValue: metadata["effectiveValue"],
        message,
        overridingLayer: metadata["overridingLayer"],
      };
    }
    return {
      status,
      version: requireString(result["version"], "config/batchWrite version"),
      overriddenMetadata,
    };
  }

  /** 官方 model/list 面；不接受也不暂存草稿凭据。 */
  async modelList(input: {
    cursor?: string;
    includeHidden?: boolean;
    limit?: number;
  } = {}): Promise<{ data: JsonValue[]; nextCursor: string | null }> {
    const connection = await this.ensureConnection();
    const result = requireObject(
      await connection.request(
        "model/list",
        input,
        { timeoutMs: 20_000 },
      ),
      "model/list response",
    );
    const data = result["data"];
    if (!Array.isArray(data)) {
      throw new Error("invalid Codex model/list data");
    }
    const nextCursor = result["nextCursor"];
    if (nextCursor !== null && nextCursor !== undefined && typeof nextCursor !== "string") {
      throw new Error("invalid Codex model/list nextCursor");
    }
    return { data, nextCursor: typeof nextCursor === "string" ? nextCursor : null };
  }

  /** 官方 MCP 状态面；详情由 app-server 负责探测，SuDuo 不自建 MCP 客户端。 */
  async mcpServerStatusList(input: {
    cursor?: string;
    limit?: number;
    detail?: "full" | "toolsAndAuthOnly";
  } = {}): Promise<{ data: JsonValue[]; nextCursor: string | null }> {
    const connection = await this.ensureConnection();
    const result = requireObject(
      await connection.request(
        "mcpServerStatus/list",
        input,
        { timeoutMs: 20_000 },
      ),
      "mcpServerStatus/list response",
    );
    const data = result["data"];
    if (!Array.isArray(data)) {
      throw new Error("invalid Codex mcpServerStatus/list data");
    }
    const nextCursor = result["nextCursor"];
    if (nextCursor !== null && nextCursor !== undefined && typeof nextCursor !== "string") {
      throw new Error("invalid Codex mcpServerStatus/list nextCursor");
    }
    return { data, nextCursor: typeof nextCursor === "string" ? nextCursor : null };
  }

  /** 官方 OAuth 登录面；授权 URL 直接透传给调用方。 */
  async mcpServerOauthLogin(input: {
    name: string;
    scopes?: string[];
    timeoutSecs?: number;
  }): Promise<{ authorizationUrl: string }> {
    const connection = await this.ensureConnection();
    const result = requireObject(
      await connection.request(
        "mcpServer/oauth/login",
        input,
        { timeoutMs: 20_000 },
      ),
      "mcpServer/oauth/login response",
    );
    return {
      authorizationUrl: requireString(
        result["authorizationUrl"],
        "mcpServer/oauth/login authorizationUrl",
      ),
    };
  }

  /** 官方 MCP 配置重载面；随后由 status/list 复检实际连通性。 */
  async mcpServerRefresh(): Promise<void> {
    const connection = await this.ensureConnection();
    await connection.request(
      "config/mcpServer/reload",
      undefined,
      { timeoutMs: 20_000 },
    );
  }

  get processId(): number | null {
    return this.connection instanceof StdioRpcConnection
      ? this.connection.pid
      : null;
  }

  killProcessForTest(): void {
    if (!(this.connection instanceof StdioRpcConnection)) {
      throw new Error("active Codex connection is not a stdio process");
    }
    this.connection.kill("SIGKILL");
  }

  /** 拿当前连接（正在换 app-server 时等它换完）；不在这里换（换在 prepareTurn / 建线程时、空闲时做）。 */
  private async ensureConnection(): Promise<RpcConnection> {
    while (this.swapping !== null) await this.swapping.catch(() => undefined);
    if (this.connection) {
      return this.connection;
    }
    if (!this.connectionPromise) {
      this.connectionPromise = this.createConnection();
    }
    try {
      return await this.connectionPromise;
    } finally {
      this.connectionPromise = null;
    }
  }

  private async createConnection(): Promise<RpcConnection> {
    const connection = await this.transport.connect({
      codexBin: this.codexBin,
      env: withLoopbackNoProxy(this.env),
      signal: this.connectionAbort.signal,
    });
    try {
      await initializeCodexConnection(connection, {
        clientName: "suduo",
        clientTitle: "SuDuo",
        clientVersion: "0.1.0",
      });
      this.connection = connection;
      this.connectionAccess = accessFingerprint(this.access());
      // 重连后必须重放：extraRoots 是连接级状态，丢了 skill 就再次「查无此技能」。能力库的根目录一起重放（C1-3）。
      const skillRoots = this.allSkillRoots();
      if (skillRoots.length > 0) {
        await this.applyExtraSkillRoots(connection, skillRoots);
      }
      return connection;
    } catch (error) {
      await connection.close("initialize failed");
      throw error;
    }
  }

  /** 登记额外 skills 根目录（幂等；内容不变则不重复下发）。 */
  async setExtraSkillRoots(roots: readonly string[]): Promise<void> {
    const next = [...roots].sort();
    if (
      next.length === this.extraSkillRoots.length &&
      next.every((root, index) => root === this.extraSkillRoots[index])
    ) {
      return;
    }
    this.extraSkillRoots = next;
    const connection = await this.ensureConnection();
    await this.applyExtraSkillRoots(connection, this.allSkillRoots());
  }

  /** 成员个人的 Skill 根 + 能力库的根（还在的话）；extraRoots 每次整组下发。 */
  private allSkillRoots(): string[] {
    const managed = this.managedSkillRoot !== null && existsSync(this.managedSkillRoot) ? [this.managedSkillRoot] : [];
    return [...new Set([...this.extraSkillRoots, ...managed])].sort();
  }

  /**
   * 建线程 / 续接时挂 SuDuo 托管的 Skills（C1-3，技术设计 D-T14）：能力库根目录连接级登记一次（登记失败只记日志，下次再试，
   * 不拦建线程）；返回线程配置里要合并的 skills.config（按 SKILL.md 路径关掉本会话没启用的），没有要关的返回 null。
   */
  private async mountSkills(connection: RpcConnection, input: StartThreadInput): Promise<Record<string, JsonValue> | null> {
    const mount = input.skills;
    if (mount === undefined || (mount.enabled.length === 0 && mount.disabled.length === 0)) return null;
    if (this.managedSkillRoot !== mount.root) {
      this.managedSkillRoot = mount.root;
      this.managedRootReady = this.applyExtraSkillRoots(connection, this.allSkillRoots()).catch((error: unknown) => {
        this.managedSkillRoot = null;
        this.managedRootReady = null;
        console.warn(JSON.stringify({ event: "codex.skill_roots_failed", message: error instanceof Error ? error.message : String(error) }));
      });
    }
    await this.managedRootReady;
    return skillsConfigOverride(mount);
  }

  /**
   * 能力库或项目启用变了（C1-3 复核；聚焦复核中 1：不只当前连接上已加载的，卸载了没续上、换连接后待续接的也算）：
   * 线程现有的 Skill 挂载与现在该挂的不一样就标为待重载，一样了就撤掉标记。返回被标为待重载的线程。
   * 不然连接级登记的根目录下新装的 Skill 会漏进带着旧关闭清单（或建线程时能力库还空着、没带清单）的线程，包括房间线程（R7）。
   */
  refreshSkills(mountFor: (sessionId: string) => RuntimeSkillMount | undefined): string[] {
    const inputs = new Map<string, StartThreadInput>();
    for (const [threadId, loaded] of this.loadedThreads) inputs.set(threadId, loaded.input);
    for (const [threadId, unloaded] of this.unloadedThreads) inputs.set(threadId, unloaded.input);
    for (const [threadId, input] of this.resumeOnUse) inputs.set(threadId, input);
    const stale: string[] = [];
    for (const [threadId, input] of inputs) {
      const next = mountFor(input.sessionId);
      if (next === undefined) continue;
      if (skillMountKey(next) === skillMountKey(input.skills)) {
        this.staleSkills.delete(threadId);
      } else {
        this.staleSkills.set(threadId, next);
        stale.push(threadId);
      }
    }
    return stale;
  }

  /** 待重载的线程在开回合前（没回合在跑时）带新的 Skill 清单续接：监督器没赶上时的兜底（如在本机队列里等过）。 */
  private async reloadStaleSkills(input: StartTurnInput): Promise<boolean> {
    const threadId = input.threadRef.threadId;
    const skills = this.staleSkills.get(threadId);
    const loaded = this.loadedThreads.get(threadId);
    if (skills === undefined || loaded === undefined || this.busyThreads.has(threadId) || loaded.connectionId !== this.connection?.connectionId) return false;
    if (!this.hasRollout(threadId)) {
      // 还没跑过回合：Codex 没有会话记录，卸载后续接不上（2026-10-12 实测 no rollout found）。这一回合照旧用原来的清单；
      // 走监督器那条路时会重建线程（已知限制：在本机队列里等的期间能力库变了，且线程还没跑过回合）。
      console.warn(JSON.stringify({ event: "codex.skill_reload_skipped", threadId, reason: "no turns yet" }));
      return false;
    }
    await this.startThread({ ...loaded.input, mode: "resume", threadRef: input.threadRef, approvalMode: input.approvalMode, skills });
    return true;
  }

  async listSkills(cwd: string): Promise<RuntimeSkill[]> {
    const connection = await this.ensureConnection();
    const result = await connection.request(
      "skills/list",
      { cwds: [cwd], forceReload: true },
      { timeoutMs: 20_000 },
    );
    const data = requireObject(result, "skills response")["data"];
    if (!Array.isArray(data)) {
      return [];
    }
    const skills: RuntimeSkill[] = [];
    const managedRoots = this.managedSkillRoot === null ? [] : skillRootForms(this.managedSkillRoot);
    for (const entry of data) {
      const list = requireObject(entry, "skills entry")["skills"];
      if (!Array.isArray(list)) {
        continue;
      }
      for (const item of list) {
        const skill = requireObject(item, "skill metadata");
        const name = skill["name"];
        const path = skill["path"];
        if (typeof name !== "string" || typeof path !== "string") {
          continue;
        }
        // SuDuo 能力库里的 Skill 不算 Codex 自带的（「Codex 自带」页与输入框的 Skill 选择只列 Codex 自己的，C1-3）。
        if (managedRoots.length > 0 && isManagedSkillPath(path, managedRoots)) {
          continue;
        }
        skills.push({
          name,
          description:
            typeof skill["description"] === "string" ? skill["description"] : "",
          path,
          scope: typeof skill["scope"] === "string" ? skill["scope"] : "user",
          enabled: skill["enabled"] !== false,
        });
      }
    }
    return skills;
  }

  /** 启用/停用 skill（codex 侧持久化；停用可为其余 skill 让出描述预算）。 */
  async setSkillEnabled(name: string, enabled: boolean): Promise<void> {
    const connection = await this.ensureConnection();
    await connection.request(
      "skills/config/write",
      { name, enabled },
      { timeoutMs: 20_000 },
    );
  }

  private async applyExtraSkillRoots(
    connection: RpcConnection,
    roots: readonly string[],
  ): Promise<void> {
    await connection.request(
      "skills/extraRoots/set",
      { extraRoots: [...roots] },
      { timeoutMs: 20_000 },
    );
  }

  /**
   * 全局默认模型 / 推理强度（只在「改回跟随默认」需要回退时才解析）。按连接与工作目录缓存
   * 一分钟；配置写入或重连时清空。解析失败返回 null，由追踪器降级为沿用上次显式值。
   */
  private resolveModelDefaults(
    connection: RpcConnection,
    cwd: string,
  ): Promise<CodexModelDefaults | null> {
    const key = connection.connectionId + "\0" + cwd;
    const cached = this.modelDefaultsCache;
    if (cached && cached.key === key && Date.now() - cached.at < MODEL_DEFAULTS_TTL_MS) {
      return cached.value;
    }
    const value = this.loadModelDefaults(connection, cwd);
    this.modelDefaultsCache = { key, at: Date.now(), value };
    return value;
  }

  /**
   * 用户 Codex 配置里的服务商（`config/read` 的 model_provider，含项目层；没写为 Codex 的默认 openai）。
   * 读失败重试一次；还读不到返回 null（不传服务商，退回 Codex 按线程记录来；技术设计第十三节已知限制）。
   */
  private async configuredProvider(connection: RpcConnection, cwd: string): Promise<string | null> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = requireObject(
          await connection.request("config/read", { includeLayers: false, cwd }, { timeoutMs: 10_000 }),
          "config/read response",
        );
        return nonEmptyString(requireObject(result["config"], "config/read config")["model_provider"]) ?? CODEX_DEFAULT_PROVIDER_ID;
      } catch (error) {
        lastError = error;
      }
    }
    console.warn(JSON.stringify({
      event: "codex.configured_provider_unavailable",
      message: lastError instanceof Error ? lastError.message : String(lastError),
    }));
    return null;
  }

  private async loadModelDefaults(
    connection: RpcConnection,
    cwd: string,
  ): Promise<CodexModelDefaults | null> {
    let config: Record<string, JsonValue>;
    try {
      const result = requireObject(
        await connection.request(
          "config/read",
          { includeLayers: false, cwd },
          { timeoutMs: 10_000 },
        ),
        "config/read response",
      );
      config = requireObject(result["config"], "config/read config");
    } catch (error) {
      console.warn(JSON.stringify({
        event: "codex.model_defaults_unavailable",
        stage: "config/read",
        message: error instanceof Error ? error.message : String(error),
      }));
      return null;
    }
    const configuredModel = nonEmptyString(config["model"]);
    const configuredEffort = nonEmptyString(config["model_reasoning_effort"]);
    let catalog: CodexModelOptionDto[] = [];
    if (configuredModel === null || configuredEffort === null) {
      try {
        catalog = await this.readModelCatalog(connection);
      } catch (error) {
        // 目录只用来补默认模型与模型自身默认强度；拿不到时退到 thread/start 的回报值。
        console.warn(JSON.stringify({
          event: "codex.model_defaults_unavailable",
          stage: "model/list",
          message: error instanceof Error ? error.message : String(error),
        }));
      }
    }
    return createCodexModelDefaults({ configuredModel, configuredEffort, catalog });
  }

  private async readModelCatalog(
    connection: RpcConnection,
  ): Promise<CodexModelOptionDto[]> {
    const data: JsonValue[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const result = requireObject(
        await connection.request(
          "model/list",
          {
            includeHidden: true,
            limit: 100,
            ...(cursor === undefined ? {} : { cursor }),
          },
          // 回合启动路径上，目录慢时宁可降级也不拖住发送。
          { timeoutMs: 5_000 },
        ),
        "model/list response",
      );
      const items = result["data"];
      if (!Array.isArray(items)) {
        throw new Error("invalid Codex model/list data");
      }
      data.push(...items);
      const next = result["nextCursor"];
      if (typeof next !== "string" || next === "") {
        break;
      }
      cursor = next;
    }
    return parseCodexModelCatalog(data);
  }

  private threadRef(threadId: string): ThreadRef {
    return {
      runtimeId: this.runtimeId,
      runtimeKind: this.runtimeKind,
      threadId,
    };
  }

  /** 会话记下的语言；查不到时按中文（见 DEFAULT_SESSION_LOCALE）。 */
  private localeOfSession(sessionId: string): Locale {
    return this.sessionLocale?.(sessionId) ?? DEFAULT_SESSION_LOCALE;
  }

  /** 线程所属会话的语言；认不出线程属于哪个会话时为 null（回给 Codex 的话写英文）。 */
  private localeOfThread(threadId: string | undefined): Locale | null {
    const sessionId = threadId === undefined ? undefined : this.threadSessions.get(threadId);
    return sessionId === undefined ? null : this.localeOfSession(sessionId);
  }

  /**
   * 没有 threadId 时默认退而挂到正在创建的会话或唯一的会话上；本来就不属于任何会话的全局通知不这样做，
   * 否则 Codex 启动时的配置提醒会混进那个会话的时间线，设置页也收不到。
   */
  private sessionHintFor(threadId: string | undefined, allowFallback = true): {
    sessionHint?: string;
  } {
    const sessionHint =
      threadId !== undefined && threadId !== ""
        ? this.threadSessions.get(threadId)
        : allowFallback
          ? (this.pendingSessionId ?? onlyValue(new Set(this.threadSessions.values())))
          : undefined;
    return sessionHint === undefined ? {} : { sessionHint };
  }

  private runtimeErrorEvent(
    connectionId: string,
    message: string,
    dedupeKey?: string,
  ): RuntimeEventDraft {
    if (dedupeKey === undefined) this.inboundOrdinal += 1;
    return {
      source: "runtime:" + this.runtimeId,
      type: "runtime.error",
      payload: { message },
      threadRef: null,
      turnRef: null,
      ts: Date.now(),
      dedupeKey: dedupeKey ?? connectionId + ":" + String(this.inboundOrdinal),
      ...this.sessionHintFor(undefined),
    };
  }
}

/**
 * 允许的策略组合白名单（ask / auto / full 三档 + 房间 Agent 档），杂糅组合一律拒绝。
 * 房间 Agent 档（ADR-0009，`ROOM_AGENT_SECURITY_POLICY`）只用于房间任务会话：只读沙箱、可联网、不审批；
 * 回合里映射成 `sandboxPolicy: {type: "readOnly", networkAccess: true}`。
 */
export function assertM1SecurityPolicy(
  policy: RuntimeSecurityPolicy,
): void {
  if (policy.approvalsReviewer !== "user") {
    throw new Error("approvalsReviewer must be user");
  }
  const ask =
    policy.approvalPolicy === "on-request" &&
    policy.sandbox.mode === "read-only" &&
    policy.sandbox.networkAccess === false;
  const auto =
    policy.approvalPolicy === "on-request" &&
    policy.sandbox.mode === "workspace-write" &&
    policy.sandbox.networkAccess === false;
  const full =
    policy.approvalPolicy === "never" &&
    policy.sandbox.mode === "danger-full-access" &&
    policy.sandbox.networkAccess === true;
  const roomAgent =
    policy.approvalPolicy === "never" &&
    policy.sandbox.mode === "read-only" &&
    policy.sandbox.networkAccess === true;
  if (!ask && !auto && !full && !roomAgent) {
    throw new Error("runtime security policy is not an allowed combination (ask / auto / full / room agent)");
  }
}

function objectOrEmpty(value: JsonValue | undefined): Record<string, JsonValue> {
  return value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function sandboxPolicyType(
  mode: RuntimeSecurityPolicy["sandbox"]["mode"],
): "readOnly" | "workspaceWrite" | "dangerFullAccess" {
  if (mode === "workspace-write") {
    return "workspaceWrite";
  }
  if (mode === "danger-full-access") {
    return "dangerFullAccess";
  }
  return "readOnly";
}

function requireObject(
  value: JsonValue | undefined,
  label: string,
): Record<string, JsonValue> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid Codex " + label);
  }
  return value;
}

function requireString(value: JsonValue | undefined, label: string): string {
  if (typeof value !== "string") {
    throw new Error("invalid Codex " + label);
  }
  return value;
}

function nonEmptyString(value: JsonValue | undefined): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function asRecord(value: JsonValue | undefined): Record<string, JsonValue> {
  return value !== null &&
    value !== undefined &&
    typeof value === "object" &&
    !Array.isArray(value)
    ? value
    : {};
}

function currentEnvironment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

function onlyValue(values: Iterable<string>): string | undefined {
  const unique = new Set(values);
  return unique.size === 1 ? unique.values().next().value : undefined;
}

/** 本来就不属于任何会话的通知（与 application/codex-global-state 的全局白名单一致，另加用量额度通知）。 */
const THREADLESS_NOTIFICATIONS = new Set([
  "configWarning",
  "remoteControl/status/changed",
  "skills/changed",
  "account/rateLimits/updated",
]);

/**
 * 审批以外的服务端请求：能直接答的就答（currentTime/read，新版模型的「当前时间」工具会用），
 * 其余明确回「不支持」。不回包的话 Codex 会一直等，回合卡住。事件仍照常记为 runtime.unknown。
 * 「不支持」按请求所属会话的语言写；认不出会话（`locale` 为 null）时写英文。
 */
async function answerServerRequest(
  connection: RpcConnection,
  id: JsonRpcId,
  method: string,
  locale: Locale | null,
): Promise<boolean> {
  if (method === "currentTime/read") {
    try {
      await connection.respond(id, { currentTimeAt: Math.floor(Date.now() / 1000) });
    } catch {
      // 连接已断：订阅循环会看到并按断线处理。
    }
    return true;
  }
  await answerWithError(connection, id, -32601, messagesFor(locale ?? "en").roomPrompt.runtime.unsupported(method));
  return false;
}

async function answerWithError(connection: RpcConnection, id: JsonRpcId, code: number, message: string): Promise<void> {
  try {
    await connection.respondError(id, code, message);
  } catch {
    // 连接已断：订阅循环会看到并按断线处理。
  }
}

/**
 * 回了「不支持」的请求在时间线上的说明（Codex 收到后会当作拒绝 / 失败，接着往下做）。
 * 这里只是英文兜底：前端按 code `unsupported-request` 与方法名渲染，分支与这里一致。
 */
function unsupportedRequestNotice(method: string): string {
  if (method === "item/tool/requestUserInput") {
    return "Codex asked you a question, but SuDuo can't answer it here yet, so it was skipped. Codex will keep going.";
  }
  if (method === "mcpServer/elicitation/request") {
    return "Codex asked you to confirm an MCP tool action, but SuDuo doesn't support this kind of confirmation yet, so it was declined for you. Codex will try another way.";
  }
  return "Codex sent a request SuDuo doesn't support yet, so it was skipped. Codex will keep going.";
}

/** 征求同意请求是 SuDuo 工具服务的工具调用确认吗（C1-2）：serverName = suduo 且 _meta.codex_approval_kind = mcp_tool_call。 */
function isSuDuoToolElicitation(params: JsonValue | undefined): boolean {
  const object = asRecord(params);
  return object["serverName"] === SUDUO_MCP_SERVER_NAME && asRecord(object["_meta"])["codex_approval_kind"] === "mcp_tool_call";
}

/** 对不上进行中的调用时，从英文说明里取工具名（`Allow the suduo MCP server to run tool "write_note"?`）。 */
function toolNameFromMessage(message: JsonValue | undefined): string | null {
  if (typeof message !== "string") return null;
  const match = /run tool "([^"]+)"/.exec(message);
  return match?.[1] ?? null;
}

/** 键排序后的 JSON（参数比对用）。 */
function canonicalJson(value: JsonValue): string {
  const normalize = (input: JsonValue): JsonValue => {
    if (Array.isArray(input)) return input.map(normalize);
    if (input !== null && typeof input === "object") {
      return Object.fromEntries(Object.keys(input).sort().map((key) => [key, normalize(input[key] as JsonValue)]));
    }
    return input;
  };
  return JSON.stringify(normalize(value));
}

interface PendingToolCall {
  callRef: string;
  connectionId: string;
  requestId: JsonRpcId;
  threadRef: ThreadRef;
}

/** 只在新建线程时下发；为空时不带这个实验字段，旧行为不变。 */
function dynamicToolsParam(
  tools: StartThreadInput["dynamicTools"],
): { dynamicTools?: JsonValue } {
  if (!tools || tools.length === 0) {
    return {};
  }
  return {
    dynamicTools: tools.map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
  };
}

/**
 * 线程级配置覆盖（Codex 深合并）：房间档关掉所有者的 MCP 与连接器；SuDuo 工具服务按 S0 实测的配置注入——
 * 带令牌的请求头、长工具超时（兜底确认会挂起等用户）、`default_tools_approval_mode = "writes"`（C1-2，ADR-0020：
 * 只读工具直接调，写工具调用前发征求同意请求，SuDuo 弹确认卡；只读标注由 SuDuo 在 tools/list 里重写）。
 * 两者都没有时不下发 config。
 */
export function threadConfig(
  roomOff: Record<string, JsonValue> | null,
  toolServer: RuntimeToolServer | null,
  /** 接入（A2）：用 SuDuo 保管的 Key 时的服务商表与上下文窗口（点号键，Codex 按配置路径合并）。 */
  access: Record<string, JsonValue> | null = null,
  /** 房间任务的权限配置（ADR-0026，`roomPermissionsConfig`）。 */
  roomPermissions: Record<string, JsonValue> | null = null,
): { config?: Record<string, JsonValue> } {
  if (roomOff === null && toolServer === null && access === null && roomPermissions === null) {
    return {};
  }
  const config: Record<string, JsonValue> = { ...(roomOff ?? {}), ...(access ?? {}), ...(roomPermissions ?? {}) };
  if (toolServer !== null) {
    const servers = config["mcp_servers"];
    config["mcp_servers"] = {
      ...(servers !== null && typeof servers === "object" && !Array.isArray(servers) ? servers : {}),
      [SUDUO_MCP_SERVER_NAME]: {
        enabled: true,
        url: toolServer.url,
        http_headers: { Authorization: `Bearer ${toolServer.token}` },
        tool_timeout_sec: toolServer.toolTimeoutSec,
        startup_timeout_sec: 20,
        default_tools_approval_mode: "writes",
      },
    };
  }
  return { config };
}

/** 房间任务的权限配置名：固定前缀 + 12 位随机（项目或用户配置猜不到，定义不了同名配置）。 */
export function newRoomPermissionProfile(): string {
  return ROOM_PERMISSION_PROFILE_PREFIX + randomBytes(9).toString("base64url").replace(/[-_]/g, "x").slice(0, 12);
}

/**
 * 房间任务的权限配置（ADR-0026 第 1 条，技术设计 4.9 / 12.1）：`:root` 可读、拒读清单里的目录与文件拒读（macOS 原路径与真实路径、
 * 不存在的也写；Linux / Windows 只写实际存在的真实路径）、
 * 网络开（ADR-0009「可联网」）。按线程经配置覆盖定义（config.toml 里写 `[permissions]` 而不写 `default_permissions` 会整份加载失败）。
 */
export function roomPermissionsConfig(
  profile: string,
  denied: { dirs: readonly string[]; files: readonly string[] },
  platform: NodeJS.Platform = process.platform,
): Record<string, JsonValue> {
  const filesystem: Record<string, JsonValue> = { ":root": "read" };
  // 按平台写（Linux 的 bubblewrap 只认实际存在的真实路径，见 codexDenyPathForms）。
  const forms = codexDenyPathForms(platform, denied);
  for (const path of [...forms.dirs, ...forms.files]) filesystem[path] = "deny";
  return { permissions: { [profile]: { filesystem, network: { enabled: true } } } };
}

/** 用 SuDuo 保管的 Key 且设了模型名时，全局默认模型换成它（推理强度的默认仍按 Codex 的配置与模型清单）。 */
function withAccessModel(defaults: CodexModelDefaults | null, model: string | null): CodexModelDefaults | null {
  if (model === null) return defaults;
  return {
    model,
    configuredEffort: defaults?.configuredEffort ?? null,
    modelDefaultEffort: (name) => defaults?.modelDefaultEffort(name) ?? null,
  };
}

/** 确认卡事件里的 approvalRef；不是确认卡为 null。 */
function approvalRefOf(event: RuntimeEventDraft): string | null {
  const payload = event.payload;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const ref = payload["approvalRef"];
  return typeof ref === "string" ? ref : null;
}

/** 异步备好的事件排队，并能叫醒正在等 Codex 下一条消息的循环（X4）。 */
export class LateEvents {
  private readonly items: RuntimeEventDraft[] = [];
  private wake: (() => void) | null = null;

  push(event: RuntimeEventDraft): void {
    this.items.push(event);
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  take(): RuntimeEventDraft[] {
    return this.items.splice(0);
  }

  /** 丢掉还没交出去的、符合条件的事件；丢了返回 true。 */
  discard(predicate: (event: RuntimeEventDraft) => boolean): boolean {
    const before = this.items.length;
    const kept = this.items.filter((event) => !predicate(event));
    this.items.splice(0, this.items.length, ...kept);
    return kept.length !== before;
  }

  /**
   * 下一次 push 时完成。每次等都新建一个、只叫醒最近的那一个（独立复核 H1）：共用一个直到 push 才换的话，每条 Codex 消息
   * 都在它上面挂一次 race 回调，连带消息本身一直留在内存里，长时间不出卡时只增不减。没用上的旧的没人引用，随即回收。
   * 只有一个等的人（消息循环），take 与 changed 在同一个同步段里，push 只在微任务里发生，不会漏叫醒。
   */
  changed(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.wake = resolve;
    });
  }
}

/**
 * Codex 的消息与异步备好的事件合成一条流：有备好的事件先交出去；否则等 Codex 的下一条消息或新备好的事件，谁先到交谁。
 * 正在等的那一次 next() 不丢：事件先到时下一轮接着等它。
 */
export async function* withLateEvents(messages: AsyncIterable<RpcInbound>, late: LateEvents): AsyncIterable<{ message: RpcInbound } | { event: RuntimeEventDraft }> {
  const iterator = messages[Symbol.asyncIterator]();
  let pending: Promise<IteratorResult<RpcInbound>> | null = null;
  try {
    for (;;) {
      const ready = late.take();
      if (ready.length > 0) {
        for (const event of ready) yield { event };
        continue;
      }
      pending ??= iterator.next();
      const outcome = await Promise.race([pending.then((result) => ({ result })), late.changed().then(() => null)]);
      if (outcome === null) continue;
      pending = null;
      if (outcome.result.done === true) return;
      yield { message: outcome.result.value };
    }
  } finally {
    // 不等：还有一次 next() 在等消息时，return() 要等它回来；中止信号会让它结束。
    void iterator.return?.();
  }
}
