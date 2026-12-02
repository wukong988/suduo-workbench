import {
  SUDUO_MCP_TOOL_TIMEOUT_SEC,
  type AgentRuntime,
  type JsonValue,
  type RuntimeRegistry as RuntimeRegistryContract,
  type RuntimeThread,
  type RuntimeToolServer,
  type RuntimeToolSpec,
  type StartThreadResult,
  type ThreadRef,
} from "@suduo/client-contracts";
import type { ToolTokenRegistry } from "../infrastructure/mcp/tool-tokens.js";
import { AgentNotReadyError } from "../infrastructure/runtime/agent-not-ready.js";
import type { SessionRecord } from "../infrastructure/db/repositories/session-repository.js";
import type { SessionThreadRecord } from "../infrastructure/db/repositories/session-thread-repository.js";
import { ApiError, IndeterminateOperationError } from "./api-error.js";
import { roomTaskParam, sessionRuntimeApprovalMode } from "./approval-mode-cap.js";
import { mcpToolName } from "./session-tools/catalog.js";
import {
  skillThreadParams,
  withSkillCatalog,
  withSkillToolNames,
  withSkillTools,
  type SessionSkillAssembly,
  type SkillMountAssembler,
} from "./capabilities/skill-mount.js";
import type { WorkspaceContext } from "./workspace-context.js";
import { prepareOutputDir, withOutputFilesRule } from "./output-files.js";

export class RuntimeSupervisor {
  private readonly readyThreads = new Set<string>();
  private readonly readiness = new Map<string, Promise<void>>();

  constructor(
    private readonly runtimes: RuntimeRegistryContract,
    private readonly approvalModeEnvironment: NodeJS.ProcessEnv = process.env,
    /**
     * SuDuo 本机 MCP 工具服务（ADR-0015）：令牌表与当前地址（本机服务还没监听时为 null）。
     * 不传时一律走 dynamicTools（测试与老调用方）。
     */
    private readonly toolServer: {
      tokens: ToolTokenRegistry;
      url: () => string | null;
      /**
       * 这个会话挂哪些「我的 MCP」（能力层一期 C1-2，能力编号）：建线程 / 续接签令牌时按当时的能力库算；
       * 房间会话由调用方给空（ADR-0009、R7）。不传 = 不挂。
       */
      capabilities?: (session: SessionRecord) => readonly string[];
    } | null = null,
    /**
     * 生成给人看的文件放 `.suduo/out/`（会话回答里生成文件与项目外路径可点击）：建线程 / 重建时开场说明追加这条，
     * 并先确保工作目录下有 `.suduo/`。不传时不加（测试与老调用方）。
     */
    private readonly options: { outputFiles?: boolean } = {},
  ) {}

  /**
   * 这次本机服务运行里，各会话最近一次建线程 / 续接时实际挂上的「我的 MCP」（能力编号；没挂为空数组）。会话信息据此显示
   * 「挂了什么」（C1-5a 复核）：令牌只在有工具时才签，光看令牌分不出「挂了 0 个」和「还没接上」。
   */
  private readonly mountedMcp = new Map<string, readonly string[]>();

  /** 这个会话最近一次建线程 / 续接时实际挂上的「我的 MCP」；这次运行里还没接上过为 null。 */
  mountedMcpFor(sessionId: string): readonly string[] | null {
    return this.mountedMcp.get(sessionId) ?? null;
  }

  /** SuDuo 托管的 Skills 按会话挂载（能力层 C1-3）；不接时不挂（测试与老调用方）。 */
  private skillMounts: SkillMountAssembler | null = null;

  setSkillMounts(skillMounts: SkillMountAssembler): void {
    this.skillMounts = skillMounts;
  }

  /**
   * 发消息前（C1-3 聚焦复核中 1）：按这个会话现在该挂的 Skill 与它的线程现有的逐个比对（不靠全局水位：建线程途中能力库变了、
   * 线程卸载了没续上的，都比得到），不一样就让运行时标为待重载（Codex 空闲时续接、Claude 下个回合重启查询）。
   * 返回被标为待重载的线程；出错只记日志，不拦发消息。
   */
  refreshSkills(session: SessionRecord): string[] {
    const mounts = this.skillMounts;
    if (mounts?.mountFor === undefined || typeof session.projectId !== "string") return [];
    try {
      const mount = mounts.mountFor(session);
      if (mount === undefined) return [];
      const mountFor = (sessionId: string) => (sessionId === session.id ? mount : undefined);
      return this.runtimes.list().flatMap((runtime) => runtime.refreshSkills?.(mountFor) ?? []);
    } catch (error) {
      console.warn(JSON.stringify({ event: "skills.refresh_failed", sessionId: session.id, message: error instanceof Error ? error.message : String(error) }));
      return [];
    }
  }

  /** 这次建线程 / 续接要挂的 Skills（按当时的能力库与项目启用组装；房间会话不挂）。 */
  /** `playbook`：重建线程时这一次开场按的档位（还没写进会话）；不给就按会话上记下的。 */
  private assembleSkills(session: SessionRecord, playbook?: string | null): SessionSkillAssembly | null {
    if (this.skillMounts === null || typeof session.projectId !== "string") return null;
    return this.skillMounts.assemble(session, playbook);
  }

  /**
   * 这次建线程用哪种工具通道（ADR-0015）：运行时支持且工具服务在线时签令牌走 MCP（令牌授予这份工具清单），
   * 否则沿用 dynamicTools。没有 SuDuo 工具（项目没关联等）但挂了「我的 MCP」（C1-2）时也签令牌走 MCP；
   * 两样都没有时什么都不挂。
   */
  private toolChannel(
    runtime: AgentRuntime,
    session: SessionRecord,
    dynamicTools: RuntimeToolSpec[] | undefined,
  ): { params: { toolServer?: RuntimeToolServer; dynamicTools?: RuntimeToolSpec[] }; mcpTools: string[] | null } {
    const toolNames = (dynamicTools ?? []).map((tool) => tool.name);
    const capabilityIds = runtime.supportsToolServer === true ? this.capabilityIds(session) : [];
    if (toolNames.length === 0 && capabilityIds.length === 0) {
      this.mountedMcp.set(session.id, []);
      return { params: dynamicTools === undefined ? {} : { dynamicTools }, mcpTools: null };
    }
    const toolServer = runtime.supportsToolServer === true ? this.issueToolServer(session, toolNames, capabilityIds) : null;
    if (toolServer === null) {
      this.mountedMcp.set(session.id, []);
      return { params: dynamicTools === undefined || dynamicTools.length === 0 ? {} : { dynamicTools }, mcpTools: null };
    }
    return { params: { toolServer }, mcpTools: toolNames };
  }

  private withOutputFiles(instructions: string | undefined, session: SessionRecord): string | undefined {
    return this.options.outputFiles === true ? withOutputFilesRule(instructions, session) : instructions;
  }

  private async prepareOutputFiles(workspace: WorkspaceContext, session: SessionRecord): Promise<void> {
    if (this.options.outputFiles === true) await prepareOutputDir(workspace.executionRoot, session);
  }

  /** 这个会话挂的「我的 MCP」（C1-2）：能力库读不出来不阻断开会话（技术设计 4.1），只是这次不挂。 */
  private capabilityIds(session: SessionRecord): readonly string[] {
    try {
      return this.toolServer?.capabilities?.(session) ?? [];
    } catch (error) {
      console.warn(JSON.stringify({ event: "launch.capabilities_failed", sessionId: session.id, message: error instanceof Error ? error.message : String(error) }));
      return [];
    }
  }

  /**
   * 工具服务在线时给会话签令牌（作废旧的）；没在监听时返回 null。令牌授予 SuDuo 自带工具与这时能力库里给这个会话挂的
   * 「我的 MCP」（C1-2：续接时按当时的能力库重新算）。
   */
  private issueToolServer(session: SessionRecord, toolNames: readonly string[], capabilityIds: readonly string[] = this.capabilityIds(session)): RuntimeToolServer | null {
    const url = this.toolServer?.url() ?? null;
    if (this.toolServer === null || url === null) {
      return null;
    }
    this.mountedMcp.set(session.id, [...capabilityIds]);
    return {
      url,
      token: this.toolServer.tokens.issue(session.id, toolNames, SUDUO_MCP_TOOL_TIMEOUT_SEC, capabilityIds),
      toolTimeoutSec: SUDUO_MCP_TOOL_TIMEOUT_SEC,
      tools: toolNames.map(mcpToolName),
    };
  }

  /**
   * 驱动这家 Agent 的运行时 id（ADR-0014）。没有注册（配置表里有、但这个版本还没接上它的通道，
   * 或 Agent 不存在）时报 400，让调用方说清楚是哪家 Agent 用不了。
   */
  runtimeIdForAgent(agentId: string): string {
    const runtime = this.runtimes.findByAgent(agentId);
    if (!runtime) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.agentUnavailable(agentId));
    }
    return runtime.runtimeId;
  }

  async createPrimaryThread(input: {
    runtimeId: string;
    session: SessionRecord;
    workspace: WorkspaceContext;
    /** 系统级业务指令（如需求卡）；仅新建 thread 需要。 */
    developerInstructions?: string;
    /** 挂到线程上的 SuDuo 工具（ADR-0008）；仅新建 thread 需要，续接时 Codex 自己恢复。 */
    dynamicTools?: RuntimeToolSpec[];
  }): Promise<StartThreadResult> {
    const runtime = this.getRuntime(input.runtimeId);
    // Skills（C1-3）：Codex / Claude 原生挂；ACP 降级为 skill_list / skill_read 两个 SuDuo 工具 + 开场目录。
    const skills = this.assembleSkills(input.session);
    const tools = this.toolChannel(runtime, input.session, withSkillTools(input.dynamicTools, skills, input.session.locale));
    const developerInstructions = withSkillCatalog(this.withOutputFiles(input.developerInstructions, input.session), skills, input.session.locale);
    await this.prepareOutputFiles(input.workspace, input.session);
    try {
      const started = await runtime.startThread({
        mode: "create",
        sessionId: input.session.id,
        projectRoot: input.workspace.executionRoot,
        workspaceRoots: [input.workspace.executionRoot],
        approvalMode: sessionRuntimeApprovalMode(input.session, this.approvalModeEnvironment),
        ...roomTaskParam(input.session),
        ...(developerInstructions === undefined ? {} : { developerInstructions }),
        ...tools.params,
        ...skillThreadParams(skills),
      });
      return tools.mcpTools === null ? started : markToolChannel(started, tools.mcpTools);
    } catch (error) {
      if (error instanceof AgentNotReadyError) {
        throw agentNotReady(error);
      }
      throw new IndeterminateOperationError(
        (t) => t.session.threadCreateIndeterminate,
        { cause: error },
      );
    }
  }

  async ensureReady(input: {
    session: SessionRecord;
    workspace: WorkspaceContext;
    binding: SessionThreadRecord;
  }): Promise<void> {
    const key = threadKey(input.binding.threadRef.runtimeId, input.binding.threadRef.threadId);
    if (this.readyThreads.has(key)) {
      if (!this.unloadedInRuntime(input.binding.threadRef)) {
        return;
      }
      // 运行时自己换了连接（Codex 接入变了换 app-server）：这个线程不在新连接上，重新续接。
      this.readyThreads.delete(key);
    }
    const existing = this.readiness.get(key);
    if (existing) {
      await existing;
      return;
    }
    const operation = this.resume(input, key);
    this.readiness.set(key, operation);
    try {
      await operation;
    } finally {
      this.readiness.delete(key);
    }
  }

  /**
   * ensureReady 的自愈版：resume 失败（rollout 缺失/损坏）时重建全新 thread。
   * 返回 null=原 thread 可用；返回 StartThreadResult=已重建，调用方负责改绑与入账。
   * 重建也失败则抛出原始 resume 错误（说明 runtime 本身不可用）。
   */
  async ensureReadyOrRebuild(input: {
    session: SessionRecord;
    workspace: WorkspaceContext;
    binding: SessionThreadRecord;
    /**
     * 重建是全新 thread（历史丢失），需求会话要重新给需求卡与工具。只在真的要重建时
     * 才调用（生成需求卡要查远程）。
     */
    rebuildSetup?: () => Promise<{ developerInstructions?: string; dynamicTools?: RuntimeToolSpec[]; opening?: { playbook?: string | null } } | null>;
  }): Promise<StartThreadResult | null> {
    // 先让运行时换掉过期的连接，再做就绪检查：换下来的线程在这里续接，续接失败（如从没跑过回合、Codex 没有会话记录）
    // 就走下面的重建，而不是到开回合时才失败。换连接出错不在这里报，留给续接与开回合。
    await this.prepareTurn(input.binding.threadRef);
    // 这个会话的 Skill 清单与线程现有的不一样：标为待重载，下面的就绪检查里续接（C1-3 复核）。
    // 还没开过口的会话（没消息 = Codex 没有会话记录，卸载后续接不上）直接重建（聚焦复核低 1）。
    const staleSkills = this.refreshSkills(input.session);
    const rebuildForSkills = (input.session.lastMessageSeq ?? null) === null && staleSkills.includes(input.binding.threadRef.threadId);
    const key = threadKey(input.binding.threadRef.runtimeId, input.binding.threadRef.threadId);
    const swappedOut = this.readyThreads.has(key) && this.unloadedInRuntime(input.binding.threadRef);
    try {
      if (rebuildForSkills) throw new SkillsChangedBeforeFirstTurn();
      await this.ensureReady(input);
      return null;
    } catch (resumeError) {
      // 运行时自己换了连接（接入变了）才要重新续接的线程：只有 Agent 那边确实没有它的记录（从没跑过回合，
      // 或报「no rollout found」）才重建；冷启动超时、读配置失败这类一时的错误照实报出、保留原绑定，
      // 下一条消息再续接，不为一次失败丢掉 Agent 的上下文（第四轮复核）。
      if (swappedOut && (input.session.lastMessageSeq ?? null) !== null && !missingAgentRecord(resumeError)) {
        throw resumeError;
      }
      let rebuilt: StartThreadResult;
      try {
        const setup = (await input.rebuildSetup?.().catch(() => null)) ?? null;
        const runtime = this.getRuntime(input.binding.threadRef.runtimeId);
        // 内置的流程 Skill 按这一次重建的开场来挂（工作方式的档位随这一次的开场清单带着，还没写进会话）。
        const skills = this.assembleSkills(input.session, setup?.opening?.playbook);
        const tools = this.toolChannel(runtime, input.session, withSkillTools(setup?.dynamicTools, skills, input.session.locale));
        const developerInstructions = withSkillCatalog(this.withOutputFiles(setup?.developerInstructions, input.session), skills, input.session.locale);
        await this.prepareOutputFiles(input.workspace, input.session);
        rebuilt = await runtime.startThread({
          mode: "create",
          sessionId: input.session.id,
          projectRoot: input.workspace.executionRoot,
          workspaceRoots: [input.workspace.executionRoot],
          approvalMode: sessionRuntimeApprovalMode(input.session, this.approvalModeEnvironment),
          ...roomTaskParam(input.session),
          ...(developerInstructions === undefined ? {} : { developerInstructions }),
          ...tools.params,
          ...skillThreadParams(skills),
        });
        if (tools.mcpTools !== null) {
          rebuilt = markToolChannel(rebuilt, tools.mcpTools);
        }
      } catch {
        // 为了换 Skill 清单才重建、却建不起来：照旧用原来的线程。
        if (resumeError instanceof SkillsChangedBeforeFirstTurn) {
          await this.ensureReady(input);
          return null;
        }
        throw resumeError;
      }
      this.markReady(rebuilt);
      return rebuilt;
    }
  }

  markReady(result: StartThreadResult): void {
    for (const thread of result.threads) {
      this.readyThreads.add(
        threadKey(thread.threadRef.runtimeId, thread.threadRef.threadId),
      );
    }
  }

  markUnavailable(runtimeId: string): void {
    for (const key of [...this.readyThreads]) {
      if (key.startsWith(runtimeId + ":")) {
        this.readyThreads.delete(key);
      }
    }
  }

  /** 会话在运行中或空闲时改了确认方式：立即通知对应运行时同步内存档位与在线会话模式。 */
  async syncApprovalMode(session: SessionRecord, binding: SessionThreadRecord | null): Promise<void> {
    if (binding === null || session.kind === "room_task") return;
    let runtime: AgentRuntime;
    try {
      runtime = this.runtimes.get(binding.threadRef.runtimeId);
    } catch {
      return;
    }
    if (runtime.setApprovalMode === undefined) return;
    const approvalMode = sessionRuntimeApprovalMode(session, this.approvalModeEnvironment);
    await Promise.resolve(runtime.setApprovalMode({ threadRef: binding.threadRef, approvalMode })).catch((error: unknown) => {
      console.warn(
        JSON.stringify({
          event: "runtime.approval_mode_sync_failed",
          sessionId: session.id,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    });
  }

  private async prepareTurn(threadRef: ThreadRef): Promise<void> {
    let runtime: AgentRuntime;
    try {
      runtime = this.runtimes.get(threadRef.runtimeId);
    } catch {
      return;
    }
    await runtime.prepareTurn?.(threadRef).catch(() => undefined);
  }

  private unloadedInRuntime(threadRef: ThreadRef): boolean {
    try {
      return this.runtimes.get(threadRef.runtimeId).isThreadLoaded?.(threadRef) === false;
    } catch {
      return false;
    }
  }

  private getRuntime(runtimeId: string) {
    try {
      return this.runtimes.get(runtimeId);
    } catch (error) {
      throw new ApiError(
        503,
        "RUNTIME_UNAVAILABLE",
        (t) => t.session.runtimeUnavailable(runtimeId),
        undefined,
        { cause: error },
      );
    }
  }

  private async resume(
    input: {
      session: SessionRecord;
      workspace: WorkspaceContext;
      binding: SessionThreadRecord;
    },
    key: string,
  ): Promise<void> {
    const runtime = this.getRuntime(input.binding.threadRef.runtimeId);
    // Skills 每次续接都重新组装（C1-3）：建线程以后装的、在这个项目里关掉的，续接时跟上。
    const skills = this.assembleSkills(input.session);
    // 用 MCP 的线程续接时按记下的工具清单重签令牌并重新注入（ADR-0015）；老线程的 dynamicTools 由 Codex 自己恢复。
    const toolNames = withSkillToolNames(toolServerTools(input.binding.metadata), skills);
    const toolServer = toolNames === null ? null : this.issueToolServer(input.session, toolNames);
    // 建线程时没走工具通道的线程，续接也不补（我的 MCP 要到新会话才有，已知限制）：记为挂了 0 个。
    if (toolNames === null) this.mountedMcp.set(input.session.id, []);
    if (toolNames !== null && toolServer === null) {
      // 工具服务还没在监听：现在续接会挂不上工具，而续接过的线程之后不会再续接。先不续接、不记为就绪，
      // 下次用到时再来（不抛错：抛错会让发消息那条路改为重建线程、丢掉历史）。
      return;
    }
    // 说明不进 Agent 自己会话记录的运行时（Claude 的系统提示追加）把说明记在线程元数据里，续接时带回去。
    const instructions = recordedInstructions(input.binding.metadata);
    try {
      await runtime.startThread({
        mode: "resume",
        sessionId: input.session.id,
        threadRef: input.binding.threadRef,
        projectRoot: input.workspace.executionRoot,
        workspaceRoots: [input.workspace.executionRoot],
        approvalMode: sessionRuntimeApprovalMode(input.session, this.approvalModeEnvironment),
        ...roomTaskParam(input.session),
        ...(toolServer === null ? {} : { toolServer }),
        hasHistory: (input.session.lastMessageSeq ?? null) !== null,
        ...(instructions === null ? {} : { developerInstructions: instructions }),
        ...skillThreadParams(skills),
      });
      this.readyThreads.add(key);
    } catch (error) {
      throw new IndeterminateOperationError((t) => t.session.threadResumeFailed, {
        cause: error,
      });
    }
  }
}

/** 还没开过口的会话，挂的 Skill 变了：不续接（续接不上），直接重建（C1-3 聚焦复核）。 */
class SkillsChangedBeforeFirstTurn extends Error {
  constructor() {
    super("skills changed before the first turn");
  }
}

function threadKey(runtimeId: string, threadId: string): string {
  return runtimeId + ":" + threadId;
}

/** 续接失败是因为 Agent 那边没有这个线程的记录（Codex：从没跑过回合的线程不写会话记录，换 app-server 后续接报这句）。 */
function missingAgentRecord(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current instanceof Error && depth < 5; current = current.cause, depth += 1) {
    if (/no rollout found/i.test(current.message)) return true;
  }
  return false;
}

/**
 * 线程元数据里记下「用 SuDuo MCP 工具服务」与这个线程的工具清单，续接时据此重签令牌
 * （相当于 Codex 把 dynamicTools 存在线程里）。老线程没有这个标记。
 */
const TOOL_CHANNEL_KEY = "suDuoToolChannel";
const TOOL_NAMES_KEY = "suDuoTools";

/** 线程用 MCP 工具服务时返回它的工具清单，否则 null。 */
export function toolServerTools(metadata: JsonValue): string[] | null {
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata) || metadata[TOOL_CHANNEL_KEY] !== "mcp") {
    return null;
  }
  const names = metadata[TOOL_NAMES_KEY];
  return Array.isArray(names)
    ? withRoomReadTool(withAcceptanceTools(names.filter((name): name is string => typeof name === "string")))
    : null;
}

/**
 * 升级前建的主会话，记下的工具清单里有委派、没有验收（主理与执行 4.4）：续接时补上，不然委派做完叫它下结论、它却没有这个工具。
 */
function withAcceptanceTools(names: string[]): string[] {
  if (!names.includes("suduo_delegate_start")) return names;
  return [
    ...names,
    ...["suduo_delegate_verdict", "suduo_agent_profile_read", "suduo_agent_profile_update", "suduo_delegate_list", "suduo_delegate_diff"].filter((name) => !names.includes(name)),
  ];
}

/**
 * 升级前建的会话，记下的工具清单里有跨会话读取、没有读讨论（讨论与会话互通 S2，技术设计 6.2）：续接时补上 `suduo_room_read`。
 */
function withRoomReadTool(names: string[]): string[] {
  if (!names.includes("suduo_session_read") || names.includes("suduo_room_read")) return names;
  return [...names, "suduo_room_read"];
}

/** 运行时记在线程元数据里的 SuDuo 说明（Claude 运行时用 suDuoInstructions 键）。 */
function recordedInstructions(metadata: JsonValue): string | null {
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const value = metadata["suDuoInstructions"];
  return typeof value === "string" && value !== "" ? value : null;
}

export function usesToolServer(metadata: JsonValue): boolean {
  return toolServerTools(metadata) !== null;
}

function markToolChannel(result: StartThreadResult, toolNames: string[]): StartThreadResult {
  const mark = (thread: RuntimeThread): RuntimeThread => ({
    ...thread,
    metadata: {
      ...(thread.metadata !== null && typeof thread.metadata === "object" && !Array.isArray(thread.metadata) ? thread.metadata : {}),
      [TOOL_CHANNEL_KEY]: "mcp",
      [TOOL_NAMES_KEY]: toolNames,
    },
  });
  const primaryId = result.primaryThread.threadRef.threadId;
  return {
    primaryThread: mark(result.primaryThread),
    threads: result.threads.map((thread) => (thread.threadRef.threadId === primaryId ? mark(thread) : thread)),
  };
}

/** Agent 没装或没登录：400 说明原因（前置条件不满足），details 带 agentId 与 reason 给界面做修复入口。 */
export function agentNotReady(error: AgentNotReadyError): ApiError {
  return new ApiError(
    400,
    "AGENT_NOT_READY",
    (t) => (error.reason === "auth_required" ? t.session.agentAuthRequired(error.agentName) : t.session.agentNotInstalled(error.agentName)),
    { agentId: error.agentId, reason: error.reason },
    { cause: error },
  );
}
