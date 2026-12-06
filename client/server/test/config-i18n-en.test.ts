import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentRuntime,
  ApproveResult,
  ProxyConnectivityDto,
  RuntimeEventDraft,
  StartThreadResult,
  StartTurnResult,
} from "@suduo/client-contracts";
import { AgentCatalogService } from "../src/application/agents/agent-catalog-service.js";
import { AgentSettingsStore } from "../src/application/agents/agent-settings-store.js";
import { McpService, type McpCliCommand, type McpControlPlane } from "../src/application/mcp-service.js";
import { LocalSecretStore } from "../src/application/secrets/local-secret-store.js";
import { ProxyConnectivityService } from "../src/application/proxy-connectivity-service.js";
import { SettingsService } from "../src/application/settings-service.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/**
 * `config` 分区：MCP、模型服务、网络代理与试连、Skill、Codex 配置文件、设置读写的报错与提示按请求语言生成。
 * 带 `x-suduo-locale: en` 出英文；不带时用夹具记下的 zh-CN，与迁移前逐字一致。
 * 字段在报错里用界面上的叫法（与以前前端把字段名换成界面叫法后的中文逐字相同）。
 * 请求头里的语言会被记下来，所以每个用例先断言不带头的中文，之后的中文断言显式带 zh-CN。
 */

const HOST = "127.0.0.1:8787";
const EN = { "x-suduo-locale": "en" };
const ZH = { "x-suduo-locale": "zh-CN" };

class IdleRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  async startThread(): Promise<StartThreadResult> {
    throw new Error("not used");
  }
  async startTurn(): Promise<StartTurnResult> {
    throw new Error("not used");
  }
  async approve(): Promise<ApproveResult> {
    return { acknowledged: true };
  }
  async interrupt(): Promise<void> {
    return undefined;
  }
  async *subscribe(): AsyncIterable<RuntimeEventDraft> {
    yield* [];
  }
}

const contexts: Array<ReturnType<typeof createMinimalHttpContext>> = [];

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
});

function setup(overrides: Parameters<typeof createMinimalHttpContext>[1] = {}) {
  const context = createMinimalHttpContext(new IdleRuntime(), overrides);
  contexts.push(context);
  const send = (method: "POST" | "PUT" | "PATCH", url: string, body: unknown, headers: Record<string, string> = {}) =>
    context.server.inject({
      method,
      url,
      headers: { host: HOST, origin: `http://${HOST}`, "content-type": "application/json", ...headers },
      payload: JSON.stringify(body),
    });
  const get = (url: string, headers: Record<string, string> = {}) =>
    context.server.inject({ method: "GET", url, headers: { host: HOST, ...headers } });
  return { ...context, send, get };
}

const errorOf = (response: { json(): unknown }) => (response.json() as { error: { code: string; message: string } }).error;

describe("网络代理与本机设置", () => {
  it("代理校验用界面上的字段叫法", async () => {
    const { send } = setup();
    expect(errorOf(await send("PATCH", "/api/v1/settings", { httpsProxy: "not a url" })).message).toBe(
      "HTTPS 代理 不是合法代理 URL",
    );
    expect(errorOf(await send("PATCH", "/api/v1/settings", { httpsProxy: "not a url" }, EN)).message).toBe(
      "HTTPS proxy isn't a valid proxy URL",
    );
    expect(errorOf(await send("PATCH", "/api/v1/settings", { allProxy: "http://user:pass@proxy.test" }, EN)).message).toBe(
      "Proxy for other connections can't include a username or password yet",
    );
    expect(errorOf(await send("PATCH", "/api/v1/settings", { noProxy: "a\nb" }, EN)).message).toBe(
      "No-proxy addresses can't contain line breaks",
    );
    expect(errorOf(await send("PATCH", "/api/v1/settings", { noProxy: 1 }, ZH)).message).toBe("不走代理的地址 必须是字符串");
    // 试连的草稿同样校验。
    expect(errorOf(await send("POST", "/api/v1/settings/proxy/test", { httpProxy: "ftp://proxy.test" }, EN)).message).toBe(
      "HTTP proxy supports only http, https, socks5, and socks5h",
    );
  });

  it("设置读写的其它报错", async () => {
    const { send } = setup();
    expect(errorOf(await send("PATCH", "/api/v1/settings", { defaultApprovalMode: "never" })).message).toBe(
      "defaultApprovalMode 仅允许 ask / auto / full",
    );
    expect(errorOf(await send("PATCH", "/api/v1/settings", { gitAutoCheckpointDefault: "yes" }, EN)).message).toBe(
      "gitAutoCheckpointDefault must be a boolean",
    );
  });

  it("环境变量锁定全局 Skill 时的说明", async () => {
    const context = setup();
    const settings = new SettingsService(join(context.projectRoot, "locked-settings.json"), { SUDUO_GLOBAL_SKILLS: "1" });
    await expect(settings.update({ globalSkills: false })).rejects.toMatchObject({
      statusCode: 409,
      message: "globalSkills 已被环境变量 SUDUO_GLOBAL_SKILLS 锁定",
    });
    const error = await settings.update({ globalSkills: false }).catch((cause: unknown) => cause);
    expect((error as { localizedMessage(locale: "en"): string }).localizedMessage("en")).toBe(
      "globalSkills is locked by the SUDUO_GLOBAL_SKILLS environment variable",
    );
  });

  it("试连结论的说明按请求语言（界面另按 failure 渲染）", async () => {
    const context = createMinimalHttpContext(new IdleRuntime());
    contexts.push(context);
    const settings = new SettingsService(join(context.projectRoot, "probe-settings.json"));
    const service = new ProxyConnectivityService(settings, { modelGatewayBaseUrl: async () => "ftp://models.example" });
    const zh = await service.test({}, "zh-CN");
    const en = await service.test({}, "en");
    expect(zh).toMatchObject({ failure: { reason: "invalid-base-url" }, message: "当前模型网关地址无效，无法进行连通性检查" });
    expect(en).toMatchObject({
      failure: { reason: "invalid-base-url" },
      message: "The model service URL is invalid, so the connection can't be checked",
    } satisfies Partial<ProxyConnectivityDto>);
  });
});

describe("接入（SuDuo 保管的 Key，A2）", () => {
  const catalog = () => {
    const context = createMinimalHttpContext(new IdleRuntime());
    contexts.push(context);
    return new AgentCatalogService({
      store: new AgentSettingsStore(join(context.projectRoot, "agent-settings.json")),
      codexBin: "/fixture/codex",
      secrets: new LocalSecretStore(join(context.projectRoot, "secrets", "access.json")),
    });
  };
  const messages = (run: () => unknown): { zh: string; en: string } => {
    try {
      run();
    } catch (error) {
      const localized = error as { localizedMessage(locale: "zh-CN" | "en"): string };
      return { zh: localized.localizedMessage("zh-CN"), en: localized.localizedMessage("en") };
    }
    throw new Error("expected a validation error");
  };

  it("字段校验用界面上的叫法", () => {
    const agents = catalog();
    expect(messages(() => agents.updateSettings({ agents: [{ id: "codex", baseUrl: "ftp://models.example" }] }))).toEqual({
      zh: "自定义 API 地址 仅支持 http/https",
      en: "Custom API URL must use http or https",
    });
    expect(messages(() => agents.updateSettings({ agents: [{ id: "codex", model: 'bad"model' }] })).en).toBe("Model name isn't a valid model name");
    expect(messages(() => agents.updateSettings({ agents: [{ id: "codex", contextWindow: 10 }] }))).toEqual({
      zh: "上下文上限 必须是 4000 ~ 100000000 之间的整数（tokens）",
      en: "Context limit must be a whole number from 4,000 to 100,000,000 (tokens)",
    });
    expect(messages(() => agents.setKey("codex", "short"))).toEqual({ zh: "Key 格式无效", en: "Key isn't in a valid format" });
  });

  it("只有 Codex 与 Claude Code 能用 SuDuo 保管的 Key；模型名只对 Codex", () => {
    const agents = catalog();
    expect(messages(() => agents.updateSettings({ agents: [{ id: "qwen-code", access: "suduo_key" }] }))).toEqual({
      zh: "Qwen Code 暂不支持使用 SuDuo 保管的 Key，请用它自己的登录或配置",
      en: "Qwen Code can't use a key kept by SuDuo yet; use its own sign-in or config",
    });
    expect(messages(() => agents.setKey("qwen-code", "sk-test-0123456789")).en).toBe(
      "Qwen Code can't use a key kept by SuDuo yet; use its own sign-in or config",
    );
    expect(messages(() => agents.updateSettings({ agents: [{ id: "claude-code", model: "claude-x" }] }))).toEqual({
      zh: "模型名与上下文上限只对 Codex 生效",
      en: "Model name and context limit apply to Codex only",
    });
    expect(messages(() => agents.updateSettings({ agents: [{ id: "codex", access: "other" as "agent" }] })).en).toBe(
      "access must be agent or suduo_key",
    );
  });
});

describe("MCP", () => {
  it("校验报错与保存结果的说明按请求语言", async () => {
    const mcp = new McpService({
      controlPlane: new QuietMcpControlPlane(),
      codexBin: "/fixture/codex",
      codexHome: "/tmp/suduo-codex-home",
      cliRunner: async (command: McpCliCommand) => {
        if (command.args[1] === "get") {
          return {
            status: 0,
            stdout: Buffer.from(
              JSON.stringify({ name: "files", enabled: true, transport: { type: "stdio", command: "node", args: [], env_vars: [] } }),
            ),
            stderr: Buffer.alloc(0),
          };
        }
        return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      },
    });
    const { send } = setup({ mcp });
    const create = (body: unknown, headers: Record<string, string> = {}) =>
      send("POST", "/api/v1/mcp/servers", body, headers);

    expect(errorOf(await create({ name: "1bad", transport: { type: "stdio", command: "node" } })).message).toBe(
      "MCP 名称仅允许字母开头的字母、数字、下划线或连字符（最多 64 位）",
    );
    expect(errorOf(await create({ name: "1bad", transport: { type: "stdio", command: "node" } }, EN)).message).toBe(
      "MCP names must start with a letter and use only letters, digits, underscores, or hyphens (up to 64 characters)",
    );
    expect(errorOf(await create({ name: "files", transport: { type: "ws" } }, EN)).message).toBe(
      "transport.type must be stdio or http",
    );
    expect(((await create({ name: "files", transport: { type: "stdio", command: "node" } }, EN)).json() as { message: string }).message).toBe(
      "Added the MCP server through Codex's official interface and reloaded it.",
    );
    expect(((await create({ name: "files", transport: { type: "stdio", command: "node" } }, ZH)).json() as { message: string }).message).toBe(
      "已通过 Codex 官方接口新增并重载 MCP 服务器。",
    );
  });
});

describe("Skill 与 Codex 配置文件", () => {
  it("安装报错按请求语言", async () => {
    const { send } = setup();
    const install = (headers: Record<string, string> = {}) =>
      send("POST", "/api/v1/skills/install", { source: "folder", path: "/nonexistent-suduo-skill" }, headers);
    expect(errorOf(await install()).message).toBe("文件夹不存在：/nonexistent-suduo-skill");
    expect(errorOf(await install(EN)).message).toBe("Folder not found: /nonexistent-suduo-skill");
    expect(errorOf(await send("POST", "/api/v1/skills/install", { source: "zip", fileName: "a.zip", dataBase64: "" }, EN)).message).toBe(
      "The zip has no content",
    );
  });

  it("只能打开当前 CODEX_HOME 的 config.toml", async () => {
    const { send } = setup({ codexHome: "/tmp/suduo-codex-home", openCodexConfigFile: async () => undefined });
    const open = (headers: Record<string, string> = {}) =>
      send("POST", "/api/v1/codex/config-file/open", { path: "/etc/other.toml" }, headers);
    expect(errorOf(await open()).message).toBe("只能打开当前 CODEX_HOME 的 config.toml");
    expect(errorOf(await open(EN)).message).toBe("Only config.toml in the current CODEX_HOME can be opened");
  });
});

class QuietMcpControlPlane implements McpControlPlane {
  async configRead() {
    return { config: {}, origins: {}, layers: [] };
  }
  async configBatchWrite(): Promise<never> {
    throw new Error("not used");
  }
  async mcpServerStatusList() {
    return { data: [], nextCursor: null };
  }
  async mcpServerOauthLogin(): Promise<never> {
    throw new Error("not used");
  }
  async mcpServerRefresh() {
    return undefined;
  }
}
