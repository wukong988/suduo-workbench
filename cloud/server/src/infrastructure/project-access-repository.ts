import type { ProjectRole } from "@suduo/cloud-contracts";
import type { ProjectLocator } from "../application/access/route-access.js";
import type { Database } from "./database.js";

/**
 * 每种定位方式一条按主键的查询（技术设计 K2）：取出资源所属的项目，以及（Agent 任务与共享）Agent 的所有者。
 * `$1` 恒为路径里的资源 id。
 */
const LOCATOR_SQL: Record<ProjectLocator, string> = {
  project: "SELECT p.id AS project_id, NULL::uuid AS agent_owner_id FROM projects p WHERE p.id = $1",
  requirement: "SELECT r.project_id, NULL::uuid AS agent_owner_id FROM requirements r WHERE r.id = $1",
  room: "SELECT room.project_id, NULL::uuid AS agent_owner_id FROM rooms room WHERE room.id = $1",
  externalItem: "SELECT ei.project_id, NULL::uuid AS agent_owner_id FROM external_items ei WHERE ei.id = $1",
  artifactVersion: `
    SELECT r.project_id, NULL::uuid AS agent_owner_id
    FROM requirement_artifact_versions v
    JOIN requirements r ON r.id = v.requirement_id
    WHERE v.id = $1
  `,
  attachment: `
    SELECT r.project_id, NULL::uuid AS agent_owner_id
    FROM attachments a
    JOIN requirements r ON r.id = a.requirement_id
    WHERE a.id = $1
  `,
  commentFile: `
    SELECT r.project_id, NULL::uuid AS agent_owner_id
    FROM requirement_comment_files f
    JOIN requirements r ON r.id = f.requirement_id
    WHERE f.id = $1
  `,
  sharedItem: "SELECT si.project_id, NULL::uuid AS agent_owner_id FROM requirement_shared_items si WHERE si.id = $1",
  roomFile: `
    SELECT room.project_id, NULL::uuid AS agent_owner_id
    FROM room_files f
    JOIN rooms room ON room.id = f.room_id
    WHERE f.id = $1
  `,
  agentShare: `
    SELECT room.project_id, agent.owner_id AS agent_owner_id
    FROM agent_shares s
    JOIN rooms room ON room.id = s.room_id
    JOIN agents agent ON agent.id = s.agent_id
    WHERE s.id = $1
  `,
  sessionShare: `
    SELECT room.project_id, ss.owner_id AS agent_owner_id
    FROM session_shares ss
    JOIN rooms room ON room.id = ss.room_id
    WHERE ss.id = $1
  `,
  roomShareCard: `
    SELECT room.project_id, NULL::uuid AS agent_owner_id
    FROM room_share_cards sc
    JOIN rooms room ON room.id = sc.room_id
    WHERE sc.id = $1
  `,
  shareRequest: `
    SELECT room.project_id, NULL::uuid AS agent_owner_id
    FROM agent_share_requests sr
    JOIN rooms room ON room.id = sr.room_id
    WHERE sr.id = $1
  `,
  agentRun: `
    SELECT room.project_id, agent.owner_id AS agent_owner_id
    FROM agent_runs ar
    JOIN rooms room ON room.id = ar.room_id
    JOIN agents agent ON agent.id = ar.agent_id
    WHERE ar.id = $1
  `,
  changeProposal: `
    SELECT room.project_id, NULL::uuid AS agent_owner_id
    FROM room_change_proposals cp
    JOIN rooms room ON room.id = cp.room_id
    WHERE cp.id = $1
  `,
  // 已删除的运维账号与不存在相同（软删除后不能再改、不能再取凭据）。
  opsAccount: "SELECT a.project_id, NULL::uuid AS agent_owner_id FROM ops_accounts a WHERE a.id = $1 AND a.deleted_at IS NULL",
};

export interface ResolvedProjectAccess {
  projectId: string;
  /** 请求人在项目里的角色；不是成员为 null。 */
  role: ProjectRole | null;
  /** 资源是 Agent 任务 / 共享时，Agent 的所有者。 */
  agentOwnerId: string | null;
}

/** 访问守卫的查询：每次请求按数据库当下的状态判断（K4，移除、改角色立即生效）。 */
export class ProjectAccessRepository {
  constructor(private readonly database: Database) {}

  /** 资源所属的项目与请求人的角色；资源不存在为 null。 */
  async resolve(locator: ProjectLocator, resourceId: string, userId: string): Promise<ResolvedProjectAccess | null> {
    const result = await this.database.query<{ project_id: string; agent_owner_id: string | null; role: ProjectRole | null }>(
      `
        WITH target AS (${LOCATOR_SQL[locator]})
        SELECT target.project_id, target.agent_owner_id, pm.role
        FROM target
        LEFT JOIN project_members pm ON pm.project_id = target.project_id AND pm.user_id = $2
      `,
      [resourceId, userId],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return { projectId: row.project_id, role: row.role, agentOwnerId: row.agent_owner_id };
  }

  /** 这个人所在的全部项目（实时事件按连接过滤用）。 */
  async memberProjectIds(userId: string): Promise<Set<string>> {
    const result = await this.database.query<{ project_id: string }>(
      "SELECT project_id FROM project_members WHERE user_id = $1",
      [userId],
    );
    return new Set(result.rows.map((row) => row.project_id));
  }
}
