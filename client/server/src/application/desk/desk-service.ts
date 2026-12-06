import type { AttentionItemKind, DeskItemDto, DeskNeedDto, Locale, SessionMarkDto } from "@suduo/client-contracts";
import type { EventRepository } from "../../infrastructure/db/repositories/event-repository.js";
import type { SessionListRepository } from "../../infrastructure/db/repositories/session-list-repository.js";
import type { SessionMarkRepository } from "../../infrastructure/db/repositories/session-mark-repository.js";
import type { SessionReadRepository } from "../../infrastructure/db/repositories/session-read-repository.js";
import type { AttentionService } from "../attention/attention-service.js";
import type { SessionListService } from "../session-list-service.js";
import { reduceSessionRunStatuses } from "../session-run-status-reducer.js";

/** 候选：最近活动在这个时间之内的（前端再按「今天」分列）。 */
const CANDIDATE_WINDOW_MS = 48 * 60 * 60_000;
/** 候选最多取多少个会话（含子会话）。 */
const CANDIDATE_LIMIT = 500;
/** 归到会话卡片上的「需要我」种类（讨论里 @ 我、改动提案不属于某个会话）。 */
const SESSION_NEED_KINDS: ReadonlySet<AttentionItemKind> = new Set(["approval", "failed_turn", "delegation_verdict", "review"]);

export interface DeskServiceDependencies {
  list: Pick<SessionListRepository, "listDeskCandidates" | "listActiveByIds">;
  sessionList: Pick<SessionListService, "buildItems">;
  events: Pick<EventRepository, "listRunStatusEventsForSessions">;
  reads: Pick<SessionReadRepository, "unreadIds" | "deskRootOf" | "foldedTree">;
  attention: Pick<AttentionService, "list">;
  marks: Pick<SessionMarkRepository, "list">;
  now?: () => number;
}

/**
 * 「进行中」看板的数据（进行中看板与会话完成提醒 §4.3）：看板会话 = 委派 / 评审子会话收进上级。
 * 只给事实（在跑、需要我、未读、标记与备注、最近活动），分到哪一列由前端按「今天」算。只读。
 */
export class DeskService {
  constructor(private readonly deps: DeskServiceDependencies) {}

  list(locale: Locale): DeskItemDto[] {
    const now = (this.deps.now ?? Date.now)();
    const needs = this.sessionNeeds(locale);
    const candidates = this.deps.list.listDeskCandidates({
      since: now - CANDIDATE_WINDOW_MS,
      ids: [...new Set([...this.deps.reads.unreadIds(), ...needs.map((need) => need.sessionId)])],
      limit: CANDIDATE_LIMIT,
    });
    const roots = new Set<string>();
    for (const entry of candidates) {
      const relation = entry.session.relation;
      roots.add(relation === "delegate" || relation === "review" ? this.deps.reads.deskRootOf(entry.session.id) : entry.session.id);
    }
    return this.build([...roots], needs, locale);
  }

  /** 某个会话所在的看板会话的最新一项；看板会话已归档、删除（或是房间任务会话）时为 null。 */
  item(sessionId: string, locale: Locale): DeskItemDto | null {
    const root = this.deps.reads.deskRootOf(sessionId);
    return this.build([root], this.sessionNeeds(locale), locale)[0] ?? null;
  }

  private build(roots: readonly string[], needs: readonly DeskNeedDto[], locale: Locale): DeskItemDto[] {
    const entries = this.deps.list.listActiveByIds(roots);
    if (entries.length === 0) return [];
    const trees = new Map(entries.map((entry) => [entry.session.id, this.deps.reads.foldedTree(entry.session.id)] as const));
    const rootOf = new Map<string, string>();
    for (const [root, ids] of trees) for (const id of ids) rootOf.set(id, root);
    const allIds = [...rootOf.keys()];
    const runStatuses = reduceSessionRunStatuses(allIds, this.deps.events.listRunStatusEventsForSessions(allIds));
    const needsByRoot = new Map<string, DeskNeedDto[]>();
    for (const need of needs) {
      const root = rootOf.get(need.sessionId);
      if (root === undefined) continue;
      const list = needsByRoot.get(root) ?? [];
      list.push(need);
      needsByRoot.set(root, list);
    }
    const marks = new Map<string, SessionMarkDto>();
    for (const mark of this.deps.marks.list()) if (mark.kind === "session") marks.set(mark.targetId, mark);
    const items = this.deps.sessionList.buildItems(entries, locale, runStatuses);
    return items.map((session): DeskItemDto => {
      let treeRunning = false;
      let treeRunningSince: number | null = null;
      for (const id of trees.get(session.id) ?? [session.id]) {
        const status = runStatuses.get(id);
        if (status === undefined || (!status.running && status.backgroundTaskCount === 0)) continue;
        treeRunning = true;
        if (status.runningSince !== null && (treeRunningSince === null || status.runningSince < treeRunningSince)) {
          treeRunningSince = status.runningSince;
        }
      }
      const note = marks.get(session.id)?.note ?? null;
      const lines = note === null ? [] : note.split("\n").map((line) => line.trim()).filter((line) => line !== "");
      return {
        session,
        treeRunning,
        treeRunningSince,
        needs: (needsByRoot.get(session.id) ?? []).sort((a, b) => a.createdAt - b.createdAt),
        mark: {
          mark: marks.get(session.id)?.mark ?? null,
          noteFirstLine: lines[0] ?? null,
          noteHasMore: lines.length > 1,
        },
      };
    });
  }

  private sessionNeeds(locale: Locale): DeskNeedDto[] {
    const result: DeskNeedDto[] = [];
    for (const item of this.deps.attention.list(locale).items) {
      if (item.sessionId === undefined || !SESSION_NEED_KINDS.has(item.kind)) continue;
      result.push({ id: item.id, kind: item.kind, summary: item.summary, createdAt: item.createdAt, sessionId: item.sessionId });
    }
    return result;
  }
}
