import {
  KNOWLEDGE_LIMITS,
  larkColumnEndKind,
  larkColumnLooksEnded,
  type KnowledgeDocDto,
  type KnowledgeHealthBrokenLink,
  type KnowledgeHealthResponse,
  type KnowledgeHealthStaleDoc,
  type KnowledgeHealthStatusMismatch,
} from "@suduo/client-contracts";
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

/** Lark 表里各行所在的列（K4，KB1）：按 LK 编号。`complete` 为假 = 行太多没读全。 */
export interface LarkRowStatuses {
  /** LK 编号 → 这一行所在的列名（没有分列值为 null）。读到的看板里没有这一行（不在视图里、已被删）的不在这里。 */
  byNumber: ReadonlyMap<number, string | null>;
  /** 看板的全部列名：认哪几列算结束用（KB3）。 */
  columns: readonly string[];
  complete: boolean;
  /** 团队在外部看板设置里指定的结束列（K3）：有就只认它，没有按列名认。 */
  endedColumns?: { readonly done: readonly string[]; readonly cancelled: readonly string[] } | undefined;
}

/**
 * 把读到的 Lark 看板与外部条目（LK 编号 ↔ 行）对成 `LarkRowStatuses`。读到的看板里没有的行（不在视图里、已被删、属于换表前的旧表、
 * 表太大没读到）不放进去——体检按「没比」数出来。
 */
export function larkRowStatusesOf(
  board: {
    columns: ReadonlyArray<{ key: string; name: string | null }>;
    records: ReadonlyArray<{ recordId: string; column: string }>;
    truncated: boolean;
    mapping?: { endedColumns?: { done: string[]; cancelled: string[] } | undefined } | undefined;
  },
  items: ReadonlyArray<{ recordId: string; number: number }>,
): LarkRowStatuses {
  const columnNames = new Map(board.columns.map((column) => [column.key, column.name]));
  const columnOf = new Map(board.records.map((record) => [record.recordId, columnNames.get(record.column) ?? null]));
  const byNumber = new Map<number, string | null>();
  for (const item of items) {
    const column = columnOf.get(item.recordId);
    if (column !== undefined) byNumber.set(item.number, column);
  }
  return {
    byNumber,
    columns: board.columns.flatMap((column) => (column.name === null ? [] : [column.name])),
    complete: !board.truncated,
    ...(board.mapping?.endedColumns === undefined ? {} : { endedColumns: board.mapping.endedColumns }),
  };
}

/** 看板里没有的行一次最多补读这么多行。 */
export const LARK_ROW_READS = 100;

/**
 * 读 Lark 表里各行所在的列（K4）：先读看板（按接入时选的视图）；要比的行里看板上没有的——团队的视图常把已完成、已归档的行筛掉，
 * 这些恰恰最该比——再批量补读一次（最多 `LARK_ROW_READS` 行，按 `wanted` 的先后）。只认现在接的这张表上的行：换表前的旧表上的行
 * 不套现在的分列，读了也不知道它算不算结束，留着算没比。补读也读不到的（已被删、没权限、补读本身出错）同样留着，体检数成没比。
 */
export async function readLarkRowStatuses<Board extends Parameters<typeof larkRowStatusesOf>[0], Item extends { recordId: string; number: number }>(
  source: {
    board(): Promise<Board>;
    /** 现在接的这张表上的外部条目。 */
    items(board: Board): Promise<readonly Item[]>;
    /** 这几行各在哪一列（列名，没有分列值为 null）；读不到的行不在结果里。 */
    columns(recordIds: readonly string[]): Promise<ReadonlyMap<string, string | null>>;
  },
  wanted: readonly number[],
): Promise<LarkRowStatuses> {
  const board = await source.board();
  const items = await source.items(board);
  const statuses = larkRowStatusesOf(board, items);
  const byNumber = new Map(statuses.byNumber);
  const itemOf = new Map(items.map((item) => [item.number, item]));
  const missing = [...new Set(wanted)].filter((number) => !byNumber.has(number) && itemOf.has(number)).slice(0, LARK_ROW_READS);
  if (missing.length === 0) return statuses;
  // 补读出错不连累已经读到的：看板上的照常比，没补上的算没比。
  const columns = await source.columns(missing.map((number) => itemOf.get(number)!.recordId)).catch(() => new Map<string, string | null>());
  for (const number of missing) {
    const column = columns.get(itemOf.get(number)!.recordId);
    if (column !== undefined) byNumber.set(number, column);
  }
  return { ...statuses, byNumber };
}

/**
 * 体检要比的 Lark 行的编号（需求文档里认出的 `LK-n`）：文档还没标结束的排在前面——补读有上限，先读最可能该收尾的。
 */
export function larkNumbersOf(docs: readonly KnowledgeDocDto[]): number[] {
  const numbers = new Map<number, boolean>();
  for (const doc of requirementDocs(docs)) {
    const number = larkNumberOf(doc.requirementKey);
    if (number === null) continue;
    numbers.set(number, (numbers.get(number) ?? false) || !isEndedStatus(doc.status));
  }
  return [...numbers].sort(([, leftOpen], [, rightOpen]) => Number(rightOpen) - Number(leftOpen)).map(([number]) => number);
}

/**
 * 可能该收尾的需求文档（概览页的卡片用，KV3）：这条需求用来判断的那几篇里还有没标结束的——文档都标了结束的需求不可能「该收尾」，
 * 不用为它去问看板、读 Lark 行。认不出编号的需求文档只留没标结束的（它们没法和看板比，要如实说）。
 * 一条需求的文档整组保留，「以哪几篇为准」的算法和体检一致。
 */
export function wrapUpCandidates(docs: readonly KnowledgeDocDto[], details: ReadonlyMap<string, DocDetails>): KnowledgeDocDto[] {
  const groups = new Map<string, KnowledgeDocDto[]>();
  const candidates: KnowledgeDocDto[] = [];
  for (const doc of requirementDocs(docs)) {
    if (requirementNumberOf(doc.requirementKey) === null && larkNumberOf(doc.requirementKey) === null) {
      if (!isEndedStatus(doc.status)) candidates.push(doc);
      continue;
    }
    const group = groups.get(doc.requirementKey!);
    if (group === undefined) groups.set(doc.requirementKey!, [doc]);
    else group.push(doc);
  }
  for (const group of groups.values()) {
    if (basisOf(group, details).some((doc) => !isEndedStatus(doc.status))) candidates.push(...group);
  }
  return candidates;
}

/** `LK-12` → 12；不是 Lark 行的编号返回 null。 */
function larkNumberOf(requirementKey: string | null): number | null {
  if (requirementKey === null || !requirementKey.startsWith("LK-")) return null;
  const digits = requirementKey.slice(3);
  return /^\d{1,9}$/u.test(digits) ? Number(digits) : null;
}

/**
 * 状态对不上（KH3、KB1）：按需求比——这条需求的需求文档（有「自己的编号就是它」的只看那几篇）全部写成已结束才算文档已结束。
 * SuDuo 需求认 SuDuo 看板：只有「已完成」算结束、「暂缓」不参与；看板上找不到这个编号的不列。
 * Lark 行认它在 Lark 表里所在的列：哪几列算结束按列名认（KB3）；读不到 Lark 表、一列都认不出、读到的看板里没有这一行的不比，
 * 数出来（KB4）。返回：对不上的（未截断）、各比了几条、没比的各有几篇。
 */
export function statusMismatches(
  docs: readonly KnowledgeDocDto[],
  details: ReadonlyMap<string, DocDetails>,
  board: BoardStatuses,
  lark: LarkRowStatuses | null = null,
): {
  items: KnowledgeHealthStatusMismatch[];
  compared: number;
  larkSkipped: number;
  uncomparable: number;
  lark: NonNullable<KnowledgeHealthResponse["lark"]>;
  larkEndedColumns: string[];
  larkCompared: number;
  larkDoneRecognized: boolean;
  larkEndedConfigured: boolean;
  larkEndedMissing: string[];
} {
  const groups = new Map<string, KnowledgeDocDto[]>();
  const larkGroups = new Map<string, KnowledgeDocDto[]>();
  let uncomparable = 0;
  const add = (map: Map<string, KnowledgeDocDto[]>, key: string, doc: KnowledgeDocDto): void => {
    const group = map.get(key);
    if (group === undefined) map.set(key, [doc]);
    else group.push(doc);
  };
  for (const doc of requirementDocs(docs)) {
    if (requirementNumberOf(doc.requirementKey) !== null) add(groups, doc.requirementKey!, doc);
    else if (larkNumberOf(doc.requirementKey) !== null) add(larkGroups, doc.requirementKey!, doc);
    else uncomparable += 1;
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

  // Lark 行：一列都认不出时不比——不把所有行都当成没结束（KB3）。
  const larkDocs = [...larkGroups.values()].reduce((sum, group) => sum + group.length, 0);
  // 团队指定过哪几列算结束就只认指定的；没指定过按列名认（KB3）。
  const configured = lark?.endedColumns;
  const larkEndedColumns = lark === null ? [] : lark.columns.filter((name) => larkColumnLooksEnded(name, configured));
  // 团队指定的名字在表里找不到了（多半是在 Lark 里改了名）：那一列的行会按没结束算，单独带出来告诉人。
  const present = new Set((lark?.columns ?? []).map((name) => name.trim()));
  const larkEndedMissing = lark === null || configured === undefined ? [] : [...configured.done, ...configured.cancelled].filter((name) => !present.has(name));
  // 只认出取消、归档这类，没认出表示「做完了」的列：真正的完成列多半叫了个没认出的名字，这时「文档已结束而表里没结束」这一向不比。
  const larkDoneRecognized = lark !== null && lark.columns.some((name) => larkColumnEndKind(name, configured) === "done");
  const larkState = larkGroups.size === 0 ? "none" : lark === null ? "unavailable" : larkEndedColumns.length === 0 ? "unrecognized" : lark.complete ? "checked" : "partial";
  let larkSkipped = 0;
  let larkCompared = 0;
  if (larkState === "unavailable" || larkState === "unrecognized") {
    larkSkipped = larkDocs;
  } else if (lark !== null) {
    for (const [key, group] of larkGroups) {
      const column = lark.byNumber.get(larkNumberOf(key)!);
      if (column === undefined) {
        larkSkipped += group.length;
        continue;
      }
      larkCompared += 1;
      const basis = basisOf(group, details);
      const open = basis.filter((doc) => !isEndedStatus(doc.status));
      if (larkColumnLooksEnded(column, configured)) {
        for (const doc of open) items.push({ path: doc.path, title: doc.title, requirementKey: key, docStatus: doc.status, boardStatus: column ?? "", managedBy: "lark", kind: "board_completed" });
      } else if (open.length === 0 && larkDoneRecognized && larkEndedMissing.length === 0) {
        // 团队指定的列有找不到的（改了名）时这一向不比：改了名的那一列里已交付的需求会全被报成「表里还没结束」。
        const doc = basis[0]!;
        items.push({ path: doc.path, title: doc.title, requirementKey: key, docStatus: doc.status, boardStatus: column ?? "", managedBy: "lark", kind: "doc_ended" });
      }
    }
  }
  items.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return {
    items,
    compared,
    larkSkipped,
    uncomparable,
    lark: larkState,
    larkEndedColumns,
    larkCompared,
    larkDoneRecognized,
    larkEndedConfigured: configured !== undefined,
    larkEndedMissing,
  };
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
