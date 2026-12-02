import type { JsonValue } from "@suduo/client-contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ApiError, IndeterminateOperationError, errorResponse } from "../../../application/api-error.js";
import type { RoomShareService } from "../../../application/collab/room-share-service.js";
import type { IdempotencyService } from "../../../application/idempotency-service.js";

/** 分享卡片内容最大 1.5 MB（与会话快照一致）：请求体留足余量。 */
const ROOM_SHARE_BODY_LIMIT = 4 * 1024 * 1024;

export interface RoomShareRouteDependencies {
  /** 会话内容分享到讨论服务（讨论与会话互通 S3b）；optional 保持旧 HTTP 测试工厂兼容。 */
  roomShare?: RoomShareService;
  idempotency: IdempotencyService;
}

/**
 * 会话内容分享到讨论的本机接口（讨论与会话互通 S3b，技术设计 7.3）：
 * - `POST /api/v1/sessions/:sessionId/room-share/preview`：只读预览（换路径、扫疑似密钥、校验大小上限）；
 * - `POST /api/v1/sessions/:sessionId/room-share/publish`：写接口，要求带 Idempotency-Key；
 *   host / origin 校验由 http-server 全局 LoopbackGuard 统一把关。
 */
export function registerRoomShareRoutes(
  server: FastifyInstance,
  dependencies: RoomShareRouteDependencies,
): void {
  const roomShare = dependencies.roomShare;
  if (!roomShare) {
    return;
  }
  const idempotency = dependencies.idempotency;

  server.post<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/room-share/preview",
    { bodyLimit: ROOM_SHARE_BODY_LIMIT },
    async (request) => roomShare.preview(request.params.sessionId, request.body),
  );

  server.post<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/room-share/publish",
    { bodyLimit: ROOM_SHARE_BODY_LIMIT },
    async (request, reply) =>
      idempotent(
        request,
        reply,
        idempotency,
        "room-share:publish:" + request.params.sessionId,
        request.body,
        async () => {
          const result = await roomShare.publish(request.params.sessionId, request.body);
          return {
            statusCode: 201,
            body: result,
            resourceType: "room_share_card",
            resourceId: result.card.id,
          };
        },
      ),
  );
}

interface OperationResult {
  statusCode: number;
  body: unknown;
  resourceType?: string;
  resourceId?: string;
}

async function idempotent(
  request: FastifyRequest,
  reply: FastifyReply,
  service: IdempotencyService,
  scope: string,
  requestValue: unknown,
  operation: () => Promise<OperationResult>,
) {
  const key = requireIdempotencyKey(request);
  const begin = service.begin(scope, key, jsonValue(requestValue));
  if (begin.kind === "replay") {
    if (begin.response.statusCode === 204) {
      return reply.code(204).send();
    }
    return reply.code(begin.response.statusCode).send(begin.response.body);
  }
  try {
    const result = await operation();
    service.complete(
      scope,
      key,
      result.statusCode,
      jsonValue(result.body),
      result.resourceType ?? null,
      result.resourceId ?? null,
    );
    if (result.statusCode === 204) {
      return reply.code(204).send();
    }
    return reply.code(result.statusCode).send(result.body);
  } catch (error) {
    if (error instanceof IndeterminateOperationError) {
      service.indeterminate(scope, key);
      throw new ApiError(409, "IDEMPOTENCY_INDETERMINATE", error.text, { scope }, { cause: error });
    }
    if (error instanceof ApiError) {
      service.fail(scope, key, error.statusCode, jsonValue(errorResponse(error, request.id, request.locale)));
    }
    throw error;
  }
}

function requireIdempotencyKey(request: FastifyRequest): string {
  const value = request.headers["idempotency-key"];
  if (typeof value !== "string" || value.length === 0) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.idempotencyKeyRequired);
  }
  return value;
}

function jsonValue(value: unknown): JsonValue {
  if (value === undefined) {
    return null;
  }
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}
