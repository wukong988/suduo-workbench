import {
  REQUIREMENTS_V2_SCHEMAS,
  type EnsureExternalItemRequest,
  type ListExternalItemActivityQuery,
  type ListExternalItemsQuery,
  type PutProjectExternalBoardRequest,
  type RecordExternalWriteRequest,
  type UpdateExternalItemRequest,
} from "@suduo/cloud-contracts";
import type { FastifyInstance } from "fastify";
import type { RequirementsEventHub } from "../../application/event-hub.js";
import type { ExternalBoardService } from "../../application/external-board-service.js";
import { admin, member } from "../../application/access/route-access.js";
import { actorId, idSchema } from "../http-helpers.js";

/**
 * 需求看板接入外部来源（技术设计 七）：项目的外部看板（读、接入或修改、断开）与外部条目（列表、建立或合并、读、
 * 更新标题快照、写入记录、SuDuo 动态）。全部需登录、只对项目成员开放；变化在事务提交后推 SSE（`external_board.changed`、
 * `external_item.changed`，不带正文；较早的客户端不认识这两种事件，直接忽略）。
 */
export function registerExternalBoardRoutes(server: FastifyInstance, service: ExternalBoardService, events: RequirementsEventHub): void {
  server.get<{ Params: { projectId: string } }>(
    "/v2/projects/:projectId/external-board",
    { config: member("project"), schema: { params: idSchema("projectId") } },
    async (request) => service.board(request.params.projectId),
  );

  server.put<{ Params: { projectId: string }; Body: PutProjectExternalBoardRequest }>(
    "/v2/projects/:projectId/external-board",
    // 接入、修改、断开外部看板是管理类操作（需求 4.3）。
    { config: admin("project"), schema: { params: idSchema("projectId"), body: REQUIREMENTS_V2_SCHEMAS.putProjectExternalBoard } },
    async (request) => {
      const { board, changed } = await service.putBoard(request.params.projectId, actorId(request), request.body);
      if (changed) events.publish({ type: "external_board.changed", projectId: board.projectId });
      return board;
    },
  );

  server.delete<{ Params: { projectId: string } }>(
    "/v2/projects/:projectId/external-board",
    { config: admin("project"), schema: { params: idSchema("projectId") } },
    async (request) => {
      const result = await service.disconnect(request.params.projectId, actorId(request));
      if (result.disconnected) events.publish({ type: "external_board.changed", projectId: request.params.projectId });
      return result;
    },
  );

  server.get<{ Params: { projectId: string }; Querystring: ListExternalItemsQuery }>(
    "/v2/projects/:projectId/external-items",
    { config: member("project"), schema: { params: idSchema("projectId"), querystring: REQUIREMENTS_V2_SCHEMAS.listExternalItems } },
    async (request) => service.listItems(request.params.projectId, request.query, actorId(request)),
  );

  // 建立或合并：新建回 201，已有的回 200。
  server.post<{ Params: { projectId: string }; Body: EnsureExternalItemRequest }>(
    "/v2/projects/:projectId/external-items",
    { config: member("project"), schema: { params: idSchema("projectId"), body: REQUIREMENTS_V2_SCHEMAS.ensureExternalItem } },
    async (request, reply) => {
      const { item, created, changed } = await service.ensureItem(request.params.projectId, actorId(request), request.body);
      if (changed) events.publish({ type: "external_item.changed", projectId: item.projectId, externalItemId: item.id, what: "item" });
      return reply.code(created ? 201 : 200).send(item);
    },
  );

  server.get<{ Params: { externalItemId: string } }>(
    "/v2/external-items/:externalItemId",
    { config: member("externalItem"), schema: { params: idSchema("externalItemId") } },
    async (request) => service.item(request.params.externalItemId),
  );

  server.patch<{ Params: { externalItemId: string }; Body: UpdateExternalItemRequest }>(
    "/v2/external-items/:externalItemId",
    { config: member("externalItem"), schema: { params: idSchema("externalItemId"), body: REQUIREMENTS_V2_SCHEMAS.updateExternalItem } },
    async (request) => {
      const { item, changed } = await service.updateItemTitle(request.params.externalItemId, request.body.title);
      if (changed) events.publish({ type: "external_item.changed", projectId: item.projectId, externalItemId: item.id, what: "item" });
      return item;
    },
  );

  server.get<{ Params: { externalItemId: string }; Querystring: ListExternalItemActivityQuery }>(
    "/v2/external-items/:externalItemId/activity",
    { config: member("externalItem"), schema: { params: idSchema("externalItemId"), querystring: REQUIREMENTS_V2_SCHEMAS.cursorQuery } },
    async (request) => service.activity(request.params.externalItemId, request.query),
  );

  server.post<{ Params: { externalItemId: string }; Body: RecordExternalWriteRequest }>(
    "/v2/external-items/:externalItemId/writes",
    { config: member("externalItem"), schema: { params: idSchema("externalItemId"), body: REQUIREMENTS_V2_SCHEMAS.recordExternalWrite } },
    async (request, reply) => {
      const { entry, projectId } = await service.recordWrite(request.params.externalItemId, actorId(request), request.body);
      events.publish({ type: "external_item.changed", projectId, externalItemId: entry.externalItemId, what: "activity" });
      return reply.code(201).send(entry);
    },
  );
}
