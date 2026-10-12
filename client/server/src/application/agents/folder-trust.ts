import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { AgentFolderTrustDto } from "@suduo/client-contracts";

type TrustState = AgentFolderTrustDto["state"];

const TRUST_LEVELS = new Set(["TRUST_FOLDER", "TRUST_PARENT", "DO_NOT_TRUST"]);

/**
 * Gemini CLI 有没有信任这个目录（A3，需求 4.5「额外检查」）。没信任的目录里 Gemini 不连 MCP 服务，SuDuo 的工具就用不上。
 * 照 Gemini CLI 0.63 的判定（packages/core 的 utils/trust.js）：
 * - 环境变量 GEMINI_RESTRICTED_MODE=true / GEMINI_CLI_TRUST_WORKSPACE=false → 不信任；GEMINI_CLI_TRUST_WORKSPACE=true → 信任；
 * - 否则看 `~/.gemini/trustedFolders.json`（GEMINI_CLI_HOME、GEMINI_CLI_TRUSTED_FOLDERS_PATH 可改位置）：按最长匹配，
 *   TRUST_FOLDER / TRUST_PARENT（规则所在目录的上一级）→ 信任，DO_NOT_TRUST → 不信任，都不匹配 → 不信任。
 * 只在有把握时下结论：清单文件不存在（可能关掉了目录信任，也可能从没在终端里用过 Gemini）、读不懂、有系统级设置时一律 unknown，
 * 界面只给静态说明。不读 Gemini 的 settings.json（里面可能有 MCP 的令牌，ADR-0016）；SuDuo 不替用户写信任清单。
 */
export function geminiFolderTrust(
  dir: string,
  options: { env: NodeJS.ProcessEnv; platform: NodeJS.Platform; home?: string; exists?: (file: string) => boolean; read?: (file: string) => string; realpath?: (file: string) => string },
): TrustState {
  const env = options.env;
  if (env["GEMINI_RESTRICTED_MODE"] === "true" || env["GEMINI_CLI_TRUST_WORKSPACE"] === "false") return "untrusted";
  if (env["GEMINI_CLI_TRUST_WORKSPACE"] === "true") return "trusted";
  const exists = options.exists ?? existsSync;
  const read = options.read ?? ((file: string) => readFileSync(file, "utf8"));
  const real = options.realpath ?? ((file: string) => (exists(file) ? realpathSync(file) : file));
  // 系统级设置可能整体关掉目录信任：SuDuo 不去读它的内容，有这个文件就不下结论。
  if (exists(env["GEMINI_CLI_SYSTEM_SETTINGS_PATH"] ?? systemSettingsPath(options.platform))) return "unknown";
  const home = env["GEMINI_CLI_HOME"] ?? options.home ?? homedir();
  const file = env["GEMINI_CLI_TRUSTED_FOLDERS_PATH"] ?? path.join(home, ".gemini", "trustedFolders.json");
  if (!exists(file)) return "unknown";
  let rules: Array<[string, string]>;
  try {
    const parsed: unknown = JSON.parse(read(file));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return "unknown";
    rules = Object.entries(parsed as Record<string, unknown>).map(([rule, level]) => [rule, String(level)]);
  } catch {
    // 带注释的写法 Gemini 认，这里不认：不下结论。
    return "unknown";
  }
  if (rules.some(([, level]) => !TRUST_LEVELS.has(level))) return "unknown";
  const caseless = options.platform === "darwin" || options.platform === "win32";
  const pathApi = options.platform === "win32" ? path.win32 : path.posix;
  const normalize = (value: string) => {
    let resolved = pathApi.resolve(safeReal(real, value));
    if (caseless) resolved = resolved.toLowerCase();
    return resolved;
  };
  const target = normalize(dir);
  let best = -1;
  let level: string | null = null;
  for (const [rule, ruleLevel] of rules) {
    const effective = ruleLevel === "TRUST_PARENT" ? pathApi.dirname(rule) : rule;
    if (!isInside(pathApi, normalize(effective), target)) continue;
    if (rule.length > best) {
      best = rule.length;
      level = ruleLevel;
    }
  }
  return level === "TRUST_FOLDER" || level === "TRUST_PARENT" ? "trusted" : "untrusted";
}

function safeReal(real: (file: string) => string, value: string): string {
  try {
    return real(value);
  } catch {
    return value;
  }
}

function isInside(pathApi: typeof path.posix, parent: string, child: string): boolean {
  const relative = pathApi.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${pathApi.sep}`) && relative !== ".." && !pathApi.isAbsolute(relative));
}

/** Gemini CLI 的系统级设置文件（Storage.getSystemSettingsPath 的默认位置）。 */
function systemSettingsPath(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "/Library/Application Support/GeminiCli/settings.json";
  if (platform === "win32") return "C:\\ProgramData\\gemini-cli\\settings.json";
  return "/etc/gemini-cli/settings.json";
}
