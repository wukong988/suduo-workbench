import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { verifyPdfStream } from "../attachment-inline-preview.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { renderAgentState, type LocalAgentState } from "../../../application/agent-presence.js";
import type { AgentDto } from "@suduo/cloud-contracts";
import { ApiError, type ErrorText } from "../../../application/api-error.js";
import { messagesFor } from "../../../i18n/messages/index.js";
import type { RequirementsRemoteClient } from "../../requirements-v2/remote-client.js";

/**
 * 项目聊天房间与共享 Agent 的本机端点（技术设计第七节）：浏览器只访问本机 `/api/v2/*`，
 * 这里一比一转发到远程 `/v2/*`（带本机保存的登录凭证），状态码与正文原样交回。
 * 房间文件上传流式转发；下载透传 Range，原样返回 206 / Content-Range（视频要能拖动播放）。
 * `GET /api/v2/agents/self` 是本机专有端点：本机 Agent 的登记状态与正在执行的任务。
 */
export interface RoomsRouteDependencies {
  remote: Pick<RequirementsRemoteClient, "forward" | "uploadRoomFile" | "downloadRoomFile">;
  /** 状态说明（message）还没定语言，返回时按请求语言渲染。 */
  agentState(): LocalAgentState;
  /** 共享 Codex 以外的一家本机 Agent（多 Agent S6）：登记并返回它在云端的 Agent。 */
  addAgentKind?(kind: string): Promise<AgentDto>;
  /** 不再在讨论里提供这一家（停止登记与心跳）。 */
  removeAgentKind?(kind: string): void;
  /** 房间标记已读后通知「需要我」汇总清除该房间的 @ 我项。 */
  onRoomRead?(roomId: string, upToSeq: number): void;
}

type Method = "GET" | "POST" | "PATCH";

/** 远程文件响应里原样转给浏览器的头（Cache-Control 单独处理）。评论文件下载也用它。 */
export const FILE_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "content-disposition",
  "etag",
  "last-modified",
  "x-attachment-sha256",
] as const;

/** 上传时原样转给远程的请求头（Content-Type 单独处理）。评论文件上传也用它。 */
export const UPLOAD_FORWARD_HEADERS = ["content-length", "x-attachment-size", "x-file-size", "idempotency-key"] as const;

export function registerRoomsRoutes(server: FastifyInstance, dependencies: RoomsRouteDependencies): void {
  const remote = dependencies.remote;

  const route = (
    method: Method,
    localPath: string,
    remotePath: (params: Record<string, string>) => string,
    /** bodyless = 远程端点没有请求体（stop / retry / close）：一律不带体与 Content-Type。 */
    options: { query?: boolean; bodyless?: boolean } = {},
  ) => {
    const handler = async (request: FastifyRequest, reply: FastifyReply) => {
      const params = request.params as Record<string, string>;
      const body = method === "GET" || options.bodyless ? undefined : requestBody(request.body);
      const result = await remote.forward({
        method,
        path: remotePath(params),
        ...(options.query ? { query: queryObject(request.query) } : {}),
        ...(body === undefined ? {} : { body }),
      });
      if (result.status === 204 || result.body === null) {
        return reply.code(result.status).send();
      }
      return reply.code(result.status).send(result.body);
    };
    if (method === "GET") server.get(localPath, handler);
    else if (method === "POST") server.post(localPath, handler);
    else server.patch(localPath, handler);
  };
  const id = (params: Record<string, string>, key: string) => encodeURIComponent(params[key] ?? "");

  // 房间。项目房间列表带上查询参数（`targets`，需求看板接入 Lark X5：前端一律传 all，按当前看板在前端筛）。
  route("GET", "/api/v2/projects/:projectId/rooms", (p) => `/v2/projects/${id(p, "projectId")}/rooms`, { query: true });
  // 外部条目（Lark 的一行）上的讨论：列表与新建（从 Lark 行直接建讨论走本机的 /lark/records/:recordId/rooms，先合并外部条目）。
  route("GET", "/api/v2/external-items/:externalItemId/rooms", (p) => `/v2/external-items/${id(p, "externalItemId")}/rooms`);
  route("POST", "/api/v2/external-items/:externalItemId/rooms", (p) => `/v2/external-items/${id(p, "externalItemId")}/rooms`);
  route("GET", "/api/v2/requirements/:requirementId/rooms", (p) => `/v2/requirements/${id(p, "requirementId")}/rooms`);
  route("POST", "/api/v2/requirements/:requirementId/rooms", (p) => `/v2/requirements/${id(p, "requirementId")}/rooms`);
  route("GET", "/api/v2/rooms/:roomId", (p) => `/v2/rooms/${id(p, "roomId")}`);
  route("PATCH", "/api/v2/rooms/:roomId", (p) => `/v2/rooms/${id(p, "roomId")}`);
  route("GET", "/api/v2/rooms/:roomId/members", (p) => `/v2/rooms/${id(p, "roomId")}/members`);
  route("POST", "/api/v2/rooms/:roomId/members", (p) => `/v2/rooms/${id(p, "roomId")}/members`);
  server.post<{ Params: { roomId: string } }>("/api/v2/rooms/:roomId/read", async (request, reply) => {
    const body = requestBody(request.body);
    const result = await remote.forward({
      method: "POST",
      path: `/v2/rooms/${encodeURIComponent(request.params.roomId)}/read`,
      ...(body === undefined ? {} : { body }),
    });
    if (result.status >= 200 && result.status < 300) {
      const responseSeq =
        result.body !== null && typeof result.body === "object" && !Array.isArray(result.body)
          ? (result.body as Record<string, unknown>)["lastReadSeq"]
          : undefined;
      const requestedSeq =
        body !== undefined && typeof body === "object" && body !== null && !Array.isArray(body)
          ? (body as Record<string, unknown>)["upToSeq"]
          : undefined;
      const upToSeq =
        typeof responseSeq === "number"
          ? responseSeq
          : typeof requestedSeq === "number"
            ? requestedSeq
            : undefined;
      if (upToSeq !== undefined) {
        dependencies.onRoomRead?.(request.params.roomId, upToSeq);
      }
    }
    if (result.status === 204 || result.body === null) {
      return reply.code(result.status).send();
    }
    return reply.code(result.status).send(result.body);
  });
  // 消息
  route("GET", "/api/v2/rooms/:roomId/messages", (p) => `/v2/rooms/${id(p, "roomId")}/messages`, { query: true });
  route("POST", "/api/v2/rooms/:roomId/messages", (p) => `/v2/rooms/${id(p, "roomId")}/messages`);
  route("GET", "/api/v2/rooms/:roomId/messages/search", (p) => `/v2/rooms/${id(p, "roomId")}/messages/search`, {
    query: true,
  });
  route("GET", "/api/v2/rooms/:roomId/messages/:messageId", (p) => `/v2/rooms/${id(p, "roomId")}/messages/${id(p, "messageId")}`);
  // 讨论里的会话分享卡片：取全文、撤回（发布走本机 /api/v1/sessions/:sessionId/room-share/publish）。
  route("GET", "/api/v2/room-share-cards/:cardId", (p) => `/v2/room-share-cards/${id(p, "cardId")}`);
  route("POST", "/api/v2/room-share-cards/:cardId/retract", (p) => `/v2/room-share-cards/${id(p, "cardId")}/retract`, {
    bodyless: true,
  });
  // Agent 与共享。登记、心跳只由本机服务自己发（AgentPresence），不给浏览器开代理。
  server.get("/api/v2/agents/self", async (request) =>
    renderAgentState(dependencies.agentState(), messagesFor(request.locale)),
  );
  server.post<{ Body: { kind?: unknown } }>("/api/v2/agents/self/kinds", async (request) => {
    const kind = request.body?.kind;
    if (typeof kind !== "string" || kind.trim() === "") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.mustBeNonEmptyString("kind"));
    }
    if (dependencies.addAgentKind === undefined) {
      throw new ApiError(404, "NOT_FOUND", (t) => t.http.agentNotFound(kind));
    }
    return dependencies.addAgentKind(kind);
  });
  server.delete<{ Params: { kind: string } }>("/api/v2/agents/self/kinds/:kind", async (request, reply) => {
    if (dependencies.removeAgentKind === undefined) {
      throw new ApiError(404, "NOT_FOUND", (t) => t.http.agentNotFound(request.params.kind));
    }
    dependencies.removeAgentKind(request.params.kind);
    return reply.code(204).send();
  });
  route("GET", "/api/v2/agents", () => "/v2/agents");
  route("GET", "/api/v2/rooms/:roomId/shares", (p) => `/v2/rooms/${id(p, "roomId")}/shares`);
  route("POST", "/api/v2/rooms/:roomId/shares", (p) => `/v2/rooms/${id(p, "roomId")}/shares`);
  route("GET", "/api/v2/rooms/:roomId/session-shares", (p) => `/v2/rooms/${id(p, "roomId")}/session-shares`);
  route("POST", "/api/v2/agent-shares/:shareId/close", (p) => `/v2/agent-shares/${id(p, "shareId")}/close`, {
    bodyless: true,
  });
  route("GET", "/api/v2/rooms/:roomId/share-requests", (p) => `/v2/rooms/${id(p, "roomId")}/share-requests`);
  route("POST", "/api/v2/rooms/:roomId/share-requests", (p) => `/v2/rooms/${id(p, "roomId")}/share-requests`);
  route(
    "POST",
    "/api/v2/share-requests/:requestId/resolve",
    (p) => `/v2/share-requests/${id(p, "requestId")}/resolve`,
  );
  // 任务：浏览器只看详情、停止、重试；开始 / 进度 / 完成 / 收尾只由本机接收器（RoomAgentRunner）直接调远程。
  route("GET", "/api/v2/agent-runs/:runId", (p) => `/v2/agent-runs/${id(p, "runId")}`);
  for (const action of ["stop", "retry"] as const) {
    route("POST", `/api/v2/agent-runs/:runId/${action}`, (p) => `/v2/agent-runs/${id(p, "runId")}/${action}`, {
      bodyless: true,
    });
  }

  // 房间文件上传：multipart 流式转发（照需求附件上传的写法）。
  server.post<{ Params: { roomId: string }; Body: Readable }>(
    "/api/v2/rooms/:roomId/files",
    async (request, reply) => {
      const contentType = headerValue(request.headers["content-type"]);
      if (!contentType?.toLowerCase().startsWith("multipart/form-data;")) {
        if (request.body instanceof Readable) request.body.resume();
        throw validation((t) => t.session.rooms.uploadNotMultipart);
      }
      if (!(request.body instanceof Readable)) {
        throw validation((t) => t.session.rooms.uploadStreamInvalid);
      }
      const headers: Record<string, string> = {};
      for (const name of UPLOAD_FORWARD_HEADERS) {
        const value = headerValue(request.headers[name]);
        if (value !== undefined) headers[name] = value;
      }
      const abort = new AbortController();
      request.raw.once("aborted", () => abort.abort());
      reply.raw.once("close", () => abort.abort());
      const result = await remote.uploadRoomFile({
        roomId: request.params.roomId,
        body: request.body,
        contentType,
        headers,
        signal: abort.signal,
      });
      return reply.code(result.status).send(result.body);
    },
  );

  // 房间文件下载 / 内联 / 分段：Range 与 If-Range 透传，206 / 416 原样返回。
  server.get<{ Params: { fileId: string }; Querystring: { disposition?: unknown } }>(
    "/api/v2/room-files/:fileId/content",
    async (request, reply) => {
      const abort = new AbortController();
      reply.raw.once("close", () => abort.abort());
      const disposition = request.query.disposition;
      const range = headerValue(request.headers["range"]);
      const ifRange = headerValue(request.headers["if-range"]);
      const ifNoneMatch = headerValue(request.headers["if-none-match"]);
      const response = await remote.downloadRoomFile(request.params.fileId, {
        ...(range === undefined ? {} : { range }),
        ...(ifRange === undefined ? {} : { ifRange }),
        ...(ifNoneMatch === undefined ? {} : { ifNoneMatch }),
        ...(disposition === "inline" || disposition === "attachment" ? { disposition } : {}),
        signal: abort.signal,
      });
      reply.code(response.status);
      for (const name of FILE_RESPONSE_HEADERS) {
        const value = response.headers.get(name);
        if (value !== null) reply.header(name, value);
      }
      // 远程内容在本机源下打开：不嗅探类型，默认脚本与沙箱严格收紧；
      // 例外：Chromium / Electron 内置 PDF 查看器在 CSP sandbox 下不渲染，仅在全量响应（200）且首包验明 %PDF- 签名时放宽为 default-src 'none'。
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Cache-Control", response.headers.get("cache-control") ?? "private, no-cache");
      if (!response.body || response.status === 304) {
        reply.header("Content-Security-Policy", "sandbox");
        await response.body?.cancel().catch(() => undefined);
        return reply.send();
      }
      const upstreamType = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
      if (disposition === "inline" && response.status === 200 && upstreamType === "application/pdf") {
        const verified = await verifyPdfStream(response.body as NodeWebReadableStream<Uint8Array>);
        if (verified.validPdf) {
          reply.header("Content-Security-Policy", "default-src 'none'");
        } else {
          reply.header("Content-Type", "application/octet-stream");
          reply.header("Content-Disposition", "attachment");
          reply.header("Content-Security-Policy", "sandbox");
        }
        return reply.send(verified.stream);
      }
      reply.header("Content-Security-Policy", "sandbox");
      return reply.send(Readable.fromWeb(response.body as NodeWebReadableStream<Uint8Array>));
    },
  );
}

/** 浏览器没带体就不带（建需求房间、加成员可以不带体）；带了必须是 JSON object。 */
function requestBody(value: unknown): unknown {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw validation((t) => t.session.rooms.bodyNotObject);
  }
  return value;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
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

function validation(message: ErrorText): ApiError {
  return new ApiError(400, "VALIDATION_ERROR", message);
}
