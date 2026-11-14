import { spawn } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type { KnowledgeSyncDto, KnowledgeSyncFetchFailure, KnowledgeSyncState } from "@suduo/client-contracts";
import { isKnowledgeDocFile, isSkippedKnowledgeDirectory } from "./knowledge-scanner.js";

/**
 * 知识库和远端差多少（需求「项目记忆、知识库与工作方式」K2-5 同步状态，KG1–KG6）。
 *
 * 只读本机 git 的状态；唯一联网的是人点「核对远端」时的一次 `git fetch`（它只更新本机记的「远端现在什么样」）。
 * 不提交、不拉取、不合并、不推送、不改工作区与暂存区（KG1）。数字只算改到知识库目录的（KG2）。
 * 比不了、数不出来的回 null，不回 0（KG3）。
 */

export type GitResult = { ok: true; stdout: string } | { ok: false; reason: "missing" | "timeout" | "failed"; exitCode: number | null; stderr: string };

/** 怎么跑：read 只读本机状态；fetch 联网核对远端（不弹任何凭据窗口）；fetch-own-ssh 同 fetch，但仓库自己配了 ssh 命令，不替它换。 */
export type GitMode = "read" | "fetch" | "fetch-own-ssh";

/** 在 `cwd` 里跑一条 git 命令。测试里可以换掉。 */
export type GitRunner = (cwd: string, args: readonly string[], timeoutMs: number, mode?: GitMode) => Promise<GitResult>;

const READ_TIMEOUT_MS = 10_000;
/** 核对远端的时限（KG4）。 */
export const KNOWLEDGE_FETCH_TIMEOUT_MS = 30_000;
const DETAIL_CHARS = 300;
const OUTPUT_LIMIT = 16 * 1024 * 1024;
const STDERR_LIMIT = 64_000;
/** FETCH_HEAD 比这大就不读内容了（分支特别多的仓库），按没法确认算。 */
const FETCH_HEAD_READ_LIMIT = 4 * 1024 * 1024;
/** git 自己已经退出、但它起的后台进程还拿着输出管道时，再等这么久就结算。 */
const EXIT_GRACE_MS = 300;
/** 超时先请它自己停（让 git 收掉锁文件），过这么久还在再强行结束。 */
const KILL_AFTER_MS = 1_500;
/** 看「被忽略的目录里有没有文档」时最多看这么多项、这么深。 */
const IGNORED_ENTRIES = 200;
const IGNORED_SCAN_ITEMS = 2_000;
const IGNORED_SCAN_DEPTH = 4;

function gitEnvironment(mode: GitMode): NodeJS.ProcessEnv {
  // 不在终端里问凭据；看状态时不去拿可有可无的锁，免得和人自己正在跑的 git 抢。
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  if (mode === "read") {
    // 读状态不联网：部分克隆的仓库里缺对象时不去远端现取。
    env["GIT_NO_LAZY_FETCH"] = "1";
    return env;
  }
  // 核对远端不弹任何输入窗口（KG4）：凭据只用这台机器的 git 已经存好的。光关终端提示不够——环境里的 GIT_ASKPASS / SSH_ASKPASS
  //（编辑器的终端会注入）与仓库配置的 core.askPass 都会弹窗，这里一并关掉。
  env["GIT_ASKPASS"] = "";
  env["SSH_ASKPASS_REQUIRE"] = "never";
  env["GCM_INTERACTIVE"] = "never";
  delete env["SSH_ASKPASS"];
  // Windows 上子进程仍连着控制台，ssh 会在那里问口令：让它不问。别的系统上子进程没有控制终端、本来就问不了，
  // 不加这个选项——它会让 ssh 连钥匙串里存好的私钥口令也不去取。
  if (process.platform === "win32" && mode === "fetch" && (env["GIT_SSH"] ?? "") === "" && (env["GIT_SSH_COMMAND"] ?? "") === "") {
    env["GIT_SSH_COMMAND"] = "ssh -o BatchMode=yes";
  }
  return env;
}

export const runGit: GitRunner = (cwd, args, timeoutMs, mode = "read") =>
  new Promise((done) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (result: GitResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(result);
    };
    try {
      const posix = process.platform !== "win32";
      // core.fsmonitor 可以指向任意程序：看状态时不让仓库里的配置顺带跑东西。
      const child = spawn("git", ["-c", "core.fsmonitor=false", "-C", cwd, ...args], {
        env: gitEnvironment(mode),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        // 自成一个进程组、没有控制终端：超时能连同它起的 ssh 一起结束，ssh 也没法在终端里问口令。
        detached: posix,
      });
      let stdout = "";
      let stderr = "";
      const signalAll = (signal: NodeJS.Signals): void => {
        if (child.pid === undefined) return;
        try {
          if (posix) process.kill(-child.pid, signal);
          else spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => child.kill());
        } catch {
          // 进程组已经不在了。
        }
      };
      timer = setTimeout(() => {
        signalAll("SIGTERM");
        if (posix) setTimeout(() => signalAll("SIGKILL"), KILL_AFTER_MS).unref();
        finish({ ok: false, reason: "timeout", exitCode: null, stderr });
      }, timeoutMs);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        if (stdout.length > OUTPUT_LIMIT) {
          signalAll("SIGKILL");
          finish({ ok: false, reason: "failed", exitCode: null, stderr: "" });
        }
      });
      child.stderr.on("data", (chunk: string) => {
        if (stderr.length < STDERR_LIMIT) stderr += chunk;
      });
      const settle = (code: number | null): void => finish(code === 0 ? { ok: true, stdout } : { ok: false, reason: "failed", exitCode: code, stderr });
      child.on("error", (error: NodeJS.ErrnoException) => finish({ ok: false, reason: error.code === "ENOENT" ? "missing" : "failed", exitCode: null, stderr: "" }));
      child.on("close", settle);
      // git 已经退出而输出管道还没关（它起的后台进程拿着）：不等到超时。
      child.on("exit", (code) => setTimeout(() => settle(code), EXIT_GRACE_MS).unref());
    } catch {
      finish({ ok: false, reason: "failed", exitCode: null, stderr: "" });
    }
  });

export function emptySync(state: KnowledgeSyncState): KnowledgeSyncDto {
  return { state, branch: null, upstream: null, uncommitted: null, ignoredDocs: null, unpushed: null, behind: null, checkedAt: null };
}

/**
 * 这个目录对着某个远端上一次由 SuDuo 核对成功的时间：之后别处一次失败的 fetch 会把 FETCH_HEAD 清空，这里还记得。
 * 按「目录 + 远端」记（换到对应别的远端的分支时不串）；只在本进程里记。
 */
const lastChecked = new Map<string, number>();
const checkedKey = (docsDir: string, remote: string): string => `${docsDir}\0${remote}`;

/**
 * 读一次同步情况。`hasGitDirectory`：知识库目录或它的上级里有没有 `.git`（清点时已经看过）——
 * git 说读不了时靠它分清「不在仓库里」和「在仓库里但读不了」（不去认 git 的报错文字，那是会随语言变的）。
 */
export async function readKnowledgeSync(docsDir: string, hasGitDirectory: boolean, run: GitRunner = runGit): Promise<KnowledgeSyncDto> {
  const top = await run(docsDir, ["rev-parse", "--show-toplevel"], READ_TIMEOUT_MS);
  if (!top.ok) return emptySync(top.reason === "missing" ? "no_git" : hasGitDirectory ? "unknown" : "untracked");

  const [ignored, branchResult, status, fetchHead] = await Promise.all([
    // 退出码 0 = 整个目录被忽略，1 = 没有，其余是出错（按没被忽略算，后面的数字照常给）。
    run(docsDir, ["check-ignore", "-q", "."], READ_TIMEOUT_MS),
    run(docsDir, ["symbolic-ref", "--short", "-q", "HEAD"], READ_TIMEOUT_MS),
    // -z：路径原样给（不加引号、不转义），一项一个 NUL；路径是相对仓库根的。
    run(docsDir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--", "."], READ_TIMEOUT_MS),
    run(docsDir, ["rev-parse", "--git-path", "FETCH_HEAD"], READ_TIMEOUT_MS),
  ]);
  if (ignored.ok) return emptySync("ignored");

  const branch = branchResult.ok && branchResult.stdout.trim() !== "" ? branchResult.stdout.trim() : null;
  const upstream = branch === null ? null : await upstreamOf(docsDir, branch, run);
  const [unpushed, behind] =
    upstream === null
      ? [null, null]
      : await Promise.all([
          countOf(run(docsDir, ["rev-list", "--count", `${upstream.ref}..HEAD`, "--", "."], READ_TIMEOUT_MS)),
          countOf(run(docsDir, ["rev-list", "--count", `HEAD..${upstream.ref}`, "--", "."], READ_TIMEOUT_MS)),
        ]);
  const entries = status.ok ? parseStatus(status.stdout) : null;
  const fetched = upstream === null || !fetchHead.ok ? null : await fetchedAt(resolve(docsDir, fetchHead.stdout.trim()), upstream);
  const remembered = upstream === null ? undefined : lastChecked.get(checkedKey(docsDir, upstream.remote));
  const checked = Math.max(fetched ?? 0, remembered ?? 0);
  return {
    state: "ready",
    branch,
    upstream: upstream === null ? null : upstream.name,
    uncommitted: entries === null ? null : entries.changed,
    ignoredDocs: entries === null ? null : await countIgnoredDocs(top.stdout.trim(), docsDir, entries.ignored),
    unpushed,
    behind,
    checkedAt: checked > 0 ? new Date(checked).toISOString() : null,
  };
}

/** `status --porcelain=v1 -z` 的输出：改了没提交的有几项、被忽略的有哪些（相对仓库根的路径，目录以 `/` 结尾）。 */
function parseStatus(output: string): { changed: number; ignored: string[] } {
  const tokens = output.split("\0");
  const ignored: string[] = [];
  let changed = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.length < 4) continue;
    const code = token.slice(0, 2);
    if (code === "!!") {
      ignored.push(token.slice(3));
      continue;
    }
    changed += 1;
    // 改名、复制的那一项后面还跟着原来的路径。
    if (code.includes("R") || code.includes("C")) index += 1;
  }
  return { changed, ignored };
}

/**
 * 知识库目录里被忽略的文档有几处：一篇 Markdown 算一处；一个目录里有清点会算的 Markdown 才算一处。
 * 清点本来就不进的目录（`.suduo/`、`node_modules/` 这类）、里面是另一个仓库的目录（子仓库）不算——它们被忽略是应该的。
 */
async function countIgnoredDocs(top: string, docsDir: string, ignored: readonly string[]): Promise<number> {
  let count = 0;
  for (const entry of ignored.slice(0, IGNORED_ENTRIES)) {
    const absolute = resolve(top, entry);
    const names = relative(docsDir, absolute)
      .split(sep)
      .filter((name) => name !== "");
    if (names.length === 0 || names.some((name) => name === ".." || isSkippedKnowledgeDirectory(name))) continue;
    if (entry.endsWith("/")) {
      if (await hasDocs(absolute)) count += 1;
    } else if (isKnowledgeDocFile(names.at(-1)!)) {
      count += 1;
    }
  }
  return count;
}

async function hasDocs(directory: string): Promise<boolean> {
  const queue = [{ path: directory, depth: 0 }];
  let seen = 0;
  while (queue.length > 0 && seen < IGNORED_SCAN_ITEMS) {
    const { path, depth } = queue.shift()!;
    const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
    // 里面是另一个仓库：那是代码，不是这个知识库的文档。
    if (entries.some((entry) => entry.name === ".git")) continue;
    for (const entry of entries) {
      seen += 1;
      if (entry.isFile() && isKnowledgeDocFile(entry.name)) return true;
      if (entry.isDirectory() && depth < IGNORED_SCAN_DEPTH && !isSkippedKnowledgeDirectory(entry.name)) queue.push({ path: join(path, entry.name), depth: depth + 1 });
    }
  }
  return false;
}

interface Upstream {
  /** 远端跟踪分支的完整名字（`refs/remotes/origin/main`）。 */
  ref: string;
  /** 给人看的（`origin/main`）。 */
  name: string;
  remote: string;
  /** 远端上那条分支的名字（`main`）。 */
  remoteBranch: string;
  /** 这个远端的地址（归一之后）；读不到为 null。 */
  url: string | null;
}

/**
 * 当前分支对应的远端分支。跟踪的是本机另一条分支（远端名是 `.`）不算——那不是远端；配了但本机没有这条跟踪分支（远端上被删了）也不算。
 */
async function upstreamOf(docsDir: string, branch: string, run: GitRunner): Promise<Upstream | null> {
  const described = await run(docsDir, ["for-each-ref", "--format=%(upstream)%09%(upstream:remotename)%09%(upstream:remoteref)", `refs/heads/${branch}`], READ_TIMEOUT_MS);
  if (!described.ok) return null;
  const [ref = "", remote = "", remoteRef = ""] = (described.stdout.split("\n")[0] ?? "").split("\t");
  if (!ref.startsWith("refs/remotes/") || remote === "" || remote === ".") return null;
  const [exists, url] = await Promise.all([run(docsDir, ["rev-parse", "-q", "--verify", ref], READ_TIMEOUT_MS), run(docsDir, ["remote", "get-url", remote], READ_TIMEOUT_MS)]);
  if (!exists.ok) return null;
  return {
    ref,
    name: ref.slice("refs/remotes/".length),
    remote,
    remoteBranch: remoteRef.startsWith("refs/heads/") ? remoteRef.slice("refs/heads/".length) : remoteRef,
    url: url.ok && url.stdout.trim() !== "" ? normalizeRemoteUrl(url.stdout) : null,
  };
}

/** 远端地址按 git 写进 FETCH_HEAD 的样子归一：去掉账号密码、结尾的 `/` 与 `.git`。两边用同一个归一再比。 */
function normalizeRemoteUrl(url: string): string {
  const text = url.trim();
  const anonymous = /^[a-z][a-z0-9+.-]*:\/\//iu.test(text) ? text.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/iu, "$1") : text.replace(/^[^/:]*@(?=[^/]*:)/u, "");
  return anonymous
    .replace(/\/+$/u, "")
    .replace(/\.git$/u, "")
    .replace(/\/+$/u, "");
}

/**
 * 上次和远端核对成功是什么时候：看 FETCH_HEAD。核对失败时 git 也会把它清空并更新时间，所以空的不算；
 * 要有「这个远端的这条分支」的那一行才算——取的是别的远端（哪怕分支同名）、别的分支都不算。
 */
async function fetchedAt(path: string, upstream: Upstream): Promise<number | null> {
  try {
    const info = await stat(path);
    if (info.size === 0 || info.size > FETCH_HEAD_READ_LIMIT || upstream.url === null) return null;
    const marker = `\tbranch '${upstream.remoteBranch}' of `;
    for (const line of (await readFile(path, "utf8")).split("\n")) {
      const at = line.indexOf(marker);
      if (at !== -1 && normalizeRemoteUrl(line.slice(at + marker.length)) === upstream.url) return info.mtimeMs;
    }
    return null;
  } catch {
    return null;
  }
}

export interface FetchOutcome {
  failure: KnowledgeSyncFetchFailure | null;
  detail: string | null;
}

/** 同一个目录同时点了几次核对：合成一次。 */
const fetching = new Map<string, Promise<FetchOutcome>>();

/** 核对远端（KG4）：`git fetch`，不带标签、不进子模块、不顺带做仓库维护。没核对上只回原因，不抛错。 */
export function fetchKnowledgeRemote(docsDir: string, run: GitRunner = runGit, timeoutMs = KNOWLEDGE_FETCH_TIMEOUT_MS): Promise<FetchOutcome> {
  const running = fetching.get(docsDir);
  if (running !== undefined) return running;
  const started = fetchOnce(docsDir, run, timeoutMs).finally(() => fetching.delete(docsDir));
  fetching.set(docsDir, started);
  return started;
}

async function fetchOnce(docsDir: string, run: GitRunner, timeoutMs: number): Promise<FetchOutcome> {
  const [remotes, branch, ownSsh] = await Promise.all([
    run(docsDir, ["remote"], READ_TIMEOUT_MS),
    run(docsDir, ["symbolic-ref", "--short", "-q", "HEAD"], READ_TIMEOUT_MS),
    run(docsDir, ["config", "--get", "core.sshCommand"], READ_TIMEOUT_MS),
  ]);
  const names = remotes.ok ? remotes.stdout.split("\n").filter((name) => name.trim() !== "") : [];
  if (remotes.ok && names.length === 0) return { failure: "no_remote", detail: null };
  // 取哪个远端要说清楚：有对应的远端分支就取它所在的那个；没有（包括跟踪本机分支——不指明的话 git 会「从自己取」、瞬间成功）就取 origin，
  // 没有 origin 取第一个。
  const upstream = branch.ok && branch.stdout.trim() !== "" ? await upstreamOf(docsDir, branch.stdout.trim(), run) : null;
  const remote = upstream !== null ? upstream.remote : names.includes("origin") ? "origin" : names[0];
  const fetched = await run(
    docsDir,
    ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", ...(remote === undefined ? [] : [remote])],
    timeoutMs,
    ownSsh.ok && ownSsh.stdout.trim() !== "" ? "fetch-own-ssh" : "fetch",
  );
  if (fetched.ok) {
    if (remote !== undefined) lastChecked.set(checkedKey(docsDir, remote), Date.now());
    return { failure: null, detail: null };
  }
  if (fetched.reason === "timeout") return { failure: "timeout", detail: null };
  return { failure: "failed", detail: detailOf(fetched.stderr) };
}

/** git 的原话：只留前面一段，网址里的账号密码去掉（密码里带 @ 的也整段去掉）。 */
function detailOf(stderr: string): string | null {
  const text = stderr
    .replace(/:\/\/[^/\s]*@/gu, "://")
    .replace(/\s+/gu, " ")
    .trim();
  if (text === "") return null;
  return text.length > DETAIL_CHARS ? `${text.slice(0, DETAIL_CHARS)}…` : text;
}

async function countOf(result: Promise<GitResult>): Promise<number | null> {
  const output = await result;
  if (!output.ok) return null;
  const text = output.stdout.trim();
  return /^\d{1,9}$/u.test(text) ? Number(text) : null;
}
