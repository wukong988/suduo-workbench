import {
  REQUIREMENTS_V2_SCHEMAS,
  type AddProjectMemberRequest,
  type UpdateProjectMemberRequest,
} from "@suduo/cloud-contracts";
import type { FastifyInstance } from "fastify";
import type { MembershipChange } from "../../application/access/membership-directory.js";
import { admin, member } from "../../application/access/route-access.js";
import type { MemberChangeOutcome, ProjectMemberService } from "../../application/project-member-service.js";
import type { RoomsModule } from "../../application/rooms/module.js";
import { projectAccess } from "../access-guard.js";
import { actorId, idSchema } from "../http-helpers.js";

export interface ProjectMemberRouteDependencies {
  members: ProjectMemberService;
  /** 离开项目的级联要推房间事件；没注册房间时没有级联。 */
  rooms?: RoomsModule;
  /** 成员身份变了（已提交）：更新实时事件的成员集合并推 `project.members_changed`。 */
  membersChanged(projectId: string, userId: string, change: MembershipChange | null): void;
}

/**
 * 项目成员（项目成员与角色 4.1，技术设计 4.2）：名单（成员）、添加 / 改角色（管理员）、移除（管理员）或退出（本人）。
 * 变动在事务提交后先推级联的房间事件（共享关闭、任务停止、系统消息），再推 `project.members_changed`。
 */
export function registerProjectMemberRoutes(server: FastifyInstance, dependencies: ProjectMemberRouteDependencies): void {
  const { members, rooms, membersChanged } = dependencies;

  const announce = async (projectId: string, userId: string, outcome: MemberChangeOutcome<unknown>) => {
    if (!outcome.changed) return;
    // 先改成员集合：被移出的人收不到之后的房间事件（共享关闭等只推给仍在项目里的人）。
    membersChanged(projectId, userId, outcome.membership);
    if (outcome.departure !== null && rooms !== undefined) {
      rooms.realtime.publishAll(await rooms.shares.departureEvents(outcome.departure));
    }
  };

  server.get<{ Params: { projectId: string } }>(
    "/v2/projects/:projectId/members",
    { config: member("project"), schema: { params: idSchema("projectId") } },
    async (request) => members.list(request.params.projectId),
  );

  // 已是成员时按改角色处理、回 200（合并，不报冲突）；新加入 201。
  server.post<{ Params: { projectId: string }; Body: AddProjectMemberRequest }>(
    "/v2/projects/:projectId/members",
    { config: admin("project"), schema: { params: idSchema("projectId"), body: REQUIREMENTS_V2_SCHEMAS.addProjectMember } },
    async (request, reply) => {
      const outcome = await members.add(actorId(request), request.params.projectId, request.body);
      await announce(request.params.projectId, request.body.userId, outcome);
      return reply.code(outcome.value.created ? 201 : 200).send(outcome.value.member);
    },
  );

  server.patch<{ Params: { projectId: string; userId: string }; Body: UpdateProjectMemberRequest }>(
    "/v2/projects/:projectId/members/:userId",
    {
      config: admin("project"),
      schema: { params: REQUIREMENTS_V2_SCHEMAS.projectMemberParams, body: REQUIREMENTS_V2_SCHEMAS.updateProjectMember },
    },
    async (request) => {
      const outcome = await members.updateRole(actorId(request), request.params.projectId, request.params.userId, request.body.role);
      await announce(request.params.projectId, request.params.userId, outcome);
      return outcome.value;
    },
  );

  // 移除别人要管理员（服务层判断，403）；`userId` 是自己时为退出，成员即可。
  server.delete<{ Params: { projectId: string; userId: string } }>(
    "/v2/projects/:projectId/members/:userId",
    { config: member("project"), schema: { params: REQUIREMENTS_V2_SCHEMAS.projectMemberParams } },
    async (request, reply) => {
      const outcome = await members.remove(
        actorId(request),
        projectAccess(request).role,
        request.params.projectId,
        request.params.userId,
      );
      await announce(request.params.projectId, request.params.userId, outcome);
      return reply.code(204).send();
    },
  );
}
