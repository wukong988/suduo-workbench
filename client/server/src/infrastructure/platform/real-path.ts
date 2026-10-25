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
 * 一组要拒读的目录 → 去重、去掉被别的目录包含的（数据目录下的 secrets/ 等），按真实路径给出。
 */
export function deniedRoots(dirs: readonly string[]): string[] {
  const real = [...new Set(dirs.filter((dir) => dir !== "").map(realPathOrNearest))];
  return real.filter((dir) => !real.some((other) => other !== dir && isWithin(dir, other)));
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
