import type { DatabasePort } from "../database-port.js";
import {
  mapSession,
  type SessionRecord,
  type SessionRow,
} from "./session-repository.js";

export type SessionListView = "active" | "archived" | "all";
export type SessionListKind = "normal" | "room_task";

/** 键集游标：排序键（最后活动时间，无则创建时间）+ 会话 id。 */
export interface SessionListCursor {
  sortKey: number;
  id: string;
}

export interface SessionListEntry {
  session: SessionRecord;
  sortKey: number;
  project: {
    id: string;
    name: string;
    rootPath: string;
    state: "active" | "removed";
    remoteProjectId: string | null;
  };
  requirement: {
    remoteRequirementId: string;
    number: number | null;
    title: string | null;
  } | null;
  /** 从外部看板（Lark）的一行开的会话（迁移 028）；其余为 null。 */
  externalItem: {
    externalItemId: string;
    number: number | null;
    title: string | null;
    recordId: string;
    baseToken: string;
    tableId: string;
  } | null;
  lastMessage: { role: "user" | "assistant"; text: string } | null;
  /** 房间任务会话对应的房间话题；普通会话为 null。 */
  roomTask: {
    remoteProjectId: string;
    roomId: string;
    roomName: string;
    threadRootId: string;
    lastRunId: string | null;
  } | null;
}

interface SessionListRow extends SessionRow {
  sort_key: number;
  last_message_role: "user" | "assistant" | null;
  last_message_text: string | null;
  project_name: string;
  project_root_path: string;
  project_state: "active" | "removed";
  ref_remote_project_id: string | null;
  ref_remote_requirement_id: string | null;
  ref_requirement_number: number | null;
  ref_requirement_title: string | null;
  project_ref_remote_project_id: string | null;
  ext_external_item_id: string | null;
  ext_number: number | null;
  ext_title: string | null;
  ext_record_id: string | null;
  ext_base_token: string | null;
  ext_table_id: string | null;
  room_remote_project_id: string | null;
  room_id: string | null;
  room_name: string | null;
  room_thread_root_id: string | null;
  room_last_run_id: string | null;
}

const VIEW_STATES: Readonly<Record<SessionListView, readonly string[]>> = {
  active: ["starting", "active", "error"],
  archived: ["archived"],
  all: ["starting", "active", "error", "archived"],
};

/**
 * 跨项目会话列表的只读查询：一次 SQL 把会话、项目、需求快照、所属项目与预览列拼好，
 * 不扫事件表。排序 = COALESCE(last_activity_at, created_at) DESC, id ASC，与游标一致。
 */
export class SessionListRepository {
  constructor(private readonly database: DatabasePort) {}

  listPage(input: {
    view: SessionListView;
    /** 缺省 normal：普通列表不出现房间任务会话。 */
    kind?: SessionListKind;
    /** 只列这个远程项目的会话；缺省 / null 不按项目过滤。 */
    remoteProjectId?: string | null;
    after: SessionListCursor | null;
    limit: number;
  }): SessionListEntry[] {
    const states = JSON.stringify(VIEW_STATES[input.view]);
    const kind = input.kind ?? "normal";
    const remoteProjectId = input.remoteProjectId ?? null;
    const statement = this.database.prepare(
      sessionListSql(input.after !== null, remoteProjectId !== null),
    );
    const rows = statement.all<SessionListRow>({
      states,
      kind,
      limit: input.limit,
      ...(remoteProjectId === null ? {} : { remoteProjectId }),
      ...(input.after === null ? {} : { afterKey: input.after.sortKey, afterId: input.after.id }),
    });
    return rows.map(toEntry);
  }

  /**
   * 看板候选（进行中看板与会话完成提醒）：未归档的普通会话里，最近活动不早于 since 的，加上 ids 里指定的（在跑 / 等你确认 / 未读）。
   * 不分页，最多 limit 条，最近活动的在前。
   */
  listDeskCandidates(input: { since: number; ids: readonly string[]; limit: number }): SessionListEntry[] {
    const rows = this.database
      .prepare(
        [
          SESSION_LIST_SELECT,
          "WHERE s.state IN ('starting', 'active', 'error') AND s.kind = 'normal'",
          "AND (COALESCE(s.last_activity_at, s.created_at) >= @since OR s.id IN (SELECT value FROM json_each(@ids)))",
          "ORDER BY COALESCE(s.last_activity_at, s.created_at) DESC, s.id ASC",
          "LIMIT @limit",
        ].join(" "),
      )
      .all<SessionListRow>({ since: input.since, ids: JSON.stringify(input.ids), limit: input.limit });
    return rows.map(toEntry);
  }

  /** 按 id 取（看板单项更新用）；归档、删除的、房间任务会话不返回。 */
  listActiveByIds(ids: readonly string[]): SessionListEntry[] {
    if (ids.length === 0) return [];
    const rows = this.database
      .prepare(
        [
          SESSION_LIST_SELECT,
          "WHERE s.state IN ('starting', 'active', 'error') AND s.kind = 'normal'",
          "AND s.id IN (SELECT value FROM json_each(@ids))",
        ].join(" "),
      )
      .all<SessionListRow>({ ids: JSON.stringify(ids) });
    return rows.map(toEntry);
  }
}

function toEntry(row: SessionListRow): SessionListEntry {
  return {
    session: mapSession(row),
    sortKey: row.sort_key,
    project: {
      id: row.project_id,
      name: row.project_name,
      rootPath: row.project_root_path,
      state: row.project_state,
      remoteProjectId: row.ref_remote_project_id ?? row.project_ref_remote_project_id,
    },
    requirement:
      row.ref_remote_requirement_id === null
        ? null
        : {
            remoteRequirementId: row.ref_remote_requirement_id,
            number: row.ref_requirement_number,
            title: row.ref_requirement_title,
          },
    externalItem:
      row.ext_external_item_id === null
        ? null
        : {
            externalItemId: row.ext_external_item_id,
            number: row.ext_number,
            title: row.ext_title === null || row.ext_title === "" ? null : row.ext_title,
            recordId: row.ext_record_id ?? "",
            baseToken: row.ext_base_token ?? "",
            tableId: row.ext_table_id ?? "",
          },
    lastMessage:
      row.last_message_role === null || row.last_message_text === null
        ? null
        : { role: row.last_message_role, text: row.last_message_text },
    roomTask:
      row.room_id === null || row.room_thread_root_id === null
        ? null
        : {
            remoteProjectId: row.room_remote_project_id ?? "",
            roomId: row.room_id,
            roomName: row.room_name ?? "",
            threadRootId: row.room_thread_root_id,
            lastRunId: row.room_last_run_id,
          },
  };
}

/** 列表与看板共用的 SELECT（会话、项目、需求 / 外部条目快照、所属项目、房间任务）。 */
const SESSION_LIST_SELECT = [
  "SELECT s.*, COALESCE(s.last_activity_at, s.created_at) AS sort_key,",
  "p.name AS project_name, p.root_path AS project_root_path, p.state AS project_state,",
  "r.remote_project_id AS ref_remote_project_id,",
  "r.remote_requirement_id AS ref_remote_requirement_id,",
  "r.requirement_number AS ref_requirement_number,",
  "r.requirement_title AS ref_requirement_title,",
  "ps.remote_project_id AS project_ref_remote_project_id,",
  "ex.external_item_id AS ext_external_item_id, ex.external_item_number AS ext_number, ex.title_snapshot AS ext_title,",
  "ex.record_id AS ext_record_id, ex.base_token AS ext_base_token, ex.table_id AS ext_table_id,",
  "rt.remote_project_id AS room_remote_project_id, rt.room_id AS room_id, rt.room_name AS room_name,",
  "rt.thread_root_id AS room_thread_root_id, rt.last_run_id AS room_last_run_id",
  "FROM sessions s",
  "JOIN projects p ON p.id = s.project_id",
  "LEFT JOIN v2_requirement_session_refs r ON r.session_id = s.id",
  "LEFT JOIN v2_project_session_refs ps ON ps.session_id = s.id",
  "LEFT JOIN v2_external_session_refs ex ON ex.session_id = s.id",
  "LEFT JOIN room_task_sessions rt ON rt.session_id = s.id",
].join(" ");

/**
 * 列表 SQL。有游标时先用范围条件让 idx_sessions_list_recent 直接定位到游标处
 * （SEARCH 而不是从索引头 SCAN），再在同刻内按 id 决胜；排序与游标比较口径一致。
 * 按远程项目过滤时，会话所属项目 = 房间任务的房间项目 → 需求会话的需求项目 → 项目会话建时记下的项目
 * （迁移 018 起不再按代码目录关联反查：一个目录可关联多个项目，换服务器后旧关联也还在）。
 */
export function sessionListSql(withCursor: boolean, withRemoteProject = false): string {
  return [
    SESSION_LIST_SELECT,
    "WHERE s.state IN (SELECT value FROM json_each(@states))",
    "AND s.kind = @kind",
    ...(withRemoteProject
      ? ["AND COALESCE(rt.remote_project_id, r.remote_project_id, ps.remote_project_id) = @remoteProjectId"]
      : []),
    ...(withCursor
      ? [
          "AND COALESCE(s.last_activity_at, s.created_at) <= @afterKey",
          "AND (COALESCE(s.last_activity_at, s.created_at) < @afterKey OR s.id > @afterId)",
        ]
      : []),
    "ORDER BY COALESCE(s.last_activity_at, s.created_at) DESC, s.id ASC",
    "LIMIT @limit",
  ].join(" ");
}
