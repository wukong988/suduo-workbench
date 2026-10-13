import { realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { JsonValue, RuntimeSkillMount } from "@suduo/client-contracts";
import { skillManifestFiles } from "../skill-manifests.js";

/**
 * Codex 的 Skill 挂载（能力层 C1-3，技术设计 D-T14；2026-10-12 实测 Codex 0.159.2）：
 * - 能力库根目录 `<数据目录>/capabilities/skills` 用 `skills/extraRoots/set` 登记（连接级，与成员个人的 Skill 根并存，重连后重放；
 *   不写 config.toml）；
 * - 每个线程 start / resume 的 config 里按 **SKILL.md 路径** 关掉本会话没启用的（`skills.config`）。不用 name 选择器：
 *   它会把成员自己的同名 Skill 一起关掉。软链路径与真实路径 Codex 都认。
 * - 能力库或项目启用变了：已加载的线程标为待重载，空闲时带新的清单续接（resume 时改 skills.config 生效，实测）。
 */

/**
 * 线程配置里的关闭项（C1-3 复核）：本会话没启用的 Skill，目录里所有 SKILL.md 都关（Codex 递归发现嵌套的）；
 * 启用的 Skill 只留根上的，嵌套的也关（与 Claude、ACP 只认根上的一致）。
 */
export function disabledSkillEntries(mount: RuntimeSkillMount): JsonValue[] {
  const off = (dir: string, files: readonly string[]) => files.map((file) => ({ path: join(dir, ...file.split("/")), enabled: false }));
  return [
    ...mount.disabled.flatMap((skill) => off(skill.dir, unique(["SKILL.md", ...skillManifestFiles(skill.dir)]))),
    ...mount.enabled.flatMap((skill) => off(skill.dir, skillManifestFiles(skill.dir).filter((file) => file !== "SKILL.md"))),
  ];
}

/**
 * 线程配置覆盖里的 `skills.config`：没有要关的返回 null（不下发）。成员自己配置文件里的 `[[skills.config]]`
 * （例如在「Codex 自带」页停用的）不受线程覆盖影响，照样生效（2026-10-12 实测：线程只带 SuDuo 的项，成员停用的仍停用）。
 */
export function skillsConfigOverride(mount: RuntimeSkillMount | undefined): Record<string, JsonValue> | null {
  if (mount === undefined) return null;
  const entries = disabledSkillEntries(mount);
  return entries.length === 0 ? null : { skills: { config: entries } };
}

/** 挂载的指纹（线程现在带的与该带的是不是一回事）。 */
export function skillMountKey(mount: RuntimeSkillMount | undefined): string {
  if (mount === undefined) return "";
  const ids = (skills: RuntimeSkillMount["enabled"]) => skills.map((skill) => skill.id + "\u0000" + skill.dir).sort();
  return JSON.stringify([mount.root, ids(mount.enabled), ids(mount.disabled)]);
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** 能力库根目录的写法（原路径与真实路径；Codex 的 skills/list 报的是真实路径）。 */
export function skillRootForms(root: string): string[] {
  let real = root;
  try {
    real = realpathSync(root);
  } catch {
    // 目录还不在：只认原路径。
  }
  return real === root ? [root] : [root, real];
}

/** 这个 Skill 文件在能力库里吗（「Codex 自带」页只列 Codex 自己的，不列 SuDuo 托管的）。 */
export function isManagedSkillPath(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    const inside = relative(root, path);
    return inside !== "" && !inside.startsWith("..") && !isAbsolute(inside);
  });
}
