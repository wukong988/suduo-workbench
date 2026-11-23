import type { DelegationBriefDto, DelegationFactsDto, DelegationRecordFactsDto, DelegationSubmissionDto, VerifyCommandResult } from "@suduo/client-contracts";
import { isAbsolute, relative, sep } from "node:path";
import type { ProjectedRound } from "../context/session-projection.js";

/**
 * 核实结果（主理与执行 4.3，技术设计 4.3）：SuDuo 自己量，不问子会话。
 *
 * 第一步的口径：改动取子会话各回合里运行时上报的文件改动（与界面的改动卡同源）；核实命令不另外执行，只看子会话
 * 自己跑过没有、退出码是多少。子会话用 shell 直接改的文件运行时不一定上报——独立目录做了之后改用 git diff。
 */
export function measureFacts(input: {
  brief: DelegationBriefDto | null;
  rounds: readonly ProjectedRound[];
  submission: DelegationSubmissionDto | null;
  /** 子会话干活的目录：上报的绝对路径换成相对它的。 */
  workspaceRoot: string | null;
  /** 改了哪些文件已经另外量好了（独立目录按 git 量）：给了就用它，不看运行时上报的。 */
  files?: ReadonlyArray<{ path: string; kind: "add" | "delete" | "update"; additions: number; deletions: number }>;
  /** 「自述对不上」的文字（按发起会话的语言）。 */
  text: { claimedPassed(command: string, exitCode: number): string; allDoneButFailed(command: string): string };
}): DelegationFactsDto {
  const scope = input.brief?.scope ?? [];
  const byPath = new Map<string, DelegationFactsDto["files"][number]>();
  for (const file of input.files ?? []) {
    byPath.set(file.path, { ...file, outOfScope: scope.length > 0 && !inScope(file.path, scope), dependency: isDependencyFile(file.path) });
  }
  for (const round of input.files === undefined ? input.rounds : []) {
    for (const file of round.files) {
      if (file.path === "") continue;
      const path = projectPath(file.path, input.workspaceRoot);
      const counted = countDiff(file.diff, file.kind);
      const previous = byPath.get(path);
      byPath.set(path, {
        path,
        // 先加后改仍是新增；先改后删是删除（与 changedPaths 同一规则）。
        kind: previous?.kind === "add" && file.kind === "update" ? "add" : file.kind,
        additions: (previous?.additions ?? 0) + counted.additions,
        deletions: (previous?.deletions ?? 0) + counted.deletions,
        outOfScope: scope.length > 0 && !inScope(path, scope),
        dependency: isDependencyFile(path),
      });
    }
  }
  const files = [...byPath.values()];
  const ran = input.rounds.flatMap((round) => round.commands);
  const commands = (input.brief?.verify ?? []).map((command) => {
    const seen = lastRun(ran, command);
    const result: VerifyCommandResult =
      seen === null || seen.exitCode === null ? "not_seen" : seen.chained ? "unclear" : seen.exitCode === 0 ? "passed" : "failed";
    return { command, result, exitCode: seen?.exitCode ?? null };
  });
  const mismatches: string[] = [];
  for (const claimed of input.submission?.commands ?? []) {
    if (!claimed.passed) continue;
    const seen = lastRun(ran, claimed.command);
    if (seen !== null && !seen.chained && seen.exitCode !== null && seen.exitCode !== 0) mismatches.push(input.text.claimedPassed(claimed.command, seen.exitCode));
  }
  const criteria = input.submission?.criteria ?? [];
  if (criteria.length > 0 && criteria.every((item) => item.status === "done")) {
    for (const command of commands) {
      if (command.result === "failed" && !mismatches.some((line) => line.includes(command.command))) mismatches.push(input.text.allDoneButFailed(command.command));
    }
  }
  return {
    files,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    scopeChecked: scope.length > 0,
    outOfScope: files.filter((file) => file.outOfScope).length,
    newFiles: files.filter((file) => file.kind === "add").length,
    dependencyChanged: files.some((file) => file.dependency),
    commands,
    structuredSubmission: input.submission !== null,
    mismatches,
  };
}

/** 委派记录里的核实摘要。 */
export function factsSummary(facts: DelegationFactsDto | null): DelegationRecordFactsDto | null {
  if (facts === null) return null;
  const results = facts.commands.map((command) => command.result);
  return {
    outOfScope: facts.outOfScope,
    dependencyChanged: facts.dependencyChanged,
    // 「跑过但退出码不一定是它的」在摘要里并进「没看到」：都不能当通过。
    commands: results.length === 0 ? "none" : results.includes("failed") ? "failed" : results.includes("not_seen") || results.includes("unclear") ? "not_seen" : "passed",
    structuredSubmission: facts.structuredSubmission,
    mismatch: facts.mismatches.length > 0,
  };
}

/** 核实结果里有要人留意的：超出范围、依赖变了、核实命令没过、自述对不上（卡片据此决定要不要展开）。 */
export function factsNeedAttention(facts: DelegationFactsDto | null): boolean {
  return facts !== null && (facts.outOfScope > 0 || facts.dependencyChanged || facts.mismatches.length > 0 || facts.commands.some((command) => command.result === "failed"));
}

/** 上报的路径换成项目内的相对路径（统一用 `/`）；在工作目录之外的保持原样。 */
export function projectPath(path: string, workspaceRoot: string | null): string {
  let value = path;
  if (workspaceRoot !== null && isAbsolute(path)) {
    const inside = relative(workspaceRoot, path);
    if (inside !== "" && !inside.startsWith("..") && !isAbsolute(inside)) value = inside;
  }
  return value.split(sep).join("/").replace(/^\.\//u, "");
}

/**
 * 路径在不在派工单写的范围里。带通配的按通配（`**` 跨目录、`*` 不跨目录、`?` 一个字符）；
 * 不带通配的按「等于它，或在它下面」。
 */
export function inScope(path: string, scope: readonly string[]): boolean {
  const target = normalize(path);
  return scope.some((entry) => {
    const pattern = normalize(entry);
    if (pattern === "") return false;
    if (!/[*?]/u.test(pattern)) {
      const directory = pattern.replace(/\/+$/u, "");
      return target === directory || target.startsWith(`${directory}/`);
    }
    return globRegExp(pattern).test(target);
  });
}

function normalize(path: string): string {
  return path.trim().replace(/\\/gu, "/").replace(/^\.\//u, "");
}

function globRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else source += ".*";
      } else source += "[^/]*";
    } else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  }
  return new RegExp(`^${source}$`, "u");
}

const DEPENDENCY_FILES: ReadonlySet<string> = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "deno.lock",
  "cargo.toml",
  "cargo.lock",
  "go.mod",
  "go.sum",
  "requirements.txt",
  "pyproject.toml",
  "poetry.lock",
  "uv.lock",
  "pipfile",
  "pipfile.lock",
  "gemfile",
  "gemfile.lock",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "composer.json",
  "composer.lock",
  "pubspec.yaml",
  "pubspec.lock",
  "podfile",
  "podfile.lock",
  "package.swift",
  "package.resolved",
]);

/** 依赖清单或锁文件（按文件名认）。 */
export function isDependencyFile(path: string): boolean {
  return DEPENDENCY_FILES.has((path.split("/").at(-1) ?? "").toLowerCase());
}

/**
 * 子会话最后一次跑这条命令的记录。各家运行时上报的命令常带外壳（`bash -lc "…"`、`cd x && …`），所以按「包含」认；
 * 空白按一个空格比。只认真的在执行它的（`echo "pnpm test"` 这种把它当文字的不算）。
 * chained：它后面还接着别的（管道、`||`、`;`、`&&`），整条命令的退出码不一定是它的——不能据此说通过或没通过。
 */
function lastRun(ran: ReadonlyArray<{ command: string; exitCode: number | null }>, command: string): { exitCode: number | null; chained: boolean } | null {
  const wanted = flat(command);
  if (wanted === "") return null;
  for (let index = ran.length - 1; index >= 0; index -= 1) {
    const line = flat(ran[index]!.command);
    const at = line.indexOf(wanted);
    if (at < 0) continue;
    // 前面紧挨着 echo / printf：只是把这条命令当文字打出来。
    if (/(?:^|[\s;&|('"])(?:echo|printf)\s+["']?$/u.test(line.slice(0, at))) continue;
    return { exitCode: ran[index]!.exitCode, chained: /[|;&]/u.test(line.slice(at + wanted.length)) };
  }
  return null;
}

function flat(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/**
 * 增删行数，与界面的改动卡同一口径：统一 diff 按行首符号计（跳过文件头）；
 * 不是统一 diff 的（Agent 新建 / 删除文件时直接给全文）按整份计。
 */
export function countDiff(diff: string, kind: "add" | "delete" | "update"): { additions: number; deletions: number } {
  if (diff === "") return { additions: 0, deletions: 0 };
  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (!lines.some((line) => line.startsWith("@@"))) {
    return kind === "delete" ? { additions: 0, deletions: lines.length } : { additions: lines.length, deletions: 0 };
  }
  let additions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}
