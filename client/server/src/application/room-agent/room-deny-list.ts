import { homedir } from "node:os";
import { dirname, posix, win32 } from "node:path";
import { defaultSuDuoConfigDir, defaultSuDuoDataDir } from "../../infrastructure/platform/host-platform.js";

/**
 * 讨论里的任务（房间任务）读不到的路径（ADR-0026 第 1 条，2026-10-25 两轮复核后定）：
 * - 本机已知的所有 SuDuo 数据目录：本实例的数据目录（与另行指定的密钥、登录令牌、能力库目录）、源码运行的默认目录、配置目录、
 *   桌面应用外壳目录（安装版与开发版，含窗口的会话 Cookie）、`~/.local/share/suduo` 与 XDG_DATA_HOME 下的旧位置；
 * - Agent 的整个配置目录：SuDuo 用的 CODEX_HOME（登录、会话记录、各数据库、附件、配置……之后才建的文件也在里面），
 *   Claude 的配置目录（CLAUDE_CONFIG_DIR 或 ~/.claude）与 ~/.claude.json，以及 SuDuo 接入的其他各家（AGENT_CATALOG：Copilot CLI、
 *   Gemini CLI、Cursor CLI、OpenCode、Qwen Code、Kimi Code）的配置 / 数据目录——运维工具也挂给它们的会话，会话记录里有运维查询结果。
 *   按名字列会漏（复核列出过十几项），整目录拒读；讨论任务不挂能力库与 Skills（R7），CODEX_HOME 里所有者自己的 skills/ 读不到属预期。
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
  const others = otherAgentDirs({ platform, env, homeDir: home });
  return {
    dirs: unique([...dirs, ...agents.dirs, ...others].filter((dir) => dir !== "")),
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

/**
 * SuDuo 接入的其他各家 Agent（AGENT_CATALOG）的配置 / 数据目录，按各家的实现与文档（2026-10-25 核对，本机实际也看过）：
 * - GitHub Copilot CLI：`COPILOT_HOME`，默认 `~/.copilot`（包内实现）；`$XDG_CONFIG_HOME/.copilot`（文档里的覆盖方式）；
 *   旧的 Copilot 登录 `~/.config/github-copilot`（XDG_CONFIG_HOME 下）。
 * - Gemini CLI / Antigravity CLI：`<GEMINI_CLI_HOME 或主目录>/.gemini`（Gemini CLI 包内实现：GEMINI_CLI_HOME 换的是主目录；
 *   Antigravity CLI 的数据与凭据在 `~/.gemini/antigravity`、`~/.gemini/antigravity-cli`，随 `~/.gemini` 整目录覆盖）。
 * - Cursor CLI：`~/.cursor`、`CURSOR_CONFIG_DIR`、`$XDG_CONFIG_HOME/cursor`（文档：Linux 认 XDG）。
 * - OpenCode：XDG 的 data / config / state / cache 下的 `opencode`（各平台同一规则，本机即 `~/.local/share/opencode` 等）。
 * - Qwen Code：`QWEN_HOME`，默认 `~/.qwen`（包内实现：QWEN_HOME 就是这个目录本身）。
 * - Kimi Code：`~/.kimi`、`KIMI_SHARE_DIR`。
 * 主目录本身、环境变量为空的不算（免得把整个主目录拒读掉）。
 */
export function otherAgentDirs(options: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; homeDir: string }): string[] {
  const { env, homeDir } = options;
  const path = options.platform === "win32" ? win32 : posix;
  const fromEnv = (name: string) => {
    const value = env[name];
    return value === undefined || value === "" ? [] : [value];
  };
  const xdg = (name: "XDG_CONFIG_HOME" | "XDG_DATA_HOME" | "XDG_STATE_HOME" | "XDG_CACHE_HOME", fallback: string[]) => env[name] || path.join(homeDir, ...fallback);
  const config = xdg("XDG_CONFIG_HOME", [".config"]);
  const dirs = [
    // GitHub Copilot CLI
    ...fromEnv("COPILOT_HOME"),
    path.join(homeDir, ".copilot"),
    path.join(config, ".copilot"),
    path.join(config, "github-copilot"),
    // Gemini CLI
    ...fromEnv("GEMINI_CLI_HOME").map((home) => path.join(home, ".gemini")),
    path.join(homeDir, ".gemini"),
    // Cursor CLI
    path.join(homeDir, ".cursor"),
    ...fromEnv("CURSOR_CONFIG_DIR"),
    path.join(config, "cursor"),
    // OpenCode
    path.join(xdg("XDG_DATA_HOME", [".local", "share"]), "opencode"),
    path.join(config, "opencode"),
    path.join(xdg("XDG_STATE_HOME", [".local", "state"]), "opencode"),
    path.join(xdg("XDG_CACHE_HOME", [".cache"]), "opencode"),
    // Qwen Code
    ...fromEnv("QWEN_HOME"),
    path.join(homeDir, ".qwen"),
    // Kimi Code
    path.join(homeDir, ".kimi"),
    ...fromEnv("KIMI_SHARE_DIR"),
  ];
  const home = path.resolve(homeDir);
  return unique(dirs.filter((dir) => path.resolve(dir) !== home && path.resolve(dir) !== path.parse(home).root));
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
