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
  /** 旧版本存的同时运行上限（2026-10-23 起不限、不再读写；留在文件里，回到旧版本时照旧可用）。 */
  concurrency?: number;
  access?: AgentAccess;
  baseUrl?: string | null;
  model?: string | null;
  contextWindow?: number | null;
  defaults?: StoredModelDefaults;
  /** 自动升级（ADR-0035），默认关。 */
  autoUpgrade?: boolean;
}

/** 本机保存的分工组合（分工组合需求 R1）；只加字段不升 schemaVersion，旧版本忽略。 */
export interface StoredWorkModePreset {
  id: string;
  name: string;
  leadAgentId: string;
  workerAgentIds: string[];
  createdAt: number;
}

interface AgentSettingsFile {
  schemaVersion: 1;
  defaultAgentId: string;
  agents: Record<string, StoredAgentSetting>;
  /** 旧版本存的合计同时运行上限（同上：不再读写，原样保留）。 */
  globalConcurrency?: number;
  workModePresets?: StoredWorkModePreset[];
  defaultWorkModePresetId?: string | null;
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
  /** 接入方式；没设为 agent（用这家 Agent 自己的登录或配置）。 */
  access: AgentAccess;
  /** 自定义 API 地址；没设为 null。 */
  baseUrl: string | null;
  /** Codex 用 SuDuo 保管的 Key 时的模型名；没设为 null。 */
  model: string | null;
  /** Codex 用 SuDuo 保管的 Key 时的上下文窗口；没设为 null。 */
  contextWindow: number | null;
  /** 自动升级；没设为 false。 */
  autoUpgrade: boolean;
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
      access: raw.access === "suduo_key" ? "suduo_key" : "agent",
      baseUrl: nonEmpty(raw.baseUrl),
      model: nonEmpty(raw.model),
      contextWindow: typeof raw.contextWindow === "number" && Number.isSafeInteger(raw.contextWindow) ? raw.contextWindow : null,
      autoUpgrade: raw.autoUpgrade === true,
    };
  }

  /** 这家 Agent 的默认模型与推理强度（A4）；没设为 null。 */
  defaults(agentId: string): { model: string | null; effort: string | null } {
    const raw = this.state.agents[agentId]?.defaults;
    const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
    return { model: text(raw?.model), effort: text(raw?.effort) };
  }

  update(input: UpdateAgentSettingsRequest): void {
    const next: AgentSettingsFile = {
      ...this.state,
      agents: { ...this.state.agents },
    };
    if (input.defaultAgentId !== undefined) {
      next.defaultAgentId = input.defaultAgentId;
    }
    for (const change of input.agents ?? []) {
      const current = next.agents[change.id] ?? {};
      next.agents[change.id] = {
        ...current,
        ...(change.enabled === undefined ? {} : { enabled: change.enabled }),
        ...(change.binOverride === undefined ? {} : { binOverride: change.binOverride }),
        ...(change.access === undefined ? {} : { access: change.access }),
        ...(change.baseUrl === undefined ? {} : { baseUrl: change.baseUrl }),
        ...(change.model === undefined ? {} : { model: change.model }),
        ...(change.contextWindow === undefined ? {} : { contextWindow: change.contextWindow }),
        ...(change.defaults === undefined ? {} : { defaults: mergedDefaults(current.defaults, change.defaults) }),
        ...(change.autoUpgrade === undefined ? {} : { autoUpgrade: change.autoUpgrade }),
      };
    }
    this.write(next);
    this.state = next;
  }

  /** 全部已保存的分工组合，按创建时间升序。 */
  workModePresets(): StoredWorkModePreset[] {
    return [...(this.state.workModePresets ?? [])]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((preset) => ({ ...preset, workerAgentIds: [...preset.workerAgentIds] }));
  }

  /** 默认分工组合 id；null 表示单独做。 */
  defaultWorkModePresetId(): string | null {
    return this.state.defaultWorkModePresetId ?? null;
  }

  /** 保存分工组合：已有同 id 则替换并保留原 createdAt，否则追加。 */
  saveWorkModePreset(preset: StoredWorkModePreset): void {
    const current = this.state.workModePresets ?? [];
    const index = current.findIndex((item) => item.id === preset.id);
    const stored: StoredWorkModePreset = {
      ...preset,
      workerAgentIds: [...preset.workerAgentIds],
      ...(index >= 0 ? { createdAt: current[index]!.createdAt } : {}),
    };
    const workModePresets =
      index >= 0 ? [...current.slice(0, index), stored, ...current.slice(index + 1)] : [...current, stored];
    const next: AgentSettingsFile = { ...this.state, workModePresets };
    this.write(next);
    this.state = next;
  }

  /** 删除分工组合；删的正好是默认组合时，默认清回 null（单独做）。 */
  deleteWorkModePreset(id: string): void {
    const current = this.state.workModePresets ?? [];
    const workModePresets = current.filter((item) => item.id !== id);
    const clearedDefault = this.state.defaultWorkModePresetId === id;
    if (workModePresets.length === current.length && !clearedDefault) {
      return;
    }
    const next: AgentSettingsFile = {
      ...this.state,
      workModePresets,
      ...(clearedDefault ? { defaultWorkModePresetId: null } : {}),
    };
    this.write(next);
    this.state = next;
  }

  /** 设置默认分工组合（null = 单独做）。 */
  setDefaultWorkModePresetId(id: string | null): void {
    const next: AgentSettingsFile = { ...this.state, defaultWorkModePresetId: id };
    this.write(next);
    this.state = next;
  }

  private load(): AgentSettingsFile {
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<AgentSettingsFile>;
      const workModePresets = parseWorkModePresets(parsed.workModePresets);
      const defaultWorkModePresetId =
        typeof parsed.defaultWorkModePresetId === "string" && parsed.defaultWorkModePresetId.trim() !== ""
          ? parsed.defaultWorkModePresetId
          : parsed.defaultWorkModePresetId === null
            ? null
            : undefined;
      return {
        schemaVersion: 1,
        defaultAgentId: typeof parsed.defaultAgentId === "string" && parsed.defaultAgentId !== "" ? parsed.defaultAgentId : DEFAULT_AGENT_ID,
        agents: parsed.agents !== null && typeof parsed.agents === "object" ? parsed.agents : {},
        ...(typeof parsed.globalConcurrency === "number" ? { globalConcurrency: parsed.globalConcurrency } : {}),
        ...(workModePresets !== undefined ? { workModePresets } : {}),
        ...(defaultWorkModePresetId !== undefined ? { defaultWorkModePresetId } : {}),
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

/** 读文件时清洗分工组合：id / leadAgentId 不是非空字符串、workerAgentIds 不是字符串数组的丢弃。 */
function parseWorkModePresets(raw: unknown): StoredWorkModePreset[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const presets: StoredWorkModePreset[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record["id"] !== "string" || record["id"].trim() === "") continue;
    if (typeof record["leadAgentId"] !== "string" || record["leadAgentId"].trim() === "") continue;
    const workers = record["workerAgentIds"];
    if (!Array.isArray(workers) || !workers.every((worker): worker is string => typeof worker === "string")) continue;
    presets.push({
      id: record["id"],
      name: typeof record["name"] === "string" ? record["name"] : "",
      leadAgentId: record["leadAgentId"],
      workerAgentIds: [...workers],
      createdAt: typeof record["createdAt"] === "number" && Number.isFinite(record["createdAt"]) ? record["createdAt"] : 0,
    });
  }
  return presets;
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
