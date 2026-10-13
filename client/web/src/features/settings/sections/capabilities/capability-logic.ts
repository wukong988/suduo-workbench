import type {
  CapabilityDto,
  CapabilityFieldDto,
  CapabilityFieldInput,
  CapabilityListDto,
  CapabilityProjectOverrideDto,
  CapabilityProjectsDto,
  McpCapabilityConfigInput,
  McpCapabilityDto,
  McpToolStatsDto,
  UpdateMcpCapabilityRequest,
} from "@suduo/client-contracts";
import type { Messages } from "../../../../i18n/messages/index.js";
import { formatArgs, parseArgs } from "../../mcp-edit.js";

/**
 * 我的能力（能力层一期 C1-4）的纯逻辑：MCP 表单的草稿与校验、密钥字段「留空 = 保留」、展示用的摘要、按项目启用。
 * 规则与本机服务（`server/src/application/capabilities/capability-store.ts`）对齐；服务端照样会校验，这里只为早点告诉用户。
 */

export type FieldKind = "env" | "header" | "var";

/** 一个环境变量 / 请求头 / 密钥变量的编辑行。 */
export interface FieldDraft {
  /** 渲染用的稳定键（不发给服务端）。 */
  key: string;
  name: string;
  value: string;
  secret: boolean;
  /** 已保存的密钥（打开编辑时就填了值的）：名字没改、值留空、仍标为密钥 = 保留它，不发值。 */
  stored: { name: string; masked: string } | null;
}

export interface McpDraft {
  name: string;
  transport: "stdio" | "http";
  command: string;
  /** 参数一行文本（formatArgs / parseArgs 往返无损，见 mcp-edit.ts）。 */
  args: string;
  env: FieldDraft[];
  url: string;
  headers: FieldDraft[];
  secretVars: FieldDraft[];
}

let fieldKeySeed = 0;
export function newFieldDraft(kind: FieldKind): FieldDraft {
  fieldKeySeed += 1;
  return { key: `field-${String(fieldKeySeed)}`, name: "", value: "", secret: kind === "var", stored: null };
}

function fieldDraftFrom(field: CapabilityFieldDto, index: number, kind: FieldKind): FieldDraft {
  const secret = kind === "var" || field.secret;
  return {
    key: `${kind}-${String(index)}`,
    name: field.name,
    value: secret ? "" : (field.value ?? ""),
    secret,
    stored: secret && field.filled ? { name: field.name, masked: field.masked ?? "" } : null,
  };
}

export function emptyMcpDraft(): McpDraft {
  return { name: "", transport: "stdio", command: "", args: "", env: [], url: "", headers: [], secretVars: [] };
}

/** 打开编辑时的草稿：非密钥字段带出原值；密钥字段只记已保存（显示掩码），值留空。 */
export function mcpDraftFrom(capability: CapabilityDto): McpDraft {
  const mcp = capability.mcp;
  if (mcp === null) return { ...emptyMcpDraft(), name: capability.name };
  return {
    name: capability.name,
    transport: mcp.transport,
    command: mcp.command ?? "",
    args: formatArgs(mcp.args),
    env: mcp.env.map((field, index) => fieldDraftFrom(field, index, "env")),
    url: mcp.url ?? "",
    headers: mcp.headers.map((field, index) => fieldDraftFrom(field, index, "header")),
    secretVars: mcp.secretVars.map((field, index) => fieldDraftFrom(field, index, "var")),
  };
}

function sameFieldName(left: string, right: string, kind: FieldKind): boolean {
  return kind === "header" ? left.trim().toLowerCase() === right.trim().toLowerCase() : left.trim() === right.trim();
}

/** 这一行会保留已保存的密钥（不发值）。 */
export function keepsStoredSecret(field: FieldDraft, kind: FieldKind): boolean {
  return field.secret && field.stored !== null && field.value === "" && sameFieldName(field.name, field.stored.name, kind);
}

/**
 * 打开编辑时已存的密钥，这次保存后会被清掉：取消了「密钥」、改了或清空了名字（空行会被忽略）。
 * 仍是密钥、名字没改、填了新值 = 换成新值，不算清掉。只用来告知，不拦（ADR-0004）。
 */
export function clearsStoredSecret(field: FieldDraft, kind: FieldKind): boolean {
  if (field.stored === null || keepsStoredSecret(field, kind)) return false;
  return !(field.secret && field.value !== "" && sameFieldName(field.name, field.stored.name, kind));
}

/** 删掉了整行的已存密钥（名字）：保存后这些值会被清掉。 */
export function removedStoredSecrets(initial: readonly FieldDraft[], current: readonly FieldDraft[]): string[] {
  return initial.filter((field) => field.stored !== null && !current.some((row) => row.key === field.key)).map((field) => field.stored!.name);
}

function isBlank(field: FieldDraft): boolean {
  return field.name.trim() === "" && field.value === "";
}

/** 编辑行 → 接口的字段：空行忽略；保留已存密钥的不带值；密钥变量一律是密钥（不带 secret）。 */
export function fieldInputs(fields: readonly FieldDraft[], kind: FieldKind): CapabilityFieldInput[] {
  return fields
    .filter((field) => !isBlank(field))
    .map((field): CapabilityFieldInput => {
      const name = field.name.trim();
      if (kind === "var") return keepsStoredSecret(field, kind) ? { name } : { name, value: field.value };
      if (!field.secret) return { name, value: field.value };
      return keepsStoredSecret(field, kind) ? { name, secret: true } : { name, secret: true, value: field.value };
    });
}

/** 草稿 → 接口的连接方式（参数解析失败时按空数组，调用前先过 validateMcpDraft）。 */
export function mcpConfigInput(draft: McpDraft): McpCapabilityConfigInput {
  const secretVars = fieldInputs(draft.secretVars, "var");
  if (draft.transport === "http") {
    return { transport: "http", url: draft.url.trim(), headers: fieldInputs(draft.headers, "header"), secretVars };
  }
  const parsed = parseArgs(draft.args);
  return { transport: "stdio", command: draft.command.trim(), args: parsed.ok ? parsed.args : [], env: fieldInputs(draft.env, "env"), secretVars };
}

export type DraftField = "name" | "command" | "args" | "url";

export interface McpDraftErrors {
  fields: Partial<Record<DraftField, string>>;
  /** 各组编辑行的第一个问题（rowKey 是出问题的那一行）。 */
  rows: Partial<Record<FieldKind, { message: string; rowKey: string }>>;
}

const NAME_MAX = 64;
// eslint-disable-next-line no-control-regex -- 名称、命令里不能有控制字符
const CONTROL = /[\u0000-\u001f\u007f]/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
// eslint-disable-next-line no-control-regex -- 请求头与会替换进地址的值不能有换行与其他控制字符（制表符除外）
const HEADER_VALUE_FORBIDDEN = /[\u0000-\u0008\u000a-\u001f\u007f]/;

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function rowError(fields: readonly FieldDraft[], kind: FieldKind, text: Messages["settingsCapabilities"]["fields"]) {
  const seen = new Set<string>();
  const pattern = kind === "env" ? ENV_NAME : kind === "var" ? VAR_NAME : HEADER_NAME;
  for (const field of fields) {
    if (isBlank(field)) continue;
    const name = field.name.trim();
    if (name === "") return { message: text.nameRequired, rowKey: field.key };
    if (!pattern.test(name)) return { message: text.nameInvalid[kind], rowKey: field.key };
    const key = kind === "header" ? name.toLowerCase() : name;
    if (seen.has(key)) return { message: text.duplicated(name), rowKey: field.key };
    seen.add(key);
    // 请求头与会替换进地址 / 参数的密钥变量不能有换行；环境变量的值可以多行（私钥之类）。
    if (kind !== "env" && HEADER_VALUE_FORBIDDEN.test(field.value)) return { message: text.valueNewline(name), rowKey: field.key };
  }
  return undefined;
}

export function validateMcpDraft(draft: McpDraft, t: Messages): McpDraftErrors {
  const text = t.settingsCapabilities;
  const fields: McpDraftErrors["fields"] = {};
  const rows: McpDraftErrors["rows"] = {};
  const name = draft.name.trim();
  if (name === "") fields.name = text.mcpForm.nameRequired;
  else if (name.length > NAME_MAX || CONTROL.test(name)) fields.name = text.mcpForm.nameInvalid;
  if (draft.transport === "stdio") {
    if (draft.command.trim() === "") fields.command = text.mcpForm.commandRequired;
    else if (CONTROL.test(draft.command)) fields.command = text.mcpForm.commandInvalid;
    const parsed = parseArgs(draft.args);
    if (!parsed.ok) fields.args = parsed.message;
    const env = rowError(draft.env, "env", text.fields);
    if (env !== undefined) rows.env = env;
  } else {
    if (!isHttpUrl(draft.url.trim())) fields.url = text.mcpForm.urlInvalid;
    const headers = rowError(draft.headers, "header", text.fields);
    if (headers !== undefined) rows.header = headers;
  }
  const vars = rowError(draft.secretVars, "var", text.fields);
  if (vars !== undefined) rows.var = vars;
  return { fields, rows };
}

export function hasErrors(errors: McpDraftErrors): boolean {
  return Object.keys(errors.fields).length > 0 || Object.keys(errors.rows).length > 0;
}

const VAR_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** 参数（命令行）或地址（HTTP）里引用了、但「密钥变量」里没定义的 `${名}`（服务端会原样传过去，这里只提醒）。 */
export function undefinedVarRefs(draft: McpDraft): string[] {
  const text = draft.transport === "stdio" ? draft.args : draft.url;
  const defined = new Set(draft.secretVars.map((field) => field.name.trim()).filter((name) => name !== ""));
  const missing: string[] = [];
  for (const match of text.matchAll(VAR_REFERENCE)) {
    const name = match[1]!;
    if (!defined.has(name) && !missing.includes(name)) missing.push(name);
  }
  return missing;
}

/**
 * 修改时要发的请求：名称改了才带 name；连接方式（含字段、密钥）改了才带 config——只改名称不让 SuDuo 停掉在跑的连接。
 * 什么都没改返回 null（不发请求）。
 */
export function buildMcpUpdate(capability: CapabilityDto, draft: McpDraft): UpdateMcpCapabilityRequest | null {
  const initial = mcpDraftFrom(capability);
  const body: UpdateMcpCapabilityRequest = {};
  if (draft.name.trim() !== capability.name) body.name = draft.name.trim();
  if (JSON.stringify(mcpConfigInput(draft)) !== JSON.stringify(mcpConfigInput(initial))) body.config = mcpConfigInput(draft);
  return Object.keys(body).length === 0 ? null : body;
}

/** 比较两份草稿（有没有未保存的更改）：渲染用的键不算。 */
export function draftsEqual(left: McpDraft, right: McpDraft): boolean {
  const rows = (fields: readonly FieldDraft[]) => fields.map((field) => [field.name, field.value, field.secret, field.stored]);
  const strip = (draft: McpDraft) => ({ ...draft, env: rows(draft.env), headers: rows(draft.headers), secretVars: rows(draft.secretVars) });
  return JSON.stringify(strip(left)) === JSON.stringify(strip(right));
}

// ── 展示

/** 最近一次测试的工具统计；没测过为 null（界面提示去测试）。 */
export function toolStatsText(stats: McpToolStatsDto | null, text: Messages["settingsCapabilities"]["list"]): string {
  return stats === null ? text.tools.untested : text.tools.summary(stats.total, stats.read, stats.write);
}

export interface CredentialItem {
  name: string;
  filled: boolean;
  masked: string | null;
}

/** 凭据摘要：当前连接方式下标为密钥的环境变量 / 请求头，加上密钥变量；只有已填 / 掩码。 */
export function credentialItems(mcp: McpCapabilityDto): CredentialItem[] {
  const fields = [...(mcp.transport === "stdio" ? mcp.env : mcp.headers), ...mcp.secretVars];
  return fields.filter((field) => field.secret).map((field) => ({ name: field.name, filled: field.filled, masked: field.masked }));
}

/** 连接方式的一行说明（命令 + 参数，或地址）；`${名}` 原样显示，不含密钥值。 */
export function connectionText(mcp: McpCapabilityDto): string {
  if (mcp.transport === "http") return mcp.url ?? "";
  const args = formatArgs(mcp.args);
  return args === "" ? (mcp.command ?? "") : `${mcp.command ?? ""} ${args}`;
}

/** 在多少个项目单独关掉了。 */
export function disabledProjectCount(projects: CapabilityProjectsDto): number {
  return projects.overrides.filter((override) => !override.enabled).length;
}

export function projectsText(projects: CapabilityProjectsDto, text: Messages["settingsCapabilities"]["list"]): string {
  const off = disabledProjectCount(projects);
  return off === 0 ? text.projectsAll : text.projectsSome(off);
}

/** 某个项目是否启用：没单独设置的一律启用（R9）。 */
export function enabledIn(projects: CapabilityProjectsDto, projectId: string): boolean {
  return projects.overrides.find((override) => override.projectId === projectId)?.enabled ?? true;
}

/**
 * 切换某个项目后的整组单独设置（PUT 是整组替换）：别的项目的设置原样带上（包括这里没列出的项目）；
 * 打开 = 去掉这个项目的单独设置（回到默认启用），关掉 = 记一条 enabled = false。
 */
export function nextOverrides(projects: CapabilityProjectsDto, projectId: string, enabled: boolean): CapabilityProjectOverrideDto[] {
  const rest = projects.overrides.filter((override) => override.projectId !== projectId);
  return enabled ? rest : [...rest, { projectId, enabled: false }];
}

/**
 * 列表缓存里换掉一项（测试、按项目启用、修改之后）。回包可能乱序到：服务端每次改动都让 updatedAt 变大，
 * 比缓存里的旧的回包不写（免得晚到的旧结果盖掉新的）。
 */
export function withCapability(list: CapabilityListDto | undefined, next: CapabilityDto): CapabilityListDto | undefined {
  if (list === undefined) return undefined;
  const current = list.items.find((item) => item.id === next.id);
  if (current === undefined) return { ...list, items: [...list.items, next] };
  if (next.updatedAt < current.updatedAt) return list;
  return { ...list, items: list.items.map((item) => (item.id === next.id ? next : item)) };
}

/** 先改界面：某一项的按项目启用换成 overrides（allProjects 按服务端的算法：没有被关掉的项目）。 */
export function withProjects(list: CapabilityListDto | undefined, id: string, overrides: CapabilityProjectOverrideDto[]): CapabilityListDto | undefined {
  if (list === undefined) return undefined;
  return {
    ...list,
    items: list.items.map((item) =>
      item.id === id ? { ...item, projects: { allProjects: overrides.every((override) => override.enabled), overrides } } : item,
    ),
  };
}

export interface ProjectOption {
  /** 本机项目编号（按项目启用记的就是它）。 */
  id: string;
  name: string;
}

/**
 * 可以按项目启用的项目：关联了代码目录的项目（同一个本机项目关联了多个需求项目时只列一次），
 * 名字用需求服务上的项目名，拿不到时用本机记的名字。
 */
export function projectOptions(
  mappings: readonly { localProjectId: string; localProjectName: string; remoteProjectId: string }[],
  remoteProjects: readonly { id: string; name: string }[] | undefined,
): ProjectOption[] {
  const seen = new Set<string>();
  const options: ProjectOption[] = [];
  for (const mapping of mappings) {
    if (seen.has(mapping.localProjectId)) continue;
    seen.add(mapping.localProjectId);
    const remote = remoteProjects?.find((project) => project.id === mapping.remoteProjectId)?.name;
    options.push({ id: mapping.localProjectId, name: remote ?? mapping.localProjectName });
  }
  return options;
}

/** 单独关掉了、但不在列出的项目里的个数（例如关联在别的需求服务上）。 */
export function hiddenDisabledCount(projects: CapabilityProjectsDto, listed: readonly ProjectOption[]): number {
  return projects.overrides.filter((override) => !override.enabled && !listed.some((option) => option.id === override.projectId)).length;
}

/** zip 上传的上限（与本机服务、0.11.0 的 Skills 页同一个）。 */
export const SKILL_ZIP_MAX_BYTES = 30 * 1024 * 1024;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}
