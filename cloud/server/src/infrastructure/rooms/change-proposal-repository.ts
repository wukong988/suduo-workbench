import type {
  ChangeProposalDecision,
  ChangeProposalDecisionDto,
  ChangeProposalDto,
  ChangeProposalFieldDto,
  ChangeProposalOperation,
  ChangeProposalResultDto,
  ExternalUserDto,
  RoomKind,
} from "@suduo/cloud-contracts";
import { changeProposalStatus } from "@suduo/cloud-contracts";
import type { Database, QueryExecutor } from "../database.js";
import { agentJson, isoTimestamp, mapAgent, toAgentSummary, type AgentJson } from "./sql.js";

/** 建提案前核对用：任务、它所在的房间与 Agent 的所有者。 */
export interface ProposalRunContext {
  runId: string;
  roomId: string;
  roomKind: RoomKind;
  projectId: string;
  externalItemId: string | null;
  agentId: string;
  ownerId: string;
  threadRootId: string;
}

/** 提案 + 推送、审计与系统消息要用的归属信息。 */
export interface ProposalRecord {
  proposal: ChangeProposalDto;
  projectId: string;
  /** 提出这条提案的任务所在的话题（系统消息发在这个话题里）。 */
  threadRootId: string;
}

interface ProposalRow {
  id: string;
  room_id: string;
  run_id: string;
  external_item_id: string;
  operation: ChangeProposalOperation;
  record_id: string | null;
  title: string;
  payload: ChangeProposalFieldDto[];
  validated: boolean;
  created_at: Date;
  reply_message_id: string | null;
  thread_root_id: string;
  project_id: string;
  agent_json: AgentJson;
  decisions_json: ChangeProposalDecisionDto[] | null;
}

const PROPOSAL_SELECT = `
  SELECT
    p.id, p.room_id, p.run_id, p.external_item_id, p.operation, p.record_id, p.title, p.payload, p.validated, p.created_at,
    ar.reply_message_id, ar.thread_root_id,
    r.project_id,
    ${agentJson("p.proposed_by_agent_id")} AS agent_json,
    (
      SELECT json_agg(
        json_build_object(
          'id', d.id,
          'proposalId', d.proposal_id,
          'decision', d.decision,
          'decidedBy', json_build_object('id', du.id, 'displayName', du.display_name),
          'larkUser', d.lark_user,
          'result', d.result,
          'createdAt', ${isoTimestamp("d.created_at")}
        )
        ORDER BY d.created_at, d.id
      )
      FROM room_change_proposal_decisions d
      JOIN users du ON du.id = d.decided_by
      WHERE d.proposal_id = p.id
    ) AS decisions_json
  FROM room_change_proposals p
  JOIN agent_runs ar ON ar.id = p.run_id
  JOIN rooms r ON r.id = p.room_id
`;

/** 讨论里最多列出多少条提案（最近的）。 */
const LIST_LIMIT = 500;

/**
 * 讨论里的改动提案（迁移 020，技术设计 6.1 / K7）：提案本体只插不改；决定只追加。审计与系统消息由服务在同一事务里写。
 */
export class ChangeProposalRepository {
  constructor(private readonly database: Database) {}

  async runContext(executor: QueryExecutor, runId: string): Promise<ProposalRunContext | null> {
    const result = await executor.query<{
      id: string;
      room_id: string;
      kind: RoomKind;
      project_id: string;
      external_item_id: string | null;
      agent_id: string;
      owner_id: string;
      thread_root_id: string;
    }>(
      `
        SELECT ar.id, ar.room_id, r.kind, r.project_id, r.external_item_id, ar.agent_id, a.owner_id, ar.thread_root_id
        FROM agent_runs ar
        JOIN rooms r ON r.id = ar.room_id
        JOIN agents a ON a.id = ar.agent_id
        WHERE ar.id = $1
      `,
      [runId],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      runId: row.id,
      roomId: row.room_id,
      roomKind: row.kind,
      projectId: row.project_id,
      externalItemId: row.external_item_id,
      agentId: row.agent_id,
      ownerId: row.owner_id,
      threadRootId: row.thread_root_id,
    };
  }

  async insert(
    executor: QueryExecutor,
    input: {
      id: string;
      roomId: string;
      runId: string;
      externalItemId: string;
      agentId: string;
      operation: ChangeProposalOperation;
      recordId: string | null;
      title: string;
      fields: ChangeProposalFieldDto[];
      validated: boolean;
    },
  ): Promise<void> {
    await executor.query(
      `
        INSERT INTO room_change_proposals (
          id, room_id, run_id, external_item_id, proposed_by_agent_id, operation, record_id, title, payload, validated
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
      `,
      [
        input.id,
        input.roomId,
        input.runId,
        input.externalItemId,
        input.agentId,
        input.operation,
        input.recordId,
        input.title,
        JSON.stringify(input.fields),
        input.validated,
      ],
    );
  }

  async insertDecision(
    executor: QueryExecutor,
    input: {
      id: string;
      proposalId: string;
      decision: ChangeProposalDecision;
      decidedBy: string;
      larkUser: ExternalUserDto | null;
      result: ChangeProposalResultDto | null;
    },
  ): Promise<void> {
    await executor.query(
      `
        INSERT INTO room_change_proposal_decisions (id, proposal_id, decision, decided_by, lark_user, result)
        VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)
      `,
      [
        input.id,
        input.proposalId,
        input.decision,
        input.decidedBy,
        input.larkUser === null ? null : JSON.stringify(input.larkUser),
        input.result === null ? null : JSON.stringify(input.result),
      ],
    );
  }

  async find(id: string, executor: QueryExecutor = this.database): Promise<ProposalRecord | null> {
    const result = await executor.query<ProposalRow>(`${PROPOSAL_SELECT} WHERE p.id = $1`, [id]);
    const row = result.rows[0];
    return row === undefined ? null : mapRecord(row);
  }

  /** 讨论里的提案，按提出的先后（最近 500 条）。 */
  async listByRoom(roomId: string): Promise<ChangeProposalDto[]> {
    const result = await this.database.query<ProposalRow>(
      `
        SELECT * FROM (
          ${PROPOSAL_SELECT}
          WHERE p.room_id = $1
          ORDER BY p.created_at DESC, p.id DESC
          LIMIT $2
        ) recent
        ORDER BY recent.created_at ASC, recent.id ASC
      `,
      [roomId, LIST_LIMIT],
    );
    return result.rows.map((row) => mapRecord(row).proposal);
  }

  async userName(executor: QueryExecutor, userId: string): Promise<string> {
    const result = await executor.query<{ display_name: string }>("SELECT display_name FROM users WHERE id = $1", [userId]);
    return result.rows[0]?.display_name ?? "";
  }
}

function mapRecord(row: ProposalRow): ProposalRecord {
  const decisions = row.decisions_json ?? [];
  return {
    projectId: row.project_id,
    threadRootId: row.thread_root_id,
    proposal: {
      id: row.id,
      roomId: row.room_id,
      runId: row.run_id,
      replyMessageId: row.reply_message_id,
      externalItemId: row.external_item_id,
      agent: toAgentSummary(mapAgent(row.agent_json)),
      operation: row.operation,
      recordId: row.record_id,
      title: row.title,
      fields: Array.isArray(row.payload) ? row.payload : [],
      validated: row.validated,
      createdAt: row.created_at.toISOString(),
      status: changeProposalStatus(decisions),
      decisions,
    },
  };
}
