import { createReadStream } from "node:fs";
import { basename } from "node:path";
import type { FastifyInstance } from "fastify";
import type { LocalPathsRequest, RevealLocalPathRequest } from "@suduo/client-contracts";
import { ApiError } from "../../../application/api-error.js";
import type { LocalFileService } from "../../../application/local-file-service.js";
import { attachmentDisposition } from "../content-disposition.js";

export interface LocalFileRouteDependencies {
  /** optional 保持旧 HTTP 测试工厂兼容。 */
  localFiles?: LocalFileService;
}

/** 与项目内的存在确认同一上限。 */
const LOCAL_PATHS_LIMIT = 200;

/**
 * 项目外的路径（会话回答里生成文件与项目外路径可点击）：存在确认、只读预览、raw 流、在文件管理器里显示。
 * 只挂在本机服务上，与其他路由一样受 LoopbackGuard 与本机接口口令保护。
 */
export function registerLocalFileRoutes(server: FastifyInstance, dependencies: LocalFileRouteDependencies): void {
  const service = dependencies.localFiles;
  if (!service) {
    return;
  }

  server.post("/api/v2/local/files/exists", async (request) => {
    const body = requireObject<LocalPathsRequest>(request.body);
    if (
      !Array.isArray(body.paths) ||
      body.paths.length > LOCAL_PATHS_LIMIT ||
      body.paths.some((path) => typeof path !== "string" || path === "" || path.length > 1024)
    ) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.existingPathsInvalid(LOCAL_PATHS_LIMIT));
    }
    return service.existing(body.paths);
  });

  server.get("/api/v2/local/files/content", async (request) => {
    const path = queryPath(request.query);
    if (path === undefined) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.previewPathRequired);
    }
    return service.readContent(path);
  });

  server.get("/api/v2/local/files/raw", async (request, reply) => {
    const path = queryPath(request.query);
    if (path === undefined) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.rawPathRequired);
    }
    const file = await service.resolveRawFile(path);
    // 与项目内 raw 端点同样的响应头：不嗅探类型，单独打开时脚本一律不跑（ADR-0026），PDF 只收紧资源加载。
    const response = reply
      .type(file.mediaType)
      .header("Content-Length", String(file.size))
      .header("Cache-Control", "no-store")
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", file.mediaType === "application/pdf" ? "default-src 'none'" : "sandbox");
    if (queryParam(request.query, "download") === "1") {
      response.header("Content-Disposition", attachmentDisposition(basename(file.absolutePath)));
    }
    return response.send(createReadStream(file.absolutePath));
  });

  server.post("/api/v2/local/files/reveal", async (request, reply) => {
    const body = requireObject<RevealLocalPathRequest>(request.body);
    if (typeof body.path !== "string" || body.path === "") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.openPathRequired);
    }
    await service.reveal(body.path);
    return reply.code(204).send();
  });
}

function requireObject<T>(value: unknown): T {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
  }
  return value as T;
}

function queryParam(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" && field !== "" ? field : undefined;
}

function queryPath(value: unknown): string | undefined {
  return queryParam(value, "path");
}
