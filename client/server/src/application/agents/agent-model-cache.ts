import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CodexModelOptionDto } from "@suduo/client-contracts";

/**
 * 每家 Agent「上一次报的模型列表」（Agent 接入整合 A4，需求 D5、技术设计 D-T5 / D-T6）。
 * Claude 的 supportedModels()、ACP 会话的模型配置项都要开过会话才知道：会话里拿到就记下，
 * 内存一份、本机数据目录一份（与 settings.json 同目录的 agent-models.json），本机服务重启后开工对话框也有。
 * 只是缓存：读不到、写不进都当没有（不影响开工）。
 *
 * 文件格式：
 * { "schemaVersion": 1, "agents": { "<agentId>": { "updatedAt": <毫秒>, "items": [CodexModelOptionDto, …] } } }
 * items 为空数组 = 这家 Agent 报过「没有模型可选」（与「还不知道」区分开）。
 */
export interface AgentModelSnapshot {
  items: CodexModelOptionDto[];
  updatedAt: number;
  /** 这次运行里报的（true）还是读自上一次运行写下的文件（false）。 */
  fresh: boolean;
}

interface CacheFile {
  schemaVersion: 1;
  agents: Record<string, { updatedAt: number; items: CodexModelOptionDto[] }>;
}

/** 与 settings.json 同目录（多 Agent 设置 agent-settings.json 也在这里）。 */
export function agentModelsPathFor(settingsFilePath: string): string {
  return join(dirname(settingsFilePath), "agent-models.json");
}

export class AgentModelCache {
  private readonly entries = new Map<string, AgentModelSnapshot>();

  /** filePath 为 null 时只记在内存里（测试）。 */
  constructor(
    private readonly filePath: string | null,
    private readonly options: { now?: () => number; log?: (line: Record<string, unknown>) => void } = {},
  ) {
    for (const [agentId, entry] of Object.entries(this.load())) {
      this.entries.set(agentId, { ...entry, fresh: false });
    }
  }

  get(agentId: string): AgentModelSnapshot | null {
    const entry = this.entries.get(agentId);
    return entry === undefined ? null : { ...entry, items: entry.items.map((item) => ({ ...item })) };
  }

  /** 记下这家 Agent 刚报的列表；和上次一样时只刷新内存里的时间，不重写文件。 */
  set(agentId: string, items: readonly CodexModelOptionDto[]): void {
    const now = this.options.now?.() ?? Date.now();
    const previous = this.entries.get(agentId);
    const next = items.map((item) => ({ ...item, supportedReasoningEfforts: [...item.supportedReasoningEfforts] }));
    this.entries.set(agentId, { items: next, updatedAt: now, fresh: true });
    if (previous !== undefined && JSON.stringify(previous.items) === JSON.stringify(next)) return;
    this.write();
  }

  private load(): Record<string, { updatedAt: number; items: CodexModelOptionDto[] }> {
    if (this.filePath === null) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, "utf8"));
    } catch {
      return {};
    }
    const agents = isRecord(parsed) && isRecord(parsed["agents"]) ? parsed["agents"] : {};
    const result: Record<string, { updatedAt: number; items: CodexModelOptionDto[] }> = {};
    for (const [agentId, raw] of Object.entries(agents)) {
      if (!isRecord(raw) || !Array.isArray(raw["items"])) continue;
      const updatedAt = typeof raw["updatedAt"] === "number" && Number.isFinite(raw["updatedAt"]) ? raw["updatedAt"] : 0;
      result[agentId] = { updatedAt, items: raw["items"].flatMap((item) => optionOf(item)) };
    }
    return result;
  }

  private write(): void {
    if (this.filePath === null) return;
    const file: CacheFile = { schemaVersion: 1, agents: {} };
    for (const [agentId, entry] of this.entries) {
      file.agents[agentId] = { updatedAt: entry.updatedAt, items: entry.items };
    }
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmp = this.filePath + ".tmp";
      writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, this.filePath);
    } catch (error) {
      // 写不进只是下次重启后没有缓存（开工对话框先用兜底），不影响这次。
      this.options.log?.({ event: "agent_models.write_failed", message: error instanceof Error ? error.message : String(error) });
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 文件里的一项：形状不对的丢掉（手改坏了也只是少几项）。 */
function optionOf(raw: unknown): CodexModelOptionDto[] {
  if (!isRecord(raw)) return [];
  const { id, model, displayName } = raw;
  if (typeof id !== "string" || id === "" || typeof model !== "string" || model === "") return [];
  const efforts = Array.isArray(raw["supportedReasoningEfforts"]) ? raw["supportedReasoningEfforts"].filter((value): value is string => typeof value === "string") : [];
  return [
    {
      id,
      model,
      displayName: typeof displayName === "string" && displayName !== "" ? displayName : model,
      isDefault: raw["isDefault"] === true,
      supportedReasoningEfforts: efforts,
      defaultReasoningEffort: typeof raw["defaultReasoningEffort"] === "string" ? raw["defaultReasoningEffort"] : null,
    },
  ];
}
