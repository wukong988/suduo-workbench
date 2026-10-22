import { SESSION_PIN_KINDS, type ListAllSessionsQuery, type ListSessionPinsResponse, type SessionPinKind } from "@suduo/client-contracts";
import type { FastifyInstance } from "fastify";
import { ApiError } from "../../../application/api-error.js";
import type { SessionListService } from "../../../application/session-list-service.js";
import type { SessionPinRepository } from "../../db/repositories/session-pin-repository.js";

export interface SessionListRouteDependencies {
  sessionList: SessionListService;
  /** 会话列表的置顶（迁移 030）；旧的测试装配不传时不注册置顶接口。 */
  pins?: Pick<SessionPinRepository, "list" | "pin" | "unpin">;
}

/** 跨项目会话列表（P3b）：与按项目的 /api/v1/projects/:projectId/sessions 并存，互不影响。 */
export function registerSessionListRoutes(
  server: FastifyInstance,
  dependencies: SessionListRouteDependencies,
): void {
  server.get("/api/v1/sessions", async (request) =>
    dependencies.sessionList.list(parseQuery(request.query), request.locale),
  );
  const pins = dependencies.pins;
  if (pins === undefined) return;
  // 置顶是个人偏好：以最后一次操作为准，不比对版本、不拒绝（ADR-0004）；不核对对象在不在，列表里对不上的置顶前端不显示。
  server.get("/api/v1/session-pins", async (): Promise<ListSessionPinsResponse> => ({ items: pins.list() }));
  server.put<{ Params: { kind: string; targetId: string } }>("/api/v1/session-pins/:kind/:targetId", async (request) => {
    const { kind, targetId } = parsePinParams(request.params);
    return pins.pin(kind, targetId);
  });
  server.delete<{ Params: { kind: string; targetId: string } }>("/api/v1/session-pins/:kind/:targetId", async (request, reply) => {
    const { kind, targetId } = parsePinParams(request.params);
    pins.unpin(kind, targetId);
    return reply.code(204).send();
  });
}

function parsePinParams(params: { kind: string; targetId: string }): { kind: SessionPinKind; targetId: string } {
  const kind = SESSION_PIN_KINDS.find((entry) => entry === params.kind);
  if (kind === undefined) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.pinKindInvalid);
  }
  // 长度由 Fastify 的路径参数上限兜住（超出回 414）。
  const targetId = params.targetId.trim();
  if (targetId === "" || targetId !== params.targetId) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.pinTargetInvalid);
  }
  return { kind, targetId };
}

function parseQuery(value: unknown): ListAllSessionsQuery {
  const query = queryObject(value);
  const state = query["state"];
  if (state !== undefined && state !== "active" && state !== "archived" && state !== "all") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.listStateInvalid);
  }
  const kind = query["kind"];
  if (kind !== undefined && kind !== "normal" && kind !== "room_task") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.listKindInvalid);
  }
  const remoteProjectId = query["remoteProjectId"];
  if (remoteProjectId === "") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.remoteProjectIdEmpty);
  }
  const limitText = query["limit"];
  let limit: number | undefined;
  if (limitText !== undefined) {
    limit = Number(limitText);
    if (!Number.isSafeInteger(limit) || String(limit) !== limitText) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.limitNotInteger);
    }
  }
  return {
    ...(state === undefined ? {} : { state }),
    ...(kind === undefined ? {} : { kind }),
    ...(remoteProjectId === undefined ? {} : { remoteProjectId }),
    ...(query["cursor"] === undefined ? {} : { cursor: query["cursor"] }),
    ...(limit === undefined ? {} : { limit }),
  };
}

function queryObject(value: unknown): Record<string, string | undefined> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, string | undefined> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") {
      result[key] = item;
    }
  }
  return result;
}
