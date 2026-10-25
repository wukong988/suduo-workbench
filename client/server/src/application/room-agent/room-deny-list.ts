import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, posix, win32 } from "node:path";
import { defaultSuDuoConfigDir, defaultSuDuoDataDir } from "../../infrastructure/platform/host-platform.js";

/**
 * 讨论里的任务（房间任务）读不到的路径（ADR-0026 第 1 条，2026-10-25 复核后扩充）：
 * - 本机已知的所有 SuDuo 数据目录：本实例的数据目录（与另行指定的密钥、登录令牌、能力库目录）、源码运行的默认目录、
 *   桌面应用外壳目录（安装版与开发版，含网页会话 Cookie）、XDG 下的 `~/.local/share/suduo`、配置目录；
 * - Agent 的登录文件与会话记录：SuDuo 用的 CODEX_HOME 里的 auth.json、会话记录（sessions/、archived_sessions/、
 *   history.jsonl、session_index.jsonl、各 .sqlite 库）与 shell 环境快照；Claude 的 .credentials.json、~/.claude.json、projects/。
 * 所有者其他文件不屏蔽（ADR-0009 第 5 条）。不存在的路径也列上（Codex 对之后才建的目录同样拒读，Claude 的规则按路径匹配）。
 */
export interface RoomDenyList {
  /** 整个目录拒读。 */
  dirs: string[];
  /** 单个文件拒读。 */
  files: string[];
}

export interface RoomDenyListInput {
  /** 本实例的数据目录，以及另行指定在别处的密钥、登录令牌、能力库目录。 */
  instanceDirs: readonly string[];
  /** 本实例跑在桌面应用里（数据目录在外壳目录的 data/ 下）：外壳目录整个拒读（里面有窗口的会话 Cookie）。 */
  desktop?: boolean;
  /** SuDuo 交给 Codex 的 CODEX_HOME。 */
  codexHome: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export function roomDenyList(input: RoomDenyListInput): RoomDenyList {
  const platform = input.platform ?? process.platform;
  const env = input.env ?? process.env;
  const home = input.homeDir ?? homedir();
  const path = platform === "win32" ? win32 : posix;
  const dirs: string[] = [...input.instanceDirs];
  if (input.desktop === true) {
    for (const dir of input.instanceDirs.slice(0, 1)) dirs.push(dirname(dir));
  }
  dirs.push(...knownSuDuoDirs({ platform, env, homeDir: home }));
  const codex = codexPrivatePaths(input.codexHome, path);
  const claude = claudePrivatePaths({ platform, env, homeDir: home });
  return {
    dirs: unique([...dirs, ...codex.dirs, ...claude.dirs].filter((dir) => dir !== "")),
    files: unique([...codex.files, ...claude.files]),
  };
}

/** 这台电脑上 SuDuo 可能用到的数据目录（源码运行、桌面应用安装版与开发版、XDG 默认位置、配置目录）。 */
export function knownSuDuoDirs(options: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; homeDir: string }): string[] {
  const { platform, env, homeDir } = options;
  const path = platform === "win32" ? win32 : posix;
  const dirs = [defaultSuDuoDataDir(options), defaultSuDuoConfigDir(options)];
  // 桌面应用外壳目录（规则同 desktop/src/main/paths.ts 的 defaultShellDataDir）：安装版与开发版。
  for (const name of ["SuDuo Desktop", "SuDuo Desktop Dev"]) {
    if (platform === "darwin") dirs.push(path.join(homeDir, "Library", "Application Support", name));
    else if (platform === "win32") dirs.push(path.join(env["LOCALAPPDATA"] || path.join(homeDir, "AppData", "Local"), name));
  }
  if (platform !== "darwin" && platform !== "win32") {
    const config = env["XDG_CONFIG_HOME"] || path.join(homeDir, ".config");
    dirs.push(path.join(config, "suduo-desktop"), path.join(config, "suduo-desktop-dev"));
  }
  // Linux 安装器（scripts/install.mjs）与 macOS 0.7 之前的源码运行用的位置。
  if (platform !== "win32") dirs.push(path.join(homeDir, ".local", "share", "suduo"));
  return dirs;
}

/** CODEX_HOME 里的登录文件与会话记录（Codex 0.159.2 的布局；.sqlite 库按实际文件名列）。 */
export function codexPrivatePaths(codexHome: string, path: typeof posix | typeof win32 = posix): RoomDenyList {
  if (codexHome === "") return { dirs: [], files: [] };
  const files = ["auth.json", "history.jsonl", "session_index.jsonl"].map((name) => path.join(codexHome, name));
  try {
    for (const entry of readdirSync(codexHome)) {
      if (/\.sqlite(-shm|-wal)?$/i.test(entry)) files.push(path.join(codexHome, entry));
    }
  } catch {
    // 还没有这个目录：只列固定的几项。
  }
  return {
    dirs: ["sessions", "archived_sessions", "shell_snapshots"].map((name) => path.join(codexHome, name)),
    files,
  };
}

/** Claude Code 的登录文件与会话记录（CLAUDE_CONFIG_DIR 优先，否则 ~/.claude；~/.claude.json 里可能有 API Key）。 */
export function claudePrivatePaths(options: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; homeDir: string }): RoomDenyList {
  const path = options.platform === "win32" ? win32 : posix;
  const configDir = options.env["CLAUDE_CONFIG_DIR"] || path.join(options.homeDir, ".claude");
  return {
    dirs: [path.join(configDir, "projects")],
    files: unique([path.join(configDir, ".credentials.json"), path.join(options.homeDir, ".claude.json"), path.join(configDir, ".claude.json")]),
  };
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
