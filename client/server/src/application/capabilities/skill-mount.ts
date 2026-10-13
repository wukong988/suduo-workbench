import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentChannel,
  CapabilitySupportLevel,
  Locale,
  RuntimeManagedSkill,
  RuntimeSkillMount,
  RuntimeToolSpec,
  SessionCapabilitiesDto,
} from "@suduo/client-contracts";
import { messagesFor } from "../../i18n/messages/index.js";
import { findAgentDescriptor } from "../agents/catalog.js";
import { capabilitySupport } from "./capability-rules.js";
import type { CapabilityRecord } from "./capability-store.js";

/**
 * Skills 按会话挂到各家 Agent（能力层一期 C1-3，需求 D5 / D9 / R1–R3 / R7 / R9，技术设计 D-T14）。
 *
 * 一处组装、三处翻译：建线程 / 续接时在这里算出「本会话启用的 Skill 集合」= 能力库里对这个会话所在项目启用的 Skill
 * （没单独关掉的，R9）；房间会话不挂（R7）。运行时各自翻译：
 * - Codex（原生）：连接级登记能力库根目录（`skills/extraRoots/set`），每个线程按 SKILL.md 路径关掉本会话没启用的；
 * - Claude（原生）：按启用集合生成本地插件目录（`claude-skill-plugins.ts`），经 `plugins` 传入；
 * - ACP 各家（降级）：SuDuo 工具服务加只读工具 skill_list / skill_read（`skill-tools.ts`），开场说明里列出 Skill 目录。
 * 只读档也挂（Skill 只是说明文字）；Claude 只读档里 Skill 工具本就禁用，会话详情如实标注。
 * 不写任何 Agent 的目录与成员仓库（R1）：能力库与插件目录都在 SuDuo 的数据目录里。
 */

/** ACP（降级）用的两个 SuDuo 工具（内部名；经 MCP 下发时去掉 suduo_ 前缀）。都是只读。 */
export const SKILL_LIST_TOOL = "suduo_skill_list";
export const SKILL_READ_TOOL = "suduo_skill_read";
export const SKILL_TOOL_NAMES: readonly string[] = [SKILL_LIST_TOOL, SKILL_READ_TOOL];

export function isSkillToolName(name: string): boolean {
  return SKILL_TOOL_NAMES.includes(name);
}

/** 组装要用到的会话字段（会话记录的子集；测试里手写的记录可能缺字段）。 */
export interface SkillMountSession {
  id: string;
  projectId: string;
  kind?: "normal" | "room_task";
  agentId?: string;
  locale?: Locale;
  approvalMode?: string;
}

export interface SessionSkillAssembly {
  /** 这家 Agent 怎么挂：native / degraded；房间会话、认不出的 Agent 为 null（不挂）。 */
  support: CapabilitySupportLevel | null;
  room: boolean;
  /** 本会话启用的 Skills（按名字排好；房间会话为空）。 */
  enabled: RuntimeManagedSkill[];
  /** 交给运行时的挂载；能力库里一个 Skill 都没有时为 null（什么都不挂，也不登记目录）。 */
  mount: RuntimeSkillMount | null;
}

/** 监督器建线程 / 续接时用的组装入口。 */
export interface SkillMountAssembler {
  /** 读不了能力库、也没有上一次读到的时返回 null（不挂、不拦开会话，技术设计 4.1「能力挂载单项失败不阻断开会话」）。 */
  assemble(session: SkillMountSession): SessionSkillAssembly | null;
  /** 能力库（Skill 的增删、按项目启用、安装目录还在不在）自上次检查以来变了吗（C1-3 复核）。 */
  libraryChanged?(): boolean;
  /** 这个会话现在该挂的（运行时刷新已加载线程用）；查不到会话或读不了能力库时 undefined。 */
  mountFor?(sessionId: string): RuntimeSkillMount | undefined;
}

export interface SkillMountServiceOptions {
  /** 能力库的全部条目（CapabilityStore.list）。 */
  capabilities: () => readonly CapabilityRecord[];
  /** 能力库的 Skill 根目录（`<数据目录>/capabilities/skills`）。 */
  skillsRoot: string;
  /** Agent → 通道；默认查 Agent 描述表。 */
  channelOf?: (agentId: string) => AgentChannel | null;
  /** 会话记录（能力库变了时刷新已加载的线程用）；不传时不刷新。 */
  session?: (sessionId: string) => SkillMountSession | null;
  log?: (line: Record<string, unknown>) => void;
}

export class SkillMountService implements SkillMountAssembler {
  /** 每个会话最近一次建线程 / 续接时挂了什么（只在内存里；本机服务重启后续接时重新记）。 */
  private readonly mounted = new Map<string, SessionSkillAssembly>();
  /** 上一次读到的能力库（读不了时兜底：房间线程照样带上全部关闭的清单，C1-3 复核）。 */
  private lastRecords: readonly CapabilityRecord[] | null = null;
  /** 上次检查时能力库的指纹（第一次组装时记下）。 */
  private checkedFingerprint: string | null = null;

  constructor(private readonly options: SkillMountServiceOptions) {}

  get skillsRoot(): string {
    return this.options.skillsRoot;
  }

  assemble(session: SkillMountSession): SessionSkillAssembly | null {
    const assembly = this.compute(session);
    if (this.checkedFingerprint === null && this.lastRecords !== null) this.checkedFingerprint = libraryFingerprint(this.lastRecords);
    if (assembly === null) return null;
    this.mounted.set(session.id, assembly);
    if (assembly.mount !== null) {
      this.log({
        event: "skills.mounted",
        sessionId: session.id,
        agent: session.agentId ?? "codex",
        support: assembly.support,
        enabled: assembly.enabled.length,
        disabled: assembly.mount.disabled.length,
      });
    }
    return assembly;
  }

  libraryChanged(): boolean {
    const records = this.read(false);
    if (records === null) return false;
    const fingerprint = libraryFingerprint(records);
    const changed = this.checkedFingerprint !== null && fingerprint !== this.checkedFingerprint;
    this.checkedFingerprint = fingerprint;
    if (changed) this.log({ event: "skills.library_changed" });
    return changed;
  }

  mountFor(sessionId: string): RuntimeSkillMount | undefined {
    const session = this.options.session?.(sessionId) ?? null;
    if (session === null) return undefined;
    const assembly = this.compute(session);
    if (assembly === null) return undefined;
    this.mounted.set(sessionId, assembly);
    return assembly.mount ?? undefined;
  }

  /** 本会话现在启用的 Skills（ACP 的 skill_list / skill_read 按调用时的启用算，不必等续接）。 */
  enabledFor(session: SkillMountSession): RuntimeManagedSkill[] {
    return this.compute(session)?.enabled ?? [];
  }

  /** 会话详情里的「本会话挂了哪些 Skill」：最近一次挂载的；本进程里还没挂过就按现在的设置算。 */
  sessionCapabilities(session: SkillMountSession): SessionCapabilitiesDto {
    const assembly = this.mounted.get(session.id) ?? this.compute(session);
    const room = session.kind === "room_task";
    const readonlyClaude = this.channelOf(session.agentId ?? "codex") === "claude-sdk" && session.approvalMode === "readonly";
    return {
      skills: (assembly?.enabled ?? []).map((skill) => ({
        capabilityId: skill.id,
        name: skill.name,
        skillName: skill.skillName,
        description: skill.description,
        support: assembly?.support ?? "native",
      })),
      skillsNote: room ? "room" : readonlyClaude && (assembly?.enabled.length ?? 0) > 0 ? "readonly" : null,
    };
  }

  /** 读能力库；读不了时（fallback）用上一次读到的，也没有就 null。 */
  private read(fallback: boolean): readonly CapabilityRecord[] | null {
    try {
      this.lastRecords = this.options.capabilities();
      return this.lastRecords;
    } catch (error) {
      this.log({ event: "skills.library_read_failed", cached: fallback && this.lastRecords !== null, message: error instanceof Error ? error.message : String(error) });
      return fallback ? this.lastRecords : null;
    }
  }

  private compute(session: SkillMountSession): SessionSkillAssembly | null {
    const records = this.read(true);
    if (records === null) return null;
    const library = records
      .filter((record) => record.kind === "skill" && record.installDir !== null && existsSync(join(record.installDir, "SKILL.md")))
      .map(managedSkill)
      .sort((left, right) => left.name.localeCompare(right.name));
    const room = session.kind === "room_task";
    const channel = this.channelOf(session.agentId ?? "codex");
    const support = room || channel === null ? null : capabilitySupport("skill", channel);
    const enabledIds = new Set(
      support === null ? [] : records.filter((record) => enabledInProject(record, session.projectId)).map((record) => record.id),
    );
    const enabled = library.filter((skill) => enabledIds.has(skill.id));
    const disabled = library.filter((skill) => !enabledIds.has(skill.id));
    return {
      support,
      room,
      enabled,
      mount: library.length === 0 ? null : { root: this.options.skillsRoot, enabled, disabled },
    };
  }

  private channelOf(agentId: string): AgentChannel | null {
    return this.options.channelOf?.(agentId) ?? findAgentDescriptor(agentId)?.channel ?? null;
  }

  private log(line: Record<string, unknown>): void {
    (this.options.log ?? ((value) => console.info(JSON.stringify(value))))(line);
  }
}

/** 能力库里与 Skill 挂载有关的部分：Skill 的增删、安装目录、按项目启用、SKILL.md 还在不在。 */
function libraryFingerprint(records: readonly CapabilityRecord[]): string {
  return JSON.stringify(
    records
      .filter((record) => record.kind === "skill")
      .map((record) => [
        record.id,
        record.installDir,
        record.installDir !== null && existsSync(join(record.installDir, "SKILL.md")),
        [...record.projects].sort((left, right) => left.projectId.localeCompare(right.projectId)).map((override) => `${override.projectId}:${String(override.enabled)}`),
      ])
      .sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
  );
}

/** 没单独设置的项目一律启用（R9，同 CapabilityStore.enabledFor）。 */
function enabledInProject(record: CapabilityRecord, projectId: string): boolean {
  return record.projects.find((override) => override.projectId === projectId)?.enabled ?? true;
}

function managedSkill(record: CapabilityRecord): RuntimeManagedSkill {
  return {
    id: record.id,
    name: record.name,
    skillName: record.skill?.skillName ?? record.name,
    description: record.skill?.description ?? "",
    dir: record.installDir!,
  };
}

/** 交给运行时的挂载参数（没有可挂的不带）。 */
export function skillThreadParams(assembly: SessionSkillAssembly | null): { skills?: RuntimeSkillMount } {
  const mount = assembly?.mount ?? null;
  return mount === null ? {} : { skills: mount };
}

/** 这个会话走降级（ACP），且确有启用的 Skill：才挂 skill_list / skill_read 与开场目录。 */
export function wantsSkillTools(assembly: SessionSkillAssembly | null): boolean {
  return assembly !== null && assembly.support === "degraded" && assembly.enabled.length > 0;
}

/** 两个降级工具的定义（内部名；经 MCP 下发时去掉 suduo_ 前缀，见 skill-tools.ts）。 */
export function skillToolSpecs(locale: Locale): RuntimeToolSpec[] {
  const spec = messagesFor(locale).skillMount.spec;
  return [
    {
      name: SKILL_LIST_TOOL,
      description: spec.list,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: SKILL_READ_TOOL,
      description: spec.read.description,
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: spec.read.name },
          file: { type: "string", description: spec.read.file },
          offset: { type: "integer", minimum: 0, description: spec.read.offset },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
  ];
}

/** 建线程时（ACP 降级）：把两个工具加进这个会话的 SuDuo 工具清单（令牌据此授予）。其他情况原样。 */
export function withSkillTools(
  tools: RuntimeToolSpec[] | undefined,
  assembly: SessionSkillAssembly | null,
  locale: Locale,
): RuntimeToolSpec[] | undefined {
  const base = (tools ?? []).filter((tool) => !isSkillToolName(tool.name));
  if (!wantsSkillTools(assembly)) return tools === undefined ? undefined : base;
  return [...base, ...skillToolSpecs(locale)];
}

/**
 * 续接时：线程记下的工具清单里换上这次该有的两个工具（建线程以后才装 / 才关的 Skill，续接时跟上）。
 * 线程没走 SuDuo 工具服务（null）时不动。
 */
export function withSkillToolNames(names: string[] | null, assembly: SessionSkillAssembly | null): string[] | null {
  if (names === null) return null;
  const base = names.filter((name) => !isSkillToolName(name));
  return wantsSkillTools(assembly) ? [...base, ...SKILL_TOOL_NAMES] : base;
}

/** 建线程时（ACP 降级）：开场说明后面接上 Skill 目录与「用到时 skill_read 读全文」。 */
export function withSkillCatalog(
  instructions: string | undefined,
  assembly: SessionSkillAssembly | null,
  locale: Locale,
): string | undefined {
  if (!wantsSkillTools(assembly)) return instructions;
  const catalog = messagesFor(locale).skillMount.catalog;
  const block = [
    catalog.header,
    ...assembly!.enabled.map((skill) => catalog.item(skill.name, oneLine(skill.description))),
    catalog.usage,
  ].join("\n");
  return instructions === undefined || instructions.trim() === "" ? block : `${instructions}\n\n${block}`;
}

/** 说明里的用途只取一行（SKILL.md 的 description 可能折行），太长截断。 */
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 300 ? flat.slice(0, 300) + "…" : flat;
}
