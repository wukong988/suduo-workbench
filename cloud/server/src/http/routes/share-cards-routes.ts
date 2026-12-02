import {
  REQUIREMENTS_V2_ROOM_SCHEMAS,
  type PublishRoomShareCardRequest,
} from "@suduo/cloud-contracts";
import type { FastifyInstance } from "fastify";
import { member } from "../../application/access/route-access.js";
import type { RoomsModule } from "../../application/rooms/module.js";
import { actorId, emit, idSchema } from "../http-helpers.js";

const SCHEMAS = REQUIREMENTS_V2_ROOM_SCHEMAS;

/** 分享卡片内容最大 1.5 MB（规整后的 JSON）：请求体放宽到 3 MB，超出内容上限的由服务层按大小报参数错。 */
const PUBLISH_BODY_LIMIT = 3 * 1024 * 1024;

/** 讨论里的会话分享卡片路由（讨论与会话互通 S3a，技术设计 7.2）。全部需登录、只对项目成员开放。 */
export function registerShareCardRoutes(server: FastifyInstance, module: RoomsModule): void {
  const { realtime } = module;

  // 发布分享卡片：新建消息与卡片返回 201；按 (room_id, client_id) 合并重试返回 200。
  server.post<{ Params: { roomId: string }; Body: PublishRoomShareCardRequest }>(
    "/v2/rooms/:roomId/share-cards",
    {
      config: member("room"),
      bodyLimit: PUBLISH_BODY_LIMIT,
      schema: { params: idSchema("roomId"), body: SCHEMAS.publishRoomShareCard },
    },
    async (request, reply) => {
      const result = emit(
        realtime,
        await module.shareCards.publish(actorId(request), request.params.roomId, request.body),
      );
      return reply.code(result.created ? 201 : 200).send(result.response);
    },
  );

  // 取分享卡片全文：项目成员均可读。
  server.get<{ Params: { cardId: string } }>(
    "/v2/room-share-cards/:cardId",
    { config: member("roomShareCard"), schema: { params: idSchema("cardId") } },
    async (request) => module.shareCards.get(request.params.cardId),
  );

  // 撤回分享卡片：项目成员均可撤回；撤回后推更新后的 room.message 事件。
  server.post<{ Params: { cardId: string } }>(
    "/v2/room-share-cards/:cardId/retract",
    { config: member("roomShareCard"), schema: { params: idSchema("cardId") } },
    async (request) => emit(realtime, await module.shareCards.retract(actorId(request), request.params.cardId)),
  );
}
