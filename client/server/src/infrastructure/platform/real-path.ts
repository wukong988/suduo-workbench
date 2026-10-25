import { realpathSync, statSync } from "node:fs";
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

/**
 * 只取实际存在的路径、解析成真实路径（去重，去掉落在别的拒读目录里的）。Linux 的 Codex 沙箱用 bubblewrap，拒读目录是在沙箱里
 * 挂一层 tmpfs 盖住：路径是软链接或不存在时 bwrap 挂载失败，线程整个建不起来（2026-10-25 gate-c 虚拟机实测，Ubuntu 24.04）。
 * 之后才建的目录要到下次建线程 / 续接才会被拒读（需求「边界」）。
 */
export function existingRealDenyPaths(list: { dirs: readonly string[]; files: readonly string[] }): { dirs: string[]; files: string[] } {
  const existing = (paths: readonly string[], kind: "dir" | "file") => [
    ...new Set(
      paths.flatMap((path) => {
        if (path === "") return [];
        try {
          const real = realpathSync.native(path);
          const stat = statSync(real);
          return (kind === "dir" ? stat.isDirectory() : stat.isFile()) ? [real] : [];
        } catch {
          return [];
        }
      }),
    ),
  ];
  const dirs = existing(list.dirs, "dir");
  const keptDirs = dirs.filter((dir) => !dirs.some((other) => other !== dir && isWithin(dir, other)));
  const files = existing(list.files, "file").filter((file) => !keptDirs.some((dir) => isWithin(file, dir)));
  return { dirs: keptDirs, files };
}

/**
 * Codex 权限配置里拒读路径的写法，按平台：macOS（seatbelt 按路径规则匹配）原路径与真实路径都写、不存在的也写（之后才建的目录同样
 * 被拒）；Linux（bubblewrap）与 Windows（未验证，按保守处理）只写实际存在的真实路径。Claude 的规则不经沙箱，不用这个。
 */
export function codexDenyPathForms(platform: NodeJS.Platform, list: { dirs: readonly string[]; files: readonly string[] }): { dirs: string[]; files: string[] } {
  return platform === "darwin" ? denyPathForms(list) : existingRealDenyPaths(list);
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
