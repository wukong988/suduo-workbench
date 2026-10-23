import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { LarkBoardDto, LarkInspectDto, LarkRecordCommentsDto, LarkRecordDto } from "@suduo/client-contracts";
import { ApiError } from "../../../application/api-error.js";
import type { LarkBoardService } from "../../../application/lark/lark-board-service.js";
import type { LarkCommentService } from "../../../application/lark/lark-comment-service.js";
import type { RequirementsRemoteClient } from "../../requirements-v2/remote-client.js";

export interface LarkBoardRouteDependencies {
  /** Lark 看板（需求看板接入 Lark X3）；optional 保持旧 HTTP 测试工厂兼容。 */
  larkBoard?: {
    service: Pick<LarkBoardService, "inspect" | "board" | "record" | "dropCache">;
    remote: Pick<RequirementsRemoteClient, "forward">;
    /**
     * 本机改了看板配置之后（接入、改对应、换表、断开）：除了看板缓存，别处按项目缓存的配置也要丢掉——会话里的 Lark 工具按它决定
     * 新会话挂不挂工具、读写哪张表（X7 复核 M3）。
     */
    onBoardChanged?: (projectId: string) => void;
    /** 一行的评论（Lark 行评论需求 4.3）；不传时不注册评论端点。 */
    comments?: Pick<LarkCommentService, "recordComments">;
  };
}

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/**
 * Lark 看板的本机端点（技术设计第七节）：
 * - 以本人身份读 Lark：`POST /api/v2/lark/inspect`、`GET /api/v2/projects/:projectId/lark/board`、
 *   `GET /api/v2/projects/:projectId/lark/records/:recordId`、`GET …/lark/records/:recordId/comments`（Lark 行评论）；
 * - 云端外部看板配置与外部条目一比一转发（同 rooms-routes 的写法，状态码与正文原样交回）：本机改了看板配置后丢掉这个项目的看板缓存。
 * 不做幂等表、不加锁（ADR-0004：配置按项目后写生效，重复提交结果相同）。
 */
export function registerLarkBoardRoutes(server: FastifyInstance, dependencies: LarkBoardRouteDependencies): void {
  const lark = dependencies.larkBoard;
  if (lark === undefined) return;
  const { service, remote } = lark;

  server.post("/api/v2/lark/inspect", async (request): Promise<LarkInspectDto> => service.inspect(request.body ?? {}));

  server.get<{ Params: { projectId: string }; Querystring: Record<string, unknown> }>(
    "/api/v2/projects/:projectId/lark/board",
    async (request, reply): Promise<LarkBoardDto> => {
      void reply.header("Cache-Control", "no-store");
      const view = request.query["view"];
      return service.board(request.params.projectId, {
        refresh: request.query["refresh"] === "1" || request.query["refresh"] === "true",
        ...(typeof view === "string" ? { view } : {}),
      });
    },
  );

  server.get<{ Params: { projectId: string; recordId: string }; Querystring: Record<string, unknown> }>(
    "/api/v2/projects/:projectId/lark/records/:recordId",
    async (request, reply): Promise<LarkRecordDto> => {
      void reply.header("Cache-Control", "no-store");
      const baseToken = stringParam(request.query["baseToken"]);
      const tableId = stringParam(request.query["tableId"]);
      return service.record(request.params.projectId, request.params.recordId, {
        ...(baseToken === undefined ? {} : { baseToken }),
        ...(tableId === undefined ? {} : { tableId }),
      });
    },
  );

  const comments = lark.comments;
  if (comments !== undefined) {
    server.get<{ Params: { projectId: string; recordId: string }; Querystring: Record<string, unknown> }>(
      "/api/v2/projects/:projectId/lark/records/:recordId/comments",
      async (request, reply): Promise<LarkRecordCommentsDto> => {
        void reply.header("Cache-Control", "no-store");
        const baseToken = stringParam(request.query["baseToken"]);
        const tableId = stringParam(request.query["tableId"]);
        return comments.recordComments(request.params.projectId, request.params.recordId, {
          ...(baseToken === undefined ? {} : { baseToken }),
          ...(tableId === undefined ? {} : { tableId }),
          refresh: request.query["refresh"] === "1" || request.query["refresh"] === "true",
        });
      },
    );
  }

  const route = (
    method: Method,
    localPath: string,
    remotePath: (params: Record<string, string>) => string,
    options: { query?: boolean; after?: (params: Record<string, string>, status: number) => void } = {},
  ) => {
    const handler = async (request: FastifyRequest, reply: FastifyReply) => {
      const params = request.params as Record<string, string>;
      const body = method === "GET" || method === "DELETE" ? undefined : requestBody(request.body);
      const result = await remote.forward({
        method,
        path: remotePath(params),
        ...(options.query ? { query: queryObject(request.query) } : {}),
        ...(body === undefined ? {} : { body }),
      });
      options.after?.(params, result.status);
      if (result.status === 204 || result.body === null) return reply.code(result.status).send();
      return reply.code(result.status).send(result.body);
    };
    server.route({ method, url: localPath, handler });
  };
  const id = (params: Record<string, string>, key: string) => encodeURIComponent(params[key] ?? "");
  const dropBoardCache = (params: Record<string, string>) => {
    const projectId = params["projectId"] ?? "";
    service.dropCache(projectId);
    lark.onBoardChanged?.(projectId);
  };

  route("GET", "/api/v2/projects/:projectId/external-board", (p) => `/v2/projects/${id(p, "projectId")}/external-board`);
  route("PUT", "/api/v2/projects/:projectId/external-board", (p) => `/v2/projects/${id(p, "projectId")}/external-board`, { after: dropBoardCache });
  route("DELETE", "/api/v2/projects/:projectId/external-board", (p) => `/v2/projects/${id(p, "projectId")}/external-board`, { after: dropBoardCache });
  route("GET", "/api/v2/projects/:projectId/external-items", (p) => `/v2/projects/${id(p, "projectId")}/external-items`, { query: true });
  route("POST", "/api/v2/projects/:projectId/external-items", (p) => `/v2/projects/${id(p, "projectId")}/external-items`);
  route("GET", "/api/v2/external-items/:externalItemId", (p) => `/v2/external-items/${id(p, "externalItemId")}`);
  route("PATCH", "/api/v2/external-items/:externalItemId", (p) => `/v2/external-items/${id(p, "externalItemId")}`);
  route("GET", "/api/v2/external-items/:externalItemId/activity", (p) => `/v2/external-items/${id(p, "externalItemId")}/activity`, { query: true });
}

function stringParam(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** 浏览器没带体就不带；带了必须是 JSON object。 */
function requestBody(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.bodyInvalid);
  }
  return value;
}

function queryObject(value: unknown): Record<string, string | undefined> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, string | undefined> = {};
  for (const [key, item] of Object.entries(value)) if (typeof item === "string") result[key] = item;
  return result;
}
