import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type {
  AgentActionDto,
  AgentDto,
  AgentEffectiveSource,
  AgentFolderTrustDto,
  AgentListDto,
  AgentSettingsDto,
  AgentStatus,
  AgentStatusReasonCode,
  CodexAccountDto,
  SaveWorkModePresetRequest,
  SetDefaultWorkModeRequest,
  UpdateAgentSettingsRequest,
  WorkModePresetsDto,
} from "@suduo/client-contracts";
import { isReasoningEffort, ROOM_SHAREABLE_AGENT_IDS, SUDUO_KEY_AGENT_IDS } from "@suduo/client-contracts";
import { ApiError, type ErrorText } from "../api-error.js";
import type { ServerMessages } from "../../i18n/messages/index.js";
import { agentKeyRef, maskSecret } from "../secrets/local-secret-store.js";
import { AGENT_CATALOG, type AgentDescriptor, isVerifiedVersion, validateAgentCatalog } from "./catalog.js";
import { agentChildEnv, execAgentCommand, type AgentExec } from "./agent-exec.js";
import { geminiFolderTrust } from "./folder-trust.js";
import type { AgentSettingsStore } from "./agent-settings-store.js";
import { isModelName } from "./agent-models.js";
import { resolveExecutable, type ResolveExecutableOptions } from "./resolver.js";

/** Node 写的 CLI 冷启动慢，八家并行检测时更慢（OpenCode 冷启动单跑就要 3 秒）。 */
const VERSION_TIMEOUT_MS = 20_000;
const AUTH_TIMEOUT_MS = 12_000;
/** 检测结果缓存：成功 10 分钟、不成功 1 分钟（技术设计 4.6）。 */
const READY_TTL_MS = 10 * 60_000;
const NOT_READY_TTL_MS = 60_000;

export interface AgentCatalogServiceOptions {
  store: AgentSettingsStore;
  /** 随 SuDuo 捆绑的 Codex 可执行文件。 */
  codexBin: string;
  catalog?: readonly AgentDescriptor[];
  exec?: AgentExec;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => number;
  resolve?: (names: readonly string[], options: ResolveExecutableOptions) => string | null;
  /** SuDuo 保管的 Key（A2，ADR-0018）；不给时视为都没有 Key（旧的测试工厂）。 */
  secrets?: AgentSecretStore;
  /**
   * Codex 自己的登录（`account/read`，与 /api/v1/codex/account 同源）：就绪判断与生效来源都看它（A3，D-T2）。
   * 每次读要起一个临时 app-server，所以只在检测时读一次，结果随检测缓存（就绪 10 分钟、未就绪 1 分钟）。
   * 不给时（旧的测试工厂）Codex 视为就绪、来源 unknown。
   */
  codexAccount?: () => Promise<Pick<CodexAccountDto, "mode" | "requiresOpenaiAuth">>;
  /** Gemini 目录信任的读取（测试注入；默认读 Gemini 自己的 trustedFolders.json）。 */
  folderTrust?: (agentId: string, path: string) => AgentFolderTrustDto["state"];
}

/** 本机 Key 存储里这里用到的几个方法（application/secrets/local-secret-store.ts）。 */
export interface AgentSecretStore {
  get(ref: string): string | null;
  set(ref: string, value: string): void;
  delete(ref: string): void;
}

const NO_SECRETS: AgentSecretStore = { get: () => null, set: () => undefined, delete: () => undefined };

interface CachedStatus {
  dto: AgentDto;
  expiresAt: number;
}

/**
 * 本机 Agent 的列表、检测与设置（多 Agent S1，ADR-0014 / ADR-0016）。
 * 只用各家 CLI 自己的命令判断版本与登录状态，不读任何凭据文件。
 */
export class AgentCatalogService {
  private readonly catalog: readonly AgentDescriptor[];
  private readonly exec: AgentExec;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly resolve: (names: readonly string[], options: ResolveExecutableOptions) => string | null;
  private readonly cache = new Map<string, CachedStatus>();
  private readonly inflight = new Map<string, { epoch: number; check: Promise<AgentDto> }>();
  /**
   * 每家一个代次（A3 复核）：作废缓存（forget、改接入、强制重新检测）时加一。之前开始的检测回来时代次已变，
   * 结果照样回给等它的人，但不写缓存，也不再被后来的请求复用（免得登录前开始的检测把「需要登录」又写回去）。
   */
  private readonly epochs = new Map<string, number>();
  private readonly authFailures = new Set<string>();
  private readonly settingsListeners = new Set<() => void>();
  private readonly secrets: AgentSecretStore;

  constructor(private readonly options: AgentCatalogServiceOptions) {
    this.secrets = options.secrets ?? NO_SECRETS;
    this.catalog = options.catalog ?? AGENT_CATALOG;
    validateAgentCatalog(this.catalog);
    this.exec = options.exec ?? execAgentCommand;
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? Date.now;
    this.resolve = options.resolve ?? resolveExecutable;
  }

  descriptor(agentId: string): AgentDescriptor {
    const descriptor = this.catalog.find((agent) => agent.id === agentId);
    if (!descriptor) {
      throw new ApiError(404, "NOT_FOUND", (t) => t.http.agentNotFound(agentId));
    }
    return descriptor;
  }

  async list(): Promise<AgentListDto> {
    const agents = await Promise.all(this.catalog.map((descriptor) => this.status(descriptor, false)));
    return { defaultAgentId: this.options.store.defaultAgentId(), agents: agents.map((dto) => this.withSource(dto)) };
  }

  /**
   * 不等检测：有缓存给缓存，没有的标「检测中」并在后台开始检测（八家并行检测要好几秒，Node 写的 CLI 启动慢）。
   * 界面先出列表，再轮询把状态补上。
   */
  listNow(): AgentListDto {
    const agents = this.catalog.map((descriptor) => {
      const cached = this.cache.get(descriptor.id);
      if (cached !== undefined && cached.expiresAt > this.now()) {
        return this.withSource(cached.dto);
      }
      void this.status(descriptor, false).catch(() => undefined);
      return this.withSource(cached?.dto ?? this.placeholder(descriptor));
    });
    return { defaultAgentId: this.options.store.defaultAgentId(), agents };
  }

  /**
   * 生效来源在回给界面时定：用 SuDuo 保管的 Key 优先（改接入不用等检测缓存过期）；否则用检测时的结果
   * （Codex 读 `account/read`，ChatGPT 登录或退出时检测缓存会作废；其他家用 `claude auth status` 等）。
   */
  private withSource(dto: AgentDto): AgentDto {
    const source: AgentEffectiveSource = this.usesSuDuoKey(dto.id)
      ? "suduo_key"
      : dto.effectiveSource === "suduo_key"
        ? "unknown"
        : dto.effectiveSource;
    return source === dto.effectiveSource ? dto : { ...dto, effectiveSource: source };
  }

  private placeholder(descriptor: AgentDescriptor): AgentDto {
    const setting = this.options.store.entry(descriptor.id);
    return {
      id: descriptor.id,
      displayName: descriptor.displayName,
      vendor: descriptor.vendor,
      channel: descriptor.channel,
      bundled: descriptor.bundled,
      runtimeAvailable: descriptor.runtimeAvailable,
      enabled: setting.enabled,
      status: "checking",
      reasonCode: null,
      reasonDetail: null,
      version: null,
      minVersion: descriptor.minVersion,
      verifiedVersions: [...descriptor.verifiedVersions],
      versionVerified: null,
      executablePath: null,
      actions: [],
      capabilities: [...descriptor.capabilities],
      readOnlyCapable: descriptor.readOnlyCapable,
      roomShareable: isRoomShareable(descriptor),
      homepageUrl: descriptor.homepageUrl,
      termsUrl: descriptor.termsUrl,
      checkedAt: null,
      effectiveSource: this.usesSuDuoKey(descriptor.id) ? "suduo_key" : "unknown",
    };
  }

  /** 这家 Agent 现在用不用 SuDuo 保管的 Key：选了 suduo_key 且 Key 在（与 launch-access.ts 同一判定）。 */
  usesSuDuoKey(agentId: string): boolean {
    return this.options.store.entry(agentId).access === "suduo_key" && this.secrets.get(agentKeyRef(agentId)) !== null;
  }

  /**
   * 这家 Agent 能不能在讨论里替别人执行（多 Agent S6，ADR-0009 只读红线）：SuDuo 接上了、做得到只读、没在设置里停用。
   * 能返回 null，不能返回原因。登记、执行房间任务前都按它判断（配置表以后改了，老设备文件里的种类也跟着失效）。
   */
  roomAgentProblem(agentId: string): ErrorText | null {
    const descriptor = this.catalog.find((agent) => agent.id === agentId);
    if (descriptor === undefined || !descriptor.runtimeAvailable) return (t) => t.room.agentUnsupported(agentId);
    if (!descriptor.readOnlyCapable) return (t) => t.room.agentNotReadOnly(descriptor.displayName);
    // ADR-0026 R4：做不到「讨论里的任务读不到 SuDuo 数据目录、Agent 的登录文件与会话记录」的不共享、不执行（按白名单）。
    if (!isRoomShareable(descriptor)) return (t) => t.room.agentCannotHideData(descriptor.displayName);
    if (!this.options.store.entry(agentId).enabled) return (t) => t.room.agentDisabled(descriptor.displayName);
    return null;
  }

  /** 能不能把任务委派给这家（多 Agent 协作 S8）：SuDuo 接上了、没在设置里停用。能返回 null。没装、没登录在建子会话时报。 */
  delegationProblem(agentId: string): ErrorText | null {
    const descriptor = this.catalog.find((agent) => agent.id === agentId);
    if (descriptor === undefined || !descriptor.runtimeAvailable) return (t) => t.delegation.reply.agentUnavailable(agentId);
    if (!this.options.store.entry(agentId).enabled) return (t) => t.delegation.reply.agentDisabled(descriptor.displayName);
    return null;
  }

  /** 这家 Agent 能不能做本机交叉评审：本机评审改为继承常规档位 + 提示词只读约束，所有能委派的可用 Agent 均可参与。 */
  reviewProblem(agentId: string): ErrorText | null {
    return this.delegationProblem(agentId);
  }

  /** 重新检测（用户登录后点的）：之前运行中记下的登录失败也一并放下，下次用到时再确认。 */
  async recheck(agentId: string): Promise<AgentDto> {
    this.authFailures.delete(agentId);
    return this.withSource(await this.status(this.descriptor(agentId), true));
  }

  settings(): AgentSettingsDto {
    return {
      defaultAgentId: this.options.store.defaultAgentId(),
      agents: this.catalog.map((agent) => {
        const entry = this.options.store.entry(agent.id);
        const key = this.secrets.get(agentKeyRef(agent.id));
        return {
          id: agent.id,
          enabled: entry.enabled,
          binOverride: entry.binOverride,
          access: entry.access,
          baseUrl: entry.baseUrl,
          // 读回只给掩码（ADR-0018 第 2 条）。
          keyMasked: key === null ? null : maskSecret(key),
          model: entry.model,
          contextWindow: entry.contextWindow,
          defaults: this.options.store.defaults(agent.id),
        };
      }),
    };
  }

  /**
   * 保存 SuDuo 保管的 Key（只写；A2）。只做输入校验（这家支持、Key 像个 Key），不做并发守卫（ADR-0004）。
   * 之后启动或续接的会话用新 Key；这家的检测缓存作废（生效来源跟着变）。
   */
  setKey(agentId: string, key: unknown): AgentSettingsDto {
    const descriptor = this.descriptor(agentId);
    requireSuDuoKeySupport(descriptor);
    this.secrets.set(agentKeyRef(agentId), requireKey(key));
    this.accessChanged(agentId);
    return this.settings();
  }

  deleteKey(agentId: string): AgentSettingsDto {
    this.descriptor(agentId);
    this.secrets.delete(agentKeyRef(agentId));
    this.accessChanged(agentId);
    return this.settings();
  }

  /** 这家 Agent 现在的检测结果（有没过期的缓存就用缓存）。 */
  async agentStatus(agentId: string): Promise<AgentDto> {
    return this.withSource(await this.status(this.descriptor(agentId), false));
  }

  /**
   * 丢掉这家的检测缓存（Codex 的 ChatGPT 登录成功、退出登录、0.11.0 遗留配置还原后），下次用到时重新检测。
   * 还在跑的检测作废（代次加一）：它回来时不写缓存。
   */
  forget(agentId: string): void {
    this.epochs.set(agentId, this.epochOf(agentId) + 1);
    this.cache.delete(agentId);
    this.inflight.delete(agentId);
  }

  private epochOf(agentId: string): number {
    return this.epochs.get(agentId) ?? 0;
  }

  /**
   * 这个目录有没有被这家 Agent 信任（A3，需求 4.5 额外检查）：目前只有 Gemini CLI 查（没信任的目录里它不连 SuDuo 的工具）。
   * 只读 Gemini 自己的信任清单，SuDuo 不替用户信任。不查的 Agent 为 not_applicable。
   */
  folderTrust(agentId: string, path: unknown): AgentFolderTrustDto {
    const descriptor = this.descriptor(agentId);
    if (typeof path !== "string" || !isAbsolute(path)) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.agentTrustPathInvalid);
    }
    if (descriptor.trustCheck !== "gemini") return { state: "not_applicable" };
    const read = this.options.folderTrust ?? (() => geminiFolderTrust(path, { env: agentChildEnv(this.env), platform: this.platform }));
    return { state: read(agentId, path) };
  }

  private accessChanged(agentId: string): void {
    this.forget(agentId);
    for (const listener of this.settingsListeners) listener();
  }

  /** 这家 Agent 的默认模型与推理强度（A4）；没设为 null。 */
  modelDefaults(agentId: string): { model: string | null; effort: string | null } {
    return this.options.store.defaults(agentId);
  }

  updateSettings(input: UpdateAgentSettingsRequest): AgentSettingsDto {
    if (input.defaultAgentId !== undefined) {
      this.descriptor(input.defaultAgentId);
    }
    for (const change of input.agents ?? []) {
      this.descriptor(change.id);
      if (change.enabled !== undefined && typeof change.enabled !== "boolean") {
        throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.mustBeBoolean("enabled"));
      }
      if (change.binOverride !== undefined && change.binOverride !== null && typeof change.binOverride !== "string") {
        throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.agentBinOverrideInvalid);
      }
      validateModelDefaults(change.defaults);
    }
    // 接入方式与地址（A2）：只做输入校验，整理成要存的值（空串 = 不设）。
    const agents = input.agents?.map((change) => normalizeAccessChange(this.descriptor(change.id), change));
    this.options.store.update({ ...input, ...(agents === undefined ? {} : { agents }) });
    for (const change of input.agents ?? []) {
      this.forget(change.id);
    }
    for (const listener of this.settingsListeners) listener();
    return this.settings();
  }

  /** 分工组合列表与默认分工（分工组合需求 R1）：不过滤 catalog 里已不存在的 Agent id，原样返回。 */
  workModePresets(): WorkModePresetsDto {
    return {
      presets: this.options.store.workModePresets().map(({ id, name, leadAgentId, workerAgentIds }) => ({
        id,
        name,
        leadAgentId,
        workerAgentIds,
      })),
      defaultPresetId: this.options.store.defaultWorkModePresetId(),
    };
  }

  /** 新建分工组合（R1）；不检查 Agent 是否安装或就绪，不做并发守卫（ADR-0004）。 */
  createWorkModePreset(input: SaveWorkModePresetRequest): WorkModePresetsDto {
    const normalized = this.normalizeWorkModePresetInput(input);
    this.options.store.saveWorkModePreset({
      id: randomUUID(),
      ...normalized,
      createdAt: this.now(),
    });
    return this.workModePresets();
  }

  /** 修改分工组合（R1）；id 不存在报 404。 */
  updateWorkModePreset(presetId: string, input: SaveWorkModePresetRequest): WorkModePresetsDto {
    const existing = this.options.store.workModePresets().find((item) => item.id === presetId);
    if (existing === undefined) {
      throw new ApiError(404, "NOT_FOUND", (t) => t.http.workModePresetNotFound);
    }
    const normalized = this.normalizeWorkModePresetInput(input);
    this.options.store.saveWorkModePreset({
      id: presetId,
      ...normalized,
      createdAt: existing.createdAt,
    });
    return this.workModePresets();
  }

  /** 删除分工组合（R1）；不存在也照常返回；删到默认组合时默认清回 null。 */
  deleteWorkModePreset(presetId: string): WorkModePresetsDto {
    this.options.store.deleteWorkModePreset(presetId);
    return this.workModePresets();
  }

  /** 设置默认分工（R1）：null 表示单独做，或指定已有组合的 id。 */
  setDefaultWorkMode(input: SetDefaultWorkModeRequest): WorkModePresetsDto {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
    }
    const presetId = (input as { presetId?: unknown }).presetId;
    if (presetId === null) {
      this.options.store.setDefaultWorkModePresetId(null);
      return this.workModePresets();
    }
    if (typeof presetId !== "string" || !this.options.store.workModePresets().some((item) => item.id === presetId)) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.workModePresetNotFound);
    }
    this.options.store.setDefaultWorkModePresetId(presetId);
    return this.workModePresets();
  }

  private hasAgent(agentId: string): boolean {
    return this.catalog.some((agent) => agent.id === agentId);
  }

  private normalizeWorkModePresetInput(input: unknown): { name: string; leadAgentId: string; workerAgentIds: string[] } {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
    }
    const record = input as Record<string, unknown>;
    const leadAgentId = record["leadAgentId"];
    if (typeof leadAgentId !== "string" || !this.hasAgent(leadAgentId)) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.workModePresetLeadInvalid);
    }
    const rawWorkers = record["workerAgentIds"];
    if (!Array.isArray(rawWorkers) || !rawWorkers.every((item): item is string => typeof item === "string")) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.workModePresetWorkersInvalid);
    }
    const workerAgentIds: string[] = [];
    const seen = new Set<string>();
    for (const workerId of rawWorkers) {
      if (workerId === leadAgentId || seen.has(workerId)) continue;
      if (!this.hasAgent(workerId)) {
        throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.workModePresetWorkersInvalid);
      }
      seen.add(workerId);
      workerAgentIds.push(workerId);
    }
    if (workerAgentIds.length === 0) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.workModePresetWorkersInvalid);
    }
    const rawName = record["name"];
    if (rawName !== undefined && typeof rawName !== "string") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.config.mustBeString("name"));
    }
    const name = rawName === undefined ? "" : Array.from(rawName.trim()).slice(0, 60).join("");
    return { name, leadAgentId, workerAgentIds };
  }

  /** 设置改了（启用、接入方式、默认模型等）。 */
  onSettingsChanged(listener: () => void): () => void {
    this.settingsListeners.add(listener);
    return () => this.settingsListeners.delete(listener);
  }

  /** 官方登录命令（ADR-0016：登录由用户在官方流程里完成）。 */
  loginCommand(agentId: string): string {
    const descriptor = this.descriptor(agentId);
    if (descriptor.loginCommand === null) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.agentLoginUnsupported(descriptor.displayName));
    }
    return descriptor.loginCommand;
  }

  /** 运行时发现鉴权失败时调用：把状态回灌为「需要登录」，不用等缓存过期。 */
  /**
   * 运行中 Agent 报了需要登录：记下来，直到它下次正常开出会话、或用户登录后点「重新检测」。
   * ACP 的登录状态没有不留痕迹的检查办法（检查要建会话），只能这样在用到时确认。
   */
  markAuthRequired(agentId: string): void {
    this.authFailures.add(agentId);
    const cached = this.cache.get(agentId);
    // 之前开始的检测作废（代次加一），免得它回来时把「已就绪」写回去。
    this.forget(agentId);
    if (!cached) {
      return;
    }
    const dto: AgentDto = {
      ...cached.dto,
      status: "auth_required",
      reasonCode: "not_logged_in",
      reasonDetail: null,
      checkedAt: this.now(),
    };
    dto.actions = this.actionsFor(this.descriptor(agentId), dto.status);
    this.cache.set(agentId, { dto, expiresAt: this.now() + NOT_READY_TTL_MS });
  }

  /** Agent 正常开出了会话：之前记的「需要登录」作废。 */
  markAuthOk(agentId: string): void {
    if (!this.authFailures.delete(agentId)) {
      return;
    }
    this.forget(agentId);
  }

  private status(descriptor: AgentDescriptor, force: boolean): Promise<AgentDto> {
    const cached = this.cache.get(descriptor.id);
    if (!force && cached && cached.expiresAt > this.now()) {
      return Promise.resolve(cached.dto);
    }
    // 强制重新检测（用户点的、登录后的）不复用之前开始的检测：那时可能还没登录。
    if (force) this.forget(descriptor.id);
    const epoch = this.epochOf(descriptor.id);
    const running = this.inflight.get(descriptor.id);
    if (running !== undefined && running.epoch === epoch) {
      return running.check;
    }
    const check: Promise<AgentDto> = this.detect(descriptor)
      .then((detected) => {
        // 检测命令看不出登录状态的 Agent：用运行中记下的登录失败。
        const dto: AgentDto =
          descriptor.auth === "acp-session-probe" && this.authFailures.has(descriptor.id) && (detected.status === "installed" || detected.status === "ready")
            ? { ...detected, status: "auth_required", reasonCode: "not_logged_in", actions: this.actionsFor(descriptor, "auth_required") }
            : detected;
        // 没能确认登录状态（读账号、auth status 失败）按未就绪缓存 1 分钟，好得快（A3 复核）。
        const ready = dto.status === "ready" || (dto.status === "installed" && dto.reasonCode !== "auth_check_failed");
        if (this.epochOf(descriptor.id) === epoch) {
          this.cache.set(descriptor.id, { dto, expiresAt: this.now() + (ready ? READY_TTL_MS : NOT_READY_TTL_MS) });
        }
        return dto;
      })
      .finally(() => {
        if (this.inflight.get(descriptor.id)?.check === check) this.inflight.delete(descriptor.id);
      });
    this.inflight.set(descriptor.id, { epoch, check });
    return check;
  }

  /** 这家 Agent 的可执行文件（用户填的路径优先，其次 PATH 与常见安装目录）；找不到为 null。运行时启动时也用它。 */
  executablePath(agentId: string): string | null {
    const descriptor = this.descriptor(agentId);
    if (descriptor.bundled) {
      return this.options.codexBin;
    }
    const setting = this.options.store.entry(descriptor.id);
    return this.resolve(descriptor.binaryNames, { override: setting.binOverride, env: this.env, platform: this.platform });
  }

  private async detect(descriptor: AgentDescriptor): Promise<AgentDto> {
    const setting = this.options.store.entry(descriptor.id);
    const suDuoKey = this.usesSuDuoKey(descriptor.id);
    const env = agentChildEnv(this.env);
    const executablePath = this.executablePath(descriptor.id);
    const base = (status: AgentStatus, reasonCode: AgentStatusReasonCode | null, extra: Partial<AgentDto> = {}): AgentDto => {
      const dto: AgentDto = {
        id: descriptor.id,
        displayName: descriptor.displayName,
        vendor: descriptor.vendor,
        channel: descriptor.channel,
        bundled: descriptor.bundled,
        runtimeAvailable: descriptor.runtimeAvailable,
        enabled: setting.enabled,
        status,
        reasonCode,
        reasonDetail: null,
        version: null,
        minVersion: descriptor.minVersion,
        verifiedVersions: [...descriptor.verifiedVersions],
        versionVerified: null,
        executablePath: executablePath ?? null,
        actions: [],
        capabilities: [...descriptor.capabilities],
        readOnlyCapable: descriptor.readOnlyCapable,
        roomShareable: isRoomShareable(descriptor),
        homepageUrl: descriptor.homepageUrl,
        termsUrl: descriptor.termsUrl,
        checkedAt: this.now(),
        effectiveSource: suDuoKey ? "suduo_key" : "unknown",
        ...extra,
      };
      dto.versionVerified = isVerifiedVersion(dto.version, descriptor.verifiedVersions);
      dto.actions = this.actionsFor(descriptor, dto.status);
      return dto;
    };

    if (executablePath === null) {
      return base("not_installed", "binary_not_found");
    }
    const versionRun = await this.exec(executablePath, descriptor.versionArgs, { timeoutMs: descriptor.versionTimeoutMs ?? VERSION_TIMEOUT_MS, env });
    if (versionRun.spawnError !== null) {
      return base("not_installed", "binary_not_found", { reasonDetail: versionRun.spawnError });
    }
    if (versionRun.timedOut) {
      // 找到了、只是版本读得太慢：照样能用，标明没读到版本（告知，不拦，ADR-0004）。
      return base("installed", "check_timeout");
    }
    const version = parseVersion(versionRun.stdout + "\n" + versionRun.stderr);
    if (version !== null && descriptor.minVersion !== null && compareVersions(version, descriptor.minVersion) < 0) {
      return base("version_unsupported", "version_below_minimum", { version, reasonDetail: version });
    }
    const versionNote: Partial<AgentDto> = version === null
      ? { reasonCode: "version_unreadable", reasonDetail: firstLine(versionRun.stdout || versionRun.stderr) }
      : {};

    switch (descriptor.auth) {
      case "bundled-codex": {
        const ready = { version, ...versionNote };
        // 用 SuDuo 保管的 Key：会话里注入的就是它（Key 能不能用以「检测」的结果为准），不读 Codex 自己的登录。
        if (suDuoKey || this.options.codexAccount === undefined) return base("ready", null, ready);
        const account = await this.codexAccountState();
        // 读不到：说明白「没能确认」，照样能开工（不因读失败把人挡住，ADR-0004）。
        if (account === null) return base("installed", "auth_check_failed", { version });
        // 用的是要 OpenAI 登录的服务商却没登录；自定义服务商（requiresOpenaiAuth = false）不需要登录。
        if (account.mode === "none" && account.requiresOpenaiAuth) return base("auth_required", "not_logged_in", { version });
        return base("ready", null, { ...ready, effectiveSource: codexSource(account) });
      }
      case "acp-session-probe":
        // 登录状态要等 ACP 运行时（S4）用 session/new 的鉴权错误判断；在那之前只能说「已安装」。
        return base("installed", versionNote.reasonCode ?? null, { version, reasonDetail: versionNote.reasonDetail ?? null });
      case "claude-auth-status": {
        if (suDuoKey) {
          // 用 SuDuo 保管的 Key：会话里注入的就是它，不看 Claude 自己的登录（Key 能不能用以「检测」的结果为准）。
          return base("ready", versionNote.reasonCode ?? null, { version, reasonDetail: versionNote.reasonDetail ?? null });
        }
        const authRun = await this.exec(executablePath, ["auth", "status"], { timeoutMs: AUTH_TIMEOUT_MS, env });
        if (authRun.timedOut) {
          return base("installed", "check_timeout", { version });
        }
        const loggedIn = parseClaudeLoggedIn(authRun.stdout);
        if (loggedIn === true) {
          return base("ready", versionNote.reasonCode ?? null, {
            version,
            reasonDetail: versionNote.reasonDetail ?? null,
            effectiveSource: claudeSource(parseClaudeAuthMethod(authRun.stdout)),
          });
        }
        if (loggedIn === false) {
          return base("auth_required", "not_logged_in", { version });
        }
        return base("installed", "auth_check_failed", { version, reasonDetail: authRun.exitCode === null ? null : `exit ${authRun.exitCode}` });
      }
    }
  }

  /** 读一次 Codex 自己的登录（`account/read`）；超时或出错为 null。 */
  private async codexAccountState(): Promise<Pick<CodexAccountDto, "mode" | "requiresOpenaiAuth"> | null> {
    const read = this.options.codexAccount;
    if (read === undefined) return null;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        read(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), AUTH_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private actionsFor(descriptor: AgentDescriptor, status: AgentStatus): AgentActionDto[] {
    const actions: AgentActionDto[] = [];
    const install = this.platform === "win32" ? descriptor.install.windows : descriptor.install.unix;
    if (status === "not_installed" && install !== null) {
      actions.push({ kind: "copy_install_command", command: install });
    }
    if ((status === "auth_required" || status === "installed") && descriptor.loginCommand !== null) {
      actions.push({ kind: "open_terminal_login", command: descriptor.loginCommand });
    }
    if (status === "version_unsupported" && install !== null) {
      actions.push({ kind: "copy_install_command", command: install });
    }
    actions.push({ kind: "recheck" });
    actions.push({ kind: "open_homepage", url: descriptor.homepageUrl });
    return actions;
  }
}

/** 从 `--version` 输出里取第一个版本号（如「2.1.284 (Claude Code)」「GitHub Copilot CLI 1.0.93.」）。 */
export function parseVersion(output: string): string | null {
  const match = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(output);
  return match ? match[1]! : null;
}

/** 只比较主、次、修订号；预发布标记忽略（只用于「低于最低版本」的判断）。 */
export function compareVersions(a: string, b: string): number {
  const parts = (value: string) => value.split("-")[0]!.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const left = parts(a);
  const right = parts(b);
  for (let index = 0; index < 3; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

/**
 * `claude auth status` 的输出里的那个 JSON 对象：取第一个 `{` 到最后一个 `}` 再解析
 * （2026-10-12 实测偶发 exit 0 但前后夹着别的输出，整段 JSON.parse 失败）。不是对象为 null。
 */
function claudeStatusObject(stdout: string): Record<string, unknown> | null {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(stdout.slice(start, end + 1));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * `claude auth status` 输出 JSON（S0 实测：loggedIn、authMethod、apiProvider、邮箱、组织……）。
 * 只读 loggedIn；邮箱、组织等不读不存（ADR-0016）。读不出返回 null。
 */
export function parseClaudeLoggedIn(stdout: string): boolean | null {
  const value = claudeStatusObject(stdout)?.["loggedIn"];
  return typeof value === "boolean" ? value : null;
}

/**
 * `claude auth status` 的 authMethod（只取这个枚举值，ADR-0016）：读不出为 null。
 */
export function parseClaudeAuthMethod(stdout: string): string | null {
  const value = claudeStatusObject(stdout)?.["authMethod"];
  return typeof value === "string" && value !== "" ? value : null;
}

/** Codex 自己的登录方式 → 生效来源：ChatGPT = 订阅；API Key、其他方式、不要 OpenAI 登录的自定义服务商 = Codex 自己的 Key 或网关。 */
export function codexSource(account: Pick<CodexAccountDto, "mode" | "requiresOpenaiAuth">): AgentEffectiveSource {
  if (account.mode === "chatgpt") return "subscription";
  if (account.mode === "apiKey" || account.mode === "other") return "agent_key";
  return account.requiresOpenaiAuth ? "unknown" : "agent_key";
}

/** Claude 的登录方式 → 生效来源：claude.ai / oauth_token = 订阅；api_key / api_key_helper / third_party = 它自己的 Key 或网关。 */
export function claudeSource(authMethod: string | null): AgentEffectiveSource {
  if (authMethod === "claude.ai" || authMethod === "oauth_token") return "subscription";
  if (authMethod === "api_key" || authMethod === "api_key_helper" || authMethod === "third_party") return "agent_key";
  return "unknown";
}

type AccessChange = NonNullable<UpdateAgentSettingsRequest["agents"]>[number];

function requireSuDuoKeySupport(descriptor: AgentDescriptor): void {
  if (!SUDUO_KEY_AGENT_IDS.includes(descriptor.id)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.agentSuDuoKeyUnsupported(descriptor.displayName));
  }
}

/** Key：去掉首尾空白，8～512 个字符，不能有空白或控制字符（一整段粘贴进来的才像 Key）。 */
function requireKey(value: unknown): string {
  const label = (t: ServerMessages) => t.config.fields.model.apiKey;
  if (typeof value !== "string") throw new ApiError(400, "VALIDATION_ERROR", (t) => t.config.mustBeString(label(t)));
  const trimmed = value.trim();
  // eslint-disable-next-line no-control-regex -- 拒收控制字符（换行会拼出多余的请求头）
  if (trimmed.length < 8 || trimmed.length > 512 || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.config.model.invalidFormat(label(t)));
  }
  return trimmed;
}

/** 接入方式与地址的输入校验（A2）：只有 Codex 与 Claude Code 能选 suduo_key；模型名与上下文窗口只有 Codex 用。 */
function normalizeAccessChange(descriptor: AgentDescriptor, change: AccessChange): AccessChange {
  const next: AccessChange = { ...change };
  if (change.access !== undefined) {
    if (change.access !== "agent" && change.access !== "suduo_key") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.agentAccessInvalid);
    }
    if (change.access === "suduo_key") requireSuDuoKeySupport(descriptor);
  }
  if (change.baseUrl !== undefined) {
    if (change.baseUrl !== null) requireSuDuoKeySupport(descriptor);
    next.baseUrl = normalizeBaseUrl(change.baseUrl);
  }
  if (change.model !== undefined || change.contextWindow !== undefined) {
    const setsModel = (change.model !== undefined && change.model !== null) || (change.contextWindow !== undefined && change.contextWindow !== null);
    if (descriptor.id !== "codex" && setsModel) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.agentModelCodexOnly);
    }
    if (change.model !== undefined) next.model = normalizeModel(change.model);
    if (change.contextWindow !== undefined) next.contextWindow = normalizeContextWindow(change.contextWindow);
  }
  return next;
}

function normalizeBaseUrl(value: unknown): string | null {
  const label = (t: ServerMessages) => t.config.fields.model.baseUrl;
  if (value === null) return null;
  if (typeof value !== "string") throw new ApiError(400, "VALIDATION_ERROR", (t) => t.config.mustBeString(label(t)));
  const trimmed = value.trim();
  if (trimmed === "") return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.config.model.invalidUrl(label(t)));
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.config.model.httpOnly(label(t)));
  }
  return trimmed;
}

function normalizeModel(value: unknown): string | null {
  const label = (t: ServerMessages) => t.config.fields.model.model;
  if (value === null) return null;
  if (typeof value !== "string") throw new ApiError(400, "VALIDATION_ERROR", (t) => t.config.mustBeString(label(t)));
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (trimmed.length > 128 || !/^[A-Za-z0-9._:/-]+$/.test(trimmed)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.config.model.invalidModelName(label(t)));
  }
  return trimmed;
}

function normalizeContextWindow(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 4_000 || value > 100_000_000) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.config.model.contextWindowRange(t.config.fields.model.contextWindow));
  }
  return value;
}

function firstLine(text: string): string | null {
  const line = text.split(/\r?\n/).find((part) => part.trim() !== "");
  return line === undefined ? null : line.trim().slice(0, 200);
}

/** 默认模型 / 推理强度（A4）：格式合规即可（这家 Agent 认不认以它自己为准，不在这里拦），null 清掉。 */
function validateModelDefaults(defaults: unknown): void {
  if (defaults === undefined) return;
  if (defaults === null || typeof defaults !== "object" || Array.isArray(defaults)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
  }
  const { model, effort } = defaults as { model?: unknown; effort?: unknown };
  if (model !== undefined && model !== null && !isModelName(model)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.modelInvalid);
  }
  if (effort !== undefined && effort !== null && !isReasoningEffort(effort)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.reasoningEffortInvalid("low / medium / high"));
  }
}

/** 能共享进讨论（ADR-0026 R4）：做得到只读，且在白名单里（ROOM_SHAREABLE_AGENT_IDS）。 */
export function isRoomShareable(descriptor: { id: string; readOnlyCapable: boolean; runtimeAvailable: boolean }): boolean {
  return descriptor.runtimeAvailable && descriptor.readOnlyCapable && ROOM_SHAREABLE_AGENT_IDS.includes(descriptor.id);
}
