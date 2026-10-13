import { readdirSync } from "node:fs";
import { join } from "node:path";

/** 一个 Skill 目录里最多走多少项（防目录太大拖慢建线程）。 */
const MAX_ENTRIES = 5_000;

/**
 * Skill 目录里的全部 SKILL.md（相对路径、`/` 分隔、按路径排好；根上的是 `SKILL.md`）。能力层 C1-3 复核：Codex 会递归发现
 * `skills/<名>/**\/SKILL.md`，按线程关闭时要把嵌套的也列上；安装时据此提示「嵌套的不生效」。
 * 跳过点开头的目录与符号链接（安装时本来就不复制符号链接）；读不了的目录跳过。
 */
export function skillManifestFiles(dir: string): string[] {
  const found: string[] = [];
  let seen = 0;
  const walk = (current: string, prefix: string): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (++seen > MAX_ENTRIES) return;
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".")) walk(join(current, entry.name), path);
      } else if (entry.isFile() && entry.name === "SKILL.md") {
        found.push(path);
      }
    }
  };
  walk(dir, "");
  return found.sort();
}
