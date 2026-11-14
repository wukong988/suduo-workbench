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
import { builtinSkills, ensureBuiltinSkills, ownsBuiltinDir } from "../playbook/builtin-skills.js";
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
  /** `playbook`：重建线程时这一次开场按的档位（还没写进会话）；不给就按会话上记下的。 */
  assemble(session: SkillMountSession, playbook?: string | null): SessionSkillAssembly | null;
  /** 这个会话现在该挂的（发消息前与线程现有的比对，C1-3 复核）；读不了能力库、能力库里没有 Skill 时 undefined。 */
  mountFor?(session: SkillMountSession): RuntimeSkillMount | undefined;
}

export interface SkillMountServiceOptions {
  /** 能力库的全部条目（CapabilityStore.list）。 */
  capabilities: () => readonly CapabilityRecord[];
  /** 能力库的 Skill 根目录（`<数据目录>/capabilities/skills`）。 */
  skillsRoot: string;
  /** Agent → 通道；默认查 Agent 描述表。 */
  channelOf?: (agentId: string) => AgentChannel | null;
  /**
   * 这个会话按项目的哪一档工作方式开的（K3）：`docs` 时挂上内置的流程 Skill。不接、不知道都按不挂算。
   * 也可以之后用 `setPlaybookOf` 接上（会话的开场清单在别处装配）。
   */
  playbookOf?: (sessionId: string) => string | null | undefined;
  log?: (line: Record<string, unknown>) => void;
}

export class SkillMountService implements SkillMountAssembler {
  /** 每个会话最近一次建线程 / 续接时挂了什么（只在内存里；本机服务重启后续接时重新记）。 */
  private readonly mounted = new Map<string, SessionSkillAssembly>();
  /** 上一次读到的能力库（读不了时兜底：房间线程照样带上全部关闭的清单，C1-3 复核）。 */
  private lastRecords: readonly CapabilityRecord[] | null = null;

  private playbookOf: ((sessionId: string) => string | null | undefined) | null;

  constructor(private readonly options: SkillMountServiceOptions) {
    this.playbookOf = options.playbookOf ?? null;
  }

  /** 已经记过日志的「保留目录被占着」。 */
  private readonly takenLogged = new Set<string>();

  setPlaybookOf(playbookOf: (sessionId: string) => string | null | undefined): void {
    this.playbookOf = playbookOf;
  }

  /**
   * 内置的流程 Skill（K3，4.3.2）：会话按「文档驱动」开的才启用（按会话语言挑中文或英文那一份）。第一次要用时才写到能力库的
   * Skill 根目录下；写出来之后它们就在根目录里了——Codex 的根目录是连接级登记的，别的会话要把它们逐个关掉，所以只要目录在
   * 就都算进清单。从没用过「文档驱动」的机器上什么都不写，清单和以前一样。
   *
   * 保留的目录被别的东西占着（早先装的同名 Skill、只差大小写的目录）：那是用户的东西，不覆盖、也不当成内置的列出来——
   * 只认带着 SuDuo 标记的目录（见 `ownsBuiltinDir`）。
   */
  private builtins(session: SkillMountSession, playbook: string | null | undefined): { all: RuntimeManagedSkill[]; enabledIds: Set<string> } {
    let wanted: boolean;
    try {
      wanted = session.kind !== "room_task" && (playbook !== undefined ? playbook : this.playbookOf?.(session.id)) === "docs";
      if (wanted) {
        for (const name of ensureBuiltinSkills(this.options.skillsRoot)) {
          if (this.takenLogged.has(name)) continue;
          this.takenLogged.add(name);
          this.log({ event: "skills.builtin_name_taken", name });
        }
      }
    } catch (error) {
      // 写不进去、读不到会话的档位：不挂内置 Skill，不拦开会话。
      wanted = false;
      this.log({ event: "skills.builtin_failed", sessionId: session.id, message: error instanceof Error ? error.message : String(error) });
    }
    const present = builtinSkills(this.options.skillsRoot).filter((skill) => ownsBuiltinDir(skill.dir) && existsSync(join(skill.dir, "SKILL.md")));
    const locale = session.locale ?? "zh-CN";
    return {
      all: present.map((skill) => ({ id: skill.id, name: skill.name, skillName: skill.name, description: skill.description, dir: skill.dir })),
      enabledIds: new Set(wanted ? present.filter((skill) => skill.locale === locale).map((skill) => skill.id) : []),
    };
  }

  get skillsRoot(): string {
    return this.options.skillsRoot;
  }

  assemble(session: SkillMountSession, playbook?: string | null): SessionSkillAssembly | null {
    const assembly = this.compute(session, playbook);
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

  mountFor(session: SkillMountSession): RuntimeSkillMount | undefined {
    const assembly = this.compute(session);
    if (assembly === null) return undefined;
    this.mounted.set(session.id, assembly);
    return assembly.mount ?? undefined;
  }

  /** 本会话现在启用的 Skills（ACP 的 skill_list / skill_read 按调用时的启用算，不必等续接）。 */
  enabledFor(session: SkillMountSession): RuntimeManagedSkill[] {
    return this.compute(session)?.enabled ?? [];
  }

  /** 会话详情里的「本会话挂了哪些 Skill」：最近一次挂载的；本进程里还没挂过就按现在的设置算。我的 MCP 那一半见 session-capabilities.ts。 */
  sessionCapabilities(session: SkillMountSession): Pick<SessionCapabilitiesDto, "skills" | "skillsNote"> {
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

  private compute(session: SkillMountSession, playbook?: string | null): SessionSkillAssembly | null {
    const records = this.read(true);
    if (records === null) return null;
    const builtin = this.builtins(session, playbook);
    const library = [
      ...records.filter((record) => record.kind === "skill" && record.installDir !== null && existsSync(join(record.installDir, "SKILL.md"))).map(managedSkill),
      ...builtin.all,
    ].sort((left, right) => left.name.localeCompare(right.name));
    const room = session.kind === "room_task";
    const channel = this.channelOf(session.agentId ?? "codex");
    const support = room || channel === null ? null : capabilitySupport("skill", channel);
    const enabledIds = new Set(
      support === null ? [] : [...records.filter((record) => enabledInProject(record, session.projectId)).map((record) => record.id), ...builtin.enabledIds],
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
