import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claudePrivatePaths, codexPrivatePaths, knownSuDuoDirs, roomDenyList } from "../src/application/room-agent/room-deny-list.js";
import { denyPathForms, realPathOrNearest } from "../src/infrastructure/platform/real-path.js";

/** 讨论里的任务读不到的路径（ADR-0026 第 1 条，2026-10-25 复核后扩充）。 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("房间任务的拒读清单", () => {
  it("本机已知的 SuDuo 数据目录：源码运行默认目录、配置目录、桌面应用安装版与开发版外壳目录、~/.local/share/suduo（按平台）", () => {
    expect(knownSuDuoDirs({ platform: "darwin", env: {}, homeDir: "/Users/me" })).toEqual([
      "/Users/me/Library/Application Support/SuDuo",
      "/Users/me/Library/Application Support/SuDuo",
      "/Users/me/Library/Application Support/SuDuo Desktop",
      "/Users/me/Library/Application Support/SuDuo Desktop Dev",
      "/Users/me/.local/share/suduo",
    ]);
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

  it("Agent 的登录文件与会话记录：CODEX_HOME 的 auth.json、会话记录、shell 快照与实际有的 .sqlite 库；Claude 的登录文件与 projects/", () => {
    const codexHome = mkdtempSync(join(tmpdir(), "suduo-codex-home-"));
    dirs.push(codexHome);
    for (const name of ["state_5.sqlite", "state_5.sqlite-wal", "thread_history_1.sqlite", "logs_2.sqlite-shm", "config.toml", "installation_id"]) writeFileSync(join(codexHome, name), "");
    mkdirSync(join(codexHome, "skills"));
    const codex = codexPrivatePaths(codexHome);
    expect(codex.dirs).toEqual(["sessions", "archived_sessions", "shell_snapshots"].map((name) => join(codexHome, name)));
    expect([...codex.files].sort()).toEqual(
      ["auth.json", "history.jsonl", "session_index.jsonl", "state_5.sqlite", "state_5.sqlite-wal", "thread_history_1.sqlite", "logs_2.sqlite-shm"].map((name) => join(codexHome, name)).sort(),
    );
    // 配置与 Skills 不拒读（Skills 要读得到；配置里的接入信息由 SuDuo 保管的 Key 另外处理）。
    expect([...codex.dirs, ...codex.files]).not.toContain(join(codexHome, "skills"));
    expect(codexPrivatePaths(join(codexHome, "missing")).files).toHaveLength(3);

    expect(claudePrivatePaths({ platform: "darwin", env: {}, homeDir: "/Users/me" })).toEqual({
      dirs: ["/Users/me/.claude/projects"],
      files: ["/Users/me/.claude/.credentials.json", "/Users/me/.claude.json", "/Users/me/.claude/.claude.json"],
    });
    expect(claudePrivatePaths({ platform: "linux", env: { CLAUDE_CONFIG_DIR: "/cfg/claude" }, homeDir: "/home/me" }).dirs).toEqual(["/cfg/claude/projects"]);
  });

  it("合起来：本实例的目录在前；桌面应用里把外壳目录（窗口的会话 Cookie 在里面）一并拒读", () => {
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
    expect(list.dirs).toEqual(expect.arrayContaining(["/Users/me/.codex/sessions", "/Users/me/.claude/projects", "/Users/me/.local/share/suduo"]));
    expect(list.files).toEqual(expect.arrayContaining(["/Users/me/.codex/auth.json", "/Users/me/.claude/.credentials.json"]));
    expect(new Set(list.dirs).size).toBe(list.dirs.length);
  });

  it("写进规则时原路径与真实路径都列上，落在拒读目录里的去掉", () => {
    const real = mkdtempSync(join(tmpdir(), "suduo-deny-forms-"));
    dirs.push(real);
    const alias = join(mkdtempSync(join(tmpdir(), "suduo-deny-alias-")), "data");
    dirs.push(join(alias, ".."));
    // 软链接（macOS 上 /var 与 /private/var 也是这种情况）。
    symlinkSync(real, alias);
    const forms = denyPathForms({ dirs: [alias, join(alias, "secrets")], files: [join(real, "x.json"), "/nowhere/auth.json"] });
    expect(forms.dirs.sort()).toEqual([alias, realPathOrNearest(real)].sort());
    expect(forms.files).toEqual(["/nowhere/auth.json", realPathOrNearest("/nowhere/auth.json")].filter((value, index, all) => all.indexOf(value) === index));
  });
});
