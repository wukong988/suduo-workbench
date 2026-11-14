import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fetchKnowledgeRemote, readKnowledgeSync, runGit, type GitRunner } from "../src/application/knowledge/knowledge-sync.js";
import { ProjectKnowledgeService } from "../src/application/knowledge/project-knowledge-service.js";
import { DocsTools } from "../src/application/session-tools/docs-tools.js";
import type { ToolSessionContext } from "../src/application/session-tools/requirement-tools.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ProjectKnowledgeSettingsRepository } from "../src/infrastructure/db/repositories/project-knowledge-settings-repository.js";

/** 知识库同步状态（需求「项目记忆、知识库与工作方式」K2-5，KG1–KG6）：真实 git，远端是本机的一个裸仓库。 */

// 不受这台机器的全局 git 配置影响（自动跟踪、全局钩子、签名……）：测试里的 git 与被测的 git 都只认仓库自己的配置。
process.env["GIT_CONFIG_GLOBAL"] = devNull;
process.env["GIT_CONFIG_NOSYSTEM"] = "1";

const PROJECT = "proj-1";
const gitAvailable = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const temporaryPaths: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

const IDENTITY = ["-c", "user.name=Tester", "-c", "user.email=tester@example.invalid", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...IDENTITY, ...args], { stdio: ["ignore", "pipe", "pipe"] }).toString();

function temporary(prefix: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temporaryPaths.push(path);
  return path;
}

function write(root: string, path: string, content: string): void {
  const target = join(root, ...path.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function commitAll(root: string, message: string): void {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
}

/** 一个裸仓库当远端，「我」和「同事」各克隆一份；知识库在 docs/，代码在 src/。 */
function team() {
  const remote = temporary("suduo-kb-remote-");
  git(remote, "init", "-q", "--bare");
  const mine = temporary("suduo-kb-mine-");
  git(mine, "init", "-q");
  write(mine, "docs/00_项目总览.md", "# 总览\n");
  write(mine, "src/main.ts", "export {};\n");
  commitAll(mine, "init");
  git(mine, "remote", "add", "origin", remote);
  git(mine, "push", "-q", "-u", "origin", "main");
  const theirs = temporary("suduo-kb-theirs-");
  git(theirs, "clone", "-q", remote, ".");
  return { remote, mine, theirs };
}

function serviceFor(root: string, runner?: GitRunner) {
  const database = openBetterSqlite3Database(":memory:");
  closers.push(() => database.close());
  runMigrations(database);
  const knowledge = new ProjectKnowledgeService({
    settings: new ProjectKnowledgeSettingsRepository(database),
    rootOf: (projectId) => (projectId === PROJECT ? root : null),
    ...(runner === undefined ? {} : { git: runner }),
  });
  const tools = new DocsTools({ knowledge });
  const ctx = (locale: "zh-CN" | "en" = "zh-CN"): ToolSessionContext => ({ sessionId: "s1", locale, projectRoot: root, remoteProjectId: PROJECT, requirement: null, targetKey: null });
  return { knowledge, tools, ctx };
}

const text = (result: { contentItems: Array<{ type: string; text?: string }> }) => result.contentItems.map((item) => item.text ?? "").join("\n");

describe.skipIf(!gitAvailable)("知识库同步状态", () => {
  it("刚推送完：三个数字都是 0，有分支与对应的远端分支；还没核对过远端，不知道上次什么时候核对的", async () => {
    const { mine } = team();
    const sync = await serviceFor(mine).knowledge.sync(PROJECT);
    expect(sync).toEqual({ state: "ready", branch: "main", upstream: "origin/main", uncommitted: 0, ignoredDocs: 0, unpushed: 0, behind: 0, checkedAt: null });
  });

  it("只算知识库目录：代码的改动与提交不算（KG2）", async () => {
    const { mine } = team();
    write(mine, "src/main.ts", "export const changed = 1;\n");
    write(mine, "src/new.ts", "export {};\n");
    commitAll(mine, "只改代码");
    write(mine, "src/again.ts", "export {};\n");
    expect(await serviceFor(mine).knowledge.sync(PROJECT)).toMatchObject({ state: "ready", uncommitted: 0, unpushed: 0, behind: 0 });
  });

  it("改了没提交的文件数：改的、新的、带空格的文件名都各算一个；提交后变成没推送", async () => {
    const { mine } = team();
    write(mine, "docs/00_项目总览.md", "# 总览\n\n改了。\n");
    write(mine, "docs/01_架构设计/总 架构.md", "# 总架构\n");
    write(mine, "docs/02_需求设计/REQ-1.md", "# REQ-1\n");
    const { knowledge } = serviceFor(mine);
    expect(await knowledge.sync(PROJECT)).toMatchObject({ uncommitted: 3, unpushed: 0 });
    commitAll(mine, "文档一");
    write(mine, "docs/02_需求设计/REQ-1.md", "# REQ-1\n\n再改。\n");
    commitAll(mine, "文档二");
    expect(await knowledge.sync(PROJECT)).toMatchObject({ uncommitted: 0, unpushed: 2, behind: 0 });
  });

  it("落后：同事推了文档，核对远端之前看不出来，核对之后数出来；核对不改工作区（KG1）", async () => {
    const { mine, theirs } = team();
    write(theirs, "docs/03_新文档.md", "# 同事写的\n");
    commitAll(theirs, "同事的文档");
    write(theirs, "src/other.ts", "export {};\n");
    commitAll(theirs, "同事的代码");
    git(theirs, "push", "-q");
    const { knowledge } = serviceFor(mine);
    expect(await knowledge.sync(PROJECT)).toMatchObject({ behind: 0, checkedAt: null });
    const fetched = await knowledge.syncFetch(PROJECT);
    expect(fetched.failure).toBeNull();
    // 同事推了两个提交，改到知识库的只有一个。
    expect(fetched.sync).toMatchObject({ state: "ready", behind: 1, unpushed: 0, uncommitted: 0 });
    expect(fetched.sync.checkedAt).not.toBeNull();
    expect(existsSync(join(mine, "docs", "03_新文档.md"))).toBe(false);
    expect(git(mine, "status", "--porcelain").trim()).toBe("");
  });

  it("核对失败不算核对过：git 会把 FETCH_HEAD 清空并更新时间，不能因此说「刚核对过」（复核 H1）", async () => {
    const { mine, remote } = team();
    const away = `${remote}.away`;
    temporaryPaths.push(away);
    execFileSync("mv", [remote, away]);
    write(mine, "docs/b.md", "# b\n");
    const { knowledge } = serviceFor(mine);
    const broken = await knowledge.syncFetch(PROJECT);
    expect(broken.failure).toBe("failed");
    expect(broken.detail).not.toBeNull();
    // 没核对上：本机的数字照常给（KG4），核对时间仍然是不知道。
    expect(broken.sync).toMatchObject({ state: "ready", uncommitted: 1, behind: 0, checkedAt: null });

    // 核对成功过一次之后，再失败一次：记得上次成功是什么时候，不退回「不知道」。
    execFileSync("mv", [away, remote]);
    const good = await knowledge.syncFetch(PROJECT);
    expect(good.failure).toBeNull();
    expect(good.sync.checkedAt).not.toBeNull();
    execFileSync("mv", [remote, away]);
    const again = await knowledge.syncFetch(PROJECT);
    expect(again.failure).toBe("failed");
    expect(again.sync.checkedAt).toBe(good.sync.checkedAt);
  });

  it("取的是别的远端：不算和这条分支的远端核对过（复核 L1）", async () => {
    const { mine } = team();
    const other = temporary("suduo-kb-other-");
    git(other, "init", "-q", "--bare");
    git(mine, "remote", "add", "other", other);
    git(mine, "push", "-q", "other", "main:elsewhere");
    git(mine, "fetch", "-q", "other");
    expect(await serviceFor(mine).knowledge.sync(PROJECT)).toMatchObject({ upstream: "origin/main", checkedAt: null });
  });

  it("另一个远端上有同名的分支、取的是它：不算和这条分支的远端核对过（第二轮复核 A-中1）", async () => {
    const { mine } = team();
    const fork = temporary("suduo-kb-fork-");
    git(fork, "init", "-q", "--bare");
    git(mine, "remote", "add", "upstream", fork);
    git(mine, "push", "-q", "upstream", "main");
    git(mine, "fetch", "-q", "upstream");
    const { knowledge } = serviceFor(mine);
    expect(await knowledge.sync(PROJECT)).toMatchObject({ upstream: "origin/main", checkedAt: null });
    // 取了自己的远端之后才算。
    git(mine, "fetch", "-q", "origin");
    expect((await knowledge.sync(PROJECT)).checkedAt).not.toBeNull();
  });

  it("比不了的不说成 0：没有对应的远端分支、跟踪的是本机另一条分支、没在分支上（KG3，复核 M4）", async () => {
    const { mine } = team();
    git(mine, "checkout", "-q", "-b", "feature");
    write(mine, "docs/x.md", "# x\n");
    commitAll(mine, "分支上的文档");
    const { knowledge } = serviceFor(mine);
    expect(await knowledge.sync(PROJECT)).toMatchObject({ state: "ready", branch: "feature", upstream: null, unpushed: null, behind: null, checkedAt: null, uncommitted: 0 });
    // 跟踪本机的 main：那不是远端，fetch 它瞬间成功，不能显示成「和远端一致」。
    git(mine, "checkout", "-q", "-b", "topic", "--track", "main");
    expect(await knowledge.sync(PROJECT)).toMatchObject({ branch: "topic", upstream: null, unpushed: null, behind: null });
    git(mine, "checkout", "-q", "--detach");
    expect(await knowledge.sync(PROJECT)).toMatchObject({ state: "ready", branch: null, upstream: null, unpushed: null, behind: null });
  });

  it("远端上的分支被删了（本机没有这条跟踪分支）：按没有对应的远端分支算", async () => {
    const { mine } = team();
    git(mine, "update-ref", "-d", "refs/remotes/origin/main");
    expect(await serviceFor(mine).knowledge.sync(PROJECT)).toMatchObject({ state: "ready", branch: "main", upstream: null, unpushed: null, behind: null });
  });

  it("不在仓库里、目录被忽略、没有知识库目录：各是各的状态", async () => {
    const plain = temporary("suduo-kb-plain-");
    write(plain, "docs/a.md", "# a\n");
    expect(await serviceFor(plain).knowledge.sync(PROJECT)).toMatchObject({ state: "untracked", uncommitted: null, behind: null });

    const ignoring = temporary("suduo-kb-ignored-");
    git(ignoring, "init", "-q");
    write(ignoring, ".gitignore", "docs/\n");
    write(ignoring, "docs/a.md", "# a\n");
    commitAll(ignoring, "init");
    expect(await serviceFor(ignoring).knowledge.sync(PROJECT)).toMatchObject({ state: "ignored", uncommitted: null });

    const empty = temporary("suduo-kb-empty-");
    expect(await serviceFor(empty).knowledge.sync(PROJECT)).toMatchObject({ state: "not_ready" });
    expect(await serviceFor(empty).knowledge.syncFetch(PROJECT)).toMatchObject({ sync: { state: "not_ready" }, failure: null });
  });

  it("目录没被整个忽略、但里面有文档被忽略：数出来（一篇或一个目录算一处），`.DS_Store` 这类不算（复核 L2）", async () => {
    const root = temporary("suduo-kb-partly-");
    git(root, "init", "-q");
    write(root, ".gitignore", "*.draft.md\ndocs/草稿/\n.DS_Store\n");
    write(root, "docs/a.md", "# a\n");
    commitAll(root, "init");
    write(root, "docs/b.draft.md", "# b\n");
    write(root, "docs/草稿/c.md", "# c\n");
    write(root, "docs/草稿/d.md", "# d\n");
    write(root, "docs/.DS_Store", "x");
    expect(await serviceFor(root).knowledge.sync(PROJECT)).toMatchObject({ state: "ready", uncommitted: 0, ignoredDocs: 2 });
  });

  it("根目录当知识仓库、子仓库与 .suduo 忽略掉：这些被忽略是应该的，不算「被忽略的文档」（第二轮复核 A-中2）", async () => {
    const root = temporary("suduo-kb-meta-");
    git(root, "init", "-q");
    write(root, ".gitignore", ".suduo/\nservers/\nnode_modules/\n临时/\n");
    write(root, "00_项目总览.md", "# 总览\n");
    commitAll(root, "init");
    write(root, ".suduo/requirements/LK-1/notes.md", "# 笔记\n");
    write(root, "node_modules/pkg/README.md", "# pkg\n");
    // 子仓库：里面有自己的 .git 和 README。
    mkdirSync(join(root, "servers"), { recursive: true });
    git(join(root, "servers"), "init", "-q");
    write(root, "servers/README.md", "# servers\n");
    // 被忽略、里面没有文档的普通目录。
    write(root, "临时/a.log", "x\n");
    const { knowledge } = serviceFor(root);
    knowledge.saveSettings(PROJECT, { docsPath: "." });
    expect(await knowledge.sync(PROJECT)).toMatchObject({ state: "ready", uncommitted: 0, ignoredDocs: 0 });
  });

  it("没有对应的远端分支时点核对：取的是 origin，不是「从自己取」（第二轮复核 A-低5）", async () => {
    const { mine, theirs } = team();
    write(theirs, "docs/新的.md", "# 新的\n");
    commitAll(theirs, "同事的文档");
    git(theirs, "push", "-q");
    git(mine, "checkout", "-q", "-b", "topic", "--track", "main");
    const fetched = await serviceFor(mine).knowledge.syncFetch(PROJECT);
    expect(fetched).toMatchObject({ failure: null, sync: { branch: "topic", upstream: null } });
    expect(git(mine, "rev-parse", "origin/main").trim()).toBe(git(theirs, "rev-parse", "HEAD").trim());
  });

  it.skipIf(process.platform === "win32")("git 自己退出了、它起的后台进程还拿着输出：不等到超时（第二轮复核 A-低1）", async () => {
    const root = temporary("suduo-kb-bg-");
    git(root, "init", "-q");
    const started = Date.now();
    const result = await runGit(root, ["-c", "alias.bg=!sleep 5 & echo hi", "bg"], 4000);
    expect(result).toEqual({ ok: true, stdout: "hi\n" });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("知识库就是仓库的根目录（位置设成 .）也能数", async () => {
    const root = temporary("suduo-kb-root-");
    git(root, "init", "-q");
    write(root, "总览.md", "# 总览\n");
    commitAll(root, "init");
    write(root, "新的.md", "# 新的\n");
    const { knowledge } = serviceFor(root);
    knowledge.saveSettings(PROJECT, { docsPath: "." });
    expect(await knowledge.sync(PROJECT)).toMatchObject({ state: "ready", branch: "main", upstream: null, uncommitted: 1 });
  });

  it("还没有任何提交的仓库：数得出没提交的文件，别的比不了", async () => {
    const root = temporary("suduo-kb-unborn-");
    git(root, "init", "-q");
    write(root, "docs/a.md", "# a\n");
    expect(await serviceFor(root).knowledge.sync(PROJECT)).toMatchObject({ state: "ready", branch: "main", upstream: null, uncommitted: 1, unpushed: null, behind: null });
  });

  it("这个仓库没有远端：核对回「没有远端」，本机的数字照常给", async () => {
    const lonely = temporary("suduo-kb-lonely-");
    git(lonely, "init", "-q");
    write(lonely, "docs/a.md", "# a\n");
    commitAll(lonely, "init");
    expect(await serviceFor(lonely).knowledge.syncFetch(PROJECT)).toMatchObject({ failure: "no_remote", detail: null, sync: { state: "ready", uncommitted: 0 } });
  });

  it.skipIf(process.platform === "win32")("核对超过时限：连同它起的 ssh 一起结束，不留下挂着的进程（复核 M2）", async () => {
    const root = temporary("suduo-kb-slow-");
    git(root, "init", "-q");
    write(root, "docs/a.md", "# a\n");
    commitAll(root, "init");
    const pidFile = join(root, "ssh.pid");
    const fakeSsh = join(root, "slow-ssh.sh");
    writeFileSync(fakeSsh, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`);
    chmodSync(fakeSsh, 0o755);
    git(root, "remote", "add", "origin", "ssh://git@example.invalid/team/repo.git");
    git(root, "config", "core.sshCommand", fakeSsh);
    const started = Date.now();
    const outcome = await fetchKnowledgeRemote(join(root, "docs"), runGit, 1500);
    expect(outcome).toEqual({ failure: "timeout", detail: null });
    expect(Date.now() - started).toBeLessThan(10_000);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it.skipIf(process.platform === "win32")("核对远端不调用环境里的凭据程序（GIT_ASKPASS）：不弹窗、不卡住（KG4，复核 M1）", async () => {
    const root = temporary("suduo-kb-askpass-");
    git(root, "init", "-q");
    write(root, "docs/a.md", "# a\n");
    commitAll(root, "init");
    const asked = join(root, "asked");
    const askpass = join(root, "askpass.sh");
    writeFileSync(askpass, `#!/bin/sh\necho x >> "${asked}"\necho secret\n`);
    chmodSync(askpass, 0o755);
    // 一个要登录的远端：什么请求都回 401。
    const server = createServer((_request, response) => {
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' });
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => server.close());
    const port = (server.address() as AddressInfo).port;
    git(root, "remote", "add", "origin", `http://user@127.0.0.1:${String(port)}/team/repo.git`);
    const before = process.env["GIT_ASKPASS"];
    process.env["GIT_ASKPASS"] = askpass;
    try {
      // 对照：不加保护地跑 fetch，git 会去叫这个凭据程序（证明这个用例测得出问题）。
      await runGit(join(root, "docs"), ["fetch", "--quiet"], 15_000, "read");
      expect(existsSync(asked)).toBe(true);
      rmSync(asked);
      const outcome = await fetchKnowledgeRemote(join(root, "docs"), runGit, 15_000);
      expect(outcome.failure).toBe("failed");
      expect(existsSync(asked)).toBe(false);
    } finally {
      if (before === undefined) delete process.env["GIT_ASKPASS"];
      else process.env["GIT_ASKPASS"] = before;
    }
  });
});

describe("同步状态：git 不可用或读不了时", () => {
  const docsRoot = () => {
    const root = temporary("suduo-kb-fake-");
    write(root, "docs/a.md", "# a\n");
    return root;
  };

  it("机器上没有 git：no_git；有 .git 但 git 读不了：unknown；没有 .git：untracked", async () => {
    const missing: GitRunner = async () => ({ ok: false, reason: "missing", exitCode: null, stderr: "" });
    const failing: GitRunner = async () => ({ ok: false, reason: "failed", exitCode: 128, stderr: "fatal: detected dubious ownership" });
    expect(await readKnowledgeSync("/nowhere", true, missing)).toMatchObject({ state: "no_git" });
    expect(await readKnowledgeSync("/nowhere", true, failing)).toMatchObject({ state: "unknown", uncommitted: null });
    expect(await readKnowledgeSync("/nowhere", false, failing)).toMatchObject({ state: "untracked" });
  });

  it("核对远端超时：回 timeout；网址里的账号密码不带出来（密码里有 @ 也一样）；同时点几次只跑一次", async () => {
    let fetches = 0;
    const runner =
      (outcome: "timeout" | "failed"): GitRunner =>
      async (_cwd, args) => {
        if (args[0] === "remote") return { ok: true, stdout: "origin\n" };
        if (args.includes("fetch")) {
          fetches += 1;
          await new Promise((resolve) => setTimeout(resolve, 20));
          return outcome === "timeout"
            ? { ok: false, reason: "timeout", exitCode: null, stderr: "" }
            : { ok: false, reason: "failed", exitCode: 128, stderr: "fatal: unable to access 'https://sue:s3c@ret@example.invalid/repo.git/':\n Could not resolve host" };
        }
        return { ok: false, reason: "failed", exitCode: 1, stderr: "" };
      };
    const [first, second] = await Promise.all([fetchKnowledgeRemote("/a", runner("timeout")), fetchKnowledgeRemote("/a", runner("timeout"))]);
    expect(first).toEqual({ failure: "timeout", detail: null });
    expect(second).toEqual(first);
    expect(fetches).toBe(1);
    const failed = await fetchKnowledgeRemote("/b", runner("failed"));
    expect(failed.failure).toBe("failed");
    expect(failed.detail).toBe("fatal: unable to access 'https://example.invalid/repo.git/': Could not resolve host");
  });

  /** 可以逐项改的假 git：在仓库里、分支 main 对应 origin/main。 */
  function fakeRepo(root: string) {
    const fetchHead = join(root, "FETCH_HEAD.fake");
    writeFileSync(fetchHead, "0000000\t\tbranch 'main' of example.invalid:team/repo\n");
    const state = { upstream: true, behind: "2" as string | null, unpushed: "1" as string | null, status: " M docs/a.md\0?? docs/b.md\0" as string | null, fetchHead };
    const runner: GitRunner = async (_cwd, args) => {
      const ok = (stdout: string) => ({ ok: true as const, stdout });
      const fail = { ok: false as const, reason: "failed" as const, exitCode: 1, stderr: "" };
      const command = args.join(" ");
      if (command === "rev-parse --show-toplevel") return ok(`${root}\n`);
      if (command.startsWith("check-ignore")) return fail;
      if (command.startsWith("symbolic-ref")) return ok("main\n");
      if (command.startsWith("status")) return state.status === null ? fail : ok(state.status);
      if (command.startsWith("for-each-ref")) return state.upstream ? ok("refs/remotes/origin/main\torigin\trefs/heads/main\n") : ok("\t\t\n");
      if (command.startsWith("rev-parse -q --verify")) return ok("0000000\n");
      // 带账号、带 .git 的写法：和 FETCH_HEAD 里 git 归一过的写法对得上。
      if (command === "remote get-url origin") return ok("git@example.invalid:team/repo.git\n");
      if (command.includes("refs/remotes/origin/main..HEAD")) return state.unpushed === null ? fail : ok(`${state.unpushed}\n`);
      if (command.includes("HEAD..refs/remotes/origin/main")) return state.behind === null ? fail : ok(`${state.behind}\n`);
      if (command.endsWith("FETCH_HEAD")) return ok(`${state.fetchHead}\n`);
      return fail;
    };
    return { state, runner, fetchHead };
  }

  it("体检工具的回包带同步情况（KG6）：落后、没提交、没推送各一句；最近核对过、都是 0 时不写", async () => {
    const root = docsRoot();
    const { state, runner } = fakeRepo(root);
    const { tools, ctx } = serviceFor(root, runner);
    const reply = text(await tools.check(ctx())).split("\n");
    expect(reply[0]).toContain("知识库体检");
    expect(reply[1]).toMatch(/^同步：知识库落后远端 2 个提交（上次和远端核对是 \d{4}-\d{2}-\d{2}），你读到的可能不是最新的；请提醒用户拉取。$/u);
    expect(reply[2]).toBe("同步：知识库里有 2 个文件改了没提交，别人还读不到这些改动。");
    expect(reply[3]).toBe("同步：有 1 个改到知识库的提交还没推送，别人还读不到。");
    // 同步情况不算「没查全」：没有别的发现时照样说没有发现问题。
    expect(reply.at(-1)).toBe("没有发现问题。");
    expect(text(await tools.check(ctx("en")))).toContain("Sync: the knowledge base is 2 commits behind the remote");

    Object.assign(state, { behind: "0", unpushed: "0", status: "" });
    expect(text(await tools.check(ctx())).split("\n")).toEqual(["知识库体检（查了 1 篇文档）。这只是检查结果，没有改任何东西。", "", "没有发现问题。"]);
  });

  it("体检回包：比不了、数不出来的照实说，不沉默（KG3，复核 M3）；很久以前核对过的也说一句（KG6）", async () => {
    const root = docsRoot();
    const { state, runner, fetchHead } = fakeRepo(root);
    Object.assign(state, { behind: "0", unpushed: "0", status: "" });
    const { tools, ctx } = serviceFor(root, runner);
    const check = async () => text(await tools.check(ctx()));

    // 上次核对是 10 天前。
    const longAgo = new Date(Date.now() - 10 * 86_400_000);
    utimesSync(fetchHead, longAgo, longAgo);
    expect(await check()).toMatch(/同步：上次和远端核对是 \d{4}-\d{2}-\d{2}，已经过了 7 天以上，有没有落后说不准；请提醒用户核对。/u);

    // FETCH_HEAD 是空的（上一次核对失败）、或者不存在：不知道上次什么时候核对的。
    writeFileSync(fetchHead, "");
    expect(await check()).toContain("同步：不知道上次什么时候和远端核对的，有没有落后说不准。");
    state.fetchHead = join(root, "不存在");
    expect(await check()).toContain("同步：不知道上次什么时候和远端核对的，有没有落后说不准。");

    // 落后、没推送没数出来；没提交的没数出来。
    state.behind = null;
    expect(await check()).toContain("同步：落后、没推送的提交数没数出来（读仓库超时或出错）。");
    state.status = null;
    expect(await check()).toContain("同步：没提交的改动没数出来（读仓库超时或出错）。");

    // 被忽略的文档。
    write(root, "docs/草稿/c.md", "# c\n");
    Object.assign(state, { behind: "0", status: "!! docs/草稿/\0!! docs/b.draft.md\0!! docs/.DS_Store\0" });
    expect(await check()).toContain("同步：知识库目录里有 2 处文档被仓库忽略（.gitignore），不会进版本管理，别人读不到。");

    state.upstream = false;
    expect(await check()).toContain("同步：没有对应的远端分支，有没有落后、有没有没推送的比不了。");
  });

  it("读同步情况时出错：体检回包写明没查，不当成没事", async () => {
    const root = docsRoot();
    const throwing: GitRunner = async () => {
      throw new Error("boom");
    };
    const { tools, ctx } = serviceFor(root, throwing);
    expect(text(await tools.check(ctx()))).toContain("同步：没查（读不了这个仓库的状态，或这台机器没有 git）。");
  });

  it.skipIf(!gitAvailable)("不在版本管理里：体检回包里说明别人读不到", async () => {
    const root = docsRoot();
    const { tools, ctx } = serviceFor(root);
    expect(text(await tools.check(ctx()))).toContain("同步：知识库不在版本管理里，别人读不到这里的文档。");
  });
});
