import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type {
  CapabilityAgentColumnDto,
  CapabilityDto,
  CapabilityFieldDto,
  CapabilityKind,
  CapabilityListDto,
  CapabilityProjectOverrideDto,
  CapabilityRemoveResultDto,
  CapabilitySourceDto,
  JsonValue,
  McpToolStatsDto,
} from "@suduo/client-contracts";
import { AGENT_CATALOG } from "../agents/catalog.js";
import { ApiError } from "../api-error.js";
import { maskSecret, type LocalSecretStore } from "../secrets/local-secret-store.js";
import type { CapabilityRepository, CapabilityRow } from "../../infrastructure/db/repositories/capability-repository.js";
import { capabilitySupport, uniqueShortName } from "./capability-rules.js";
import type { UpstreamMcpTarget } from "./upstream-mcp-pool.js";

/**
 * 我的能力库（能力层一期 C1-1，需求 4.1–4.3、R6、R9）：MCP 与 Skills 的增删改查、短名、按项目启用。
 *
 * 第三方凭据（ADR-0018）：标为密钥的环境变量 / 请求头、以及「密钥变量」的值存本机密钥文件（LocalSecretStore，600），
 * ref = `capability:<id>:env.<变量名>` / `capability:<id>:header.<小写请求头名>` / `capability:<id>:var.<变量名>`；
 * config_json 里只留 `{ name, secret: true }`（「这里有个密钥」）。读回只给已填 / 掩码；明文只在启动上游连接
 * （upstreamTarget）时取出。密钥变量在命令行参数与地址里以 `${名}` 引用，那时才替换（C1-1 复核：连接串是位置参数、
 * 令牌在地址里的 MCP 也能把凭据标成密钥）。
 *
 * Skill 的安装目录：库里只存 skills/ 下的目录名，绝对路径按当前的能力库目录算（数据目录搬家、经符号链接启动都不受影响）。
 */

/** config_json 里的一个环境变量 / 请求头。密钥字段不带 value。 */
export interface StoredField {
  name: string;
  secret: boolean;
  value?: string;
}

/** vars：密钥变量（都是密钥；在 args / url 里以 `${名}` 引用）。C1-1 首版存的记录没有这一项。 */
export type McpServerConfig =
  | { transport: "stdio"; command: string; args: string[]; env: StoredField[]; vars?: StoredField[] }
  | { transport: "http"; url: string; headers: StoredField[]; vars?: StoredField[] };

export interface McpCapabilityConfig {
  server: McpServerConfig;
  source: CapabilitySourceDto;
  /** 最近一次测试的工具统计。 */
  tools: McpToolStatsDto | null;
}

export interface SkillCapabilityConfig {
  skillName: string;
  description: string;
  preview: string;
  source: CapabilitySourceDto;
  /** 根以外的 SKILL.md（C1-3 复核；老记录没有）。 */
  nestedSkillFiles?: string[];
}

export interface CapabilityRecord {
  id: string;
  kind: CapabilityKind;
  name: string;
  shortName: string;
  installDir: string | null;
  createdAt: number;
  updatedAt: number;
  mcp: McpCapabilityConfig | null;
  skill: SkillCapabilityConfig | null;
  projects: CapabilityProjectOverrideDto[];
}

/** 装好了的 Skill（skill-installer 交过来，文件已经在 installDir 里）。 */
export interface InstalledSkill {
  name: string;
  skillName: string;
  description: string;
  preview: string;
  installDir: string;
  source: CapabilitySourceDto;
  /** 根以外的 SKILL.md（相对路径）：各家 Agent 只认根上的。 */
  nestedSkillFiles?: string[];
}

export interface CapabilityStoreOptions {
  repository: CapabilityRepository;
  secrets: Pick<LocalSecretStore, "get" | "set" | "delete" | "deleteByPrefix">;
  /** 本机项目存在（按项目启用时校验输入）。 */
  projectExists: (projectId: string) => boolean;
  /** 能力库目录（`<数据目录>/capabilities`）：删 Skill 时只删这里面的目录。 */
  rootDir: string;
  now?: () => number;
  newId?: () => string;
}

const NAME_MAX = 64;
const COMMAND_MAX = 1024;
const ARGS_MAX = 64;
const ARG_MAX = 4096;
const FIELDS_MAX = 64;
const VALUE_MAX = 16_384;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** 密钥变量名（`${名}` 里的名）。 */
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const VAR_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]{0,63})\}/g;
/** HTTP 的 token 字符（RFC 9110）。 */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
// eslint-disable-next-line no-control-regex -- 名称、命令里不能有控制字符
const CONTROL = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex -- 请求头的值不能有换行（会拼出多余的请求头）与其他控制字符（制表符除外）
const HEADER_VALUE_FORBIDDEN = /[\u0000-\u0008\u000a-\u001f\u007f]/;

const MANUAL_SOURCE: CapabilitySourceDto = { type: "manual", location: null, ref: null, subdir: null };

/** 已接 Agent（支持矩阵的列）：SuDuo 这个版本能驱动开工的。 */
export function capabilityAgentColumns(): CapabilityAgentColumnDto[] {
  return AGENT_CATALOG.filter((agent) => agent.runtimeAvailable).map((agent) => ({ id: agent.id, displayName: agent.displayName, channel: agent.channel }));
}

export function capabilitySecretPrefix(capabilityId: string): string {
  return `capability:${capabilityId}:`;
}

type FieldKind = "env" | "header" | "var";

function fieldRef(capabilityId: string, kind: FieldKind, name: string): string {
  return `${capabilitySecretPrefix(capabilityId)}${kind}.${kind === "header" ? name.toLowerCase() : name}`;
}

function fieldKindOf(transport: McpServerConfig["transport"]): FieldKind {
  return transport === "stdio" ? "env" : "header";
}

/** 把 `${名}` 换成密钥变量的值；没定义或没填的引用原样留着（上游会如实报错）。 */
function substituteVars(text: string, values: ReadonlyMap<string, string>): string {
  return text.replace(VAR_REFERENCE, (whole, name: string) => values.get(name) ?? whole);
}

export class CapabilityStore {
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly options: CapabilityStoreOptions) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
  }

  list(): CapabilityRecord[] {
    return this.options.repository.list().map((row) => this.record(row));
  }

  get(id: string): CapabilityRecord {
    const row = this.options.repository.getById(id);
    if (row === null) throw notFound();
    return this.record(row);
  }

  /** 这个项目启用了的能力（没单独关掉的；C1-2 组装会话时用）。 */
  enabledFor(projectId: string): CapabilityRecord[] {
    return this.list().filter((record) => record.projects.find((override) => override.projectId === projectId)?.enabled ?? true);
  }

  listDto(): CapabilityListDto {
    const agents = capabilityAgentColumns();
    return { items: this.list().map((record) => this.describe(record, agents)), agents };
  }

  /** 读回的样子：密钥只有已填 / 掩码。 */
  describe(record: CapabilityRecord, agents: readonly CapabilityAgentColumnDto[] = capabilityAgentColumns()): CapabilityDto {
    const support = agents.map((agent) => ({ agentId: agent.id, level: capabilitySupport(record.kind, agent.channel) }));
    const projects = { allProjects: record.projects.every((override) => override.enabled), overrides: record.projects };
    const base = { id: record.id, kind: record.kind, name: record.name, shortName: record.shortName, projects, support, createdAt: record.createdAt, updatedAt: record.updatedAt };
    if (record.mcp !== null) {
      const server = record.mcp.server;
      const fields = (stored: StoredField[], kind: FieldKind) => stored.map((field) => this.fieldDto(record.id, kind, field));
      return {
        ...base,
        source: record.mcp.source,
        mcp: {
          transport: server.transport,
          command: server.transport === "stdio" ? server.command : null,
          args: server.transport === "stdio" ? server.args : [],
          env: server.transport === "stdio" ? fields(server.env, "env") : [],
          url: server.transport === "http" ? server.url : null,
          headers: server.transport === "http" ? fields(server.headers, "header") : [],
          secretVars: fields(server.vars ?? [], "var"),
          tools: record.mcp.tools,
        },
        skill: null,
      };
    }
    const skill = record.skill ?? { skillName: record.name, description: "", preview: "", source: MANUAL_SOURCE };
    return {
      ...base,
      source: skill.source,
      mcp: null,
      skill: { skillName: skill.skillName, description: skill.description, preview: skill.preview, installDir: record.installDir ?? "", nestedSkillFiles: skill.nestedSkillFiles ?? [] },
    };
  }

  createMcp(body: unknown): CapabilityRecord {
    const input = requireObject(body);
    const name = requireName(input["name"]);
    const parsed = parseServerConfig(input["config"]);
    const id = this.newId();
    const shortName = uniqueShortName(name, "mcp", (candidate) => this.options.repository.shortNameTaken(candidate));
    const now = this.now();
    try {
      const server = this.applySecrets(id, parsed, null);
      const config: McpCapabilityConfig = { server, source: MANUAL_SOURCE, tools: null };
      this.options.repository.insert({ id, kind: "mcp", name, shortName, config: config as unknown as JsonValue, installDir: null, createdAt: now, updatedAt: now });
    } catch (error) {
      // 没加成：已经写进密钥文件的这项能力的凭据一并清掉，不留孤儿。
      this.options.secrets.deleteByPrefix(capabilitySecretPrefix(id));
      throw error;
    }
    return this.get(id);
  }

  /** 改名称或连接方式（短名不变）。密钥字段不带值 = 保留已存的；换了传输方式或去掉的字段，凭据一并清掉。 */
  updateMcp(id: string, body: unknown): CapabilityRecord {
    const record = this.requireKind(id, "mcp");
    const input = requireObject(body);
    const name = input["name"] === undefined ? record.name : requireName(input["name"]);
    const current = record.mcp!;
    const server = input["config"] === undefined ? current.server : this.applySecrets(id, parseServerConfig(input["config"]), current.server);
    // 连接方式变了，上次测试的统计就不算数了。
    const tools = sameServer(server, current.server) ? current.tools : null;
    const config: McpCapabilityConfig = { ...current, server, tools };
    this.options.repository.update(id, { name, config: config as unknown as JsonValue, updatedAt: this.bump(record) });
    return this.get(id);
  }

  /** 测试成功后记下工具统计。 */
  recordToolStats(id: string, stats: McpToolStatsDto): CapabilityRecord {
    const record = this.requireKind(id, "mcp");
    const config: McpCapabilityConfig = { ...record.mcp!, tools: stats };
    this.options.repository.update(id, { name: record.name, config: config as unknown as JsonValue, updatedAt: this.bump(record) });
    return this.get(id);
  }

  addSkill(skill: InstalledSkill): CapabilityRecord {
    const id = this.newId();
    const shortName = uniqueShortName(skill.name, "skill", (candidate) => this.options.repository.shortNameTaken(candidate));
    const now = this.now();
    const config: SkillCapabilityConfig = {
      skillName: skill.skillName,
      description: skill.description,
      preview: skill.preview,
      source: skill.source,
      ...(skill.nestedSkillFiles === undefined || skill.nestedSkillFiles.length === 0 ? {} : { nestedSkillFiles: skill.nestedSkillFiles }),
    };
    // 库里只存 skills/ 下的目录名；不在能力库里的（不该发生）原样存绝对路径，删除时不碰它。
    const installDir = sameDir(dirname(skill.installDir), this.skillsRoot()) ? basename(skill.installDir) : skill.installDir;
    this.options.repository.insert({ id, kind: "skill", name: skill.name, shortName, config: config as unknown as JsonValue, installDir, createdAt: now, updatedAt: now });
    return this.get(id);
  }

  /**
   * 删除：清凭据、删记录；Skill 连安装目录一起删。安装目录不在能力库里（记录被改过）时不删那些文件、照删记录，
   * 删不掉目录（被占用、没权限）时也照删记录——都在结果里告知留下的目录，人可以自己删（ADR-0004：不为保护文件拒删记录）。
   */
  async remove(id: string, kind: CapabilityKind): Promise<CapabilityRemoveResultDto> {
    const record = this.requireKind(id, kind);
    let keptInstallDir: string | null = null;
    const raw = this.options.repository.getById(id)?.installDir ?? null;
    if (raw !== null) {
      const dirName = this.libraryDirName(raw);
      if (dirName === null) {
        keptInstallDir = record.installDir;
      } else {
        const target = join(this.skillsRoot(), dirName);
        try {
          await rm(target, { recursive: true, force: true });
        } catch {
          keptInstallDir = target;
        }
      }
    }
    this.options.secrets.deleteByPrefix(capabilitySecretPrefix(id));
    this.options.repository.delete(id);
    return { id, keptInstallDir };
  }

  /** 按项目启用：整组替换单独设置（空数组 = 回到对所有项目启用）。 */
  setProjects(id: string, body: unknown): CapabilityRecord {
    const record = this.get(id);
    const raw = requireObject(body)["overrides"];
    if (!Array.isArray(raw)) throw validation((t) => t.capability.projectsInvalid);
    const byProject = new Map<string, boolean>();
    for (const item of raw) {
      if (item === null || typeof item !== "object" || typeof (item as { projectId?: unknown }).projectId !== "string" || typeof (item as { enabled?: unknown }).enabled !== "boolean") {
        throw validation((t) => t.capability.projectsInvalid);
      }
      const { projectId, enabled } = item as CapabilityProjectOverrideDto;
      if (!this.options.projectExists(projectId)) throw validation((t) => t.capability.projectUnknown(projectId));
      byProject.set(projectId, enabled);
    }
    const overrides = [...byProject].map(([projectId, enabled]) => ({ projectId, enabled }));
    this.options.repository.replaceProjectOverrides(id, overrides, this.bump(record));
    return this.get(id);
  }

  /**
   * 连上游用的连接方式：密钥填进去，参数与地址里的 `${名}` 换成密钥变量的值（只交给连接池，不落盘、不进日志）。
   * 没填的密钥字段不带。注意：替换进命令行参数的值在子进程的命令行里看得见（ps），能用环境变量的尽量用环境变量。
   */
  upstreamTarget(id: string): UpstreamMcpTarget {
    const record = this.requireKind(id, "mcp");
    const server = record.mcp!.server;
    const values = (fields: StoredField[], kind: FieldKind) => {
      const result: Record<string, string> = {};
      for (const field of fields) {
        const value = field.secret ? this.options.secrets.get(fieldRef(id, kind, field.name)) : (field.value ?? "");
        if (value !== null) result[field.name] = value;
      }
      return result;
    };
    const vars = new Map(Object.entries(values(server.vars ?? [], "var")));
    return server.transport === "stdio"
      ? { id, transport: "stdio", command: server.command, args: server.args.map((arg) => substituteVars(arg, vars)), env: values(server.env, "env") }
      : { id, transport: "http", url: substituteVars(server.url, vars), headers: values(server.headers, "header") };
  }

  /** 这项能力已填的密钥值（报错说明给人看之前遮掉它们）。 */
  secretValues(id: string): string[] {
    const record = this.get(id);
    if (record.mcp === null) return [];
    const server = record.mcp.server;
    const kind = fieldKindOf(server.transport);
    const fields: Array<[StoredField, FieldKind]> = [
      ...(server.transport === "stdio" ? server.env : server.headers).map((field): [StoredField, FieldKind] => [field, kind]),
      ...(server.vars ?? []).map((field): [StoredField, FieldKind] => [field, "var"]),
    ];
    return fields
      .filter(([field]) => field.secret)
      .map(([field, fieldKind]) => this.options.secrets.get(fieldRef(id, fieldKind, field.name)))
      .filter((value): value is string => value !== null);
  }

  private skillsRoot(): string {
    return resolve(this.options.rootDir, "skills");
  }

  /**
   * 库里记的安装目录 → skills/ 下的目录名；不像能力库里的目录时为 null（不删文件）。
   * C1-1 首版存的是绝对路径：形如 `…/capabilities/skills/<名>` 的按目录名认（数据目录可能搬过家）。
   */
  private libraryDirName(raw: string): string | null {
    if (isAbsolute(raw)) {
      const parent = dirname(raw);
      if (!sameDir(parent, this.skillsRoot()) && !(basename(parent) === "skills" && basename(dirname(parent)) === "capabilities")) return null;
      raw = basename(raw);
    }
    return raw === "" || raw === "." || raw === ".." || raw.includes("/") || raw.includes("\\") ? null : raw;
  }

  private requireKind(id: string, kind: CapabilityKind): CapabilityRecord {
    const record = this.get(id);
    if (record.kind !== kind) throw notFound();
    return record;
  }

  /** 同一毫秒里连改两次也让 updated_at 变。 */
  private bump(record: CapabilityRecord): number {
    return Math.max(this.now(), record.updatedAt + 1);
  }

  /** 新配置里的密钥：带值的写进密钥文件，空串清掉，不带的保留；不再用的 ref 一并删掉。返回存进 config_json 的样子。 */
  private applySecrets(id: string, parsed: ParsedServerConfig, previous: McpServerConfig | null): McpServerConfig {
    const keep = new Set<string>();
    const store = (fields: ParsedField[], kind: FieldKind): StoredField[] =>
      fields.map((field) => {
        if (!field.secret) return { name: field.name, secret: false, value: field.value ?? "" };
        const ref = fieldRef(id, kind, field.name);
        if (field.value === undefined) {
          if (previous !== null) keep.add(ref);
        } else if (field.value !== "") {
          this.options.secrets.set(ref, field.value);
          keep.add(ref);
        }
        return { name: field.name, secret: true };
      });
    const fields = store(parsed.fields, fieldKindOf(parsed.transport));
    const vars = store(parsed.vars, "var");
    this.options.secrets.deleteByPrefix(capabilitySecretPrefix(id), keep);
    return parsed.transport === "stdio"
      ? { transport: "stdio", command: parsed.command, args: parsed.args, env: fields, vars }
      : { transport: "http", url: parsed.url, headers: fields, vars };
  }

  private fieldDto(id: string, kind: FieldKind, field: StoredField): CapabilityFieldDto {
    if (!field.secret) return { name: field.name, secret: false, value: field.value ?? "", filled: true, masked: null };
    const value = this.options.secrets.get(fieldRef(id, kind, field.name));
    return { name: field.name, secret: true, value: null, filled: value !== null, masked: value === null ? null : maskSecret(value) };
  }

  /** 记录里的安装目录 → 绝对路径（按当前的能力库目录算；不像能力库里的目录时原样给出）。 */
  private installDirOf(raw: string): string {
    const dirName = this.libraryDirName(raw);
    return dirName === null ? raw : join(this.skillsRoot(), dirName);
  }

  private record(row: CapabilityRow): CapabilityRecord {
    const config = (row.config ?? {}) as Record<string, unknown>;
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      shortName: row.shortName,
      installDir: row.installDir === null ? null : this.installDirOf(row.installDir),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      mcp: row.kind === "mcp" ? (config as unknown as McpCapabilityConfig) : null,
      skill: row.kind === "skill" ? (config as unknown as SkillCapabilityConfig) : null,
      projects: this.options.repository.projectOverrides(row.id),
    };
  }
}

interface ParsedField {
  name: string;
  secret: boolean;
  value: string | undefined;
}

type ParsedServerConfig =
  | { transport: "stdio"; command: string; args: string[]; fields: ParsedField[]; vars: ParsedField[] }
  | { transport: "http"; url: string; fields: ParsedField[]; vars: ParsedField[] };

function parseServerConfig(raw: unknown): ParsedServerConfig {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw validation((t) => t.capability.configInvalid);
  const config = raw as Record<string, unknown>;
  if (config["transport"] === "stdio") {
    const command = config["command"];
    if (typeof command !== "string" || command.trim() === "" || command.length > COMMAND_MAX || CONTROL.test(command)) {
      throw validation((t) => t.capability.commandInvalid);
    }
    const args = config["args"] ?? [];
    if (!Array.isArray(args) || args.length > ARGS_MAX || args.some((arg) => typeof arg !== "string" || arg.length > ARG_MAX || arg.includes("\u0000"))) {
      throw validation((t) => t.capability.argsInvalid);
    }
    return { transport: "stdio", command: command.trim(), args: args as string[], fields: parseFields(config["env"], "env"), vars: parseFields(config["secretVars"], "secretVars") };
  }
  if (config["transport"] === "http") {
    const url = config["url"];
    if (typeof url !== "string" || !isHttpUrl(url.trim())) throw validation((t) => t.capability.urlInvalid);
    return { transport: "http", url: url.trim(), fields: parseFields(config["headers"], "headers"), vars: parseFields(config["secretVars"], "secretVars") };
  }
  throw validation((t) => t.capability.configInvalid);
}

/** env / headers / secretVars（密钥变量一律是密钥，名字同环境变量的规则）。 */
function parseFields(raw: unknown, kind: "env" | "headers" | "secretVars"): ParsedField[] {
  const list = raw ?? [];
  if (!Array.isArray(list) || list.length > FIELDS_MAX) throw validation((t) => t.capability.fieldsInvalid(kind));
  const seen = new Set<string>();
  return list.map((item: unknown) => {
    if (item === null || typeof item !== "object" || typeof (item as { name?: unknown }).name !== "string") {
      throw validation((t) => t.capability.fieldsInvalid(kind));
    }
    const field = item as { name: string; secret?: unknown; value?: unknown };
    const name = field.name.trim();
    const valid = kind === "env" ? ENV_NAME.test(name) : kind === "secretVars" ? VAR_NAME.test(name) : HEADER_NAME.test(name);
    if (!valid) {
      throw validation((t) => (kind === "headers" ? t.capability.headerNameInvalid(name) : t.capability.envNameInvalid(name)));
    }
    const key = kind === "headers" ? name.toLowerCase() : name;
    if (seen.has(key)) throw validation((t) => t.capability.fieldDuplicated(name));
    seen.add(key);
    const value = field.value;
    // 请求头的值、会替换进地址的密钥变量不能有换行等控制字符；环境变量的值可以多行（私钥之类）。
    if (value !== undefined && (typeof value !== "string" || value.length > VALUE_MAX || (kind === "env" ? value.includes("\u0000") : HEADER_VALUE_FORBIDDEN.test(value)))) {
      // 报错只带字段名，不带值（值可能是密钥）。
      throw validation((t) => t.capability.fieldValueInvalid(name));
    }
    return { name, secret: kind === "secretVars" || field.secret === true, value: value as string | undefined };
  });
}

function sameDir(left: string, right: string): boolean {
  return resolve(left) === resolve(right);
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function sameServer(left: McpServerConfig, right: McpServerConfig): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function requireName(raw: unknown): string {
  if (typeof raw !== "string") throw validation((t) => t.capability.nameInvalid);
  const name = raw.trim();
  if (name === "" || name.length > NAME_MAX || CONTROL.test(name)) throw validation((t) => t.capability.nameInvalid);
  return name;
}

function requireObject(body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
  }
  return body as Record<string, unknown>;
}

function validation(text: ConstructorParameters<typeof ApiError>[2]): ApiError {
  return new ApiError(400, "VALIDATION_ERROR", text);
}

function notFound(): ApiError {
  return new ApiError(404, "NOT_FOUND", (t) => t.capability.notFound);
}
