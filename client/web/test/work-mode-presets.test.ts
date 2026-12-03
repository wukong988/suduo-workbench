import { describe, expect, it } from "vitest";
import type { AgentDto, WorkModePresetDto } from "@suduo/client-contracts";
import { matchPreset, presetAvailability, presetLabel, workerCandidates } from "../src/features/collab/work-mode-presets.js";
import { searchSettings } from "../src/features/settings/sections.js";
import { messagesFor } from "../src/i18n/messages/index.js";

function agent(overrides: Partial<AgentDto> & Pick<AgentDto, "id" | "displayName">): AgentDto {
  return {
    vendor: "Vendor",
    channel: "acp",
    bundled: false,
    runtimeAvailable: true,
    enabled: true,
    status: "ready",
    reasonCode: null,
    reasonDetail: null,
    version: "1.0.0",
    minVersion: null,
    verifiedVersions: [],
    versionVerified: null,
    executablePath: `/usr/local/bin/${overrides.id}`,
    actions: [],
    capabilities: [],
    readOnlyCapable: false,
    homepageUrl: "https://example.com",
    termsUrl: null,
    checkedAt: 1,
    effectiveSource: "unknown",
    ...overrides,
  };
}

const CLAUDE = agent({ id: "claude-code", displayName: "Claude Code" });
const AGY = agent({ id: "agy", displayName: "Antigravity CLI" });
const CODEX = agent({ id: "codex", displayName: "Codex" });
const DISABLED = agent({ id: "opencode", displayName: "OpenCode", enabled: false });
const NOT_INSTALLED = agent({ id: "gemini", displayName: "Gemini CLI", status: "not_installed" });
const NOT_READY = agent({ id: "qwen-code", displayName: "Qwen Code", status: "auth_required" });
const RUNTIME_UNAVAILABLE = agent({ id: "kimi-code", displayName: "Kimi Code", runtimeAvailable: false });

describe("分工组合纯函数", () => {
  describe("presetLabel", () => {
    const names: Record<string, string> = {
      "claude-code": "Claude Code",
      agy: "Antigravity CLI",
      codex: "Codex",
    };
    const nameOf = (id: string) => names[id] ?? id;

    it("有名字时直接返回名字（去掉首尾空白）", () => {
      const preset: WorkModePresetDto = { id: "p1", name: "  日常主力  ", leadAgentId: "claude-code", workerAgentIds: ["agy", "codex"] };
      expect(presetLabel(preset, nameOf, messagesFor("zh-CN"))).toBe("日常主力");
      expect(presetLabel(preset, nameOf, messagesFor("en"))).toBe("日常主力");
    });

    it("没名字或只有空白时按主理与执行拼出自动名", () => {
      const preset: WorkModePresetDto = { id: "p2", name: "", leadAgentId: "claude-code", workerAgentIds: ["agy", "codex"] };
      expect(presetLabel(preset, nameOf, messagesFor("zh-CN"))).toBe("Claude Code + Antigravity CLI + Codex");
      expect(presetLabel({ ...preset, name: "   " }, nameOf, messagesFor("en"))).toBe("Claude Code + Antigravity CLI + Codex");
    });
  });

  describe("matchPreset", () => {
    const presets: WorkModePresetDto[] = [
      { id: "p1", name: "一组", leadAgentId: "claude-code", workerAgentIds: ["agy", "codex"] },
      { id: "p2", name: "二组", leadAgentId: "claude-code", workerAgentIds: ["codex", "agy"] },
      { id: "p3", name: "三组", leadAgentId: "codex", workerAgentIds: ["agy", "claude-code"] },
    ];

    it("主理相同且执行 Agent 作为集合相等（不看顺序）时返回第一组", () => {
      expect(matchPreset(presets, "claude-code", ["codex", "agy"])?.id).toBe("p1");
      expect(matchPreset(presets, "claude-code", ["agy", "codex"])?.id).toBe("p1");
    });

    it("主理不同不算匹配", () => {
      expect(matchPreset(presets, "agy", ["codex", "claude-code"])).toBeNull();
      expect(matchPreset(presets, "codex", ["claude-code", "agy"])?.id).toBe("p3");
    });

    it("执行 Agent 成员不同或为空时不匹配", () => {
      expect(matchPreset(presets, "claude-code", ["agy"])).toBeNull();
      expect(matchPreset(presets, "claude-code", ["agy", "codex", "opencode"])).toBeNull();
      expect(matchPreset(presets, "claude-code", [])).toBeNull();
      expect(matchPreset([], "claude-code", ["agy"])).toBeNull();
    });
  });

  describe("presetAvailability 与 workerCandidates", () => {
    const allAgents = [CLAUDE, AGY, CODEX, DISABLED, NOT_INSTALLED, NOT_READY, RUNTIME_UNAVAILABLE];

    it("workerCandidates 筛出本版本能驱动、未停用、已安装且不是主理的 Agent（含装了没就绪的）", () => {
      expect(workerCandidates(allAgents, "claude-code").map((item) => item.id)).toEqual(["agy", "codex", "qwen-code"]);
    });

    it("全部可用时保留组合原有顺序且 skipped 为空", () => {
      const result = presetAvailability({ leadAgentId: "claude-code", workerAgentIds: ["codex", "agy", "qwen-code"] }, allAgents);
      expect(result).toEqual({ leadUsable: true, workerAgentIds: ["codex", "agy", "qwen-code"], skipped: [] });
    });

    it("没装、停用、运行时不可用、不在列表或与主理重复的执行 Agent 进入 skipped", () => {
      const result = presetAvailability(
        {
          leadAgentId: "claude-code",
          workerAgentIds: ["codex", "gemini", "opencode", "missing-agent", "kimi-code", "claude-code", "agy"],
        },
        allAgents,
      );
      expect(result).toEqual({
        leadUsable: true,
        workerAgentIds: ["codex", "agy"],
        skipped: ["gemini", "opencode", "missing-agent", "kimi-code", "claude-code"],
      });
    });

    it("主理没装、停用、运行时不可用或不在列表时 leadUsable 为 false", () => {
      expect(presetAvailability({ leadAgentId: "gemini", workerAgentIds: ["codex"] }, allAgents).leadUsable).toBe(false);
      expect(presetAvailability({ leadAgentId: "opencode", workerAgentIds: ["codex"] }, allAgents).leadUsable).toBe(false);
      expect(presetAvailability({ leadAgentId: "kimi-code", workerAgentIds: ["codex"] }, allAgents).leadUsable).toBe(false);
      expect(presetAvailability({ leadAgentId: "unknown", workerAgentIds: ["codex"] }, allAgents).leadUsable).toBe(false);
    });
  });

  describe("设置搜索收录默认分工与分工组合", () => {
    it("中文与英文关键词都能搜到 AI Agent 下的两行", () => {
      expect(searchSettings("分工").map((item) => item.anchor)).toEqual(["work-mode-default", "work-mode-presets"]);
      expect(searchSettings("组合").map((item) => item.anchor)).toEqual(["work-mode-default", "work-mode-presets"]);
      expect(searchSettings("preset").map((item) => item.anchor)).toEqual(["work-mode-default", "work-mode-presets"]);
      expect(searchSettings("分工")[0]).toMatchObject({ section: "agents", anchor: "work-mode-default", title: "默认分工", where: "AI Agent" });
    });
  });
});
