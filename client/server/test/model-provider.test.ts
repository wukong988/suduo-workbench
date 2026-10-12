import { describe, expect, it } from "vitest";
import type { JsonValue } from "@suduo/client-contracts";
import { ModelProviderService, type ModelProviderControlPlane } from "../src/application/model-provider-service.js";

/**
 * Agent 接入整合 A2：SuDuo 不再写 Codex 的配置。ModelProviderService 只读出 0.11.0 写进 config.toml 的服务商项（迁移提示），
 * 成员点「还原」时只删 SuDuo 当年写的（model_provider = "suduo" 与 [model_providers.suduo]），模型三项由成员决定。
 */

/** 0.11.0 第一次保存「模型服务」后用户 config.toml 的样子。 */
const LEGACY_USER: Record<string, JsonValue> = {
  model_provider: "suduo",
  model: "gpt-6-sol",
  model_reasoning_effort: "high",
  model_context_window: 400_000,
  model_providers: {
    suduo: { name: "SuDuo 模型服务", base_url: "https://relay.example.com/v1", wire_api: "responses" },
    mine: { name: "Mine", base_url: "https://mine.example.com/v1" },
  },
};

class FakeControlPlane implements ModelProviderControlPlane {
  writes: Array<Parameters<ModelProviderControlPlane["configBatchWrite"]>[0]> = [];

  constructor(
    public user: Record<string, JsonValue>,
    /** 其他层合并进来的（如项目层）；生效配置 = 用户层 + 这些。 */
    private readonly overlay: Record<string, JsonValue> = {},
  ) {}

  async configRead() {
    return {
      config: { ...this.user, ...this.overlay },
      origins: {},
      layers: [{ name: { type: "user", file: "/fixture/config.toml" }, version: "v1", config: this.user }],
    };
  }

  async configBatchWrite(input: Parameters<ModelProviderControlPlane["configBatchWrite"]>[0]) {
    this.writes.push(input);
    const next: Record<string, JsonValue> = structuredClone(this.user);
    for (const edit of input.edits) {
      const [head, tail] = edit.keyPath.split(".", 2) as [string, string | undefined];
      if (tail === undefined) delete next[head];
      else delete (next[head] as Record<string, JsonValue>)[tail];
    }
    this.user = next;
    return { status: "ok" as const, version: "v2", overriddenMetadata: null };
  }

  async modelList() {
    return { data: [], nextCursor: null };
  }
}

describe("0.11.0 遗留检测", () => {
  it("用户层有 model_provider = suduo：报遗留，带出地址与模型三项", async () => {
    const service = new ModelProviderService({ controlPlane: new FakeControlPlane(structuredClone(LEGACY_USER)) });
    await expect(service.get()).resolves.toEqual({
      legacyProviderPresent: true,
      baseUrl: "https://relay.example.com/v1",
      model: "gpt-6-sol",
      reasoningEffort: "high",
      contextWindow: 400_000,
      userLayer: { modelProvider: "suduo", model: "gpt-6-sol", reasoningEffort: "high", contextWindow: 400_000 },
      legacyProviderTable: { name: "SuDuo 模型服务", base_url: "https://relay.example.com/v1", wire_api: "responses" },
    });
  });

  it("用户层原值与生效值分开给（确认框列用户层的）；表里像凭据的值不回给界面", async () => {
    const control = new FakeControlPlane(
      {
        model_provider: "suduo",
        model_providers: {
          suduo: {
            base_url: "https://me:sk-in-url@relay.example.com/v1?key=sk-in-query&api-version=2025",
            env_key: "RELAY_KEY",
            experimental_bearer_token: "sk-should-not-leave",
            http_headers: { Authorization: "Bearer sk-x" },
            query_params: { "api-key": "sk-in-params", "api-version": "2025" },
            auth: { command: "fetch-token", args: ["--aud", "codex"] },
          },
        },
      },
      { model: "from-project-layer" },
    );
    const dto = await new ModelProviderService({ controlPlane: control }).get();
    expect(dto.model).toBe("from-project-layer");
    expect(dto.userLayer).toEqual({ modelProvider: "suduo", model: null, reasoningEffort: null, contextWindow: null });
    expect(dto.legacyProviderTable).toEqual({
      base_url: "https://••••@relay.example.com/v1?key=••••&api-version=2025",
      env_key: "RELAY_KEY",
      experimental_bearer_token: "••••",
      http_headers: "••••",
      query_params: { "api-key": "••••", "api-version": "2025" },
      auth: { command: "fetch-token", args: ["--aud", "codex"] },
    });
    // 迁移提示里的地址同样遮住地址里的凭据。
    expect(dto.baseUrl).not.toContain("sk-");
    expect(JSON.stringify(dto)).not.toContain("sk-");
  });

  it("遮挡补全：凭据类键名、字符串形式的 auth、签名与授权码查询参数、片段里的令牌；畸形百分号转义不让读接口失败", async () => {
    const control = new FakeControlPlane({
      model_provider: "suduo",
      model_providers: {
        suduo: {
          base_url: "https://u:p@relay.example.com/x?a=%ZZ&sig=sk-sig#access_token=sk-frag",
          auth: "sk-auth-string",
          credentials: { user: "sk-cred" },
          accessKey: "sk-ak",
          privateKey: "sk-pk",
          access_key_id: "sk-akid",
          openaiApiKey: "sk-oak",
          extra: "https://relay.example.com/cb?code=sk-code",
        },
      },
    });
    const dto = await new ModelProviderService({ controlPlane: control }).get();
    expect(JSON.stringify(dto)).not.toContain("sk-");
    expect(dto.legacyProviderTable).toMatchObject({ auth: "••••", credentials: "••••", accessKey: "••••", privateKey: "••••", access_key_id: "••••", openaiApiKey: "••••" });
  });

  it("env_ 开头的键值是环境变量名，不遮", async () => {
    const control = new FakeControlPlane({
      model_provider: "suduo",
      model_providers: { suduo: { base_url: "https://relay.example.com/v1", env_key: "RELAY_KEY", env_key_instructions: "set RELAY_KEY", env_http_headers: { "X-Org": "ORG_ID_ENV" } } },
    });
    const dto = await new ModelProviderService({ controlPlane: control }).get();
    expect(dto.legacyProviderTable).toMatchObject({ env_key: "RELAY_KEY", env_key_instructions: "set RELAY_KEY", env_http_headers: { "X-Org": "ORG_ID_ENV" } });
  });

  it("用户自己的服务商（不是 suduo）不算遗留；只剩 [model_providers.suduo] 表也算", async () => {
    const own = new ModelProviderService({
      controlPlane: new FakeControlPlane({ model_provider: "mine", model_providers: { mine: { base_url: "https://mine.example.com/v1" } } }),
    });
    await expect(own.get()).resolves.toMatchObject({ legacyProviderPresent: false, baseUrl: null });
    const tableOnly = new ModelProviderService({
      controlPlane: new FakeControlPlane({ model_providers: { suduo: { base_url: "https://relay.example.com/v1" } } }),
    });
    await expect(tableOnly.get()).resolves.toMatchObject({ legacyProviderPresent: true, baseUrl: "https://relay.example.com/v1" });
  });

  it("生效配置的服务商地址供网络检查用；没有自定义服务商为空串", async () => {
    await expect(new ModelProviderService({ controlPlane: new FakeControlPlane(structuredClone(LEGACY_USER)) }).configuredGatewayBaseUrl()).resolves.toBe(
      "https://relay.example.com/v1",
    );
    await expect(new ModelProviderService({ controlPlane: new FakeControlPlane({}) }).configuredGatewayBaseUrl()).resolves.toBe("");
  });
});

describe("还原（成员点的）", () => {
  it("只删 SuDuo 写的服务商项，模型三项与用户自己的服务商不动；不带版本校验", async () => {
    const control = new FakeControlPlane(structuredClone(LEGACY_USER));
    const service = new ModelProviderService({ controlPlane: control });
    const result = await service.restore({ removeModelKeys: false });
    expect(result.removed).toEqual(["model_provider", "model_providers.suduo"]);
    expect(control.writes).toHaveLength(1);
    expect(control.writes[0]).toEqual({
      edits: [
        { keyPath: "model_provider", mergeStrategy: "upsert", value: null },
        { keyPath: "model_providers.suduo", mergeStrategy: "upsert", value: null },
      ],
      reloadUserConfig: true,
    });
    expect(control.writes[0]).not.toHaveProperty("expectedVersion");
    expect(control.user).toEqual({
      model: "gpt-6-sol",
      model_reasoning_effort: "high",
      model_context_window: 400_000,
      model_providers: { mine: { name: "Mine", base_url: "https://mine.example.com/v1" } },
    });
    expect(result.settings.legacyProviderPresent).toBe(false);
  });

  it("removeModelKeys：一并删用户层里有的模型三项", async () => {
    const control = new FakeControlPlane(structuredClone(LEGACY_USER));
    const result = await new ModelProviderService({ controlPlane: control }).restore({ removeModelKeys: true });
    expect(result.removed).toEqual(["model_provider", "model_providers.suduo", "model", "model_reasoning_effort", "model_context_window"]);
    expect(control.user).toEqual({ model_providers: { mine: { name: "Mine", base_url: "https://mine.example.com/v1" } } });
  });

  it("model_provider 不是 suduo 时不删它；没有可删的就不写", async () => {
    const control = new FakeControlPlane({ model_provider: "mine", model: "gpt-x" });
    const result = await new ModelProviderService({ controlPlane: control }).restore({ removeModelKeys: false });
    expect(result.removed).toEqual([]);
    expect(control.writes).toEqual([]);
    expect(control.user).toEqual({ model_provider: "mine", model: "gpt-x" });
  });

  it("模型项只在用户层里有时才删（别的层来的不动）", async () => {
    const control = new FakeControlPlane({ model_provider: "suduo" }, { model: "from-project" });
    const result = await new ModelProviderService({ controlPlane: control }).restore({ removeModelKeys: true });
    expect(result.removed).toEqual(["model_provider"]);
  });
});
