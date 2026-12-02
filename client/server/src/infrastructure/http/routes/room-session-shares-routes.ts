import type {
  CloseLocalSessionShareRequest,
  JsonValue,
  ShareSessionToRoomRequest,
  UpdateLocalSessionShareRequest,
} from "@suduo/client-contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ApiError, IndeterminateOperationError, errorResponse } from "../../../application/api-error.js";
import type { IdempotencyService } from "../../../application/idempotency-service.js";
import type { SessionShareService } from "../../../application/room-agent/session-shares.js";

export interface RoomSessionSharesRouteDependencies {
  /** 共享会话本机服务（讨论与会话互通 S1b）；optional 保持旧 HTTP 测试工厂兼容。 */
  roomSessionShares?: SessionShareService;
  idempotency: IdempotencyService;
}

/**
 * 共享会话本机接口（讨论与会话互通 S1b，技术设计 4.5）：
 * 写接口要求带 Idempotency-Key，host / origin 校验由 http-server 全局 LoopbackGuard 统一把关。
 */
export function registerRoomSessionSharesRoutes(
  server: FastifyInstance,
  dependencies: RoomSessionSharesRouteDependencies,
): void {
  const shares = dependencies.roomSessionShares;
  if (!shares) {
    return;
  }
  const idempotency = dependencies.idempotency;

  server.get<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/room-shares",
    async (request) => shares.listForSession(request.params.sessionId),
  );

  server.post<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/room-shares",
    async (request, reply) =>
      idempotent(
        request,
        reply,
        idempotency,
        "room-session-shares:open:" + request.params.sessionId,
        request.body,
        async () => {
          const body = requireObject<ShareSessionToRoomRequest>(request.body);
          const share = await shares.share(request.params.sessionId, body);
          return {
            statusCode: 201,
            body: share,
            resourceType: "room_session_share",
            resourceId: share.id,
          };
        },
      ),
  );

  server.patch<{ Params: { id: string } }>(
    "/api/v1/room-shares/:id",
    async (request, reply) =>
      idempotent(
        request,
        reply,
        idempotency,
        "room-session-shares:update:" + request.params.id,
        request.body,
        async () => {
          const body = requireObject<UpdateLocalSessionShareRequest>(request.body);
          const share = await shares.update(request.params.id, body);
          return {
            statusCode: 200,
            body: share,
            resourceType: "room_session_share",
            resourceId: share.id,
          };
        },
      ),
  );

  server.post<{ Params: { id: string } }>(
    "/api/v1/room-shares/:id/close",
    async (request, reply) =>
      idempotent(
        request,
        reply,
        idempotency,
        "room-session-shares:close:" + request.params.id,
        request.body ?? null,
        async () => {
          const body = optionalObject<CloseLocalSessionShareRequest>(request.body);
          const share = await shares.close(request.params.id, body);
          return {
            statusCode: 200,
            body: share,
            resourceType: "room_session_share",
            resourceId: share.id,
          };
        },
      ),
  );

  server.get<{ Params: { roomId: string } }>(
    "/api/v1/rooms/:roomId/my-sessions",
    async (request) => shares.mySessions(request.params.roomId),
  );

  server.post<{ Params: { roomId: string; sessionId: string } }>(
    "/api/v1/rooms/:roomId/my-sessions/:sessionId/mention",
    async (request, reply) =>
      idempotent(
        request,
        reply,
        idempotency,
        `room-session-shares:mention:${request.params.roomId}:${request.params.sessionId}`,
        request.body ?? null,
        async () => {
          const target = await shares.mentionTarget(request.params.roomId, request.params.sessionId);
          return {
            statusCode: 200,
            body: target,
            resourceType: "room_session_share",
            resourceId: target.shareId,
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

function requireObject<T>(value: unknown): T {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
  }
  return value as T;
}

function optionalObject<T>(value: unknown): T {
  if (value === undefined || value === null) {
    return {} as T;
  }
  return requireObject<T>(value);
}

function jsonValue(value: unknown): JsonValue {
  if (value === undefined) {
    return null;
  }
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}
