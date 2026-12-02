import type {
  AgentKind,
  RoomShareCardContent,
  RoomShareCardDto,
  RoomShareCardKind,
  RoomShareCardSummaryDto,
  UserSummaryDto,
} from "@suduo/cloud-contracts";
import type { Database, QueryExecutor } from "../database.js";
import { userJson } from "./sql.js";

export interface InsertRoomShareCardInput {
  id: string;
  roomId: string;
  messageId: string;
  kind: RoomShareCardKind;
  title: string;
  content: RoomShareCardContent;
  summary: string;
  sizeBytes: number;
  sessionLabel: string;
  agentKind: AgentKind;
  roundFrom: number;
  roundTo: number;
  publishedBy: string;
}

export interface RoomShareCardRecord {
  card: RoomShareCardDto;
  projectId: string;
}

export interface RoomShareCardLockRow {
  id: string;
  room_id: string;
  message_id: string;
  project_id: string;
  requirement_id: string | null;
  external_item_id: string | null;
  retracted_at: Date | null;
}

interface ShareCardSummaryRow {
  id: string;
  message_id: string;
  kind: RoomShareCardKind;
  title: string;
  session_label: string;
  agent_kind: AgentKind;
  round_from: number;
  round_to: number;
  summary: string;
  published_by_json: UserSummaryDto;
  retracted_at: Date | null;
  retracted_by_json: UserSummaryDto | null;
}

interface ShareCardDetailRow extends ShareCardSummaryRow {
  room_id: string;
  project_id: string;
  size_bytes: number;
  published_at: Date;
  content: RoomShareCardContent | null;
}

const SHARE_CARD_SUMMARY_COLUMNS = `
  sc.id, sc.message_id, sc.kind, sc.title, sc.session_label, sc.agent_kind,
  sc.round_from, sc.round_to, sc.summary, sc.retracted_at,
  ${userJson("sc.published_by")} AS published_by_json,
  ${userJson("sc.retracted_by")} AS retracted_by_json
`;

const SHARE_CARD_DETAIL_SELECT = `
  SELECT
    ${SHARE_CARD_SUMMARY_COLUMNS},
    sc.room_id, sc.size_bytes, sc.published_at, sc.content,
    r.project_id AS project_id
  FROM room_share_cards sc
  JOIN rooms r ON r.id = sc.room_id
`;

/** 讨论里的会话分享卡片仓储（迁移 025，技术设计 7.2）。 */
export class RoomShareCardRepository {
  constructor(private readonly database: Database) {}

  async insert(executor: QueryExecutor, input: InsertRoomShareCardInput): Promise<void> {
    await executor.query(
      `
        INSERT INTO room_share_cards (
          id, room_id, message_id, kind, title, content, summary, size_bytes,
          session_label, agent_kind, round_from, round_to, published_by
        ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13)
      `,
      [
        input.id,
        input.roomId,
        input.messageId,
        input.kind,
        input.title,
        JSON.stringify(input.content),
        input.summary,
        input.sizeBytes,
        input.sessionLabel,
        input.agentKind,
        input.roundFrom,
        input.roundTo,
        input.publishedBy,
      ],
    );
  }

  async findById(cardId: string, executor: QueryExecutor = this.database): Promise<RoomShareCardRecord | null> {
    const result = await executor.query<ShareCardDetailRow>(`${SHARE_CARD_DETAIL_SELECT} WHERE sc.id = $1`, [cardId]);
    const row = result.rows[0];
    return row === undefined ? null : { card: mapDetail(row), projectId: row.project_id };
  }

  async findByMessageId(messageId: string, executor: QueryExecutor = this.database): Promise<RoomShareCardRecord | null> {
    const result = await executor.query<ShareCardDetailRow>(`${SHARE_CARD_DETAIL_SELECT} WHERE sc.message_id = $1`, [
      messageId,
    ]);
    const row = result.rows[0];
    return row === undefined ? null : { card: mapDetail(row), projectId: row.project_id };
  }

  /** 批量取若干消息的分享卡片摘要（不读 content 全文），供 MessageRepository.hydrate 使用。 */
  async findSummariesByMessageIds(
    messageIds: readonly string[],
    executor: QueryExecutor = this.database,
  ): Promise<Map<string, RoomShareCardSummaryDto>> {
    if (messageIds.length === 0) return new Map();
    const result = await executor.query<ShareCardSummaryRow>(
      `SELECT ${SHARE_CARD_SUMMARY_COLUMNS} FROM room_share_cards sc WHERE sc.message_id = ANY($1::uuid[])`,
      [messageIds],
    );
    return new Map(result.rows.map((row) => [row.message_id, mapSummary(row)]));
  }

  /** 锁住卡片行（撤回串行化，并带出所属房间的审计归属）。 */
  async lock(executor: QueryExecutor, cardId: string): Promise<RoomShareCardLockRow | null> {
    const result = await executor.query<RoomShareCardLockRow>(
      `
        SELECT
          sc.id, sc.room_id, sc.message_id, sc.retracted_at,
          r.project_id, r.requirement_id, r.external_item_id
        FROM room_share_cards sc
        JOIN rooms r ON r.id = sc.room_id
        WHERE sc.id = $1
        FOR UPDATE OF sc
      `,
      [cardId],
    );
    return result.rows[0] ?? null;
  }

  /** 撤回：置空 content、清空 summary，记下撤回人与时间；已撤回时返回 false。 */
  async retract(executor: QueryExecutor, cardId: string, actorId: string): Promise<boolean> {
    const result = await executor.query(
      `
        UPDATE room_share_cards
        SET content = NULL, summary = '', retracted_at = clock_timestamp(), retracted_by = $2
        WHERE id = $1 AND retracted_at IS NULL
      `,
      [cardId, actorId],
    );
    return (result.rowCount ?? 0) > 0;
  }
}

export function mapShareCardSummary(row: ShareCardSummaryRow): RoomShareCardSummaryDto {
  return mapSummary(row);
}

function mapSummary(row: ShareCardSummaryRow): RoomShareCardSummaryDto {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    sessionLabel: row.session_label,
    agentKind: row.agent_kind,
    roundFrom: row.round_from,
    roundTo: row.round_to,
    summary: row.summary,
    publishedBy: row.published_by_json,
    retractedAt: row.retracted_at === null ? null : row.retracted_at.toISOString(),
    retractedBy: row.retracted_by_json,
  };
}

function mapDetail(row: ShareCardDetailRow): RoomShareCardDto {
  return {
    ...mapSummary(row),
    roomId: row.room_id,
    messageId: row.message_id,
    sizeBytes: row.size_bytes,
    publishedAt: row.published_at.toISOString(),
    content: row.content ?? null,
  };
}
