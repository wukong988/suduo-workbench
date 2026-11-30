import { isReasoningEffort, type AgentModelsSource, type CodexModelOptionDto } from "@suduo/client-contracts";
import type { AcpModelConfig } from "../../infrastructure/runtime/acp/acp-runtime.js";
import type { AgentModelCache } from "./agent-model-cache.js";

/**
 * 模型名的字符规则（会话级模型、每家 Agent 的默认模型共用）：字母数字与 `. _ : / @ - [ ]`，1–128 位。
 * 方括号给 Claude 的 `sonnet[1m]` 这类写法，`@` 给云厂商的模型版本写法。
 */
const MODEL_NAME_PATTERN = /^[A-Za-z0-9._:/@[\]-]+$/u;

export function isModelName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && MODEL_NAME_PATTERN.test(value);
}

/**
 * Claude Code 的兜底列表（需求 D5）：Claude 还没报过可用模型时（第一次开工前）列出 `--model` 认的官方别名，
 * 界面标「兜底」。不列具体版本号：订阅档位不同可用模型不同，别名由 Claude Code 自己解析；「默认」= 不指定（null）。
 */
export const CLAUDE_FALLBACK_MODELS: readonly CodexModelOptionDto[] = [
  { id: "opus", model: "opus", displayName: "Opus", isDefault: false, supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"], defaultReasoningEffort: null },
  { id: "sonnet", model: "sonnet", displayName: "Sonnet", isDefault: false, supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"], defaultReasoningEffort: null },
  { id: "haiku", model: "haiku", displayName: "Haiku", isDefault: false, supportedReasoningEfforts: [], defaultReasoningEffort: null },
];

/** Claude Agent SDK 的 `ModelInfo`（只用到这几个字段；结构类型，不依赖 SDK 的类型导出）。 */
export interface ClaudeModelInfo {
  value: string;
  resolvedModel?: string;
  displayName: string;
  description?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: readonly string[];
}

/**
 * Claude 的 `supportedModels()` → SuDuo 的模型选项（技术设计 D-T5）。
 * - `default` 一行就是「跟随默认」，选择器里已有，不再单列；它解析到的模型标成默认（推理强度据此只列它支持的档位）。
 *   这一行是账号推荐的默认，不管 Claude Code 设置里的 `model`；列表给界面时再按 Claude Code 实际会用的改标（withClaudeDefault）。
 * - 推理强度：Claude 的档位（low / medium / high / xhigh / max）与 SuDuo 的同名；不认识的丢掉。
 * - 模型名不合 SuDuo 的规则（会话里存不下）的丢掉。
 */
export function claudeModelOptions(infos: readonly ClaudeModelInfo[]): CodexModelOptionDto[] {
  const fallback = infos.find((info) => info.value === "default");
  let defaultMarked = false;
  return infos
    .filter((info) => info.value !== "default" && isModelName(info.value))
    .map((info) => {
      const isDefault = !defaultMarked && fallback?.resolvedModel !== undefined && info.resolvedModel === fallback.resolvedModel;
      if (isDefault) defaultMarked = true;
      return {
        id: info.value,
        model: info.value,
        displayName: info.displayName.trim() === "" ? info.value : info.displayName,
        isDefault,
        supportedReasoningEfforts: info.supportsEffort === false ? [] : claudeEfforts(info.supportedEffortLevels ?? []),
        defaultReasoningEffort: null,
      };
    });
}

/**
 * 按 Claude Code 跟随默认时实际会用的模型（它自己设置里的 `model` 或 ANTHROPIC_MODEL）改标默认：
 * 没设（null / `default`）时它用账号推荐的默认，列表原样；设了就只标那一项。列表里没有的（如 `opus[1m]`、手写的完整版本号）
 * 补一项放最前，显示名与推理强度借去掉方括号后的同名项，借不到就用原名、不给推理强度。
 */
export function withClaudeDefault(items: readonly CodexModelOptionDto[], configured: string | null): CodexModelOptionDto[] {
  if (configured === null || configured === "default" || !isModelName(configured)) return [...items];
  const hit = items.find((item) => item.model === configured || item.id === configured);
  if (hit !== undefined) return items.map((item) => ({ ...item, isDefault: item === hit }));
  const variant = /^(.+)\[([^\]]+)\]$/u.exec(configured);
  const base = variant === null ? undefined : items.find((item) => item.model === variant[1]);
  const extra: CodexModelOptionDto = {
    id: configured,
    model: configured,
    displayName: base === undefined || variant === null ? configured : `${base.displayName} (${variant[2]!.toUpperCase()})`,
    isDefault: true,
    supportedReasoningEfforts: [...(base?.supportedReasoningEfforts ?? [])],
    defaultReasoningEffort: null,
  };
  return [extra, ...items.map((item) => ({ ...item, isDefault: false }))];
}

const CLAUDE_EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max"]);

function claudeEfforts(levels: readonly string[]): string[] {
  return [...new Set(levels.filter((level) => CLAUDE_EFFORTS.has(level)))];
}

/**
 * ACP 会话的模型配置项 → SuDuo 的模型选项（技术设计 D-T6）：每个模型值一项，`thought_level` 的取值当作每个模型
 * 都支持的推理强度（ACP 的思考档位是会话级的，不分模型）；新建会话时的当前值即这家 Agent 自己的默认。
 * 取值不合 SuDuo 的规则（会话里存不下）的丢掉。
 */
export function acpModelOptions(config: AcpModelConfig): CodexModelOptionDto[] {
  const efforts = (config.effort?.values ?? []).map((entry) => entry.value).filter((value) => isReasoningEffort(value));
  const defaultEffort = config.effort !== null && efforts.includes(config.effort.current) ? config.effort.current : null;
  return (config.model?.values ?? [])
    .filter((entry) => isModelName(entry.value))
    .map((entry) => ({
      id: entry.value,
      model: entry.value,
      displayName: entry.name.trim() === "" ? entry.value : entry.name,
      isDefault: entry.value === config.model?.current,
      supportedReasoningEfforts: [...efforts],
      defaultReasoningEffort: defaultEffort,
    }));
}

export interface AgentModelList {
  items: CodexModelOptionDto[];
  source: AgentModelsSource;
  updatedAt: number | null;
}

/**
 * 某家 Agent 可选的模型（开工对话框、会话里的模型菜单、详情页的「模型」块），一律问 Agent 本身（需求 D5）：
 * Codex 从 model/list 取；Claude 与 ACP 用「这家上一次报的列表」，没有时 Claude 给兜底别名、ACP 先不给（开工后可选）。
 * Claude 的「默认」每次现读它自己的设置（claudeDefaultModel），在终端里 /model 换了也跟得上。
 */
export async function agentModelList(
  agentId: string,
  dependencies: {
    codexModels: () => Promise<CodexModelOptionDto[]>;
    cache?: AgentModelCache | undefined;
    /** Claude Code 跟随默认时实际会用的模型；没设或读不到为 null。 */
    claudeDefaultModel?: (() => Promise<string | null>) | undefined;
  },
): Promise<AgentModelList> {
  if (agentId === "codex") {
    return { items: await dependencies.codexModels(), source: "agent", updatedAt: null };
  }
  const cached = dependencies.cache?.get(agentId) ?? null;
  let list: AgentModelList;
  if (cached !== null) {
    list = { items: cached.items, source: cached.fresh ? "agent" : "cached", updatedAt: cached.updatedAt };
  } else if (agentId === "claude-code") {
    list = {
      items: CLAUDE_FALLBACK_MODELS.map((item) => ({ ...item, supportedReasoningEfforts: [...item.supportedReasoningEfforts] })),
      source: "fallback",
      updatedAt: null,
    };
  } else {
    return { items: [], source: "none", updatedAt: null };
  }
  if (agentId !== "claude-code" || dependencies.claudeDefaultModel === undefined) return list;
  return { ...list, items: withClaudeDefault(list.items, await dependencies.claudeDefaultModel()) };
}

/** 一个回合用的模型与推理强度；null = 交给 Agent 自己的默认。 */
export interface TurnModelChoice {
  model: string | null;
  effort: string | null;
}

/** 回合开始时按会话所属的 Agent 解析出实际下发的模型与推理强度。 */
export type TurnModelResolver = (agentId: string, session: TurnModelChoice) => TurnModelChoice;

/**
 * 「跟随默认」的解析（A4）：会话里显式选了的照旧；跟随默认（null）先用 SuDuo 里给这家设的默认，没设才交给 Agent 自己的默认
 * （Codex 也一样：A2 起 SuDuo 不再写 ~/.codex，没设时由 Codex 按自己的配置或「接入」里的模型名解析，需求 4.3）。
 * 推理强度同理；SuDuo 的默认推理强度是配着默认模型选的，会话显式换了别的模型时只在确知它支持这一档时才套用
 * （选的就是默认模型，或这家报过这个模型支持它），免得带着不支持的档位让回合失败。
 */
export function resolveTurnModel(
  agentId: string,
  session: TurnModelChoice,
  defaults: TurnModelChoice,
  supportedEfforts: (model: string) => readonly string[] | null = () => null,
  /** 这家 Agent 自己的默认模型（它报的清单里标默认的那个）；不知道为 null。 */
  ownDefaultModel: () => string | null = () => null,
): TurnModelChoice {
  const model = session.model ?? defaults.model;
  if (session.effort !== null || defaults.effort === null) return { model, effort: session.effort };
  let fits: boolean;
  if (session.model === null && defaults.model !== null) fits = true;
  else if (session.model !== null) fits = session.model === defaults.model || (supportedEfforts(session.model)?.includes(defaults.effort) ?? false);
  else {
    // 只设了默认推理强度、模型跟随 Agent 自己的默认：确知那个模型不支持这一档时不套用（A4 复核中 3）；不知道就照设的给。
    const own = ownDefaultModel();
    const efforts = own === null ? null : supportedEfforts(own);
    fits = efforts === null || efforts.length === 0 || efforts.includes(defaults.effort);
  }
  return { model, effort: fits ? defaults.effort : null };
}

/** 接上 Agent 设置里的默认与模型列表缓存（判断某个模型支持哪些档位）。 */
export function turnModelResolver(dependencies: { defaults(agentId: string): TurnModelChoice; cache?: AgentModelCache | undefined }): TurnModelResolver {
  return (agentId, session) =>
    resolveTurnModel(
      agentId,
      session,
      dependencies.defaults(agentId),
      (model) => {
        const item = dependencies.cache?.get(agentId)?.items.find((candidate) => candidate.model === model || candidate.id === model);
        return item === undefined ? null : item.supportedReasoningEfforts;
      },
      () => dependencies.cache?.get(agentId)?.items.find((candidate) => candidate.isDefault)?.model ?? null,
    );
}
