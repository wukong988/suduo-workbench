import { KNOWLEDGE_DOC_TYPES, normalizeRequirementKey, type KnowledgeDocDto, type KnowledgeDocType, type SessionContextDto } from "@suduo/client-contracts";
import { formatExternalItemNumber, formatRequirementNumber } from "@suduo/cloud-contracts";

/** 一组文档的篇数与字数。 */
export interface DocTotals {
  count: number;
  chars: number;
}

/** 知识库的体量概览（需求 4.2.2）：三类各多少，过程文档里进行中 / 已结束各多少，以及需要留意的几样。 */
export interface KnowledgeSummary {
  /** 不含模板。 */
  total: DocTotals;
  evergreen: DocTotals;
  process: DocTotals & { active: number; ended: number };
  archived: DocTotals;
  other: DocTotals;
  templates: number;
  /** 类型是按目录名推断的（头部没写）。 */
  typeInferred: KnowledgeDocDto[];
  /** 过程文档没写状态、也没能跟着它的需求算已结束。 */
  noStatus: KnowledgeDocDto[];
  /** 过程文档没关联到任何需求。 */
  unlinked: KnowledgeDocDto[];
  /** 最大的几篇（不含归档与模板）。 */
  largest: KnowledgeDocDto[];
}

const totalsOf = (docs: readonly KnowledgeDocDto[]): DocTotals => ({ count: docs.length, chars: docs.reduce((sum, doc) => sum + doc.chars, 0) });

export function summarizeKnowledge(docs: readonly KnowledgeDocDto[], largestCount = 5): KnowledgeSummary {
  const of = (lifecycle: KnowledgeDocDto["lifecycle"]) => docs.filter((doc) => doc.lifecycle === lifecycle);
  const process = of("process");
  const live = docs.filter((doc) => doc.lifecycle !== "template" && doc.lifecycle !== "archived");
  return {
    total: totalsOf(docs.filter((doc) => doc.lifecycle !== "template")),
    evergreen: totalsOf(of("evergreen")),
    process: { ...totalsOf(process), active: process.filter((doc) => !doc.ended).length, ended: process.filter((doc) => doc.ended).length },
    archived: totalsOf(of("archived")),
    other: totalsOf(of("other")),
    templates: of("template").length,
    typeInferred: live.filter((doc) => doc.typeInferred),
    noStatus: process.filter((doc) => doc.status === null && !doc.ended),
    unlinked: process.filter((doc) => doc.requirementKey === null),
    largest: [...live].sort((left, right) => right.chars - left.chars).slice(0, largestCount),
  };
}

export interface DocTypeGroup {
  type: KnowledgeDocType;
  docs: KnowledgeDocDto[];
  totals: DocTotals;
}

/** 按类型分组（不含归档与模板）：顺序同 KNOWLEDGE_DOC_TYPES（常青在前、过程在后、其他最后），组内最近改的在前。 */
export function groupDocsByType(docs: readonly KnowledgeDocDto[]): DocTypeGroup[] {
  const live = docs.filter((doc) => doc.lifecycle !== "template" && doc.lifecycle !== "archived");
  return KNOWLEDGE_DOC_TYPES.map((type) => {
    const group = live.filter((doc) => doc.docType === type).sort((left, right) => right.modifiedAt - left.modifiedAt);
    return { type, docs: group, totals: totalsOf(group) };
  }).filter((group) => group.docs.length > 0);
}

export interface RequirementDocGroup {
  /** 需求编号或文档里写的标识。 */
  key: string;
  /** 这条需求的需求文档的标题；没有需求文档时为 null。 */
  title: string | null;
  docs: KnowledgeDocDto[];
  totals: DocTotals;
  /** 组里的过程文档都已结束。 */
  ended: boolean;
  modifiedAt: number;
}

/** 文档在一条需求里的先后：需求文档、技术设计、开发任务、计划、汇报，其余在后；同类按路径。 */
const ORDER_IN_REQUIREMENT: readonly KnowledgeDocType[] = ["requirement", "technical_design", "dev_task", "plan", "report"];

function orderInRequirement(left: KnowledgeDocDto, right: KnowledgeDocDto): number {
  const rank = (doc: KnowledgeDocDto) => {
    const index = ORDER_IN_REQUIREMENT.indexOf(doc.docType);
    return index === -1 ? ORDER_IN_REQUIREMENT.length : index;
  };
  return rank(left) - rank(right) || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

/**
 * 按需求分组（不含归档与模板）：进行中的在前、已结束的在后，各自最近改的在前。
 * 没关联需求的过程文档单独返回（`unlinked`），常青文档不出现在这里。
 */
export function groupDocsByRequirement(docs: readonly KnowledgeDocDto[]): { groups: RequirementDocGroup[]; unlinked: KnowledgeDocDto[] } {
  const live = docs.filter((doc) => doc.lifecycle !== "template" && doc.lifecycle !== "archived");
  const byKey = new Map<string, KnowledgeDocDto[]>();
  for (const doc of live) {
    if (doc.requirementKey === null) continue;
    byKey.set(doc.requirementKey, [...(byKey.get(doc.requirementKey) ?? []), doc]);
  }
  const groups = [...byKey.entries()].map(([key, items]): RequirementDocGroup => {
    const sorted = [...items].sort(orderInRequirement);
    const process = sorted.filter((doc) => doc.lifecycle === "process");
    return {
      key,
      title: sorted.find((doc) => doc.docType === "requirement")?.title ?? null,
      docs: sorted,
      totals: totalsOf(sorted),
      ended: process.length > 0 && process.every((doc) => doc.ended),
      modifiedAt: Math.max(...sorted.map((doc) => doc.modifiedAt)),
    };
  });
  groups.sort((left, right) => Number(left.ended) - Number(right.ended) || right.modifiedAt - left.modifiedAt);
  const unlinked = live.filter((doc) => doc.lifecycle === "process" && doc.requirementKey === null).sort((left, right) => right.modifiedAt - left.modifiedAt);
  return { groups, unlinked };
}

/** 一条需求关联的文档（会话右栏「相关文档」，KR10）：不含归档与模板，需求文档在前。 */
export function docsForRequirement(docs: readonly KnowledgeDocDto[], key: string | null): KnowledgeDocDto[] {
  if (key === null) return [];
  return docs.filter((doc) => doc.requirementKey === key && doc.lifecycle !== "template" && doc.lifecycle !== "archived").sort(orderInRequirement);
}

/** 会话所属需求的编号（`REQ-n` / `LK-n`）与所属项目；项目会话、没关联的会话为 null。 */
export function sessionRequirementTarget(context: SessionContextDto): { projectId: string; key: string } | null {
  if (context.remoteProjectId === null) return null;
  const external = context.externalItem;
  if (external !== undefined && external !== null) {
    return external.number === null ? null : { projectId: context.remoteProjectId, key: formatExternalItemNumber("lark", external.number) };
  }
  const number = context.requirement?.number ?? null;
  return number === null ? null : { projectId: context.remoteProjectId, key: formatRequirementNumber(number) };
}

/** 文档在项目本机目录里的绝对路径（会话右栏的预览认绝对路径：会话可能在别的工作目录里干活）。 */
export function docAbsolutePath(projectRoot: string, path: string): string {
  const separator = projectRoot.includes("\\") && !projectRoot.includes("/") ? "\\" : "/";
  return `${projectRoot.replace(/[\\/]+$/u, "")}${separator}${path.split("/").join(separator)}`;
}

/** 预览时把文档头部（frontmatter）去掉：它不是正文，Markdown 渲染出来是一段乱码。 */
export function stripFrontmatter(content: string): string {
  // 开头的 BOM（0xFEFF）先去掉。
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const match = /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(\r?\n|$)/u.exec(text);
  return match === null ? text : text.slice(match[0].length);
}

/** 记忆编辑框里的需求标签：空 = 不关联；写了就得像编号。返回归一后的编号、null（不关联）或 undefined（写法不对）。 */
export function parseRequirementField(value: string): string | null | undefined {
  if (value.trim() === "") return null;
  return normalizeRequirementKey(value) ?? undefined;
}
