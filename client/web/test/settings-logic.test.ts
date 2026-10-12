import { describe, expect, it } from "vitest";
import { shortenPath } from "../src/features/settings/format.js";
import {
  agentHealthItems,
  codexAccessAlert,
  doctorHealth,
  loginHealth,
  mcpHealth,
  modelHealth,
  networkHealth,
  serviceHealth,
  workspaceHealth,
} from "../src/features/settings/health.js";
import { profileName } from "../src/features/settings/agent-permissions.js";
import {
  agentSettingsTarget,
  searchEntryKey,
  searchSettings,
  SETTINGS_SEARCH_INDEX,
  settingsHref,
  settingsSections,
  targetFromLegacyHash,
} from "../src/features/settings/sections.js";
import { normalizeBinPath } from "../src/features/settings/sections/agents/AgentDetail.js";
import { effortOptions, parseContextWindow, originLabel } from "../src/features/settings/sections/ModelSection.js";
import { networkReason, validateProxyUrl } from "../src/features/settings/sections/ProxySection.js";
import { validateServiceUrl } from "../src/features/settings/sections/ServiceSection.js";
import { availabilityText } from "../src/features/settings/sections/WorkspaceSection.js";
import type { ProxyConnectivityDto } from "@suduo/client-contracts";
import { messagesFor } from "../src/i18n/messages/index.js";

const signedIn = {
  configured: true,
  baseUrl: "http://192.168.1.10:4100",
  session: { user: { id: "u1", loginName: "sue", displayName: "Sue" }, expiresAt: "2026-10-28T00:00:00.000Z" },
  mappingCount: 1,
};

describe("设置分组与搜索", () => {
  it("旧版 /settings#组 映射到新位置；原「模型服务」落到 AI Agent › Codex（A1）", () => {
    expect(targetFromLegacyHash("#account")).toEqual({ section: "account" });
    expect(targetFromLegacyHash("#capability")).toEqual({ section: "skills" });
    expect(targetFromLegacyHash("#security")).toEqual({ section: "execution" });
    expect(targetFromLegacyHash("#diagnostics")).toEqual({ section: "diagnostics" });
    expect(targetFromLegacyHash("proxy")).toEqual({ section: "proxy" });
    expect(targetFromLegacyHash("#model")).toEqual({ section: "agents", agentId: "codex", anchor: "codex-access" });
    expect(targetFromLegacyHash("#agents")).toEqual({ section: "agents" });
    expect(targetFromLegacyHash("")).toBeNull();
    expect(targetFromLegacyHash("#nope")).toBeNull();
  });

  it("进模型服务的入口落到 Codex 详情页的「接入」一块；其他家落到详情页顶部", () => {
    expect(agentSettingsTarget("codex")).toEqual({ section: "agents", agentId: "codex", anchor: "codex-access" });
    expect(settingsHref(agentSettingsTarget("codex"))).toBe("/settings/agents/codex#codex-access");
    expect(settingsHref(agentSettingsTarget("claude-code"))).toBe("/settings/agents/claude-code");
    expect(settingsHref({ section: "proxy", anchor: "proxy-test" })).toBe("/settings/proxy#proxy-test");
  });

  it("Agent 名字只有 known-agents 一份：执行与安全分列表的列头也从那里取", () => {
    expect([profileName("codex"), profileName("claude"), profileName("opencode")]).toEqual(["Codex", "Claude Code", "OpenCode"]);
  });

  it("分组按 A1 的信息架构：通用（含 AI Agent、执行与安全、网络代理）· 能力（Skills、MCP）· 其他；没有「Codex」段与「模型服务」", () => {
    const sections = settingsSections(undefined, true);
    expect(sections.map((section) => section.title)).toEqual([
      "外观",
      "通知",
      "账号",
      "需求服务",
      "代码目录",
      "AI Agent",
      "执行与安全",
      "网络代理",
      "Skills",
      "MCP 服务",
      "桌面应用",
      "诊断",
      "关于",
    ]);
    const band = (name: string) => sections.filter((section) => section.band === name).map((section) => section.id);
    expect(band("general")).toEqual(["appearance", "notifications", "account", "service", "workspace", "agents", "execution", "proxy"]);
    expect(band("capabilities")).toEqual(["skills", "mcp"]);
    expect(band("other")).toEqual(["desktop", "diagnostics", "about"]);
    expect(messagesFor("zh-CN").settings.bands).toEqual({ general: "通用", capabilities: "能力", other: "其他" });
    expect(sections.map((section) => section.id)).not.toContain("model");
  });

  it("搜索按标题、分组名和关键词匹配，多个词需同时命中", () => {
    expect(searchSettings("暗色").map((item) => item.anchor)).toEqual(["theme"]);
    expect(searchSettings("代理 socks").map((item) => item.anchor)).toEqual(["proxy-all"]);
    expect(searchSettings("API").some((item) => item.anchor === "api-key")).toBe(true);
    expect(searchSettings("   ")).toEqual([]);
    // AI Agent 与桌面应用也搜得到；桌面应用只在安装版里出现
    expect(searchSettings("Claude").map((item) => item.anchor)).toContain("agents-list");
    expect(searchSettings("并发").map((item) => item.anchor)).toEqual(["agents-concurrency"]);
    expect(searchSettings("开机", undefined, false)).toEqual([]);
    expect(searchSettings("开机", undefined, true).map((item) => item.anchor)).toEqual(["desktop-open-at-login"]);
    // 索引里（位置, 锚点）不重复，搜索结果跳转才不会落错行。
    const keys = SETTINGS_SEARCH_INDEX.map(searchEntryKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("原「模型服务」各行与直接编辑配置文件指向 Codex 详情页的对应行；Agent 名字搜得到各家详情（A1）", () => {
    const [url] = searchSettings("模型服务地址");
    expect(url).toMatchObject({ section: "agents", agentId: "codex", anchor: "model-url", title: "模型服务地址", where: "AI Agent › Codex" });
    expect(searchSettings("API").find((item) => item.anchor === "api-key")).toMatchObject({ agentId: "codex" });
    expect(searchSettings("ChatGPT").map((item) => item.anchor)).toContain("model-chatgpt");
    expect(searchSettings("配置文件")).toEqual([
      { section: "agents", agentId: "codex", anchor: "config-file", title: "直接编辑 Codex 配置文件", where: "AI Agent › Codex" },
    ]);
    // 旧叫法也搜得到：「模型服务」这几个字落在 Codex 的那几行上，不再有单独的分组。
    expect(searchSettings("模型服务").every((item) => item.agentId === "codex")).toBe(true);
    expect(searchSettings("Gemini").find((item) => item.agentId === "gemini")).toMatchObject({
      section: "agents",
      anchor: "agent-status",
      title: "Gemini CLI",
      where: "AI Agent",
    });
    expect(searchSettings("OpenCode 路径").map((item) => item.agentId ?? item.anchor)).toEqual(["agents-list", "opencode"]);
    expect(searchSettings("claude code").some((item) => item.agentId === "claude-code")).toBe(true);
    // 只搜「路径」「诊断」这类词时不把八家详情都列出来。
    expect(searchSettings("路径").map((item) => item.anchor)).toEqual(["mappings", "agents-list"]);
    expect(searchSettings("诊断").map((item) => item.anchor)).toEqual(["health", "all-checks"]);
  });
});

describe("表单校验", () => {
  it("上下文上限：留空为不声明；非整数、越界都拒绝（不会得到 NaN）", () => {
    expect(parseContextWindow("")).toEqual({ ok: true, value: null });
    expect(parseContextWindow(" 200,000 ")).toEqual({ ok: true, value: 200000 });
    expect(parseContextWindow("abc").ok).toBe(false);
    expect(parseContextWindow("12.5").ok).toBe(false);
    expect(parseContextWindow("20万").ok).toBe(false);
    expect(parseContextWindow("3999").ok).toBe(false);
    expect(parseContextWindow("100000001").ok).toBe(false);
  });

  it("代理地址与服务端同一套规则", () => {
    expect(validateProxyUrl("")).toBeNull();
    expect(validateProxyUrl("http://127.0.0.1:7890")).toBeNull();
    expect(validateProxyUrl("socks5h://proxy:1080")).toBeNull();
    expect(validateProxyUrl("ftp://proxy:21")).toContain("只支持");
    expect(validateProxyUrl("http://user:pass@proxy:8080")).toContain("账号密码");
    expect(validateProxyUrl("http://proxy:8080/path")).toContain("不带路径");
    expect(validateProxyUrl("proxy:8080")).not.toBeNull();
  });

  it("需求服务地址必须是 http(s)", () => {
    expect(validateServiceUrl("http://192.168.1.10:4100")).toBeNull();
    expect(validateServiceUrl("")).toContain("请填写");
    expect(validateServiceUrl("192.168.1.10")).not.toBeNull();
    expect(validateServiceUrl("ftp://x")).toContain("http");
  });
});

describe("界面用语", () => {
  it("配置层来源翻译成人话，来自自己配置时不显示", () => {
    expect(originLabel({ name: { type: "user" }, version: "1" })).toBeNull();
    expect(originLabel({ name: "system", version: "1" })).toBe("系统配置");
    expect(originLabel({ name: { type: "legacyManagedConfigTomlFromMdm" }, version: "1" })).toBe("管理员配置");
    expect(originLabel(null)).toBeNull();
  });

  // 字段名换成界面叫法已由本机服务在报错里直接做（S5），这里只看试连失败的原因。
  it("试连失败的原因换成界面用语", () => {
    const failed = (failure: ProxyConnectivityDto["failure"]): ProxyConnectivityDto => ({
      reachable: false,
      targetOrigin: "https://api.example.com",
      usingProxy: false,
      message: "本机服务写的说明",
      ...(failure === undefined ? {} : { failure }),
    });
    expect(networkReason(failed({ reason: "unreachable", networkCode: null }))).toBe("连接失败");
    expect(networkReason(failed({ reason: "unreachable", networkCode: "ECONNREFUSED" }))).toBe("对方拒绝连接，端口上可能没有服务（ECONNREFUSED）");
    expect(networkReason(failed({ reason: "unreachable", networkCode: "EPROTO" }))).toBe("EPROTO");
    expect(networkReason(failed({ reason: "unreachable", networkCode: "toString" }))).toBe("toString");
    expect(networkReason(failed({ reason: "invalid-proxy" }))).toBe("当前启动环境里的代理变量无效，无法进行连通性检查");
    expect(networkReason(failed({ reason: "invalid-base-url" }))).toBe("当前模型服务地址无效，无法进行连通性检查");
    expect(networkReason(failed(undefined))).toBe("本机服务写的说明");
    expect(networkReason(failed({ reason: "unreachable", networkCode: "ETIMEDOUT" }), messagesFor("en"))).toBe("the connection timed out (ETIMEDOUT)");
  });

  it("目录可用性与路径缩写", () => {
    const ok = { exists: true, readable: true, writable: true, executable: true, available: true, message: "" };
    expect(availabilityText(ok)).toEqual({ ok: true, text: "可用" });
    expect(availabilityText({ ...ok, exists: false, available: false })).toEqual({ ok: false, text: "目录已不存在" });
    expect(availabilityText({ ...ok, writable: false, available: false }).text).toContain("没有权限");
    expect(shortenPath("/Users/sue/code/order")).toBe("~/code/order");
    expect(shortenPath("/srv/code")).toBe("/srv/code");
  });
});

describe("诊断结论", () => {
  it("需求服务：未配置 / 检查中 / 连不上 / 正常，各给修复入口", () => {
    expect(serviceHealth({ ...signedIn, configured: false, baseUrl: null }, { pending: false })).toMatchObject({
      status: "fail",
      fix: { section: "service" },
    });
    expect(serviceHealth(signedIn, { pending: true }).status).toBe("checking");
    expect(serviceHealth(signedIn, { pending: false, error: new Error("down") })).toMatchObject({
      status: "fail",
      detail: "连不上 192.168.1.10:4100",
    });
    expect(serviceHealth(signedIn, { pending: false, data: {} }).status).toBe("ok");
  });

  it("登录：未登录给去登录", () => {
    expect(loginHealth({ ...signedIn, session: null })).toMatchObject({ status: "fail", fix: { login: true } });
    expect(loginHealth(signedIn).detail).toContain("Sue");
  });

  it("各家 Agent（S12）：自检里每家一项，结论与说明照服务端；没通过的给 AI Agent 设置入口；自检没出来时不占位", () => {
    const checks = [
      { id: "suduo.codex-cli", name: "Codex CLI", status: "pass" as const, message: "ok", agentId: "codex" },
      { id: "suduo.agent", name: "OpenCode", status: "pass" as const, message: "已安装", agentId: "opencode" },
      { id: "suduo.agent", name: "Claude Code", status: "warn" as const, message: "需要登录", agentId: "claude-code" },
    ];
    expect(agentHealthItems({ pending: false, data: { checks } })).toEqual([
      { key: "agent:opencode", title: "OpenCode", status: "ok", detail: "已安装" },
      { key: "agent:claude-code", title: "Claude Code", status: "warn", detail: "需要登录", fix: { label: "查看", agentId: "claude-code" } },
    ]);
    expect(agentHealthItems({ pending: true })).toEqual([]);
  });

  it("查不到时如实写「没能完成检查」，不当成正常", () => {
    const failed = { pending: false, error: { status: 503, code: "DEPENDENCY_UNAVAILABLE", message: "down" } };
    expect(doctorHealth(failed, "codex").status).toBe("unknown");
    expect(networkHealth(failed).status).toBe("unknown");
    expect(mcpHealth(failed).status).toBe("unknown");
    expect(networkHealth(failed).detail).toContain("没能完成检查");
  });

  it("模型服务：未配置 → 去配置；取不到模型清单 → 有问题；有配置提醒 → 需要留意", () => {
    const provider = {
      providerId: "g",
      providerName: "g",
      baseUrl: "https://llm",
      apiKeyMasked: "由 Codex 管理",
      model: null,
      reasoningEffort: null,
      contextWindow: null,
      origins: { providerId: null, baseUrl: null, model: null, reasoningEffort: null, contextWindow: null },
    };
    // 修复入口落到 Codex 详情页的「接入」一块（A1）。
    expect(modelHealth({ pending: false, data: { ...provider, apiKeyMasked: null } }, { pending: true }, null)).toMatchObject({
      status: "warn",
      fix: { label: "去配置", agentId: "codex", anchor: "codex-access" },
    });
    expect(modelHealth({ pending: false, data: provider }, { pending: false, error: new Error("401") }, null).fix).toEqual({
      label: "去检查",
      agentId: "codex",
      anchor: "codex-access",
    });
    expect(modelHealth({ pending: false, data: provider }, { pending: false, error: new Error("401") }, null).status).toBe("fail");
    expect(
      modelHealth({ pending: false, data: provider }, { pending: false, data: { models: ["a"] } }, { summary: "未知字段" }),
    ).toMatchObject({ status: "warn", detail: "可用，但 Codex 对当前配置有提醒：未知字段" });
    expect(modelHealth({ pending: false, data: provider }, { pending: false, data: { models: ["a", "b"] } }, null).detail).toBe(
      "可用 · 2 个模型",
    );
    // 没配服务地址：Codex 用 ChatGPT 登录了也算配好，接着看模型清单（与分组红点、模型服务页同一判定）
    const unset = { ...provider, baseUrl: "", apiKeyMasked: null };
    const chatgpt = { mode: "chatgpt" as const, email: "a@b.c", plan: "plus", requiresOpenaiAuth: true };
    const none = { mode: "none" as const, email: null, plan: null, requiresOpenaiAuth: true };
    expect(
      modelHealth({ pending: false, data: unset }, { pending: false, data: { models: ["a"] } }, null, { account: { pending: false, data: chatgpt }, isDefault: true }),
    ).toMatchObject({ status: "ok", detail: "可用 · 1 个模型" });
    expect(modelHealth({ pending: false, data: unset }, { pending: true }, null, { account: { pending: true }, isDefault: true }).status).toBe("checking");
    // 都没配：默认 Agent 是 Codex 才提醒；不是时只是说明，不挂红点
    expect(
      modelHealth({ pending: false, data: unset }, { pending: false, error: new Error("x") }, null, { account: { pending: false, data: none }, isDefault: true }),
    ).toMatchObject({ status: "warn", fix: { agentId: "codex" } });
    expect(
      modelHealth({ pending: false, data: unset }, { pending: false, error: new Error("x") }, null, { account: { pending: false, data: none }, isDefault: false }),
    ).toMatchObject({ status: "ok", detail: "Codex 还没配置；默认 Agent 不是 Codex，用到 Codex 时再配置" });
  });

  it("「模型服务」的提醒（导航「AI Agent」提示点与总览 Codex 一行共用）：读不到 / 没配好 / 模型清单失败为危险，配置提醒为警告", () => {
    const provider = {
      providerId: "g",
      providerName: "g",
      baseUrl: "https://llm",
      apiKeyMasked: "由 Codex 管理",
      model: null,
      reasoningEffort: null,
      contextWindow: null,
      origins: { providerId: null, baseUrl: null, model: null, reasoningEffort: null, contextWindow: null },
    };
    const unset = { ...provider, baseUrl: "", apiKeyMasked: null };
    const none = { mode: "none" as const, email: null, plan: null, requiresOpenaiAuth: true };
    const ok = { pending: false, data: { models: ["a"] } };
    const codexDefault = { account: { pending: false, data: none }, isDefault: true };
    expect(codexAccessAlert({ pending: false, error: new Error("x") }, ok, null, codexDefault)).toEqual({ tone: "danger", reason: "unreadable" });
    expect(codexAccessAlert({ pending: false, data: unset }, ok, null, codexDefault)).toEqual({ tone: "danger", reason: "missing" });
    expect(codexAccessAlert({ pending: false, data: provider }, { pending: false, error: new Error("401") }, { summary: null }, codexDefault)).toEqual({
      tone: "danger",
      reason: "modelsFailed",
    });
    expect(codexAccessAlert({ pending: false, data: provider }, ok, { summary: "未知字段" }, codexDefault)).toEqual({ tone: "warning", reason: "configWarning" });
    expect(codexAccessAlert({ pending: false, data: provider }, ok, null, codexDefault)).toBeNull();
    // 还在读 Codex 的登录、或默认 Agent 不是 Codex：不提醒。
    expect(codexAccessAlert({ pending: false, data: unset }, ok, null, { account: { pending: true }, isDefault: true })).toBeNull();
    expect(codexAccessAlert({ pending: false, data: unset }, ok, null, { ...codexDefault, isDefault: false })).toBeNull();
    // 正常读取时 error 是 null，不算失败。
    expect(codexAccessAlert({ pending: false, data: provider, error: null }, { pending: false, data: { models: ["a"] }, error: null }, null, codexDefault)).toBeNull();
  });

  it("可执行文件路径：去掉首尾空白与成对的首尾引号，空了表示自动查找；~ 不展开、不拦", () => {
    expect(normalizeBinPath('  "C:\\Program Files\\nodejs\\claude.cmd"  ')).toBe("C:\\Program Files\\nodejs\\claude.cmd");
    expect(normalizeBinPath("'/opt/bin/claude'")).toBe("/opt/bin/claude");
    expect(normalizeBinPath(" /usr/local/bin/claude ")).toBe("/usr/local/bin/claude");
    expect(normalizeBinPath('"  /opt/bin/claude "')).toBe("/opt/bin/claude");
    expect(normalizeBinPath("~/bin/claude")).toBe("~/bin/claude");
    // 不成对的引号原样留着（不猜）。
    expect(normalizeBinPath('"/opt/bin/claude')).toBe('"/opt/bin/claude');
    expect(normalizeBinPath("   ")).toBeNull();
    expect(normalizeBinPath('""')).toBeNull();
  });

  it("网络、MCP、代码目录", () => {
    expect(networkHealth({ pending: false, data: { reachable: false, usingProxy: true, message: "" } })).toMatchObject({
      status: "fail",
      fix: { section: "proxy" },
    });
    const server = (name: string, startupState: string, enabled = true) =>
      ({ name, enabled, status: { startupState } }) as never;
    expect(mcpHealth({ pending: false, data: { items: [], statusAvailable: true } }).status).toBe("ok");
    expect(
      mcpHealth({ pending: false, data: { items: [server("a", "ready"), server("b", "failed")], statusAvailable: true } }),
    ).toMatchObject({ status: "warn", detail: "「b」没有连上", fix: { section: "mcp" } });
    expect(mcpHealth({ pending: false, data: { items: [server("b", "failed", false)], statusAvailable: true } }).status).toBe("ok");
    const mapping = (available: boolean) =>
      ({
        remoteProjectId: "p1",
        localProjectId: "l1",
        rootPath: "/x",
        localProjectName: "支付",
        lastValidatedAt: 0,
        verification: { exists: available, readable: available, writable: available, executable: available, available, message: "" },
      }) as never;
    expect(workspaceHealth({ pending: false, data: [] }, () => "").status).toBe("warn");
    expect(workspaceHealth({ pending: false, data: [mapping(false)] }, () => "支付网关")).toMatchObject({
      status: "fail",
      detail: "「支付网关」的目录已不存在",
    });
    expect(workspaceHealth({ pending: false, data: [mapping(true)] }, () => "").status).toBe("ok");
  });
});

describe("默认推理强度的选项", () => {
  const models = {
    models: ["gpt-6-sol", "gpt-5.5"],
    items: [
      { id: "gpt-6-sol", model: "gpt-6-sol", displayName: "GPT-6-Sol", isDefault: false, supportedReasoningEfforts: ["ultra", "low", "medium", "high", "xhigh", "max"], defaultReasoningEffort: "medium" },
      { id: "gpt-5.5", model: "gpt-5.5", displayName: "GPT-5.5", isDefault: true, supportedReasoningEfforts: ["minimal", "low", "medium", "high"], defaultReasoningEffort: "medium" },
    ],
  };

  it("按选中模型在清单里声明的档位，从弱到强排好", () => {
    // ultra（极致+，会自动分派子代理）暂不提供。
    expect(effortOptions(models, "gpt-6-sol", "")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("没选模型时按 Codex 的默认模型", () => {
    expect(effortOptions(models, "", "")).toEqual(["minimal", "low", "medium", "high"]);
  });

  it("已保存的值不在其中也保留；模型不在清单里时给常见几档", () => {
    expect(effortOptions(models, "gpt-6-sol", "minimal")).toEqual(["low", "medium", "high", "xhigh", "max", "minimal"]);
    expect(effortOptions(models, "gpt-6-sol", "ultra")).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(effortOptions(undefined, "my-model", "")).toEqual(["minimal", "low", "medium", "high", "xhigh"]);
  });
});
