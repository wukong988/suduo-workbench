import type { JsonValue } from "@suduo/client-contracts";
import { agentKeyRef } from "../secrets/local-secret-store.js";
import type { AgentSettingEntry } from "./agent-settings-store.js";

/**
 * 会话启动时的接入注入（Agent 接入整合 A2，ADR-0018 第 3 条，技术设计 D-T1 / D-T3）：
 * 选了「SuDuo 保管的 Key」且 Key 在时，按各家的会话级通道注入；否则什么都不给（用 Agent 自己的登录或配置）。
 * SuDuo 不写 `~/.codex`、`~/.claude`，用户终端里的 CLI 不受影响（R1、R2）。
 *
 * 每次建线程、续接、启动查询时由运行时回调取当时的值（不缓存），改了接入之后的会话就用上新的。
 * 选了 SuDuo 保管的 Key 却没有 Key：不注入（退回 Agent 自己的登录，不拒绝开工，ADR-0004），界面上的生效来源会如实显示。
 */

/** Codex 线程级服务商的 id（线程配置覆盖里用，不写进用户的 config.toml）。 */
export const CODEX_SUDUO_PROVIDER_ID = "suduo_key";
/** 没填地址时 Codex 用 OpenAI 官方地址（Responses 接口）。 */
export const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";
/** 没填地址时 Claude 用 Anthropic 官方地址（检测时用；会话里不设 ANTHROPIC_BASE_URL）。 */
export const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";

/** Codex `thread/start|resume` 要带的：服务商、配置覆盖（令牌在里面）、可选的模型名。 */
export interface CodexLaunchAccess {
  modelProvider: string;
  config: Record<string, JsonValue>;
  model?: string;
}

/** Claude 查询的环境：在继承环境上先删 unset 再叠 set。 */
export interface ClaudeLaunchEnv {
  set: Record<string, string>;
  unset: string[];
}

export interface LaunchAccessDeps {
  settings: { entry(agentId: string): AgentSettingEntry };
  secrets: { get(ref: string): string | null };
}

export class LaunchAccess {
  constructor(private readonly deps: LaunchAccessDeps) {}

  /** 这家 Agent 现在用不用 SuDuo 保管的 Key：选了 suduo_key 且 Key 在才算。 */
  suDuoKey(agentId: string): { key: string; baseUrl: string | null; entry: AgentSettingEntry } | null {
    const entry = this.deps.settings.entry(agentId);
    if (entry.access !== "suduo_key") return null;
    const key = this.deps.secrets.get(agentKeyRef(agentId));
    return key === null ? null : { key, baseUrl: entry.baseUrl, entry };
  }

  /**
   * Codex：线程级服务商 `suduo_key`（Responses 接口），令牌放在线程配置的 `experimental_bearer_token`
   * （主线程实测：请求带 `Authorization: Bearer <key>` 打到指定地址，令牌不落进 CODEX_HOME 的会话记录、状态库与日志）。
   * 模型名走 `model` 参数，上下文窗口走 `config.model_context_window`。
   */
  codexAccess(): CodexLaunchAccess | null {
    const access = this.suDuoKey("codex");
    if (access === null) return null;
    const config: Record<string, JsonValue> = {
      [`model_providers.${CODEX_SUDUO_PROVIDER_ID}`]: {
        name: "SuDuo",
        base_url: access.baseUrl ?? OPENAI_DEFAULT_BASE_URL,
        wire_api: "responses",
        experimental_bearer_token: access.key,
      },
    };
    if (access.entry.contextWindow !== null) config["model_context_window"] = access.entry.contextWindow;
    return {
      modelProvider: CODEX_SUDUO_PROVIDER_ID,
      config,
      ...(access.entry.model === null ? {} : { model: access.entry.model }),
    };
  }

  /**
   * Claude：填了地址按网关用（`ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`），没填按官方 API Key 用（`ANTHROPIC_API_KEY`）；
   * 另一组清掉，免得继承环境里的值造成优先级歧义（D-T3）。只读档同样注入（S0 的只读参数不变，R11）。
   */
  claudeAccessEnv(): ClaudeLaunchEnv | null {
    const access = this.suDuoKey("claude-code");
    if (access === null) return null;
    return access.baseUrl === null
      ? { set: { ANTHROPIC_API_KEY: access.key }, unset: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"] }
      : { set: { ANTHROPIC_BASE_URL: access.baseUrl, ANTHROPIC_AUTH_TOKEN: access.key }, unset: ["ANTHROPIC_API_KEY"] };
  }
}
