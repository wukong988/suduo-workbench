import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/**
 * 目录的真实路径（解开软链接，macOS 上 `/var` → `/private/var` 这类别名也解开）。目录还没建时取最近一个存在的上级的真实路径，
 * 再接上剩下的部分；一路都解不开时原样（绝对化）返回。
 *
 * 用在「按路径拒读」的规则上（ADR-0026）：Codex 的权限配置按真实路径匹配（2026-10-25 实测：拒读真实路径后，经软链接、别名路径
 * 访问也被拒；反过来写别名路径不一定挡得住）。
 */
export function realPathOrNearest(dir: string): string {
  const absolute = resolve(dir);
  const rest: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return rest.length === 0 ? real : join(real, ...rest.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      rest.push(basename(current));
      current = parent;
    }
  }
}

/**
 * 一组要拒读的目录与文件 → 原路径与真实路径两种写法都列上（去重），去掉落在别的拒读目录里的（数据目录下的 secrets/ 等）。
 * 规则按路径匹配：Codex 认真实路径（软链接、别名路径都被拒），Claude 的规则按写下的路径比，两种都写才都挡得住。
 */
export function denyPathForms(list: { dirs: readonly string[]; files: readonly string[] }): { dirs: string[]; files: string[] } {
  const forms = (paths: readonly string[]) => [...new Set(paths.filter((path) => path !== "").flatMap((path) => [resolve(path), realPathOrNearest(path)]))];
  const dirs = forms(list.dirs);
  const keptDirs = dirs.filter((dir) => !dirs.some((other) => other !== dir && isWithin(dir, other)));
  const files = forms(list.files).filter((file) => !keptDirs.some((dir) => isWithin(file, dir)));
  return { dirs: keptDirs, files };
}

/** dir 就是 root，或在 root 里面（都按真实路径比）。 */
export function isSameOrWithin(dir: string, root: string): boolean {
  const realDir = realPathOrNearest(dir);
  const realRoot = realPathOrNearest(root);
  return realDir === realRoot || isWithin(realDir, realRoot);
}

function isWithin(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}
