import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Locale, RuntimeManagedSkill } from "@suduo/client-contracts";
import { messagesFor } from "../../i18n/messages/index.js";
import type { McpToolCallResult, McpToolDefinition, McpToolHost } from "../../infrastructure/mcp/mcp-endpoint.js";
import type { ToolGrant } from "../../infrastructure/mcp/tool-tokens.js";
import { formatBytes, TOOL_TEXT_LIMIT, toolFormat } from "../session-tools/format.js";
import { SKILL_LIST_TOOL, isSkillToolName, skillToolSpecs, type SkillMountSession } from "./skill-mount.js";

/**
 * ACP 各家的 Skill 降级（能力层 C1-3，需求 D5）：SuDuo 工具服务上的两个只读工具。
 * - skill_list：本会话启用的 Skill 名称、用途与附属文件数；
 * - skill_read：读某个 Skill 的 SKILL.md 全文与附属文件清单，或它目录里的某个附属文件。
 * 只读能力库里本会话启用的 Skill 的目录（真实路径比对，符号链接指到外面也不读）；房间会话不给（R7）。
 * 令牌授予了才给（只有 ACP 会话、且建线程 / 续接时确有启用的 Skill，见 skill-mount.ts）。
 * 包在会话工具服务外面，其余工具原样交给它。
 */

/** 经 MCP 下发时的名字（各家 Agent 自己加服务名前缀）。 */
const MCP_PREFIX = "suduo_";
/** 一次最多读回多少个字符（工具结果总上限 12000，留出标题与文件清单）。 */
const READ_CHUNK = 8_000;
/** 附属文件最大多大还读（再大就不是给模型看的说明了）。 */
const MAX_FILE_BYTES = 1024 * 1024;
/** 文件清单最多列多少项。 */
const MAX_LISTED_FILES = 100;
/** 数文件时最多走多少项（防目录太大拖慢）。 */
const MAX_WALKED_FILES = 2_000;

export interface SkillToolDeps {
  /** 会话记录（语言、项目、种类、Agent）。 */
  session: (sessionId: string) => SkillMountSession | null;
  /** 本会话现在启用的 Skills。 */
  enabled: (session: SkillMountSession) => RuntimeManagedSkill[];
  /** 能力库的 Skill 根目录：只读这里面的。 */
  skillsRoot: string;
  log?: (line: Record<string, unknown>) => void;
}

/** MCP 工具定义带上只读标注（ACP / 将来的确认都按它判断）。 */
type AnnotatedToolDefinition = McpToolDefinition & { annotations: { readOnlyHint: true } };

export function withSkillTools(host: McpToolHost, deps: SkillToolDeps): McpToolHost {
  const granted = (grant: ToolGrant, internal: string) => grant.toolNames.includes(internal);
  return {
    listTools(grant: ToolGrant): McpToolDefinition[] {
      const base = host.listTools(grant);
      if (!grant.toolNames.some(isSkillToolName)) return base;
      const locale = deps.session(grant.sessionId)?.locale ?? "zh-CN";
      const extra: AnnotatedToolDefinition[] = skillToolSpecs(locale)
        .filter((spec) => granted(grant, spec.name))
        .map((spec) => ({
          name: spec.name.slice(MCP_PREFIX.length),
          description: spec.description,
          inputSchema: spec.inputSchema,
          annotations: { readOnlyHint: true },
        }));
      return [...base, ...extra];
    },
    async callTool(grant, name, args, call): Promise<McpToolCallResult> {
      const internal = MCP_PREFIX + name;
      if (!isSkillToolName(internal) || !granted(grant, internal)) return host.callTool(grant, name, args, call);
      const startedAt = Date.now();
      const session = deps.session(grant.sessionId);
      const locale: Locale = session?.locale ?? "zh-CN";
      const t = messagesFor(locale).skillMount.reply;
      let result: { ok: boolean; text: string };
      if (session === null || session.kind === "room_task") {
        result = { ok: false, text: t.roomUnavailable };
      } else {
        const enabled = deps.enabled(session);
        result = await (internal === SKILL_LIST_TOOL ? listSkills(enabled, locale) : readSkill(enabled, args, locale, deps.skillsRoot)).catch(
          (error: unknown) => ({ ok: false, text: toolFormat(locale).reasonOf(error) }),
        );
      }
      (deps.log ?? ((line) => console.info(JSON.stringify(line))))({
        event: "suduo.tool.mcp_call",
        sessionId: grant.sessionId,
        tool: internal,
        success: result.ok,
        durationMs: Date.now() - startedAt,
      });
      return { content: [{ type: "text", text: toolFormat(locale).truncate(result.text, TOOL_TEXT_LIMIT) }], isError: !result.ok };
    },
  };
}

async function listSkills(enabled: readonly RuntimeManagedSkill[], locale: Locale): Promise<{ ok: boolean; text: string }> {
  const t = messagesFor(locale).skillMount.reply;
  if (enabled.length === 0) return { ok: true, text: t.empty };
  const lines = [t.listHeader(enabled.length)];
  for (const skill of enabled) {
    const files = await listFiles(skill.dir).catch(() => [] as FileEntry[]);
    const label = skill.skillName === skill.name ? skill.name : `${skill.name} (${skill.skillName})`;
    lines.push(t.listItem(label, skill.description.replace(/\s+/g, " ").trim(), files.filter((file) => file.path !== "SKILL.md").length));
  }
  lines.push("", t.listUsage);
  return { ok: true, text: lines.join("\n") };
}

async function readSkill(
  enabled: readonly RuntimeManagedSkill[],
  args: Record<string, unknown>,
  locale: Locale,
  skillsRoot: string,
): Promise<{ ok: boolean; text: string }> {
  const t = messagesFor(locale).skillMount.reply;
  const name = typeof args["name"] === "string" ? args["name"].trim() : "";
  if (name === "") return { ok: false, text: t.nameRequired };
  // 能力名（目录名）优先，其次 SKILL.md 的 name；Claude 式的「插件名:Skill」也认。
  const bare = name.startsWith("suduo:") ? name.slice("suduo:".length) : name;
  const skill = enabled.find((item) => item.name === bare) ?? enabled.find((item) => item.skillName === bare);
  if (skill === undefined) return { ok: false, text: t.notEnabled(name) };
  const rawFile = typeof args["file"] === "string" ? args["file"].trim() : "";
  const file = rawFile === "" ? "SKILL.md" : rawFile.replace(/\\/g, "/").replace(/^\.\//, "");
  const rawOffset = args["offset"];
  const offset = typeof rawOffset === "number" && Number.isInteger(rawOffset) && rawOffset > 0 ? rawOffset : 0;
  if (isAbsolute(file) || /^[A-Za-z]:/.test(file) || file.split("/").includes("..")) return { ok: false, text: t.fileInvalid(rawFile) };
  // 只读能力库里这个 Skill 的目录：目录本身要在能力库里，目标的真实路径要在这个目录里（符号链接指出去的不读）。
  const root = await realpath(skillsRoot).catch(() => null);
  const base = await realpath(skill.dir).catch(() => null);
  if (root === null || base === null || !inside(root, base) || base === root) return { ok: false, text: t.fileOutside(file) };
  const real = await realpath(resolve(skill.dir, file)).catch(() => null);
  if (real === null) return { ok: false, text: t.fileNotFound(file) };
  if (!inside(base, real)) return { ok: false, text: t.fileOutside(file) };
  const info = await stat(real);
  if (info.isDirectory()) {
    const files = await listFiles(real);
    return { ok: true, text: [t.directoryHeader(skill.name, file.replace(/\/+$/, "")), ...fileLines(files, locale)].join("\n") };
  }
  if (!info.isFile()) return { ok: false, text: t.fileNotFound(file) };
  if (info.size > MAX_FILE_BYTES) return { ok: false, text: t.tooLarge(file, formatBytes(info.size)) };
  const bytes = await readFile(real);
  if (bytes.subarray(0, 8192).includes(0)) return { ok: false, text: t.binary(file, formatBytes(info.size)) };
  const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
  if (offset > 0 && offset >= text.length) return { ok: false, text: t.offsetBeyond(text.length) };
  const end = Math.min(text.length, offset + READ_CHUNK);
  const lines = [t.skillHeader(skill.name, file), "", text.slice(offset, end)];
  if (end < text.length) lines.push("", t.continueHint(end, text.length));
  if (rawFile === "" && offset === 0) {
    const others = (await listFiles(base)).filter((entry) => entry.path !== "SKILL.md");
    if (others.length > 0) lines.push("", t.filesHeader, ...fileLines(others, locale));
  }
  return { ok: true, text: lines.join("\n") };
}

interface FileEntry {
  path: string;
  size: number;
}

/** 目录下的文件（相对路径，按路径排好）：跳过 .git、符号链接与特殊文件。 */
async function listFiles(dir: string): Promise<FileEntry[]> {
  const result: FileEntry[] = [];
  const walk = async (current: string, prefix: string): Promise<void> => {
    for (const entry of (await readdir(current, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name))) {
      if (result.length >= MAX_WALKED_FILES) return;
      if (entry.name === ".git") continue;
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(join(current, entry.name), path);
      else if (entry.isFile()) result.push({ path, size: (await stat(join(current, entry.name))).size });
    }
  };
  await walk(dir, "");
  return result;
}

function fileLines(files: readonly FileEntry[], locale: Locale): string[] {
  const t = messagesFor(locale).skillMount.reply;
  const shown = files.slice(0, MAX_LISTED_FILES).map((file) => t.fileItem(file.path, formatBytes(file.size)));
  return files.length > MAX_LISTED_FILES ? [...shown, t.filesMore(files.length - MAX_LISTED_FILES)] : shown;
}

function inside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

