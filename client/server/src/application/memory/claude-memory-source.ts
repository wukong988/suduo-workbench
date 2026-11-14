import { constants } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { MEMORY_IMPORT_LIMITS, isProjectMemoryType, type ProjectMemoryType } from "@suduo/client-contracts";
import { parseFrontmatter } from "../knowledge/doc-meta.js";

/** Claude Code 的一条项目记忆（一个 Markdown 文件）。 */
export interface ClaudeMemoryFile {
  /** 文件名（不含路径）。 */
  file: string;
  name: string;
  /** 一行说明的原文（多行写法已接成一段；没有截短）。 */
  description: string;
  type: ProjectMemoryType;
  /** 头部之后的正文（去掉首尾空白）。 */
  body: string;
  /** 有头部且写了名字或说明；没有的不导入（KI4）。 */
  hasFrontmatter: boolean;
  /** 读不了，或超过大小上限（单个文件、这一次读的总量）：正文没读。 */
  unreadable: boolean;
  /** 不是 UTF-8 编码：解码后有替换符，内容是乱码。 */
  garbled: boolean;
}

/** 索引文件不是一条记忆。 */
const INDEX_FILE = "memory.md";
/** 不跟符号链接打开（Windows 上没有这个标志，为 0）。 */
const NO_FOLLOW: number = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
/** 解码不了的字节变成的替换符（U+FFFD）。 */
const REPLACEMENT = String.fromCharCode(0xfffd);
/** Claude Code 把过长的文件夹名截到这么长再加一段摘要；超过的按前缀去找。 */
export const CLAUDE_SLUG_LIMIT = 200;

/** 由目录路径变来的文件夹名：所有非字母数字都换成 `-`（Claude Code 现行的做法）。 */
export function claudeProjectSlug(root: string): string {
  return root.replace(/[\\/]+$/u, "").replace(/[^A-Za-z0-9]/gu, "-");
}

/** Claude Code 的配置目录下放各项目数据的那一层：`CLAUDE_CONFIG_DIR` 或 `~/.claude`，下面的 `projects`。 */
export function claudeProjectsDirectory(env: Readonly<Record<string, string | undefined>>, homeDir: string): string {
  const configured = env["CLAUDE_CONFIG_DIR"]?.trim();
  return join(configured !== undefined && configured !== "" ? configured : join(homeDir, ".claude"), "projects");
}

/**
 * Claude Code 给一个目录记的项目记忆可能在哪（需求「项目记忆、知识库与工作方式」K2-3，KI2）：
 * `<配置目录>/projects/<由目录路径变来的名字>/memory/`。名字两种换法都试：所有非字母数字换成 `-`（现行）、只换分隔符（以防旧版）。
 * 只算位置，不读。名字超过 Claude 的长度上限的这里算不出来（它截断后加了摘要），由调用方按前缀去找。
 */
export function claudeMemoryDirectories(projectRoots: readonly string[], env: Readonly<Record<string, string | undefined>>, homeDir: string): string[] {
  const projects = claudeProjectsDirectory(env, homeDir);
  const directories: string[] = [];
  for (const root of projectRoots) {
    const trimmed = root.replace(/[\\/]+$/u, "");
    for (const slug of [claudeProjectSlug(root), trimmed.replace(/[\\/:]/gu, "-")]) {
      const directory = join(projects, slug, "memory");
      if (slug !== "" && slug.length <= CLAUDE_SLUG_LIMIT && !directories.includes(directory)) directories.push(directory);
    }
  }
  return directories;
}

/**
 * 这个目录所在的 git 仓库的根：Claude Code 按仓库根给记忆文件夹命名（取不到才用目录本身），所以项目目录是仓库里的一个
 * 子目录、或是一个链接的工作树时，记忆在仓库根（主工作树）名下。只往上找 `.git`，是文件（工作树）时读它那一行 `gitdir:`。
 */
export async function gitRootsOf(directory: string): Promise<string[]> {
  let current = directory;
  for (let depth = 0; depth < 64; depth += 1) {
    const marker = join(current, ".git");
    const info = await stat(marker).catch(() => null);
    if (info !== null) {
      if (!info.isFile()) return [current];
      // 链接的工作树：`.git` 是文件，写着 `gitdir: <主工作树>/.git/worktrees/<名字>`。
      const text = (await readLimited(marker, 4096))?.text ?? "";
      for (const line of text.split("\n")) {
        if (!line.startsWith("gitdir:")) continue;
        const gitDir = line.slice("gitdir:".length).trim();
        const at = Math.max(gitDir.lastIndexOf("/.git/worktrees/"), gitDir.lastIndexOf("\\.git\\worktrees\\"));
        if (at > 0) {
          const main = gitDir.slice(0, at);
          return [current, isAbsolute(main) ? main : resolve(current, main)];
        }
      }
      return [current];
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return [];
}

/**
 * 读一个记忆文件夹里的各条（只读，KI1、KI2）：只看这一层的 Markdown 文件，不进子目录、不跟符号链接，跳过索引文件。
 * `only` 给了就只读这几个（执行导入时只读人点到的）。文件太多只看前面一部分；单个文件太大、或这一次读的总量到了上限的
 * 不读正文（标成读不了）。
 */
export async function readClaudeMemories(directory: string, options: { only?: ReadonlySet<string> } = {}): Promise<{ files: ClaudeMemoryFile[]; truncated: boolean }> {
  const names = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && /\.md$/iu.test(entry.name) && entry.name.toLowerCase() !== INDEX_FILE)
    .map((entry) => entry.name)
    .sort();
  const wanted = options.only === undefined ? names : names.filter((name) => options.only!.has(name));
  let truncated = wanted.length > MEMORY_IMPORT_LIMITS.files;
  let budget: number = MEMORY_IMPORT_LIMITS.totalBytes;
  const files: ClaudeMemoryFile[] = [];
  for (const file of wanted.slice(0, MEMORY_IMPORT_LIMITS.files)) {
    const read = budget <= 0 ? null : await readLimited(join(directory, file), Math.min(MEMORY_IMPORT_LIMITS.fileBytes, budget));
    if (read === null) {
      if (budget <= 0) truncated = true;
      files.push({ file, name: baseName(file), description: "", type: "project", body: "", hasFrontmatter: false, unreadable: true, garbled: false });
      continue;
    }
    budget -= read.bytes;
    files.push(parseClaudeMemory(file, read.text));
  }
  return { files, truncated };
}

/** 读整个文件（不跟符号链接）；读不了或超过 `limit` 字节返回 null。 */
async function readLimited(path: string, limit: number): Promise<{ text: string; bytes: number } | null> {
  try {
    const handle = await open(path, constants.O_RDONLY | NO_FOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > limit) return null;
      const buffer = Buffer.alloc(info.size);
      const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
      return { text: buffer.subarray(0, bytesRead).toString("utf8"), bytes: bytesRead };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function baseName(file: string): string {
  return file.replace(/\.md$/iu, "");
}

/**
 * 头部里顶格的 `键: 值` 的原文。和清点文档时不一样，这里的值是要原样搬走的内容，不能丢字：不把空白后面的 `#` 当注释删掉
 * （`PR #38 已合并` 是完整的一句话），不限行长；`>`、`|` 的多行写法把后面缩进的行接上。只去掉成对的引号。没有这个键返回 null。
 */
function rawField(lines: readonly string[], key: string): string | null {
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.length <= key.length || line[key.length] !== ":" || line.slice(0, key.length).toLowerCase() !== key) continue;
    const value = line.slice(key.length + 1).trim();
    const block = value.length <= 2 && (value[0] === ">" || value[0] === "|") && (value.length === 1 || value[1] === "-" || value[1] === "+");
    if (block) {
      const parts: string[] = [];
      for (let next = index + 1; next < lines.length; next += 1) {
        const following = lines[next]!;
        if (following.trim() !== "" && following[0] !== " " && following[0] !== "\t") break;
        parts.push(following.trim());
      }
      return parts.join(value[0] === "|" ? "\n" : " ").trim();
    }
    const quote = value[0];
    if (value.length >= 2 && (quote === '"' || quote === "'") && value.at(-1) === quote) {
      const inner = value.slice(1, -1);
      return quote === '"' ? inner.replaceAll('\\"', '"').replaceAll("\\\\", "\\") : inner.replaceAll("''", "'");
    }
    return value;
  }
  return null;
}

/**
 * 认出一条 Claude 记忆：头部顶格的 `name`、`description`（原文，不丢字）；类型在顶格的 `type` 或缩进在 `metadata` 下面的 `type`
 * （user / feedback / project / reference，认不出按 project）。没有头部、或头部里名字和说明都没有的标成不可导入。
 */
export function parseClaudeMemory(file: string, text: string): ClaudeMemoryFile {
  const frontmatter = parseFrontmatter(text);
  const fallback = baseName(file);
  const garbled = text.includes(REPLACEMENT);
  if (frontmatter === null) return { file, name: fallback, description: "", type: "project", body: text.trim(), hasFrontmatter: false, unreadable: false, garbled };
  const { fields, bodyStart } = frontmatter;
  const header = text
    .slice(0, bodyStart)
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  let type: ProjectMemoryType | null = isProjectMemoryType(fields["type"]) ? fields["type"] : null;
  if (type === null) {
    // 缩进的 `type:`（在 metadata 下面）：逐行找，不用会回溯的正则。
    for (const line of header) {
      const trimmed = line.trim();
      if (line !== trimmed && trimmed.startsWith("type:")) {
        const value = trimmed.slice("type:".length).trim().replace(/^["']|["']$/gu, "");
        if (isProjectMemoryType(value)) type = value;
        break;
      }
    }
  }
  const name = (rawField(header, "name") ?? "").trim();
  const description = (rawField(header, "description") ?? "").trim();
  return {
    file,
    name: name === "" ? fallback : name,
    description,
    type: type ?? "project",
    body: text.slice(bodyStart).trim(),
    hasFrontmatter: name !== "" || description !== "",
    unreadable: false,
    garbled,
  };
}

/**
 * 认出这条记忆属于哪条需求（KI5）：先看一行说明与正文开头里的编号（`LK-12`、`REQ-3`；前面不紧挨字母数字与连字符，
 * 后面不紧挨字母数字，也不是 `-数字`——`LK-12-登录改版` 认，`LK-12-3` 不认），再看文件名里 `lk12`、`req-3` 这样的写法。
 * 前缀只认 `prefixes` 里的（看板用的与知识库需求文档里出现过的），所以后面放宽到连字符不会把别的编号认成需求。认不出返回 null。
 */
export function detectRequirementKey(memory: Pick<ClaudeMemoryFile, "file" | "name" | "description" | "body">, prefixes: readonly string[]): string | null {
  const known = new Set(prefixes.map((prefix) => prefix.toUpperCase()));
  const text = `${memory.description.slice(0, 2000)}\n${memory.body.slice(0, 600)}`;
  const pattern = /(?<![A-Za-z0-9_-])([A-Za-z]{1,8})-(\d{1,9})(?![A-Za-z0-9_]|-\d)/gu;
  for (const match of text.matchAll(pattern)) {
    const prefix = match[1]!.toUpperCase();
    if (known.has(prefix)) return `${prefix}-${String(Number(match[2]))}`;
  }
  // 文件名与名字按 `-`、`_`、`.` 拆开：`lk12`，或相邻的 `lk`、`12`。
  for (const source of [baseName(memory.file), memory.name.slice(0, 200)]) {
    const parts = source.toUpperCase().split(/[-_.\s]+/u);
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index]!;
      for (const prefix of known) {
        if (part.startsWith(prefix) && /^\d{1,9}$/u.test(part.slice(prefix.length))) return `${prefix}-${String(Number(part.slice(prefix.length)))}`;
        if (part === prefix && /^\d{1,9}$/u.test(parts[index + 1] ?? "")) return `${prefix}-${String(Number(parts[index + 1]))}`;
      }
    }
  }
  return null;
}
