import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_AGENT_ID, type AgentAccess, type UpdateAgentSettingsRequest } from "@suduo/client-contracts";

/**
 * 每家 Agent 存的设置。Agent 接入整合 A2 加了接入方式与地址、Codex 的模型名与上下文窗口：只加字段、
 * 不升 schemaVersion、不改已有字段名（0.11 读到不认识的字段照常忽略，可回滚）。Key 不在这里（secrets/access.json）。
 */
interface StoredAgentSetting {
  enabled?: boolean;
  binOverride?: string | null;
  concurrency?: number;
  access?: AgentAccess;
  baseUrl?: string | null;
  model?: string | null;
  contextWindow?: number | null;
  defaults?: StoredModelDefaults;
}

interface AgentSettingsFile {
  schemaVersion: 1;
  defaultAgentId: string;
  agents: Record<string, StoredAgentSetting>;
  /** 合计并发上限（多 Agent 协作 S8）；没设为默认。 */
  globalConcurrency?: number;
}

/** 默认模型与推理强度（A4）：只存设了的，null 与缺省都是「跟随这家 Agent 自己的默认」。 */
interface StoredModelDefaults {
  model?: string | null;
  effort?: string | null;
}

const EMPTY: AgentSettingsFile = { schemaVersion: 1, defaultAgentId: DEFAULT_AGENT_ID, agents: {} };

/** 与 settings.json 同目录的 agent-settings.json（多 Agent S1）；不碰现有设置文件。 */
export function agentSettingsPathFor(settingsFilePath: string): string {
  return join(dirname(settingsFilePath), "agent-settings.json");
}

export interface AgentSettingEntry {
  enabled: boolean;
  binOverride: string | null;
  /** 用户设的并发上限；没设为 null（用配置表的默认值）。 */
  concurrency: number | null;
  /** 接入方式；没设为 agent（用这家 Agent 自己的登录或配置）。 */
  access: AgentAccess;
  /** 自定义 API 地址；没设为 null。 */
  baseUrl: string | null;
  /** Codex 用 SuDuo 保管的 Key 时的模型名；没设为 null。 */
  model: string | null;
  /** Codex 用 SuDuo 保管的 Key 时的上下文窗口；没设为 null。 */
  contextWindow: number | null;
}

const nonEmpty = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value : null);

export class AgentSettingsStore {
  private state: AgentSettingsFile;

  constructor(private readonly filePath: string) {
    this.state = this.load();
  }

  defaultAgentId(): string {
    return this.state.defaultAgentId;
  }

  entry(agentId: string): AgentSettingEntry {
    const raw = this.state.agents[agentId] ?? {};
    return {
      enabled: raw.enabled ?? true,
      binOverride: typeof raw.binOverride === "string" && raw.binOverride.trim() !== "" ? raw.binOverride : null,
      concurrency: typeof raw.concurrency === "number" && Number.isSafeInteger(raw.concurrency) ? raw.concurrency : null,
      access: raw.access === "suduo_key" ? "suduo_key" : "agent",
      baseUrl: nonEmpty(raw.baseUrl),
      model: nonEmpty(raw.model),
      contextWindow: typeof raw.contextWindow === "number" && Number.isSafeInteger(raw.contextWindow) ? raw.contextWindow : null,
    };
  }

  /** 这家 Agent 的默认模型与推理强度（A4）；没设为 null。 */
  defaults(agentId: string): { model: string | null; effort: string | null } {
    const raw = this.state.agents[agentId]?.defaults;
    const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
    return { model: text(raw?.model), effort: text(raw?.effort) };
  }

  /** 用户设的合计并发上限；没设为 null。 */
  globalConcurrency(): number | null {
    const value = this.state.globalConcurrency;
    return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
  }

  update(input: UpdateAgentSettingsRequest): void {
    const next: AgentSettingsFile = {
      ...this.state,
      agents: { ...this.state.agents },
    };
    if (input.defaultAgentId !== undefined) {
      next.defaultAgentId = input.defaultAgentId;
    }
    if (input.globalConcurrency !== undefined) {
      next.globalConcurrency = input.globalConcurrency;
    }
    for (const change of input.agents ?? []) {
      const current = next.agents[change.id] ?? {};
      next.agents[change.id] = {
        ...current,
        ...(change.enabled === undefined ? {} : { enabled: change.enabled }),
        ...(change.binOverride === undefined ? {} : { binOverride: change.binOverride }),
        ...(change.concurrency === undefined ? {} : { concurrency: change.concurrency }),
        ...(change.access === undefined ? {} : { access: change.access }),
        ...(change.baseUrl === undefined ? {} : { baseUrl: change.baseUrl }),
        ...(change.model === undefined ? {} : { model: change.model }),
        ...(change.contextWindow === undefined ? {} : { contextWindow: change.contextWindow }),
        ...(change.defaults === undefined ? {} : { defaults: mergedDefaults(current.defaults, change.defaults) }),
      };
    }
    this.write(next);
    this.state = next;
  }

  private load(): AgentSettingsFile {
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<AgentSettingsFile>;
      return {
        schemaVersion: 1,
        defaultAgentId: typeof parsed.defaultAgentId === "string" && parsed.defaultAgentId !== "" ? parsed.defaultAgentId : DEFAULT_AGENT_ID,
        agents: parsed.agents !== null && typeof parsed.agents === "object" ? parsed.agents : {},
        ...(typeof parsed.globalConcurrency === "number" ? { globalConcurrency: parsed.globalConcurrency } : {}),
      };
    } catch {
      return { ...EMPTY, agents: {} };
    }
  }

  private write(state: AgentSettingsFile): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + ".tmp";
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }
}

/** 只改带了的字段；null 清掉（回到跟随 Agent 自己的默认）。 */
function mergedDefaults(current: StoredModelDefaults | undefined, change: StoredModelDefaults): StoredModelDefaults {
  const next: StoredModelDefaults = { ...current };
  for (const key of ["model", "effort"] as const) {
    const value = change[key];
    if (value === undefined) continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}
