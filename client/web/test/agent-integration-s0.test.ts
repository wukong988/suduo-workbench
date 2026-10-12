import { describe, expect, it } from "vitest";
import { localizeTurnError, runtimeNoticeText } from "../src/event-projection/shared.js";
import { codexAccessState } from "../src/features/settings/health.js";
import { messagesFor } from "../src/i18n/messages/index.js";

/** Agent 接入整合 S0（0.11.1）：报错与提示不再只按 Codex 说。 */
describe("Agent 自己的登录类报错", () => {
  const zh = messagesFor("zh-CN");
  const en = messagesFor("en");

  it("Claude 的「Not logged in · Please run /login」、令牌过期认作未登录，指向 AI Agent 设置；「Invalid API key」不算（Codex 经网关 401 也这么说）", () => {
    expect(localizeTurnError("Invalid API key", zh)).toBe("Invalid API key");
    for (const raw of ["Not logged in · Please run /login", "OAuth token has expired", "authentication_failed"]) {
      expect(localizeTurnError(raw, zh), raw).toBe(zh.timeline.error.turn.notLoggedIn.text);
    }
    expect(localizeTurnError("Not logged in · Please run /login", en)).toContain("Settings › AI agents");
  });

  it("401 的说法不再只指向模型服务", () => {
    expect(localizeTurnError("401 Unauthorized", zh)).toBe(zh.timeline.error.turn.unauthorized.text);
    expect(zh.timeline.error.turn.unauthorized.text).toContain("AI Agent");
  });
});

describe("找不到 Agent 自己的会话记录", () => {
  it("按 code 用看的人的语言渲染；参数不全退回原文", () => {
    const payload = { code: "agent-history-missing", message: "fallback", params: { agent: "Claude Code" } };
    expect(runtimeNoticeText(payload, messagesFor("zh-CN"))).toBe(
      "Claude Code 找不到这个会话之前的记录（可能被清理了，或项目目录变了），这一轮从头开始，之前的上下文它看不到。",
    );
    expect(runtimeNoticeText(payload, messagesFor("en"))).toContain("Claude Code couldn't find its earlier record");
    expect(runtimeNoticeText({ code: "agent-history-missing", message: "fallback" }, messagesFor("zh-CN"))).toBeNull();
  });
});

describe("「模型服务」三处共用的判定", () => {
  const configured = { baseUrl: "https://llm", apiKeyMasked: "••••1234" } as Parameters<typeof codexAccessState>[0];
  const unset = { baseUrl: "", apiKeyMasked: null } as Parameters<typeof codexAccessState>[0];
  const chatgpt = { mode: "chatgpt" as const, email: null, plan: null, requiresOpenaiAuth: true };
  const none = { mode: "none" as const, email: null, plan: null, requiresOpenaiAuth: true };

  it("配了服务地址或 Codex 已登录 = ready；没配时读登录中 = checking；都没有：默认是 Codex 才 missing", () => {
    expect(codexAccessState(configured, { pending: true }, true)).toBe("ready");
    expect(codexAccessState(unset, { pending: false, data: chatgpt }, true)).toBe("ready");
    expect(codexAccessState(unset, { pending: true }, true)).toBe("checking");
    expect(codexAccessState(unset, { pending: false, data: none }, true)).toBe("missing");
    expect(codexAccessState(unset, { pending: false, data: none }, false)).toBe("notNeeded");
    // 读不到登录状态（如没装 Codex）按没登录算
    expect(codexAccessState(unset, { pending: false, error: new Error("x") }, false)).toBe("notNeeded");
    expect(codexAccessState(undefined, { pending: true }, true)).toBe("checking");
  });
});
