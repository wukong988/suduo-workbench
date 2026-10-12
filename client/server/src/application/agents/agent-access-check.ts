import type { AgentAccessCheckDto, AgentAccessCheckResult, AgentDto } from "@suduo/client-contracts";
import type { HttpGetResult } from "../proxy-connectivity-service.js";
import { ANTHROPIC_DEFAULT_BASE_URL, OPENAI_DEFAULT_BASE_URL } from "./launch-access.js";
import type { AgentSettingEntry } from "./agent-settings-store.js";

/** Anthropic 接口要求的版本头（检测用的模型列表接口）。 */
const ANTHROPIC_VERSION = "2023-06-01";

export interface AgentAccessCheckDeps {
  entry(agentId: string): AgentSettingEntry;
  /** 这家 Agent 的 SuDuo 保管的 Key；没有为 null。 */
  key(agentId: string): string | null;
  /** 这家 Agent 现在的检测结果（用 SuDuo 保管的 Key 时；有缓存就用缓存）。 */
  status(agentId: string): Promise<AgentDto>;
  /** 重新检测（用 Agent 自己的接入时，「检测」就是重新检测）。 */
  recheck(agentId: string): Promise<AgentDto>;
  /** 经 SuDuo 的出网代理发 GET，只取状态码（proxy-connectivity-service.ts）。 */
  get(target: URL, headers: Readonly<Record<string, string>>): Promise<HttpGetResult>;
}

/**
 * 「检测」（Agent 接入整合 A2，需求 4.4）：用当前接入看一眼能不能用。
 * - SuDuo 保管的 Key：直接拉一次模型列表（Codex：`{地址}/models`；Claude：`{地址或官方}/v1/models`），
 *   200 = 能用，401 / 403 = Key 不对，其他状态码 = 出错，连不上 = 地址不通。**不发对话请求**（不花钱）。
 * - Agent 自己的登录或配置：重新检测一次，结论就是它的检测状态。
 * 请求经 SuDuo 的出网代理；Key 只放在请求头里发给目标地址，不进日志与结果。
 */
export class AgentAccessChecker {
  constructor(private readonly deps: AgentAccessCheckDeps) {}

  async check(agentId: string): Promise<AgentAccessCheckDto> {
    const entry = this.deps.entry(agentId);
    if (entry.access !== "suduo_key") {
      return { access: "agent", result: null, statusCode: null, targetOrigin: null, usingProxy: false, networkCode: null, agent: await this.deps.recheck(agentId) };
    }
    const key = this.deps.key(agentId);
    const request = key === null ? null : modelListRequest(agentId, entry.baseUrl, key);
    if (request === null) {
      return { access: "suduo_key", result: "no_key", statusCode: null, targetOrigin: null, usingProxy: false, networkCode: null, agent: await this.deps.status(agentId) };
    }
    const [response, agent] = await Promise.all([this.deps.get(request.url, request.headers), this.deps.status(agentId)]);
    return response.reachable
      ? {
          access: "suduo_key",
          result: classifyStatus(response.statusCode),
          statusCode: response.statusCode,
          targetOrigin: response.targetOrigin,
          usingProxy: response.usingProxy,
          networkCode: null,
          agent,
        }
      : {
          access: "suduo_key",
          result: "unreachable",
          statusCode: null,
          targetOrigin: response.targetOrigin,
          usingProxy: response.usingProxy,
          networkCode: response.networkCode,
          agent,
        };
  }
}

export function classifyStatus(statusCode: number): AgentAccessCheckResult {
  if (statusCode === 200) return "ok";
  if (statusCode === 401 || statusCode === 403) return "unauthorized";
  return "error";
}

/** 拉模型列表的请求（地址在保存时已校验是 http(s)）；不支持 SuDuo 保管的 Key 的 Agent 为 null。 */
export function modelListRequest(
  agentId: string,
  baseUrl: string | null,
  key: string,
): { url: URL; headers: Record<string, string> } | null {
  if (agentId === "codex") {
    return { url: joinPath(baseUrl ?? OPENAI_DEFAULT_BASE_URL, "models"), headers: { Authorization: `Bearer ${key}` } };
  }
  if (agentId === "claude-code") {
    // 填了地址按网关方式（与会话里的 ANTHROPIC_AUTH_TOKEN 一致用 Bearer），没填按官方 API Key（x-api-key）。
    return baseUrl === null
      ? { url: joinPath(ANTHROPIC_DEFAULT_BASE_URL, "v1/models"), headers: { "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION } }
      : { url: joinPath(baseUrl, "v1/models"), headers: { Authorization: `Bearer ${key}`, "anthropic-version": ANTHROPIC_VERSION } };
  }
  return null;
}

/** 在地址后面接路径（地址带不带结尾的 / 都行，查询参数不要）。 */
function joinPath(base: string, path: string): URL {
  const url = new URL(base);
  url.search = "";
  url.hash = "";
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return new URL(path, url);
}
