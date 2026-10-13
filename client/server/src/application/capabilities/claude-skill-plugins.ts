import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RuntimeManagedSkill } from "@suduo/client-contracts";

/**
 * Claude 的 Skill 挂载（能力层 C1-3，技术设计 D-T14；2026-10-12 实测）：按「本会话启用的 Skill 集合」生成一个本地插件目录
 * `<数据目录>/capabilities/claude-plugins/<集合哈希>/`，经 `query({ plugins: [{ type: "local", path }] })` 传入：
 * - `.claude-plugin/plugin.json` 的 name 固定为 `suduo`：Skill 在 Claude 里叫 `suduo:<名>`，不与成员自带的同名 Skill 冲突；
 * - `skills/<名>` 软链到能力库里的安装目录（Claude 跟随软链）；Windows 用目录联接（junction），建不了时退回复制并记日志；
 * - 同一集合的会话共用一个目录；不再被任何活着的查询用时删掉（删的是链接，不碰能力库）；本机服务拿到端口后清掉上次留下的
 *   （cleanupStale，复核：别的实例可能还在用同一个数据目录时不能先清）。
 * 读 Skill 的附属文件时 Claude 会查「工作目录」，软链路径与真实路径都查（实测）：租约给出插件目录与各 Skill 目录，由运行时在
 * canUseTool 里放行其中的只读工具（复核：不放进 additionalDirectories）。不写 `~/.claude` 与成员仓库（R1）。
 */

/** 插件名（Skill 的命名空间）。 */
export const CLAUDE_SKILL_PLUGIN_NAME = "suduo";

export interface ClaudeSkillPluginLease {
  /** 插件目录（交给 query 的 plugins）。 */
  path: string;
  /** 插件目录与各 Skill 在能力库里的目录（原路径与真实路径）：运行时放行其中的只读工具。 */
  directories: string[];
  /** 集合指纹：启用集合变了，查询要重启才用得上新的。 */
  key: string;
  /** 查询结束时调用（重复调用无妨）。 */
  release(): void;
}

/** Claude 运行时用的那一面。 */
export interface ClaudeSkillPluginHost {
  /** 集合为空返回 null；目录建不起来时抛错（运行时记日志、不挂 Skill 照常开查询）。 */
  acquire(skills: readonly RuntimeManagedSkill[]): ClaudeSkillPluginLease | null;
}

export interface ClaudeSkillPluginsOptions {
  /** 插件目录的上一级：`<数据目录>/capabilities/claude-plugins`。 */
  dir: string;
  platform?: NodeJS.Platform;
  /** 建链接（测试换掉，模拟 Windows 上建不了）。 */
  link?: (target: string, path: string) => void;
  log?: (line: Record<string, unknown>) => void;
}

/** 启用集合的指纹：能力编号 + 目录名 + 安装目录，排好序后取哈希（同一集合得到同一个目录）。 */
export function claudeSkillSetKey(skills: readonly RuntimeManagedSkill[]): string {
  const parts = skills.map((skill) => [skill.id, skill.name, skill.dir].join("\u0000")).sort();
  return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 16);
}

export class ClaudeSkillPlugins implements ClaudeSkillPluginHost {
  /** 集合 → 正在用它的查询数。 */
  private readonly refs = new Map<string, number>();
  private readonly platform: NodeJS.Platform;

  constructor(private readonly options: ClaudeSkillPluginsOptions) {
    this.platform = options.platform ?? process.platform;
  }

  /**
   * 清掉上次进程留下的集合目录（用它们的查询随上次的进程一起结束了）；正在用的不动。rm 不跟随软链，能力库不受影响。
   * 本机服务拿到端口之后再调（复核：同一数据目录的另一个实例可能还开着）。
   */
  cleanupStale(): void {
    let entries: string[];
    try {
      entries = readdirSync(this.options.dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (this.refs.has(entry)) continue;
      try {
        rmSync(join(this.options.dir, entry), { recursive: true, force: true });
      } catch (error) {
        this.log({ event: "skills.claude_plugins_cleanup_failed", entry, message: messageOf(error) });
      }
    }
  }

  acquire(skills: readonly RuntimeManagedSkill[]): ClaudeSkillPluginLease | null {
    if (skills.length === 0) return null;
    const key = claudeSkillSetKey(skills);
    const path = join(this.options.dir, key);
    this.ensure(path, skills);
    this.refs.set(key, (this.refs.get(key) ?? 0) + 1);
    let released = false;
    return {
      path,
      key,
      directories: unique([path, realOr(path), ...skills.flatMap((skill) => [skill.dir, realOr(skill.dir)])]),
      release: () => {
        if (released) return;
        released = true;
        this.release(key);
      },
    };
  }

  /** 正在用的集合数（测试与诊断）。 */
  activeSets(): number {
    return this.refs.size;
  }

  private release(key: string): void {
    const count = (this.refs.get(key) ?? 0) - 1;
    if (count > 0) {
      this.refs.set(key, count);
      return;
    }
    this.refs.delete(key);
    try {
      rmSync(join(this.options.dir, key), { recursive: true, force: true });
    } catch (error) {
      // 删不掉就留着（下次同一集合复用，本机服务重启时再清）。
      this.log({ event: "skills.claude_plugin_remove_failed", key, message: messageOf(error) });
    }
  }

  /** 目录已经建好（有 plugin.json）就复用；否则在暂存目录里建好再整个改名过去（不留半成品）。 */
  private ensure(path: string, skills: readonly RuntimeManagedSkill[]): void {
    if (existsSync(join(path, ".claude-plugin", "plugin.json"))) return;
    mkdirSync(this.options.dir, { recursive: true });
    const staging = join(this.options.dir, `.staging-${randomUUID()}`);
    try {
      mkdirSync(join(staging, ".claude-plugin"), { recursive: true });
      writeFileSync(
        join(staging, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: CLAUDE_SKILL_PLUGIN_NAME, version: "1.0.0", description: "Skills managed by SuDuo (generated for SuDuo sessions; do not edit)" }, null, 2) + "\n",
      );
      mkdirSync(join(staging, "skills"));
      for (const skill of skills) this.linkSkill(skill, join(staging, "skills", skill.name));
      rmSync(path, { recursive: true, force: true });
      renameSync(staging, path);
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }

  private linkSkill(skill: RuntimeManagedSkill, path: string): void {
    try {
      (this.options.link ?? ((target, link) => symlinkSync(target, link, this.platform === "win32" ? "junction" : "dir")))(skill.dir, path);
    } catch (error) {
      // 建不了链接（Windows 的权限或文件系统）：退回复制。Skill 装好后不改（重装是新的能力编号、新的集合），复制的不会过期。
      cpSync(skill.dir, path, { recursive: true });
      this.log({ event: "skills.claude_plugin_copy_fallback", capabilityId: skill.id, message: messageOf(error) });
    }
  }

  private log(line: Record<string, unknown>): void {
    (this.options.log ?? ((value) => console.info(JSON.stringify(value))))(line);
  }
}

function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
