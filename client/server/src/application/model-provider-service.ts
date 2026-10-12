import {
  type CodexLegacyProviderDto,
  type CodexModelOptionDto,
  type JsonValue,
  type RestoreCodexLegacyProviderResult,
} from "@suduo/client-contracts";
import { parseCodexModelCatalog } from "../infrastructure/runtime/codex/codex-model-overrides.js";

export interface ModelProviderControlPlane {
  configRead(input: {
    includeLayers: boolean;
    cwd?: string;
  }): Promise<{
    config: Record<string, JsonValue>;
    origins: Record<string, JsonValue>;
    layers: Array<{ name: JsonValue; version: string; config: JsonValue }>;
  }>;
  configBatchWrite(input: {
    edits: Array<{
      keyPath: string;
      mergeStrategy: "replace" | "upsert";
      value: JsonValue;
    }>;
    /** 不传 = 不做版本校验（还原是成员自己点的，按 ADR-0004 不加拒绝式守卫）。 */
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
  }>;
  modelList(input?: {
    cursor?: string;
    includeHidden?: boolean;
    limit?: number;
  }): Promise<{ data: JsonValue[]; nextCursor: string | null }>;
}

export interface ModelProviderServiceOptions {
  controlPlane: ModelProviderControlPlane;
  /** 每次取到 Codex 的模型清单后回调（A4：记进模型缓存，开回合时判断默认推理强度配不配得上所选模型）。 */
  onModelOptions?: (items: readonly CodexModelOptionDto[]) => void;
  /** 还原改了 Codex 的配置之后（要不要 OpenAI 登录可能变了）：Codex 的检测缓存作废（A3 复核）。 */
  onConfigChanged?: () => void;
}

/** SuDuo 0.11.0 的「模型服务」写进用户 config.toml 的服务商 id（scripts/templates 之外的、界面里第一次保存时建的那张表）。 */
export const LEGACY_PROVIDER_ID = "suduo";
/** 0.11.0 同期写入的模型项：还原时列给成员、由成员决定删不删（ADR-0018 第 7 条）。 */
export const LEGACY_MODEL_KEYS = ["model", "model_reasoning_effort", "model_context_window"] as const;

/**
 * Codex 的模型清单与 0.11.0 遗留配置（Agent 接入整合 A2 起）。
 *
 * SuDuo 自身不再写 Codex 的配置文件（R1、ADR-0018）：0.11.0 的保存（写 config.toml、`codex login --with-api-key`）已停用，
 * 「SuDuo 保管的 Key」按线程注入（launch-access.ts）。这里只剩：
 * - 读：0.11.0 写进用户 config.toml 的 `model_provider = "suduo"` 与 `[model_providers.suduo]`（迁移提示），经 Codex 的 config/read，不读 auth.json；
 * - 还原：成员点「还原」时用 Codex 的 config/batchWrite 删掉这些项（可选一并删同期写入的模型项）；
 * - Codex 官方 model/list 的清单。
 */
export class ModelProviderService {
  constructor(private readonly options: ModelProviderServiceOptions) {}

  /**
   * 0.11.0 遗留检测：只看用户自己那一层（config.toml）里 SuDuo 写的项，并给出用户层的原值与 `[model_providers.suduo]` 整张表
   * （还原的确认框据此列出将删除的全部项）；顶层模型三项另给当前生效值（会话模型菜单显示 Codex 的全局默认用）。
   */
  async get(): Promise<CodexLegacyProviderDto> {
    const result = await this.options.controlPlane.configRead({ includeLayers: true });
    const user = userLayerConfig(result.layers);
    const userTable = providerConfig(user, LEGACY_PROVIDER_ID);
    const legacyProvider = userTable ?? providerConfig(result.config, LEGACY_PROVIDER_ID);
    return {
      legacyProviderPresent: user["model_provider"] === LEGACY_PROVIDER_ID || userTable !== null,
      // 地址里带的账号密码与可疑查询参数不回给界面。
      baseUrl: redactUrl(stringValue(legacyProvider?.["base_url"]) ?? "") || null,
      model: stringValue(result.config["model"]) || null,
      reasoningEffort: stringValue(result.config["model_reasoning_effort"]) || null,
      contextWindow: integerValue(result.config["model_context_window"]),
      userLayer: {
        modelProvider: stringValue(user["model_provider"]) || null,
        model: stringValue(user["model"]) || null,
        reasoningEffort: stringValue(user["model_reasoning_effort"]) || null,
        contextWindow: integerValue(user["model_context_window"]),
      },
      legacyProviderTable: userTable === null ? null : (redactSecrets(userTable) as Record<string, JsonValue>),
    };
  }

  /**
   * 还原（成员点的）：只删用户 config.toml 里 SuDuo 当年写的——`model_provider`（仅当值等于 suduo）与 `[model_providers.suduo]`；
   * removeModelKeys 时一并删同期写入的 model、model_reasoning_effort、model_context_window（在用户层里有的才删）。
   * 0.11.0 用 `codex login --with-api-key` 把 Codex 切成了 API Key 登录，这一步替成员还原不了（界面引导重新做 ChatGPT 登录）。
   * 不带版本校验：没有可删的就什么都不写；删除是成员自己确认过的，最坏是删掉了他刚改回去的同名项，能自己再加回来。
   */
  async restore(input: { removeModelKeys: boolean }): Promise<RestoreCodexLegacyProviderResult> {
    const result = await this.options.controlPlane.configRead({ includeLayers: true });
    const user = userLayerConfig(result.layers);
    const removed: string[] = [];
    if (user["model_provider"] === LEGACY_PROVIDER_ID) removed.push("model_provider");
    if (providerConfig(user, LEGACY_PROVIDER_ID) !== null) removed.push(`model_providers.${LEGACY_PROVIDER_ID}`);
    if (input.removeModelKeys) {
      for (const key of LEGACY_MODEL_KEYS) {
        if (user[key] !== undefined && user[key] !== null) removed.push(key);
      }
    }
    if (removed.length > 0) {
      await this.options.controlPlane.configBatchWrite({
        // 写 null 即删除这个键（整张表写 null 删整表，不留空表）。
        edits: removed.map((keyPath) => ({ keyPath, mergeStrategy: "upsert", value: null })),
        reloadUserConfig: true,
      });
      this.options.onConfigChanged?.();
    }
    return { removed, settings: await this.get() };
  }

  async listModels(): Promise<string[]> {
    const models: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const result = await this.options.controlPlane.modelList({
        ...(cursor === undefined ? {} : { cursor }),
        limit: 100,
      });
      for (const item of result.data) {
        const candidate = asObject(item);
        const id = candidate ? candidate["id"] : undefined;
        if (typeof id === "string" && id !== "") {
          models.push(id);
        }
      }
      if (result.nextCursor === null) {
        break;
      }
      cursor = result.nextCursor;
    }
    return [...new Set(models)];
  }

  /**
   * model/list 的产品化投影（展示名、是否默认、支持的推理强度），供会话级参数选择器使用。
   * 与 listModels 同一次分页读取口径；同 id 只保留第一条。
   */
  async listModelOptions(): Promise<CodexModelOptionDto[]> {
    const data: JsonValue[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const result = await this.options.controlPlane.modelList({
        ...(cursor === undefined ? {} : { cursor }),
        limit: 100,
      });
      data.push(...result.data);
      if (result.nextCursor === null) {
        break;
      }
      cursor = result.nextCursor;
    }
    const seen = new Set<string>();
    const items = parseCodexModelCatalog(data).filter((entry) => {
      if (seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    });
    this.options.onModelOptions?.(items);
    return items;
  }

  /** 当前生效的 Codex 配置里服务商的地址（Codex 自己的配置；没有自定义服务商为空串），供代理连通性检查用。 */
  async configuredGatewayBaseUrl(): Promise<string> {
    const result = await this.options.controlPlane.configRead({ includeLayers: false });
    const providerId = stringValue(result.config["model_provider"]);
    const provider = providerId === null ? null : providerConfig(result.config, providerId);
    return stringValue(provider?.["base_url"]) ?? "";
  }

}

/** 用户层（config.toml）的原文；没有这一层时视为空文件。 */
function userLayerConfig(
  layers: readonly { name: JsonValue; version: string; config: JsonValue }[],
): Record<string, JsonValue> {
  const user = layers.find((layer) => asObject(layer.name)?.["type"] === "user");
  return asObject(user?.config) ?? {};
}

function providerConfig(
  config: Record<string, JsonValue>,
  providerId: string,
): Record<string, JsonValue> | null {
  const providers = asObject(config["model_providers"]);
  return providers ? asObject(providers[providerId]) : null;
}

function asObject(value: JsonValue | undefined): Record<string, JsonValue> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value
    : null;
}

function stringValue(value: JsonValue | undefined): string | null {
  return typeof value === "string" ? value : null;
}

function integerValue(value: JsonValue | undefined): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

/**
 * 看起来像凭据的键（令牌、密钥、密码、凭据、请求头、签名，`key`、`api-key`、`accessKey`、`private_key`、`access_key_id` 这类，
 * 含 `query_params` 里的）：值不回给界面。`env_` 开头的（`env_key`、`env_http_headers`）值是环境变量名，不算；`auth` 是表时逐项看，是字符串时整个遮住。
 */
const SECRET_KEY = /token|secret|passw|credential|authorization|header|cookie|signature|api[_-]?key|access[_-]?key|private[_-]?key|(^|[_-])key$/i;
/** 地址查询参数里另外算凭据的短名（签名、授权码）。 */
const SECRET_QUERY = /^(sig|code)$/i;

/** 表里像凭据的值换成「••••」（含嵌套的表，如 `auth`、`http_headers`、`query_params`）；地址里的账号密码与可疑查询参数也遮住。 */
function redactSecrets(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (typeof value === "string") return redactUrl(value);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      // env_ 开头的（env_key、env_http_headers 等）值是环境变量名，不是凭据。
      (!/^env_/i.test(key) && SECRET_KEY.test(key)) || (/^auth$/i.test(key) && typeof item === "string") ? "••••" : redactSecrets(item),
    ]),
  );
}

/** 像地址的字符串：`https://user:pass@host/…?key=…` 里的账号密码与可疑查询参数换成「••••」；不是地址原样返回。 */
function redactUrl(value: string): string {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  let changed = false;
  if (url.username !== "" || url.password !== "") {
    url.username = "••••";
    url.password = "";
    changed = true;
  }
  for (const name of [...url.searchParams.keys()]) {
    if (SECRET_KEY.test(name) || SECRET_QUERY.test(name)) {
      url.searchParams.set(name, "••••");
      changed = true;
    }
  }
  // 片段里的令牌（`#access_token=…` 这类）整段遮住。
  if (url.hash !== "" && (SECRET_KEY.test(url.hash) || /[#&](sig|code)=/i.test(url.hash))) {
    url.hash = "••••";
    changed = true;
  }
  if (!changed) return value;
  // 原样里有不合规的百分号转义（如 %ZZ）时 decodeURI 会抛错：退回编码后的写法，不让整个读接口失败。
  try {
    return decodeURI(url.toString());
  } catch {
    return url.toString();
  }
}
