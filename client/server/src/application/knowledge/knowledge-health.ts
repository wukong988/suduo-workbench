import { KNOWLEDGE_LIMITS, type KnowledgeDocDto, type KnowledgeHealthBrokenLink, type KnowledgeHealthStaleDoc, type KnowledgeHealthStatusMismatch } from "@suduo/client-contracts";
import type { RequirementStatus } from "@suduo/cloud-contracts";
import { isEndedStatus } from "./doc-meta.js";

/** 清点时顺带认出、不放进界面数据里的两样：这篇是不是「自己的编号就是这条需求」的需求文档；文档头部自己写的更新日期。 */
export interface DocDetails {
  ownsRequirement: boolean;
  /** 头部的 `updated` / `updated_at` / `last_updated` / `modified`（当天零点的时间戳）；没写为 null。 */
  declaredAt: number | null;
}

/** 看板上 SuDuo 需求的状态（按编号）。`complete` 为假 = 需求太多、没读全。 */
export interface BoardStatuses {
  byNumber: ReadonlyMap<number, RequirementStatus>;
  complete: boolean;
}

/** 按天比先后（头部写的日期只到天）：本机时区的哪一天。 */
function dayOf(timestamp: number): number {
  const date = new Date(timestamp);
  return date.getFullYear() * 10_000 + (date.getMonth() + 1) * 100 + date.getDate();
}

/** `REQ-12` → 12；不是 SuDuo 需求的编号返回 null。 */
function requirementNumberOf(requirementKey: string | null): number | null {
  if (requirementKey === null || !requirementKey.startsWith("REQ-")) return null;
  const digits = requirementKey.slice(4);
  return /^\d{1,9}$/u.test(digits) ? Number(digits) : null;
}

/** 参与比对的需求文档：类型是需求的过程文档（不含模板与归档）。 */
function requirementDocs(docs: readonly KnowledgeDocDto[]): KnowledgeDocDto[] {
  return docs.filter((doc) => doc.docType === "requirement" && doc.lifecycle === "process");
}

/** 一条需求的需求文档里以哪几篇为准：有「自己的编号就是它」的只看那几篇，没有就看全部（同 KR6）。 */
function basisOf(docs: readonly KnowledgeDocDto[], details: ReadonlyMap<string, DocDetails>): KnowledgeDocDto[] {
  const owners = docs.filter((doc) => details.get(doc.path)?.ownsRequirement === true);
  return owners.length > 0 ? owners : [...docs];
}

/** 有没有能和看板比的需求文档（认得出 `REQ-n` 的）：没有就不用去问看板。 */
export function hasComparableRequirements(docs: readonly KnowledgeDocDto[]): boolean {
  return requirementDocs(docs).some((doc) => requirementNumberOf(doc.requirementKey) !== null);
}

/**
 * 状态对不上（KH3）：按需求比——这条需求的需求文档（有「自己的编号就是它」的只看那几篇）全部写成已结束才算文档已结束。
 * 看板只有「已完成」算结束、「暂缓」不参与；看板上找不到这个编号的不列。返回：对不上的（未截断）、比了几条需求、
 * 没比的 Lark 行需求文档数、认不出 SuDuo 需求编号所以没比的需求文档数。
 */
export function statusMismatches(
  docs: readonly KnowledgeDocDto[],
  details: ReadonlyMap<string, DocDetails>,
  board: BoardStatuses,
): { items: KnowledgeHealthStatusMismatch[]; compared: number; larkSkipped: number; uncomparable: number } {
  const groups = new Map<string, KnowledgeDocDto[]>();
  let larkSkipped = 0;
  let uncomparable = 0;
  for (const doc of requirementDocs(docs)) {
    if (requirementNumberOf(doc.requirementKey) === null) {
      if (doc.requirementKey !== null && /^LK-\d{1,9}$/u.test(doc.requirementKey)) larkSkipped += 1;
      else uncomparable += 1;
      continue;
    }
    const group = groups.get(doc.requirementKey!);
    if (group === undefined) groups.set(doc.requirementKey!, [doc]);
    else group.push(doc);
  }
  const items: KnowledgeHealthStatusMismatch[] = [];
  let compared = 0;
  for (const [key, group] of groups) {
    const status = board.byNumber.get(requirementNumberOf(key)!);
    if (status === undefined || status === "on_hold") continue;
    compared += 1;
    const basis = basisOf(group, details);
    const open = basis.filter((doc) => !isEndedStatus(doc.status));
    if (status === "completed") {
      // 看板已完成：还没写成已结束的每一篇都列出来（都要改）。
      for (const doc of open) items.push({ path: doc.path, title: doc.title, requirementKey: key, docStatus: doc.status, boardStatus: status, kind: "board_completed" });
    } else if (open.length === 0) {
      const doc = basis[0]!;
      items.push({ path: doc.path, title: doc.title, requirementKey: key, docStatus: doc.status, boardStatus: status, kind: "doc_ended" });
    }
  }
  items.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return { items, compared, larkSkipped, uncomparable };
}

/**
 * 常青文档可能过时（KH4）：这篇上次更新之后（按天）又结束了几条需求、其中几条的文档引用过它。结束了 3 条以上或有引用才列，
 * 引用多的在前，再按结束的条数、路径。`references`：文档路径 → 它链接到的知识库文档路径。
 *
 * 只在同一种时间之间比：两边头部都写了更新日期的比日期，都没写的比文件的修改时间；一边写了一边没写的不比——
 * 刚拉下来的仓库、新建的工作树里文件的修改时间都是当天，和头部写的日期混着比会把所有已结束的需求都算成「之后结束」。
 * `undated`：有常青文档写了日期时，因为自己的文档没写日期而没算进去的已结束需求有几条。
 */
export function staleEvergreen(
  docs: readonly KnowledgeDocDto[],
  details: ReadonlyMap<string, DocDetails>,
  references: ReadonlyMap<string, ReadonlySet<string>>,
): { items: KnowledgeHealthStaleDoc[]; undated: number } {
  // 已结束的需求：编号 → 它的需求文档的更新时间（头部写的、文件的，各取最晚的）。
  const ended = new Map<string, { declared: number | null; modified: number }>();
  const byKey = new Map<string, KnowledgeDocDto[]>();
  for (const doc of requirementDocs(docs)) {
    if (doc.requirementKey === null) continue;
    const group = byKey.get(doc.requirementKey);
    if (group === undefined) byKey.set(doc.requirementKey, [doc]);
    else group.push(doc);
  }
  for (const [key, group] of byKey) {
    const basis = basisOf(group, details);
    if (!basis.every((doc) => isEndedStatus(doc.status))) continue;
    let declared: number | null = null;
    let modified = 0;
    for (const doc of basis) {
      const own = details.get(doc.path)?.declaredAt ?? null;
      if (own !== null && (declared === null || own > declared)) declared = own;
      if (doc.modifiedAt > modified) modified = doc.modifiedAt;
    }
    ended.set(key, { declared, modified });
  }
  if (ended.size === 0) return { items: [], undated: 0 };
  // 每条已结束的需求的文档（不只是需求文档）引用了哪些文档。
  const referencedBy = new Map<string, Set<string>>();
  for (const doc of docs) {
    if (doc.requirementKey === null || !ended.has(doc.requirementKey)) continue;
    for (const target of references.get(doc.path) ?? []) {
      let keys = referencedBy.get(target);
      if (keys === undefined) referencedBy.set(target, (keys = new Set()));
      keys.add(doc.requirementKey);
    }
  }
  const items: KnowledgeHealthStaleDoc[] = [];
  let anyDeclared = false;
  for (const doc of docs) {
    if (doc.lifecycle !== "evergreen" || doc.ended) continue;
    const declared = details.get(doc.path)?.declaredAt ?? null;
    if (declared !== null) anyDeclared = true;
    const day = dayOf(declared ?? doc.modifiedAt);
    const referrers = referencedBy.get(doc.path);
    let endedAfter = 0;
    let referenced = 0;
    for (const [key, at] of ended) {
      // 一边写了日期一边没写：不比。
      if ((declared === null) !== (at.declared === null)) continue;
      if (dayOf(at.declared ?? at.modified) <= day) continue;
      endedAfter += 1;
      if (referrers?.has(key) === true) referenced += 1;
    }
    if (endedAfter >= 3 || referenced >= 1) {
      items.push({ path: doc.path, title: doc.title, docType: doc.docType, updatedAt: declared ?? doc.modifiedAt, declared: declared !== null, endedAfter, referencedBy: referenced });
    }
  }
  items.sort((left, right) => right.referencedBy - left.referencedBy || right.endedAfter - left.endedAfter || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const undated = anyDeclared ? [...ended.values()].filter((at) => at.declared === null).length : 0;
  return { items, undated };
}

/** 失效的链接按文档、行号排好，每篇最多留几处（KH6）。返回留下的与一共多少处、涉及几篇。 */
export function capBrokenLinks(found: readonly KnowledgeHealthBrokenLink[]): { items: KnowledgeHealthBrokenLink[]; total: number; docs: number } {
  const sorted = [...found].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : left.line - right.line));
  const perDoc = new Map<string, number>();
  const items: KnowledgeHealthBrokenLink[] = [];
  for (const link of sorted) {
    const count = perDoc.get(link.path) ?? 0;
    perDoc.set(link.path, count + 1);
    if (count < KNOWLEDGE_LIMITS.healthLinksPerDoc && items.length < KNOWLEDGE_LIMITS.healthItems) items.push(link);
  }
  return { items, total: found.length, docs: perDoc.size };
}
