import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonValue } from "@suduo/client-contracts";
import type { ClaudeLaunch } from "../../infrastructure/runtime/claude/claude-runtime.js";
import type { CodexThreadAccess } from "../../infrastructure/runtime/codex/codex-runtime.js";
import { agentKeyRef, removeSecretFile, writeSecretFile } from "../secrets/local-secret-store.js";
import type { AgentSettingEntry } from "./agent-settings-store.js";

/**
 * 会话启动时的接入注入（Agent 接入整合 A2，ADR-0018 第 3 条，技术设计 D-T1 / D-T3）：
 * 选了「SuDuo 保管的 Key」且 Key 在时，按各家的会话级通道注入；否则什么都不给（用 Agent 自己的登录或配置）。
 * SuDuo 不写 `~/.codex`、`~/.claude`，用户终端里的 CLI 不受影响（R1、R2）。
 *
 * 每次建线程、续接、启动查询时由运行时回调取当时的值（不缓存），改了接入之后的会话就用上新的。
 * 选了 SuDuo 保管的 Key 却没有 Key：不注入（退回 Agent 自己的登录，不拒绝开工，ADR-0004），界面上的生效来源会如实显示。
 */

/** Codex 线程级服务商的 id（线程配置覆盖里用，不写进用户的 config.toml）。 */
export const CODEX_SUDUO_PROVIDER_ID = "suduo_key";
/** 没填地址时 Codex 用 OpenAI 官方地址（Responses 接口）。 */
export const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";
/** 没填地址时 Claude 用 Anthropic 官方地址（会话里也显式设上，免得用户设置里的网关地址接走官方 Key）。 */
export const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";

/**
 * Claude 换服务商的开关（CLI 认的变量名，查自 Agent SDK 0.3.293 / CLI 2.1.284 的代码）：用 SuDuo 保管的 Key 时一律设成空串，
 * 免得用户设置里打开的 Bedrock / Vertex 等把请求带走。
 */
const CLAUDE_PROVIDER_SWITCHES = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_GATEWAY",
] as const;

/**
 * Claude 启动设置文件（flag 层，SDK 的 `settings: <路径>`）：`claude-launch-<接入指纹>.json`，只读档另一份
 * `claude-launch-<接入指纹>-readonly.json`（多关 hooks）。按指纹命名：接入变了写新文件，写好后再清理旧的，
 * 不会出现「刚生成给查询用、就被设置监听删掉」的竞态（A2 第二轮复核）。
 */
const CLAUDE_LAUNCH_FILE = /^claude-launch(-[0-9a-f]{12})?(-readonly|-sandbox-[0-9a-f]{12})?\.json$/;

function claudeLaunchFileName(fingerprint: string, readonly: boolean, sandbox: string | null = null): string {
  return `claude-launch-${fingerprint}${readonly ? "-readonly" : sandbox === null ? "" : `-sandbox-${sandbox}`}.json`;
}

export interface LaunchAccessDeps {
  settings: { entry(agentId: string): AgentSettingEntry };
  secrets: { get(ref: string): string | null };
  /** 密钥目录（Claude 启动设置文件写在这里，600）；不给就不支持 Claude 用 SuDuo 保管的 Key（测试）。 */
  secretsDir: string | null;
}

export class LaunchAccess {
  constructor(private readonly deps: LaunchAccessDeps) {}

  /** 这家 Agent 现在用不用 SuDuo 保管的 Key：选了 suduo_key 且 Key 在才算。 */
  suDuoKey(agentId: string): { key: string; baseUrl: string | null; entry: AgentSettingEntry } | null {
    const entry = this.deps.settings.entry(agentId);
    if (entry.access !== "suduo_key") return null;
    const key = this.deps.secrets.get(agentKeyRef(agentId));
    return key === null ? null : { key, baseUrl: entry.baseUrl, entry };
  }

  /**
   * Codex：线程级服务商 `suduo_key`（Responses 接口），令牌放在线程配置的 `experimental_bearer_token`
   * （实测：请求带 `Authorization: Bearer <key>` 打到指定地址，令牌不落进 CODEX_HOME 的会话记录、状态库与日志；
   * 经 app-server 的标准输入传，不在进程列表里）。模型名走 `model` 参数，上下文窗口走 `config.model_context_window`。
   */
  codexAccess(): CodexThreadAccess | null {
    const access = this.suDuoKey("codex");
    if (access === null) return null;
    const config: Record<string, JsonValue> = {
      [`model_providers.${CODEX_SUDUO_PROVIDER_ID}`]: {
        name: "SuDuo",
        base_url: access.baseUrl ?? OPENAI_DEFAULT_BASE_URL,
        wire_api: "responses",
        experimental_bearer_token: access.key,
      },
    };
    if (access.entry.contextWindow !== null) config["model_context_window"] = access.entry.contextWindow;
    return {
      modelProvider: CODEX_SUDUO_PROVIDER_ID,
      config,
      ...(access.entry.model === null ? {} : { model: access.entry.model }),
    };
  }

  /**
   * Claude 的接入环境（放进 flag 层设置文件的 `env`，压过用户 ~/.claude/settings.json 的 env；2026-10-12 实测：只放进程环境时
   * 用户设置里的网关会接走 SuDuo 的 Key）。填了地址按网关用（BASE_URL + AUTH_TOKEN），没填按官方 API Key 用且把地址显式设为官方；
   * 另一组设成空串（flag 层里空串有效）；换服务商的开关都关掉；用户自己网关的自定义请求头（`ANTHROPIC_CUSTOM_HEADERS`）也清掉，
   * 免得带去 SuDuo 的网关。不设 `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`：它会把权限档位强制成 default（CLI 2.1.284，复核实测）——
   * 代价是非只读档里 Claude 跑的命令、hooks、MCP 子进程看得到 Key（技术设计第十三节已知风险）。
   */
  claudeLaunchEnv(): Record<string, string> | null {
    const access = this.suDuoKey("claude-code");
    if (access === null) return null;
    const auth =
      access.baseUrl === null
        ? { ANTHROPIC_BASE_URL: ANTHROPIC_DEFAULT_BASE_URL, ANTHROPIC_API_KEY: access.key, ANTHROPIC_AUTH_TOKEN: "" }
        : { ANTHROPIC_BASE_URL: access.baseUrl, ANTHROPIC_AUTH_TOKEN: access.key, ANTHROPIC_API_KEY: "" };
    return {
      ...auth,
      ANTHROPIC_CUSTOM_HEADERS: "",
      ...Object.fromEntries(CLAUDE_PROVIDER_SWITCHES.map((name) => [name, ""])),
    };
  }

  /**
   * Claude 启动查询时用：用 SuDuo 保管的 Key 时写好这一档、这个接入的设置文件（已有就不重写）并返回路径，再清理别的接入留下的；
   * 用 Claude 自己的时删掉所有设置文件、返回 null（行为与没有 A2 时一样）。只读档的文件里另有 `disableAllHooks`（S0）。
   * `fingerprint` 是 env 的 JSON（只在内存里比较，不进日志），开回合时据此判断要不要重启查询。
   */
  claudeLaunch(readonly: boolean, sandbox?: JsonValue): ClaudeLaunch | null {
    const env = this.claudeLaunchEnv();
    const dir = this.deps.secretsDir;
    if (env === null || dir === null) {
      this.removeClaudeLaunchFiles(null);
      return null;
    }
    const fingerprint = JSON.stringify(env);
    const hash = shortHash(fingerprint);
    // 自动档的沙箱配置（ADR-0031）也写进这份文件：SDK 不允许「设置是文件路径」的同时另传 sandbox 选项，
    // 而 Key 又不能改成内联设置（那样会出现在命令行参数里）。沙箱配置不同就是不同的文件。
    const path = join(dir, claudeLaunchFileName(hash, readonly, sandbox === undefined ? null : shortHash(JSON.stringify(sandbox))));
    writeIfChanged(path, sandbox === undefined ? claudeLaunchSettings(env, readonly) : { ...claudeLaunchSettings(env, readonly), sandbox });
    this.removeClaudeLaunchFiles(hash);
    return { settingsPath: path, fingerprint };
  }

  /**
   * 接入设置或 Key 变了（AgentCatalogService 的设置监听）：清理不是当前接入的设置文件（不再用 SuDuo 保管的 Key 时全清），
   * 免得旧 Key 留在盘上；当前接入的文件下次启动查询时按需生成。
   */
  syncClaudeLaunchFiles(): void {
    const env = this.claudeLaunchEnv();
    this.removeClaudeLaunchFiles(env === null ? null : shortHash(JSON.stringify(env)));
  }

  /** 删掉密钥目录里 Claude 的启动设置文件；keepHash 给了就留下这个接入的（普通档与只读档两份）。删不掉的（Windows 上被占用）下次再删。 */
  private removeClaudeLaunchFiles(keepHash: string | null): void {
    const dir = this.deps.secretsDir;
    if (dir === null) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!CLAUDE_LAUNCH_FILE.test(name)) continue;
      // 当前接入的几份（普通、只读、带沙箱配置的）都留着。
      if (keepHash !== null && name.startsWith(`claude-launch-${keepHash}`)) continue;
      try {
        removeSecretFile(join(dir, name));
      } catch {
        // 文件正被占用（Windows）：留到下次，别打断设置监听里的其他事。
      }
    }
  }
}

/** 接入指纹的短哈希（文件名用；12 位十六进制）。 */
function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/** 设置文件的内容：env，只读档另加 `disableAllHooks`（与 S0 的只读参数一致）。 */
export function claudeLaunchSettings(env: Record<string, string>, readonly: boolean): Record<string, JsonValue> {
  return { env, ...(readonly ? { disableAllHooks: true } : {}) };
}

function readExisting(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** 内容一样就不写（每次启动查询都会走到这里）。 */
function writeIfChanged(path: string, payload: Record<string, JsonValue>): void {
  const existing = readExisting(path);
  if (existing !== null) {
    try {
      if (JSON.stringify(JSON.parse(existing)) === JSON.stringify(payload)) return;
    } catch {
      // 读不懂就重写。
    }
  }
  writeSecretFile(path, payload);
}
