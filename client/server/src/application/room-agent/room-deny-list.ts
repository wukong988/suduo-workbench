import { homedir } from "node:os";
import { dirname, posix, win32 } from "node:path";
import { defaultSuDuoConfigDir, defaultSuDuoDataDir } from "../../infrastructure/platform/host-platform.js";

/**
 * 讨论里的任务（房间任务）读不到的路径（ADR-0026 第 1 条，2026-10-25 两轮复核后定）：
 * - 本机已知的所有 SuDuo 数据目录：本实例的数据目录（与另行指定的密钥、登录令牌、能力库目录）、源码运行的默认目录、配置目录、
 *   桌面应用外壳目录（安装版与开发版，含窗口的会话 Cookie）、`~/.local/share/suduo` 与 XDG_DATA_HOME 下的旧位置；
 * - Agent 的整个配置目录：SuDuo 用的 CODEX_HOME（登录、会话记录、各数据库、附件、配置……之后才建的文件也在里面），
 *   Claude 的配置目录（CLAUDE_CONFIG_DIR 或 ~/.claude）与 ~/.claude.json。按名字列会漏（复核列出过十几项），整目录拒读；
 *   讨论任务不挂能力库与 Skills（R7），CODEX_HOME 里所有者自己的 skills/ 读不到属预期。
 * 所有者其他文件不屏蔽（ADR-0009 第 5 条）。不存在的路径也列上（Codex 对之后才建的目录同样拒读，Claude 的规则按路径匹配）。
 * 推导不出来的：别的实例用 SUDUO_DATA_DIR 指定在别处的数据目录（需求「边界」）。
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
  const dirs: string[] = [...input.instanceDirs];
  if (input.desktop === true) {
    for (const dir of input.instanceDirs.slice(0, 1)) dirs.push(dirname(dir));
  }
  dirs.push(...knownSuDuoDirs({ platform, env, homeDir: home }));
  const agents = agentConfigPaths({ codexHome: input.codexHome, platform, env, homeDir: home });
  return {
    dirs: unique([...dirs, ...agents.dirs].filter((dir) => dir !== "")),
    files: unique(agents.files),
  };
}

/** 这台电脑上 SuDuo 可能用到的数据目录（源码运行、配置目录、桌面应用安装版与开发版、Linux 安装器与 macOS 0.7 之前的位置）。 */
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
  if (platform !== "win32") {
    // Linux 安装器（scripts/install.mjs）固定用 ~/.local/share/suduo；macOS 0.7 之前的源码运行认 XDG_DATA_HOME
    // （同 scripts/start.mjs 的 hintLegacyDataDir）。
    dirs.push(path.join(homeDir, ".local", "share", "suduo"));
    dirs.push(path.join(env["XDG_DATA_HOME"] || path.join(homeDir, ".local", "share"), "suduo"));
  }
  return unique(dirs);
}

/** Agent 的整个配置目录：SuDuo 用的 CODEX_HOME、Claude 的配置目录（CLAUDE_CONFIG_DIR 或 ~/.claude），以及 ~/.claude.json。 */
export function agentConfigPaths(options: { codexHome: string; platform: NodeJS.Platform; env: NodeJS.ProcessEnv; homeDir: string }): RoomDenyList {
  const path = options.platform === "win32" ? win32 : posix;
  const claudeDir = options.env["CLAUDE_CONFIG_DIR"] || path.join(options.homeDir, ".claude");
  return {
    dirs: [options.codexHome, claudeDir].filter((dir) => dir !== ""),
    files: [path.join(options.homeDir, ".claude.json")],
  };
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
