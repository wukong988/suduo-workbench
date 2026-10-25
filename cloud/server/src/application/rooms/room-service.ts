import { randomUUID } from "node:crypto";
import {
  formatExternalItemNumber,
  formatRequirementNumber,
  type AddRoomMembersRequest,
  type CreateExternalItemRoomRequest,
  type CreateRequirementRoomRequest,
  type ExternalSource,
  type ListRoomMembersResponse,
  type ListRoomsResponse,
  type MarkRoomReadRequest,
  type RoomDto,
  type RoomViewerStateDto,
  type RoomAuditAction,
  type RoomListTarget,
  type UpdateRoomRequest,
} from "@suduo/cloud-contracts";
import { insertAuditLog } from "../../infrastructure/audit-log.js";
import type { Database, QueryExecutor } from "../../infrastructure/database.js";
import type { RoomRef, RoomRepository } from "../../infrastructure/rooms/room-repository.js";
import { stripNul } from "../../infrastructure/rooms/sql.js";
import { ApplicationError, notFound } from "../errors.js";
import { roomEvent, type WithEvents } from "./events.js";

/**
 * 房间、成员、已读（模块「房间」）。
 * 房间对项目成员可见可加入（项目成员与角色 4.5，访问由路由声明判断），不做房间级权限；讨论成员只决定未读、提醒与 @ 候选（需求 R1）。
 * 拉进讨论的人必须是项目成员（422 `ROOM_MEMBER_NOT_IN_PROJECT`，K8）。
 */
export class RoomService {
  constructor(
    private readonly database: Database,
    private readonly rooms: RoomRepository,
  ) {}

  /**
   * 项目的房间：先惰性建默认房间（合并，不重复），再列出默认房间 + 需求房间（`targets` 缺省 requirement，老客户端照旧）；
   * 新客户端传 all 一并拿到外部讨论（X5，R14）。
   */
  async listProjectRooms(viewerId: string, projectId: string, targets: RoomListTarget = "requirement"): Promise<ListRoomsResponse> {
    if (!(await this.rooms.ensureDefaultRoom(projectId))) throw notFound("Project");
    return { items: await this.rooms.listProjectRooms(projectId, viewerId, targets) };
  }

  /** 外部条目上的讨论（X5）；外部条目不在为 404。 */
  async listExternalItemRooms(viewerId: string, externalItemId: string): Promise<ListRoomsResponse> {
    await this.requireExternalItem(this.database, externalItemId);
    return { items: await this.rooms.listExternalItemRooms(externalItemId, viewerId) };
  }

  async listRequirementRooms(viewerId: string, requirementId: string): Promise<ListRoomsResponse> {
    await this.requireRequirement(this.database, requirementId);
    return { items: await this.rooms.listRequirementRooms(requirementId, viewerId) };
  }

  get(viewerId: string, roomId: string): Promise<RoomDto> {
    return this.rooms.getRoom(roomId, viewerId);
  }

  /** 新建需求房间：初始成员 = 创建人 + 需求负责人 + 需求创建人 + memberIds。 */
  async createRequirementRoom(
    actorId: string,
    requirementId: string,
    request: CreateRequirementRoomRequest,
  ): Promise<WithEvents<RoomDto>> {
    const room = await this.database.transaction(async (client) => {
      const requirement = await this.requireRequirement(client, requirementId);
      const extraMembers = request.memberIds ?? [];
      await this.assertUsersExist(client, extraMembers, "memberIds");
      await this.assertProjectMembers(client, requirement.projectId, extraMembers, "memberIds");
      // 缺省名（英文兜底，与前端英文字典的 createDialog.defaultName 一致）：前端总会传按界面语言生成的名字，只有直接调接口不带 name 时才用到。
      const name = request.name === undefined ? `${formatRequirementNumber(requirement.number)} room` : roomName(request.name);
      const id = randomUUID();
      await this.rooms.insertRequirementRoom(client, {
        id,
        projectId: requirement.projectId,
        requirementId,
        name,
        createdBy: actorId,
      });
      // 负责人、需求创建人已不在项目里时不自动拉进来（负责人不自动清空，需求 4.6）。
      const automatic = [requirement.assigneeId, requirement.createdBy].filter((value): value is string => value !== null);
      const automaticMembers = await this.rooms.projectMemberIds(client, requirement.projectId, automatic);
      const memberIds = [actorId, ...automatic.filter((id) => automaticMembers.has(id)), ...extraMembers];
      await this.rooms.addMembers(client, id, memberIds);
      await insertAuditLog(client, {
        actorId,
        projectId: requirement.projectId,
        requirementId,
        resourceType: "room",
        resourceId: id,
        action: "room.created",
        before: null,
        after: {
          kind: "requirement",
          name,
          requirementId,
          archived: false,
          memberIds: [...new Set(memberIds)].sort(),
        },
      });
      return this.rooms.getRoom(id, actorId, client);
    });
    return { value: room, events: [roomEvent.changed(room)] };
  }

  /**
   * 在外部条目（锚点）上建讨论（需求看板接入 Lark X5，需求 4.7）：初始成员 = 创建人 + memberIds。外部的负责人对不上
   * SuDuo 账号，不自动拉人。外部条目由本机先建立或合并好（第一次在这一行下建讨论时，R7）。项目归档不挡（ADR-0004）。
   */
  async createExternalItemRoom(
    actorId: string,
    externalItemId: string,
    request: CreateExternalItemRoomRequest,
  ): Promise<WithEvents<RoomDto>> {
    const room = await this.database.transaction(async (client) => {
      const item = await this.requireExternalItem(client, externalItemId);
      const extraMembers = request.memberIds ?? [];
      await this.assertUsersExist(client, extraMembers, "memberIds");
      await this.assertProjectMembers(client, item.projectId, extraMembers, "memberIds");
      // 缺省名（英文兜底，与前端英文字典的 larkRooms.defaultName 一致）：前端总会传按界面语言生成的名字。
      const name = request.name === undefined ? defaultExternalRoomName(item) : roomName(request.name);
      const id = randomUUID();
      await this.rooms.insertExternalItemRoom(client, {
        id,
        projectId: item.projectId,
        externalItemId,
        name,
        createdBy: actorId,
      });
      const memberIds = [actorId, ...extraMembers];
      await this.rooms.addMembers(client, id, memberIds);
      await insertAuditLog(client, {
        actorId,
        projectId: item.projectId,
        requirementId: null,
        externalItemId,
        resourceType: "room",
        resourceId: id,
        action: "room.created",
        before: null,
        after: {
          kind: "external",
          name,
          externalItemId,
          archived: false,
          memberIds: [...new Set(memberIds)].sort(),
        },
      });
      return this.rooms.getRoom(id, actorId, client);
    });
    return { value: room, events: [roomEvent.changed(room)] };
  }

  /**
   * 改名 / 归档：后写生效，不按版本拒绝（ADR-0004，人可自行改回）。
   * 默认房间名称跟随项目，改名是输入错误（400）。没有实际变化时不写审计、不推送。
   */
  async update(actorId: string, roomId: string, request: UpdateRoomRequest): Promise<WithEvents<RoomDto>> {
    const result = await this.database.transaction(async (client) => {
      const before = await this.rooms.lock(client, roomId);
      const actions: Array<{ action: RoomAuditAction; after: Record<string, unknown> }> = [];
      let current = roomAudit(before);
      if (request.name !== undefined) {
        if (before.kind === "project_default") {
          throw new ApplicationError(400, "VALIDATION_ERROR", "The project room is named after its project and can't be renamed", {
            field: "name",
          });
        }
        const name = roomName(request.name);
        if (name !== before.name) {
          await this.rooms.rename(client, roomId, name);
          current = { ...current, name };
          actions.push({ action: "room.renamed", after: current });
        }
      }
      if (request.archived !== undefined && request.archived !== (before.archivedAt !== null)) {
        await this.rooms.setArchived(client, roomId, request.archived);
        current = { ...current, archived: request.archived };
        actions.push({ action: request.archived ? "room.archived" : "room.restored", after: current });
      }
      let previous = roomAudit(before);
      for (const entry of actions) {
        await insertAuditLog(client, {
          actorId,
          projectId: before.projectId,
          requirementId: before.requirementId,
          externalItemId: before.externalItemId,
          resourceType: "room",
          resourceId: roomId,
          action: entry.action,
          before: previous,
          after: entry.after,
        });
        previous = entry.after;
      }
      return { room: await this.rooms.getRoom(roomId, actorId, client), changed: actions.length > 0 };
    });
    return { value: result.room, events: result.changed ? [roomEvent.changed(result.room)] : [] };
  }

  async listMembers(roomId: string): Promise<ListRoomMembersResponse> {
    const room = await this.rooms.requireRef(roomId);
    return { items: await this.rooms.listMembers(room) };
  }

  /**
   * 加入或拉人（缺省 = 自己加入）。已是成员的跳过（合并）。只能拉项目成员（422，K8）。
   * 默认房间的成员是隐式的项目成员，不需要加，直接返回成员列表。
   */
  async addMembers(
    actorId: string,
    roomId: string,
    request: AddRoomMembersRequest,
  ): Promise<WithEvents<ListRoomMembersResponse>> {
    const userIds = request.userIds === undefined || request.userIds.length === 0 ? [actorId] : request.userIds;
    const { room, added } = await this.database.transaction(async (client) => {
      const room = await this.rooms.requireRef(roomId, client);
      if (room.kind === "project_default") return { room, added: [] as string[] };
      await this.assertUsersExist(client, userIds, "userIds");
      await this.assertProjectMembers(client, room.projectId, userIds, "userIds");
      return { room, added: await this.rooms.addMembers(client, roomId, userIds) };
    });
    const members = { items: await this.rooms.listMembers(room) };
    if (added.length === 0) return { value: members, events: [] };
    const dto = await this.rooms.getRoom(roomId, null);
    return { value: members, events: [roomEvent.members(dto)] };
  }

  /**
   * 记已读：只前进，回退请求按「已读位置不变」处理，不报错。
   * 需求房间不是成员时不记（成员才有未读），返回的 viewer.joined=false。
   */
  async markRead(viewerId: string, roomId: string, request: MarkRoomReadRequest): Promise<RoomViewerStateDto> {
    const room = await this.rooms.requireRef(roomId);
    await this.rooms.recordRead(this.database, room, viewerId, request.upToSeq);
    return (await this.rooms.getRoom(roomId, viewerId)).viewer;
  }

  private async requireRequirement(
    executor: QueryExecutor,
    requirementId: string,
  ): Promise<{ projectId: string; number: number; createdBy: string; assigneeId: string | null }> {
    const result = await executor.query<{
      project_id: string;
      number: number;
      created_by: string;
      assignee_id: string | null;
    }>(
      "SELECT project_id, number, created_by, assignee_id FROM requirements WHERE id = $1",
      [requirementId],
    );
    const row = result.rows[0];
    if (row === undefined) throw notFound("Requirement");
    return {
      projectId: row.project_id,
      number: row.number,
      createdBy: row.created_by,
      assigneeId: row.assignee_id,
    };
  }

  private async requireExternalItem(
    executor: QueryExecutor,
    externalItemId: string,
  ): Promise<{ projectId: string; number: number; title: string; source: ExternalSource }> {
    const result = await executor.query<{ project_id: string; number: number; title_snapshot: string; source: ExternalSource }>(
      "SELECT project_id, number, title_snapshot, source FROM external_items WHERE id = $1",
      [externalItemId],
    );
    const row = result.rows[0];
    if (row === undefined) throw notFound("External item");
    return { projectId: row.project_id, number: row.number, title: row.title_snapshot, source: row.source };
  }

  /**
   * 拉进讨论的人必须是项目成员（项目成员与角色 K8，需求 4.5）：不是成员 422 `ROOM_MEMBER_NOT_IN_PROJECT`，列出是谁。
   * 访问控制（ADR-0024：讨论只对项目成员开放），不是并发守卫。
   */
  private async assertProjectMembers(executor: QueryExecutor, projectId: string, userIds: readonly string[], field: string): Promise<void> {
    const members = await this.rooms.projectMemberIds(executor, projectId, userIds);
    const outside = [...new Set(userIds)].filter((id) => !members.has(id));
    if (outside.length > 0) {
      throw new ApplicationError(422, "ROOM_MEMBER_NOT_IN_PROJECT", "Only project members can be added to this discussion", {
        field,
        userIds: outside,
      });
    }
  }

  /** 引用的用户必须存在：输入校验（400），不是并发守卫。 */
  private async assertUsersExist(executor: QueryExecutor, userIds: readonly string[], field: string): Promise<void> {
    const existing = await this.rooms.existingUserIds(executor, userIds);
    const missing = [...new Set(userIds)].filter((id) => !existing.has(id));
    if (missing.length > 0) {
      throw new ApplicationError(400, "VALIDATION_ERROR", "User not found", { field, userIds: missing });
    }
  }
}

/** 房间名：去掉 NUL（PostgreSQL 不收，见 stripNul）与首尾空白后 1 到 120 个字。 */
function roomName(raw: string): string {
  const name = stripNul(raw).trim();
  if (name === "" || Array.from(name).length > 120) {
    throw new ApplicationError(400, "VALIDATION_ERROR", "Room name must be 1 to 120 characters", { field: "name" });
  }
  return name;
}

function roomAudit(room: RoomRef): Record<string, unknown> {
  return {
    kind: room.kind,
    name: room.name,
    requirementId: room.requirementId,
    ...(room.externalItemId === null ? {} : { externalItemId: room.externalItemId }),
    archived: room.archivedAt !== null,
  };
}

/** 外部讨论的英文兜底名「<标题> room」：标题为空时用短代号；标题过长时截断，整名不超过 120 字。 */
function defaultExternalRoomName(item: { number: number; title: string; source: ExternalSource }): string {
  const suffix = " room";
  const title = item.title.replace(/\s+/gu, " ").trim();
  const base = title === "" ? formatExternalItemNumber(item.source, item.number) : title;
  const characters = Array.from(base);
  const max = 120 - suffix.length;
  return (characters.length > max ? characters.slice(0, max - 1).join("") + "…" : base) + suffix;
}
