import {
  REQUIREMENTS_V2_ROOM_SCHEMAS,
  type CloseSessionShareRequest,
  type OpenSessionShareRequest,
  type UpdateSessionShareRequest,
} from "@suduo/cloud-contracts";
import type { FastifyInstance } from "fastify";
import { member } from "../../application/access/route-access.js";
import type { RoomsModule } from "../../application/rooms/module.js";
import { actorId, emit, idSchema } from "../http-helpers.js";
import { defaultEmptyBody } from "./rooms-routes.js";

const SCHEMAS = REQUIREMENTS_V2_ROOM_SCHEMAS;

/** 共享会话路由（讨论与会话互通 S1a，技术设计 3.3）。改 / 关只限主人，授权不符一律 404。 */
export function registerSessionShareRoutes(server: FastifyInstance, module: RoomsModule): void {
  const { realtime } = module;

  server.get<{ Params: { roomId: string } }>(
    "/v2/rooms/:roomId/session-shares",
    { config: member("room"), schema: { params: idSchema("roomId") } },
    async (request) => module.sessionShares.list(actorId(request), request.params.roomId),
  );

  // 开启共享会话：按 (owner_id, client_key) 合并，新建 201，更新 / 重开 200。
  server.post<{ Params: { roomId: string }; Body: OpenSessionShareRequest }>(
    "/v2/rooms/:roomId/session-shares",
    { config: member("room"), schema: { params: idSchema("roomId"), body: SCHEMAS.openSessionShare } },
    async (request, reply) => {
      const result = emit(
        realtime,
        await module.sessionShares.open(actorId(request), request.params.roomId, request.body),
      );
      return reply.code(result.created ? 201 : 200).send(result.share);
    },
  );

  server.patch<{ Params: { shareId: string }; Body: UpdateSessionShareRequest }>(
    "/v2/session-shares/:shareId",
    { config: member("sessionShare"), schema: { params: idSchema("shareId"), body: SCHEMAS.updateSessionShare } },
    async (request) =>
      emit(realtime, await module.sessionShares.update(actorId(request), request.params.shareId, request.body)),
  );

  server.post<{ Params: { shareId: string }; Body: CloseSessionShareRequest }>(
    "/v2/session-shares/:shareId/close",
    // 主人关自己的共享会话不要求仍是成员（同 agent-shares/:shareId/close）。
    {
      config: member("sessionShare", { agentOwner: true }),
      preValidation: defaultEmptyBody,
      schema: { params: idSchema("shareId"), body: SCHEMAS.closeSessionShare },
    },
    async (request) =>
      emit(realtime, await module.sessionShares.close(actorId(request), request.params.shareId, request.body)),
  );
}
