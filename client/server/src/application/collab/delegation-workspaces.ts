import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join, posix, resolve } from "node:path";
import type { DelegationWorkspaceRecord } from "../../infrastructure/db/repositories/delegation-repository.js";
import { isSecretFile } from "../context/session-projection.js";
import type { ChangedFile, WorktreeManager } from "./worktree-manager.js";

/** 建好的独立工作目录。 */
export interface IsolatedWorkspace {
  /** 发起会话所在仓库的根（合回、撤回都在这里做）。 */
  root: string;
  /** SuDuo 建的 git worktree（整个仓库的一份检出）。 */
  path: string;
  branch: string;
  /** 派工那一刻仓库的快照。 */
  base: string;
  /** 发起会话的目录在仓库里的相对位置（项目目录就是仓库根时为空串）：执行方落在工作目录里的同一个位置。 */
  subdir: string;
}

/** 执行方实际干活的目录：工作目录里与发起会话的目录对应的那个位置。 */
export function workingDirectory(workspace: { path: string | null; subdir?: string | null }): string | null {
  if (workspace.path === null) return null;
  return workspace.subdir === undefined || workspace.subdir === null || workspace.subdir === "" ? workspace.path : join(workspace.path, workspace.subdir);
}

/** `projectRelative` 反过来：相对发起会话目录的路径换回仓库根下的。 */
export function repoRelative(path: string, subdir: string | null | undefined): string {
  return subdir === undefined || subdir === null || subdir === "" ? path : posix.normalize(posix.join(subdir, path));
}

/** 仓库根下的路径换成相对发起会话目录的（项目目录是仓库的子目录时）；在它之外的用 `../` 表示。 */
export function projectRelative(path: string, subdir: string | null | undefined): string {
  if (subdir === undefined || subdir === null || subdir === "") return path;
  if (path.startsWith(`${subdir}/`)) return path.slice(subdir.length + 1);
  return `${subdir.split("/").map(() => "..").join("/")}/${path}`;
}

export type MergeOutcome =
  | { ok: true; files: number; patchPath: string; tip: string }
  /** partial：检查通过了、真应用到一半才失败——发起目录可能已经改了一部分。 */
  | { ok: false; files: number; conflicts: string[]; message: string; patchPath: string; tip: string; partial: boolean };

/** 独立目录里不算改动、不会合回的东西（路径相对发起会话的目录，目录带结尾斜杠）。 */
export interface Leftovers {
  /** 它们所在的目录（要留哪样从这里搬）。 */
  dir: string;
  /** 被 .gitignore 忽略的。 */
  ignored: string[];
  /** 嵌套的 git 仓库 / 子模块，里面有只在这里才有的内容。 */
  nested: string[];
}

/**
 * 委派的独立工作目录（主理与执行第二步，ADR-0030）：
 *
 * - 起点：派工那一刻发起会话目录的样子，含没提交的改动与没跟踪的新文件（照 .gitignore；被忽略的依赖目录不带）。
 *   用快照提交做起点，不动发起会话的索引、工作区与分支。
 * - 量改动、给人和主理 Agent 看的 diff：起点到「工作目录现在的样子」；目录清掉之后是起点到分支。
 * - 合回：把这段改动做成补丁，应用到发起会话的工作区（不提交、不动索引）——和主理 Agent 自己改了这些文件一样。
 *   对不上就一个文件都不动。撤回是把同一份补丁反向应用，只撤这次合回，不碰之后别的改动。
 * - 清理：下了结论之后把目录里的改动提交进它自己的分支，再删工作目录；分支留着，没有东西丢（R21）。
 *   之后又要接着做，从分支把目录建回来。
 *
 * 同一个发起目录上的合回、撤回排着队做（两个委派同时采用时一个一个合）。
 */
export class DelegationWorkspaces {
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly deps: {
      worktrees: WorktreeManager;
      /** 放工作目录与补丁的根（SuDuo 数据目录下）。 */
      root: string;
      log?: (line: Record<string, unknown>) => void;
    },
  ) {}

  /**
   * 建独立目录。发起目录不是 git 仓库（或没装 git、还没有提交）返回 null——按同目录做。
   * 分支名 `suduo/<前缀>-<agent>`，已被占用就加序号；不动别人的分支。
   */
  async create(input: { projectId: string; mainDir: string; delegationId: string; branchPrefix: string; taken?: ReadonlySet<string> }): Promise<IsolatedWorkspace | null> {
    const { worktrees } = this.deps;
    const repo = await worktrees.inspect(input.mainDir);
    if (repo === null) return null;
    // 项目目录可能只是仓库的一个子目录：git 的事都在仓库根上做，执行方落在工作目录里的同一个子目录。
    const root = repo.gitRoot;
    const subdir = await worktrees.prefix(input.mainDir);
    // 同一个仓库上一个一个建：同时派出去的两个委派不会挑中同一个分支名。
    // taken：登记过的名字（含已经删掉的分支）不再用——旧委派还记着那个名字，重名会让它认到别人的分支上。
    return this.serial(root, async () => {
      const base = await worktrees.snapshot(root, "SuDuo: delegation starting point");
      const branch = await worktrees.freeBranch(root, input.branchPrefix, input.taken);
      const path = resolve(this.deps.root, input.projectId, "delegations", input.delegationId);
      await worktrees.add(root, { path, branch, base });
      return { root, path, branch, base, subdir };
    });
  }

  /** 这次委派改了哪些文件（起点到现在；目录清掉后是起点到分支）。 */
  async changes(workspace: DelegationWorkspaceRecord): Promise<ChangedFile[]> {
    const range = await this.range(workspace);
    if (range === null) return [];
    return (await this.deps.worktrees.changesBetween(range.root, range.base, range.tip)).map((file) => ({ ...file, path: projectRelative(file.path, workspace.subdir) }));
  }

  /** 逐文件的统一 diff（给验收面板与主理 Agent 看）。放密钥的文件不给内容。 */
  async diffs(workspace: DelegationWorkspaceRecord): Promise<Map<string, string>> {
    const range = await this.range(workspace);
    const result = new Map<string, string>();
    if (range === null) return result;
    const text = await this.deps.worktrees.diffBetween(range.root, range.base, range.tip);
    for (const [path, diff] of splitDiff(text)) result.set(projectRelative(path, workspace.subdir), isSecretFile(path) ? "" : diff);
    return result;
  }

  /** 一个文件在起点与终点各是什么内容（那一头没有这个文件为 null）；路径相对发起会话的目录。 */
  async versions(workspace: DelegationWorkspaceRecord, path: string): Promise<{ before: string | null; after: string | null } | null> {
    const range = await this.range(workspace);
    if (range === null) return null;
    const file = repoRelative(path, workspace.subdir);
    const [before, after] = await Promise.all([this.deps.worktrees.show(range.root, range.base, file), this.deps.worktrees.show(range.root, range.tip, file)]);
    return { before, after };
  }

  /**
   * 工作目录里不算改动、不会合回的东西。独立目录是干净的检出，这些都是执行方弄出来的：
   * - 被 .gitignore 忽略的（装的依赖、构建产物，也可能是它该交的东西）——目录收起时随它删掉；
   * - 嵌套的 git 仓库 / 子模块里的文件（脚手架自己 `git init` 了、`git clone` 进来的、往没检出的子模块目录里写的）——
   *   快照只记得下「这里有个仓库」，里面的文件进不来。有这种东西时工作目录不删（见 save）。
   */
  async leftovers(workspace: DelegationWorkspaceRecord): Promise<Leftovers | null> {
    if (workspace.mode !== "isolated" || workspace.path === null || !existsSync(workspace.path)) return null;
    const relative = (entry: string) => projectRelative(entry, workspace.subdir);
    const ignored = (await this.deps.worktrees.ignored(workspace.path)).map(relative);
    const nested = (await this.nested(workspace)).map(relative);
    return ignored.length === 0 && nested.length === 0 ? null : { dir: workingDirectory(workspace) ?? workspace.path, ignored, nested };
  }

  /** 工作目录里装着东西、却进不了快照的嵌套仓库（路径相对仓库根，带结尾斜杠）。 */
  private async nested(workspace: DelegationWorkspaceRecord): Promise<string[]> {
    const { worktrees } = this.deps;
    if (workspace.path === null || workspace.root === null || workspace.base === null || !existsSync(workspace.path)) return [];
    const snapshot = await worktrees.snapshotWith(workspace.path, "SuDuo: delegation result");
    const now = await worktrees.gitlinks(workspace.path, snapshot.commit);
    // skipped：还没有任何提交的嵌套仓库，快照里连「这里有个仓库」都记不下。
    if (now.size === 0 && snapshot.skipped.length === 0) return [];
    const before = await worktrees.gitlinks(workspace.root, workspace.base).catch(() => new Map<string, string>());
    const left: string[] = [];
    for (const path of [...now.keys(), ...snapshot.skipped]) {
      const dir = join(workspace.path, path);
      if ((await readdir(dir).catch(() => [] as string[])).length === 0) continue;
      const state = await worktrees.nestedState(dir);
      // 就是起点记下的那个提交、里面也没有没提交的东西（执行方只是把子模块检出来了）：没有只在这里才有的内容。
      if (state !== null && !state.dirty && state.head !== "" && state.head === before.get(path)) continue;
      left.push(`${path}/`);
    }
    return left;
  }

  /**
   * 合回：把改动应用到发起会话的工作区。对不上时一个文件都不动，返回对不上的文件。
   * 补丁留在数据目录里（撤回、询问档下主理 Agent 自己应用时用）。
   */
  async merge(workspace: DelegationWorkspaceRecord, delegationId: string, options: { apply: boolean }): Promise<MergeOutcome | null> {
    const range = await this.range(workspace);
    if (range === null) return null;
    // 合回过一次、之后又做了一轮：只合上次之后的那一段。
    const from = workspace.mergedTip ?? range.base;
    return this.serial(range.root, async () => {
      const tip = await this.deps.worktrees.resolve(range.root, range.tip);
      // 每一段一份补丁（按这一段的起点与终点起名）：第二轮对不上、没自动合、或重复下了一次采用（这一段是空的），
      // 都不盖掉之前那份——之前那次还撤得回。
      const start = await this.deps.worktrees.resolve(range.root, from);
      const patchPath = resolve(this.deps.root, "patches", `${delegationId}-${start.slice(0, 10)}-${tip.slice(0, 10)}.patch`);
      const files = (await this.deps.worktrees.changesBetween(range.root, from, tip)).length;
      await this.deps.worktrees.writePatch(range.root, from, tip, patchPath);
      if (!options.apply) return { ok: true as const, files, patchPath, tip };
      if (files > 0) {
        const applied = await this.deps.worktrees.applyPatch(range.root, patchPath);
        if (!applied.ok) return { ok: false as const, files, conflicts: applied.conflicts, message: applied.message, patchPath, tip, partial: applied.partial === true };
      }
      // 合进去了：让 SuDuo 建的分支指向合进来的这个提交。之后再做一轮、再采用时要拿它当起点（只合新的那一段），
      // 它得一直被引用着——只是个快照提交的话，没人引用，过一阵会被 git 回收。
      if (workspace.branch !== null) await this.deps.worktrees.setBranch(range.root, workspace.branch, tip).catch(() => undefined);
      return { ok: true as const, files, patchPath, tip };
    });
  }

  /** 撤回一次合回：把那份补丁反向应用。之后又改过同一处、撤不干净时一个文件都不动，返回对不上的文件。 */
  async revert(root: string, patchPath: string): Promise<{ ok: true } | { ok: false; conflicts: string[]; message: string }> {
    if (!existsSync(patchPath)) return { ok: false, conflicts: [], message: "patch file is gone" };
    return this.serial(root, () => this.deps.worktrees.applyPatch(root, patchPath, { reverse: true }));
  }

  /**
   * 收起来：把工作目录里的改动提交进它自己的分支，再删工作目录。分支留着，所以没有东西丢、不用问人（R21）。
   * 目录已经不在就什么都不做。
   *
   * 例外：目录里有嵌套的 git 仓库、里面有只在这里才有的内容——分支存不下它们，删了目录就没了（ADR-0004 的红线：
   * 不可逆的字节损失）。这时分支照存，目录不删，返回是哪些（路径相对仓库根）。
   */
  async save(workspace: DelegationWorkspaceRecord, message: string): Promise<{ removed: boolean; nested: string[] }> {
    if (workspace.mode !== "isolated" || workspace.root === null || workspace.path === null) return { removed: false, nested: [] };
    if (!existsSync(workspace.path)) {
      await this.deps.worktrees.removeWorktree(workspace.root, workspace.path).catch(() => undefined);
      return { removed: true, nested: [] };
    }
    // 不靠执行方在目录里的索引、当前分支：把目录现在的样子存成一个提交，让 SuDuo 建的分支指向它。
    // 它自己提交过、切到了别的分支、处在分离头指针，都一样收得进来。分支指好了才删目录。
    // 没有分支可存（登记的分支被清掉了）：目录是唯一的一份，不删。
    if (workspace.branch === null) return { removed: false, nested: [] };
    const tip = await this.deps.worktrees.snapshot(workspace.path, message);
    await this.deps.worktrees.setBranch(workspace.root, workspace.branch, tip);
    const nested = await this.nested(workspace);
    if (nested.length > 0) return { removed: false, nested };
    await this.deps.worktrees.removeWorktree(workspace.root, workspace.path);
    return { removed: true, nested: [] };
  }

  /** 又要它接着做：从分支把工作目录建回来。分支也没了（被人删了）返回 false。 */
  async restore(workspace: DelegationWorkspaceRecord): Promise<boolean> {
    if (workspace.mode !== "isolated" || workspace.root === null || workspace.path === null || workspace.branch === null) return false;
    if (existsSync(workspace.path)) return true;
    if (!(await this.deps.worktrees.branchExists(workspace.root, workspace.branch))) return false;
    await this.deps.worktrees.addWorktree(workspace.root, workspace.path, workspace.branch);
    return true;
  }

  /** 删分支（设置里人确认过的，R7）：先收掉可能还在的工作目录，再强制删分支，连同留着的补丁。 */
  async deleteBranch(input: { root: string; path: string; branch: string; id: string }): Promise<void> {
    await this.deps.worktrees.removeWorktree(input.root, input.path).catch(() => undefined);
    if (await this.deps.worktrees.branchExists(input.root, input.branch)) await this.deps.worktrees.deleteBranch(input.root, input.branch, true);
    const patches = resolve(this.deps.root, "patches");
    for (const name of await readdir(patches).catch(() => [] as string[])) {
      if (name.startsWith(`${input.id}-`) || name === `${input.id}.patch`) await rm(join(patches, name), { force: true });
    }
  }

  /** 改动的终点：工作目录还在就取它现在的样子（快照，不动它的索引），不在了取分支。 */
  private async range(workspace: DelegationWorkspaceRecord): Promise<{ root: string; base: string; tip: string } | null> {
    if (workspace.mode !== "isolated" || workspace.root === null || workspace.path === null || workspace.branch === null || workspace.base === null) return null;
    if (existsSync(workspace.path)) {
      return { root: workspace.root, base: workspace.base, tip: await this.deps.worktrees.snapshot(workspace.path, "SuDuo: delegation result") };
    }
    if (!(await this.deps.worktrees.branchExists(workspace.root, workspace.branch))) return null;
    return { root: workspace.root, base: workspace.base, tip: `refs/heads/${workspace.branch}` };
  }

  /** 同一个发起目录上的合回、撤回一个一个来。 */
  private serial<T>(root: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(root) ?? Promise.resolve();
    const next = previous.then(work, work);
    this.queues.set(
      root,
      next.catch(() => undefined),
    );
    return next;
  }
}

/** 把 `git diff` 的输出按文件切开（`diff --git a/<path> b/<path>` 开头的一段是一个文件）。 */
export function splitDiff(text: string): Map<string, string> {
  const files = new Map<string, string>();
  if (text.trim() === "") return files;
  const parts = text.split(/^(?=diff --git )/mu);
  for (const part of parts) {
    if (!part.startsWith("diff --git ")) continue;
    // 取 `+++ b/<path>`（删除的文件是 `--- a/<path>`）：路径里有空格时 `diff --git` 那一行不好切。
    const added = /^\+\+\+ b\/(.+)$/mu.exec(part)?.[1];
    const removed = /^--- a\/(.+)$/mu.exec(part)?.[1];
    const header = /^diff --git a\/(.+?) b\/\1$/mu.exec(part.split("\n")[0] ?? "")?.[1];
    const path = added ?? removed ?? header;
    if (path === undefined) continue;
    // 只留从第一个 `@@` 开始的正文（与会话里改动卡的 diff 同一个样子）；二进制文件没有 `@@`，给一行说明。
    const at = part.search(/^@@ /mu);
    files.set(path.trim(), at < 0 ? "" : part.slice(at));
  }
  return files;
}
