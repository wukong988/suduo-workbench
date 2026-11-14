import { isBuiltinSkillName } from "../playbook/builtin-skills.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { CapabilitySourceDto } from "@suduo/client-contracts";
import { ApiError, type ErrorText } from "../api-error.js";
import { SafeUnzipError, safeUnzip } from "../safe-unzip.js";
import type { InstalledSkill } from "./capability-store.js";
import { skillManifestFiles } from "../../infrastructure/runtime/skill-manifests.js";

/**
 * Skill 安装（需求 4.3，技术设计 D-T14）：装到 `<数据目录>/capabilities/skills/<名>/`，不写任何 Agent 的目录（R1）。
 * 来源：本地目录（复制）、zip（解压：防目录穿越、文件数与总大小有上限）、git 地址（`git clone --depth 1` 到临时目录再复制，
 * 不保留 .git）。先在暂存目录里备好、校验 SKILL.md 的 frontmatter（name、description），再整个改名进安装目录：
 * 失败时安装目录里不会留下装到一半的东西。同名时目录名加序号（`name-2`）。
 */

const MAX_ZIP_BYTES = 30 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_FILES = 2000;
const GIT_TIMEOUT_MS = 120_000;
const PREVIEW_LINES = 20;
const PREVIEW_CHARS = 2000;

export type GitRunner = (
  args: string[],
  options: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv },
) => Promise<{ exitCode: number | null; stderr: string; timedOut: boolean; notFound: boolean }>;

export interface SkillInstallerOptions {
  /** 能力库目录（`<数据目录>/capabilities`）。 */
  rootDir: string;
  runGit?: GitRunner;
}

type SkillSourceRequest =
  | { source: "folder"; path: string }
  | { source: "zip"; fileName: string; dataBase64: string }
  | { source: "git"; url: string; ref: string | null; subdir: string | null };

interface Budget {
  files: number;
  bytes: number;
}

export class SkillInstaller {
  private readonly runGit: GitRunner;

  constructor(private readonly options: SkillInstallerOptions) {
    this.runGit = options.runGit ?? defaultRunGit;
    // 上次进程中途退出留下的暂存目录。
    try {
      rmSync(this.stagingRoot(), { recursive: true, force: true });
    } catch {
      // 删不掉就留着，不影响安装（每次用新的子目录）。
    }
  }

  skillsDir(): string {
    return join(this.options.rootDir, "skills");
  }

  async install(body: unknown): Promise<InstalledSkill> {
    const request = parseRequest(body);
    const staging = join(this.stagingRoot(), randomUUID());
    const content = join(staging, "content");
    await mkdir(staging, { recursive: true });
    try {
      const source = await this.fill(request, staging, content);
      const manifest = await readManifest(content);
      // 根以外的 SKILL.md（C1-3 复核）：各家只认根上的，嵌套的不生效，安装结果里提示一句。
      const nestedSkillFiles = skillManifestFiles(content).filter((file) => file !== "SKILL.md");
      const { name, installDir } = await this.moveIn(content, manifest.name);
      return { name, skillName: manifest.name, description: manifest.description, preview: manifest.preview, installDir, source, nestedSkillFiles };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  private stagingRoot(): string {
    return join(this.options.rootDir, "staging");
  }

  private async fill(request: SkillSourceRequest, staging: string, content: string): Promise<CapabilitySourceDto> {
    switch (request.source) {
      case "folder": {
        const info = await stat(request.path).catch(() => null);
        if (info === null || !info.isDirectory()) throw validation((t) => t.config.skill.folderNotFound(request.path));
        await copyTree(request.path, content, { files: 0, bytes: 0 });
        return { type: "folder", location: request.path, ref: null, subdir: null };
      }
      case "zip":
        await extractZip(request.dataBase64, content);
        return { type: "zip", location: request.fileName, ref: null, subdir: null };
      case "git": {
        const repo = join(staging, "repo");
        await this.clone(request, repo);
        const from = request.subdir === null ? repo : join(repo, request.subdir);
        const info = await stat(from).catch(() => null);
        // 子目录（或它路上的某一级）是指向仓库外的符号链接时不认：不把本机别处的文件抄进能力库。
        const real = info === null ? null : await realpath(from).catch(() => null);
        if (info === null || !info.isDirectory() || real === null || !contains(await realpath(repo), real)) {
          const subdir = request.subdir ?? "";
          throw validation((t) => t.capability.skill.subdirNotFound(subdir));
        }
        await copyTree(from, content, { files: 0, bytes: 0 });
        return { type: "git", location: displayGitUrl(request.url), ref: request.ref, subdir: request.subdir };
      }
    }
  }

  private async clone(request: Extract<SkillSourceRequest, { source: "git" }>, target: string): Promise<void> {
    const args = [
      // 不让地址走能执行命令的传输方式。
      "-c",
      "protocol.ext.allow=never",
      "clone",
      "--depth",
      "1",
      "--quiet",
      ...(request.ref === null ? [] : ["--branch", request.ref]),
      "--",
      request.url,
      target,
    ];
    // 要输密码 / 确认主机时直接失败、不卡住：git 自己不问（GIT_TERMINAL_PROMPT=0），ssh 那边靠没有控制终端
    // （默认的 runGit 在 POSIX 上让 git 自成会话）。不改 GIT_SSH_COMMAND：会盖掉成员自己配的 core.sshCommand（C1-1 复核）。
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
    const result = await this.runGit(args, { cwd: dirname(target), timeoutMs: GIT_TIMEOUT_MS, env });
    if (result.notFound) throw validation((t) => t.capability.skill.gitUnavailable);
    if (result.timedOut) throw validation((t) => t.capability.skill.gitTimedOut);
    if (result.exitCode !== 0) {
      const detail = redactUrlCredentials(result.stderr).trim().split("\n").slice(-3).join(" ").slice(0, 500);
      throw validation((t) => t.capability.skill.gitFailed(detail));
    }
  }

  /** 暂存目录整个改名进安装目录；同名（或同时有人装了同名）就加序号再试。 */
  private async moveIn(content: string, skillName: string): Promise<{ name: string; installDir: string }> {
    const skillsDir = this.skillsDir();
    await mkdir(skillsDir, { recursive: true });
    const base = dirNameFor(skillName);
    for (let suffix = 1; ; suffix += 1) {
      const name = suffix === 1 ? base : `${base}-${String(suffix)}`;
      const installDir = join(skillsDir, name);
      // 内置流程 Skill 的保留目录名（K3）：让开，换个后缀——不然之后内置的那份会写到同一个目录里。
      if (existsSync(installDir) || isBuiltinSkillName(name)) continue;
      try {
        await rename(content, installDir);
        return { name, installDir };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EEXIST" || code === "ENOTEMPTY" || code === "EPERM") continue;
        throw error;
      }
    }
  }
}

function parseRequest(body: unknown): SkillSourceRequest {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
  }
  const input = body as Record<string, unknown>;
  switch (input["source"]) {
    case "folder": {
      const path = input["path"];
      if (typeof path !== "string" || path.trim() === "") throw validation((t) => t.config.skill.folderRequired);
      const trimmed = path.trim();
      if (!isAbsolute(trimmed)) throw validation((t) => t.config.skill.folderNotFound(trimmed));
      return { source: "folder", path: resolve(trimmed) };
    }
    case "zip": {
      const data = input["dataBase64"];
      if (typeof data !== "string" || data === "") throw validation((t) => t.config.skill.zipEmptyContent);
      const fileName = typeof input["fileName"] === "string" ? cleanFileName(input["fileName"]) : "skill.zip";
      return { source: "zip", fileName, dataBase64: data };
    }
    case "git":
      return {
        source: "git",
        url: requireGitUrl(input["url"]),
        ref: optionalRef(input["ref"]),
        subdir: optionalSubdir(input["subdir"]),
      };
    default:
      throw validation((t) => t.capability.skill.sourceInvalid);
  }
}

// eslint-disable-next-line no-control-regex -- 地址、文件名里不能有控制字符
const CONTROL = /[\u0000-\u001f\u007f]/;

/** git 地址：https / http / ssh / git / file，scp 式 `user@host:path`，或本机绝对路径；不能以 `-` 开头（防被当成选项）。 */
function requireGitUrl(raw: unknown): string {
  const url = typeof raw === "string" ? raw.trim() : "";
  const ok =
    url !== "" &&
    url.length <= 2048 &&
    !CONTROL.test(url) &&
    !url.startsWith("-") &&
    (/^(https?|ssh|git|file):\/\/\S+$/i.test(url) || /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/.test(url) || isAbsolute(url));
  if (!ok) throw validation((t) => t.capability.skill.gitUrlInvalid);
  return url;
}

function optionalRef(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || !/^[A-Za-z0-9._/-]{1,200}$/.test(raw) || raw.startsWith("-") || raw.includes("..")) {
    throw validation((t) => t.capability.skill.gitRefInvalid);
  }
  return raw;
}

function optionalSubdir(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") throw validation((t) => t.capability.skill.subdirInvalid);
  const normalized = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (normalized === "" || normalized === ".") return null;
  const segments = normalized.split("/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || CONTROL.test(normalized) || segments.some((segment) => segment === ".." || segment === "" || segment === ".git")) {
    throw validation((t) => t.capability.skill.subdirInvalid);
  }
  return normalized;
}

function cleanFileName(raw: string): string {
  const name = basename(raw.replace(/\\/g, "/")).replace(CONTROL, "").slice(0, 255);
  return name === "" ? "skill.zip" : name;
}

/** 给人看的 git 地址：去掉地址里的用户名与密码（可能是令牌）。 */
function displayGitUrl(url: string): string {
  if (!/^[a-z]+:\/\//i.test(url)) return url;
  try {
    const parsed = new URL(url);
    if (parsed.username === "" && parsed.password === "") return url;
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return redactUrlCredentials(url);
  }
}

function redactUrlCredentials(text: string): string {
  return text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1***@");
}

/** 复制目录：跳过 .git、符号链接与特殊文件；文件数、总大小超上限就停。 */
async function copyTree(source: string, target: string, budget: Budget): Promise<void> {
  await mkdir(target, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) {
      await copyTree(from, to, budget);
    } else if (entry.isFile()) {
      const info = await stat(from);
      spend(budget, info.size);
      await copyFile(from, to);
    }
  }
}

function spend(budget: Budget, bytes: number): void {
  budget.files += 1;
  budget.bytes += bytes;
  if (budget.files > MAX_FILES) throw validation((t) => t.capability.skill.tooManyFiles);
  if (budget.bytes > MAX_TOTAL_BYTES) throw validation((t) => t.capability.skill.tooLarge);
}

/** 解压 zip：SKILL.md 在根目录，或在唯一的顶层目录里（与 0.11.0 的 Skills 页同一规则）。 */
async function extractZip(dataBase64: string, target: string): Promise<void> {
  const bytes = Buffer.from(dataBase64, "base64");
  if (bytes.length === 0) throw validation((t) => t.config.skill.zipEmptyContent);
  if (bytes.length > MAX_ZIP_BYTES) throw validation((t) => t.config.skill.zipTooLarge);
  // 每一项在分配之前按真正要分配的字节数记账（safeUnzip，防解压炸弹）；路径在分配之前检查。
  let entries: Array<[string, Uint8Array]>;
  try {
    entries = safeUnzip(new Uint8Array(bytes), { maxFiles: MAX_FILES, maxBytes: MAX_TOTAL_BYTES }, (path) => {
      if (normalizeEntry(path).split("/").includes(".git")) return true;
      assertSafeEntryPath(path);
      return false;
    }).map((entry) => [entry.path, entry.data]);
  } catch (error) {
    if (error instanceof SafeUnzipError) {
      if (error.reason === "too_many_files") throw validation((t) => t.capability.skill.tooManyFiles);
      if (error.reason === "too_large") throw validation((t) => t.capability.skill.tooLarge);
      throw validation((t) => t.config.skill.zipCorrupted);
    }
    throw error;
  }
  if (entries.length === 0) throw validation((t) => t.config.skill.zipEmpty);
  const paths = entries.map(([path]) => normalizeEntry(path));
  let prefix = "";
  if (!paths.includes("SKILL.md")) {
    const tops = new Set(paths.map((path) => path.split("/")[0] ?? ""));
    const top = tops.size === 1 ? [...tops][0] : undefined;
    if (top === undefined || !paths.includes(`${top}/SKILL.md`)) throw validation((t) => t.capability.skill.missingSkillFile);
    prefix = top + "/";
  }
  await mkdir(target, { recursive: true });
  for (const [rawPath, data] of entries) {
    const relativePath = normalizeEntry(rawPath).slice(prefix.length);
    if (relativePath === "") continue;
    const destination = join(target, relativePath);
    if (!contains(target, destination)) throw validation((t) => t.config.skill.zipEntryEscapes);
    try {
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, data);
    } catch {
      // 写不进去（同时有 a 与 a/b 这类冲突的路径）：按 zip 有问题回 400（第二轮复核），暂存目录由 install 收尾。
      throw validation((t) => t.config.skill.zipUnsafePath(rawPath));
    }
  }
}

function normalizeEntry(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function assertSafeEntryPath(path: string): void {
  const normalized = normalizeEntry(path);
  if (
    normalized.startsWith("/") ||
    normalized.includes("\u0000") ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split("/").some((segment) => segment === ".." || segment === "")
  ) {
    throw validation((t) => t.config.skill.zipUnsafePath(path));
  }
}

function contains(root: string, candidate: string): boolean {
  const inside = relative(resolve(root), resolve(candidate));
  return inside === "" || (!inside.startsWith("..") && !isAbsolute(inside));
}

/** 读 SKILL.md：frontmatter 里要有 name 与 description；正文的前若干行做预览。 */
export async function readManifest(directory: string): Promise<{ name: string; description: string; preview: string }> {
  const file = join(directory, "SKILL.md");
  if (!existsSync(file)) throw validation((t) => t.capability.skill.missingSkillFile);
  const lines = (await readFile(file, "utf8")).replace(/^\uFEFF/, "").split(/\r?\n/);
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (lines[0]?.trim() !== "---" || end < 0) throw validation((t) => t.capability.skill.frontmatterMissing);
  let data: unknown;
  try {
    data = parseYaml(lines.slice(1, end).join("\n"));
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
    throw validation((t) => t.capability.skill.frontmatterInvalid(detail));
  }
  const record = data !== null && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  const name = typeof record["name"] === "string" ? record["name"].trim() : "";
  if (name === "") throw validation((t) => t.capability.skill.nameMissing);
  const description = typeof record["description"] === "string" ? record["description"].trim() : "";
  if (description === "") throw validation((t) => t.capability.skill.descriptionMissing);
  const body = lines.slice(end + 1);
  while (body.length > 0 && body[0]?.trim() === "") body.shift();
  const preview = body.slice(0, PREVIEW_LINES).join("\n").slice(0, PREVIEW_CHARS).trimEnd();
  return { name, description, preview };
}

/** 目录名：去掉文件系统不认的字符，开头结尾的点与空白；剩不下东西时叫 skill。 */
function dirNameFor(skillName: string): string {
  // eslint-disable-next-line no-control-regex -- 文件名里不能有控制字符
  const cleaned = skillName.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, "-").replace(/^[\s.]+|[\s.]+$/g, "").slice(0, 64);
  return cleaned === "" ? "skill" : cleaned;
}

function validation(text: ErrorText): ApiError {
  return new ApiError(400, "VALIDATION_ERROR", text);
}

/**
 * 跑 git：POSIX 上自成会话（detached）、没有控制终端——ssh 要密码 / 确认主机指纹时打不开终端，直接失败，
 * 不会在启动 SuDuo 的终端里卡住；超时按进程组停（连同 ssh、git-remote-https）。
 */
const defaultRunGit: GitRunner = (args, options) =>
  new Promise((resolvePromise) => {
    const detached = process.platform !== "win32";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const done = (result: { exitCode: number | null; notFound: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ ...result, stderr, timedOut });
    };
    const child = spawn("git", args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true, detached });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-64 * 1024);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (detached && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // 已经退了。
      }
    }, options.timeoutMs);
    child.once("error", (error: NodeJS.ErrnoException) => done({ exitCode: null, notFound: error.code === "ENOENT" }));
    child.once("close", (code) => done({ exitCode: code, notFound: false }));
  });
