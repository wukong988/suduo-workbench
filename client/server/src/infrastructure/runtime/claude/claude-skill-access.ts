import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

/**
 * Claude 读 SuDuo 挂的 Skill 的附属文件不来问（能力层 C1-3 复核）：插件目录与本会话启用的 Skill 目录**不**放进
 * additionalDirectories（放进去就成了工作目录，自动档会连带放行在里面改、删文件的命令），改为在 canUseTool 里对这些目录里的
 * 只读工具（Read / Glob / Grep）直接放行。判断按真实路径：目标（以及 Claude 报的 blockedPath）解析软链后必须落在允许的目录里，
 * 不存在的路径不放行；Glob / Grep 的匹配式里不能带 `..`（含花括号写法）、不能是绝对路径。改文件仍由拒写规则挡（claudeWriteProtectRules）。
 */

const READ_TOOLS = new Set(["Read", "Glob", "Grep"]);

/** 允许的目录（插件目录与各 Skill 目录）的真实路径；目录不在了就略过。 */
export function skillReadRoots(dirs: readonly string[]): string[] {
  const roots: string[] = [];
  for (const dir of dirs) {
    try {
      roots.push(realpathSync(dir));
    } catch {
      // 不在了：不放行它下面的读。
    }
  }
  return [...new Set(roots)];
}

export function skillReadAllowed(toolName: string, input: Record<string, unknown>, blockedPath: string | undefined, roots: readonly string[]): boolean {
  if (!READ_TOOLS.has(toolName) || roots.length === 0) return false;
  const target = toolName === "Read" ? input["file_path"] : input["path"];
  if (typeof target !== "string" || !isAbsolute(target)) return false;
  if (toolName !== "Read") {
    for (const key of ["pattern", "glob"]) {
      const pattern = input[key];
      if (pattern === undefined) continue;
      if (typeof pattern !== "string") return false;
      if (toolName === "Glob" || key === "glob") {
        // 只要带 `..` 就不放行（花括号 `{..,x}/**` 之类的写法也能跳出去，聚焦复核低 2）。
        if (isAbsolute(pattern) || /^[A-Za-z]:/.test(pattern) || pattern.includes("..")) return false;
      }
    }
  }
  return [target, ...(blockedPath === undefined ? [] : [blockedPath])].every((path) => insideRoots(path, roots));
}

function insideRoots(path: string, roots: readonly string[]): boolean {
  let real: string;
  try {
    real = realpathSync(resolve(path));
  } catch {
    return false;
  }
  return roots.some((root) => {
    const inside = relative(root, real);
    return inside === "" || (!inside.startsWith("..") && !isAbsolute(inside));
  });
}
