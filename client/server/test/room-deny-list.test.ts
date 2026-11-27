import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentConfigPaths, knownSuDuoDirs, otherAgentDirs, roomDenyList } from "../src/application/room-agent/room-deny-list.js";
import { codexDenyPathForms, denyPathForms, existingRealDenyPaths, isSameOrWithin, realPathOrNearest } from "../src/infrastructure/platform/real-path.js";

/** 讨论里的任务读不到的路径（ADR-0026 第 1 条，2026-10-25 两轮复核后定）。 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("房间任务的拒读清单", () => {
  it("本机已知的 SuDuo 数据目录：源码运行默认目录、配置目录、桌面应用安装版与开发版外壳目录、Linux 安装器与 XDG_DATA_HOME 下的旧位置", () => {
    expect(knownSuDuoDirs({ platform: "darwin", env: {}, homeDir: "/Users/me" })).toEqual([
      "/Users/me/Library/Application Support/SuDuo",
      "/Users/me/Library/Application Support/SuDuo Desktop",
      "/Users/me/Library/Application Support/SuDuo Desktop Dev",
      "/Users/me/.local/share/suduo",
    ]);
    // macOS 0.7 之前的源码运行认 XDG_DATA_HOME（同 scripts/start.mjs 的旧位置提示）。
    expect(knownSuDuoDirs({ platform: "darwin", env: { XDG_DATA_HOME: "/x/data" }, homeDir: "/Users/me" })).toContain("/x/data/suduo");
    expect(knownSuDuoDirs({ platform: "linux", env: { XDG_DATA_HOME: "/x/data", XDG_CONFIG_HOME: "/x/config" }, homeDir: "/home/me" })).toEqual([
      "/x/data/suduo",
      "/x/config/suduo",
      "/x/config/suduo-desktop",
      "/x/config/suduo-desktop-dev",
      "/home/me/.local/share/suduo",
    ]);
    expect(knownSuDuoDirs({ platform: "win32", env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local", APPDATA: "C:\\Users\\me\\AppData\\Roaming" }, homeDir: "C:\\Users\\me" })).toEqual([
      "C:\\Users\\me\\AppData\\Local\\SuDuo",
      "C:\\Users\\me\\AppData\\Roaming\\SuDuo",
      "C:\\Users\\me\\AppData\\Local\\SuDuo Desktop",
      "C:\\Users\\me\\AppData\\Local\\SuDuo Desktop Dev",
    ]);
  });

  it("Agent 的整个配置目录：SuDuo 用的 CODEX_HOME、Claude 配置目录（CLAUDE_CONFIG_DIR 优先）与 ~/.claude.json", () => {
    expect(agentConfigPaths({ codexHome: "/Users/me/.codex", platform: "darwin", env: {}, homeDir: "/Users/me" })).toEqual({
      dirs: ["/Users/me/.codex", "/Users/me/.claude"],
      files: ["/Users/me/.claude.json"],
    });
    expect(agentConfigPaths({ codexHome: "/cx", platform: "linux", env: { CLAUDE_CONFIG_DIR: "/cfg/claude" }, homeDir: "/home/me" }).dirs).toEqual(["/cx", "/cfg/claude"]);
  });

  it("合起来：本实例的目录在前；桌面应用里外壳目录一并拒读；复核列出的漏项（按名字列时漏掉的）都在拒读范围里", () => {
    const list = roomDenyList({
      instanceDirs: ["/Users/me/Library/Application Support/SuDuo Desktop/data", "/elsewhere/secrets"],
      desktop: true,
      codexHome: "/Users/me/.codex",
      platform: "darwin",
      env: {},
      homeDir: "/Users/me",
    });
    expect(list.dirs.slice(0, 3)).toEqual([
      "/Users/me/Library/Application Support/SuDuo Desktop/data",
      "/elsewhere/secrets",
      "/Users/me/Library/Application Support/SuDuo Desktop",
    ]);
    expect(new Set(list.dirs).size).toBe(list.dirs.length);
    const covered = (path: string) => list.dirs.some((dir) => isSameOrWithin(path, dir)) || list.files.includes(path);
    const missedBefore = [
      "/Users/me/.codex/sqlite/state.db",
      "/Users/me/.codex/attachments/a.png",
      "/Users/me/.codex/browser/sessions/s.json",
      "/Users/me/.codex/config.toml",
      "/Users/me/.codex/config.toml.bak-20260925",
      "/Users/me/.codex/auth.json",
      "/Users/me/.codex/sessions/2026/rollout.jsonl",
      "/Users/me/.codex/skills/own/SKILL.md",
      "/Users/me/.codex/state_5.sqlite-wal",
      "/Users/me/.claude/.credentials.json",
      "/Users/me/.claude/history.jsonl",
      "/Users/me/.claude/projects/p/session.jsonl",
      "/Users/me/.claude/sessions/x",
      "/Users/me/.claude/file-history/x",
      "/Users/me/.claude/session-env/x",
      "/Users/me/.claude/shell-snapshots/x",
      "/Users/me/.claude/debug/x.txt",
      "/Users/me/.claude.json",
      // SuDuo 接入的其他各家（运维工具也挂给它们的会话）。
      "/Users/me/.copilot/session-state/s.jsonl",
      "/Users/me/.gemini/oauth_creds.json",
      "/Users/me/.gemini/antigravity/mcp_config.json",
      "/Users/me/.gemini/antigravity-cli/brain/session/transcript.jsonl",
      "/Users/me/.gemini/tmp/chats/c.json",
      "/Users/me/.cursor/chats/c.json",
      "/Users/me/.local/share/opencode/auth.json",
      "/Users/me/.local/share/opencode/opencode.db",
      "/Users/me/.config/opencode/opencode.jsonc",
      "/Users/me/.qwen/oauth_creds.json",
      "/Users/me/.kimi/sessions/s.jsonl",
    ];
    expect(missedBefore.filter((path) => !covered(path))).toEqual([]);
    // 所有者其他文件不屏蔽（ADR-0009 第 5 条）。
    for (const path of ["/Users/me/.ssh/id_rsa", "/Users/me/code/app/a.ts", "/Users/me/.config/gh/hosts.yml"]) expect(covered(path)).toBe(false);
  });

  it("SuDuo 接入的其他各家 Agent 的配置 / 数据目录：默认位置、XDG 与各家的覆盖变量；主目录本身不会被拒读", () => {
    expect(otherAgentDirs({ platform: "darwin", env: {}, homeDir: "/Users/me" })).toEqual([
      "/Users/me/.copilot",
      "/Users/me/.config/.copilot",
      "/Users/me/.config/github-copilot",
      "/Users/me/.gemini",
      "/Users/me/.cursor",
      "/Users/me/.config/cursor",
      "/Users/me/.local/share/opencode",
      "/Users/me/.config/opencode",
      "/Users/me/.local/state/opencode",
      "/Users/me/.cache/opencode",
      "/Users/me/.qwen",
      "/Users/me/.kimi",
    ]);
    const linux = otherAgentDirs({
      platform: "linux",
      env: {
        XDG_CONFIG_HOME: "/x/config",
        XDG_DATA_HOME: "/x/data",
        XDG_STATE_HOME: "/x/state",
        XDG_CACHE_HOME: "/x/cache",
        COPILOT_HOME: "/x/copilot",
        GEMINI_CLI_HOME: "/x/gemini-home",
        CURSOR_CONFIG_DIR: "/x/cursor",
        QWEN_HOME: "/x/qwen",
        KIMI_SHARE_DIR: "/x/kimi",
      },
      homeDir: "/home/me",
    });
    expect(linux).toEqual(
      expect.arrayContaining([
        "/x/copilot",
        "/x/config/.copilot",
        "/x/config/github-copilot",
        "/x/gemini-home/.gemini",
        "/home/me/.gemini",
        "/x/cursor",
        "/x/config/cursor",
        "/x/data/opencode",
        "/x/config/opencode",
        "/x/state/opencode",
        "/x/cache/opencode",
        "/x/qwen",
        "/x/kimi",
      ]),
    );
    expect(otherAgentDirs({ platform: "win32", env: {}, homeDir: "C:\\Users\\me" })).toEqual(
      expect.arrayContaining(["C:\\Users\\me\\.copilot", "C:\\Users\\me\\.gemini", "C:\\Users\\me\\.cursor", "C:\\Users\\me\\.qwen", "C:\\Users\\me\\.kimi", "C:\\Users\\me\\.local\\share\\opencode"]),
    );
    // 覆盖变量指到主目录（或根目录）时不收：整个主目录拒读会让讨论任务连项目都读不了。
    const risky = otherAgentDirs({ platform: "linux", env: { QWEN_HOME: "/home/me", COPILOT_HOME: "/home/me/", CURSOR_CONFIG_DIR: "/" }, homeDir: "/home/me" });
    expect(risky).not.toContain("/home/me");
    expect(risky).not.toContain("/home/me/");
    expect(risky).not.toContain("/");
  });

  it("写进规则时原路径与真实路径都列上，落在拒读目录里的去掉", () => {
    const real = mkdtempSync(join(tmpdir(), "suduo-deny-forms-"));
    dirs.push(real);
    const parent = mkdtempSync(join(tmpdir(), "suduo-deny-alias-"));
    dirs.push(parent);
    const alias = join(parent, "data");
    // 软链接（macOS 上 /var 与 /private/var 也是这种情况）。
    symlinkSync(real, alias);
    const forms = denyPathForms({ dirs: [alias, join(alias, "secrets")], files: [join(real, "x.json"), "/nowhere/auth.json"] });
    expect(forms.dirs.sort()).toEqual([alias, realPathOrNearest(real)].sort());
    expect(forms.files).toEqual(["/nowhere/auth.json", realPathOrNearest("/nowhere/auth.json")].filter((value, index, all) => all.indexOf(value) === index));
  });

  it("Codex 的写法按平台：macOS 原路径 + 真实路径、不存在的也写；Linux / Windows 只写实际存在的真实路径（目录与文件分开认）", () => {
    const real = mkdtempSync(join(tmpdir(), "suduo-deny-platform-"));
    dirs.push(real);
    mkdirSync(join(real, "secrets"));
    writeFileSync(join(real, "file.json"), "{}");
    const parent = mkdtempSync(join(tmpdir(), "suduo-deny-platform-alias-"));
    dirs.push(parent);
    const alias = join(parent, "data");
    symlinkSync(real, alias);
    const list = { dirs: [alias, join(alias, "secrets"), "/nowhere/dir", join(real, "file.json")], files: [join(real, "file.json"), join(parent, "missing.json"), join(real, "secrets")] };
    const realDir = realPathOrNearest(real);
    expect(existingRealDenyPaths(list)).toEqual({ dirs: [realDir], files: [] });
    expect(codexDenyPathForms("linux", list)).toEqual(existingRealDenyPaths(list));
    expect(codexDenyPathForms("win32", list)).toEqual(existingRealDenyPaths(list));
    const outside = mkdtempSync(join(tmpdir(), "suduo-deny-platform-file-"));
    dirs.push(outside);
    writeFileSync(join(outside, ".claude.json"), "{}");
    expect(existingRealDenyPaths({ dirs: [], files: [join(outside, ".claude.json")] }).files).toEqual([realPathOrNearest(join(outside, ".claude.json"))]);
    const mac = codexDenyPathForms("darwin", { dirs: [alias, "/nowhere/dir"], files: [] });
    expect(mac.dirs).toEqual(expect.arrayContaining([alias, realDir, "/nowhere/dir"]));
  });
});
