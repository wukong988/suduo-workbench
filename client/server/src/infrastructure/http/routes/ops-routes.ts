import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { OpsRevealResponseDto, OpsTestConnectionRequest, OpsTestConnectionResultDto } from "@suduo/client-contracts";
import { ApiError } from "../../../application/api-error.js";
import type { OpsTools } from "../../../application/ops/ops-tools.js";
import type { RequirementsRemoteClient } from "../../requirements-v2/remote-client.js";

export interface OpsRouteDependencies {
  /** 团队运维账号（O2）；optional 保持旧 HTTP 测试工厂兼容。 */
  ops?: {
    remote: Pick<RequirementsRemoteClient, "forward">;
    tools: Pick<OpsTools, "reveal" | "test" | "dropCache">;
  };
}

/**
 * 运维账号的本机端点（团队运维账号，技术设计第七节「本机服务新增」；ADR-0025）：
 * - 账号列表、新建、修改、删除、分配、使用记录、传输情况一比一转发到云端（同 rooms-routes 的写法，状态码与正文原样交回）；
 *   新建、修改带的密码只在这次转发的内存里，不进幂等表、不写日志（R4）；
 * - `POST /api/v2/ops-accounts/:accountId/reveal`：查看密码，现取（云端记一条），`Cache-Control: no-store`；
 * - `POST /api/v2/ops-accounts/test`：测试连接，在这台电脑上执行（K22）。
 * 不做幂等表、不加锁（ADR-0004）：重复提交由云端照常处理，账号的「后写生效」由云端决定。
 */
export function registerOpsRoutes(server: FastifyInstance, dependencies: OpsRouteDependencies): void {
  const ops = dependencies.ops;
  if (ops === undefined) return;
  const { remote, tools } = ops;

  type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  const forward =
    (method: Method, remotePath: (params: Record<string, string>) => string, options: { query?: boolean; changes?: boolean } = {}) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = request.params as Record<string, string>;
      const body = method === "GET" || method === "DELETE" ? undefined : requestBody(request.body);
      const result = await remote.forward({
        method,
        path: remotePath(params),
        ...(options.query ? { query: queryObject(request.query) } : {}),
        ...(body === undefined ? {} : { body }),
      });
      // 账号或分配变了：会话工具的账号缓存丢掉（下一次调用本来也会重取，这里让会话信息也立刻对上）。
      if (options.changes) tools.dropCache();
      void reply.header("Cache-Control", "no-store");
      if (result.status === 204 || result.body === null) return reply.code(result.status).send();
      return reply.code(result.status).send(result.body);
    };
  const id = (params: Record<string, string>, key: string) => encodeURIComponent(params[key] ?? "");

  server.get("/api/v2/ops/transport", forward("GET", () => "/v2/ops/transport"));
  server.get("/api/v2/projects/:projectId/ops-accounts", forward("GET", (p) => `/v2/projects/${id(p, "projectId")}/ops-accounts`));
  server.post("/api/v2/projects/:projectId/ops-accounts", forward("POST", (p) => `/v2/projects/${id(p, "projectId")}/ops-accounts`, { changes: true }));
  server.patch("/api/v2/ops-accounts/:accountId", forward("PATCH", (p) => `/v2/ops-accounts/${id(p, "accountId")}`, { changes: true }));
  server.delete("/api/v2/ops-accounts/:accountId", forward("DELETE", (p) => `/v2/ops-accounts/${id(p, "accountId")}`, { changes: true }));
  server.put("/api/v2/ops-accounts/:accountId/assignments", forward("PUT", (p) => `/v2/ops-accounts/${id(p, "accountId")}/assignments`, { changes: true }));
  server.get("/api/v2/projects/:projectId/ops-usage", forward("GET", (p) => `/v2/projects/${id(p, "projectId")}/ops-usage`, { query: true }));

  // 测试连接要先于 `/:accountId/reveal` 注册无关（路径不同）；`test` 不会被当成账号 id（那是 POST /:accountId/reveal）。
  server.post("/api/v2/ops-accounts/test", async (request, reply): Promise<OpsTestConnectionResultDto> => {
    void reply.header("Cache-Control", "no-store");
    return tools.test(testRequest(request.body), request.locale);
  });

  server.post<{ Params: { accountId: string } }>("/api/v2/ops-accounts/:accountId/reveal", async (request, reply): Promise<OpsRevealResponseDto> => {
    void reply.header("Cache-Control", "no-store");
    return tools.reveal(request.params.accountId);
  });
}

function requestBody(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
  return value;
}

function queryObject(value: unknown): Record<string, string | undefined> {
  if (value === null || typeof value !== "object") return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, item]) => typeof item === "string")) as Record<string, string>;
}

/** 测试连接的请求：只认这几项（类型细节由 OpsTools 按契约的校验函数校验）。 */
function testRequest(value: unknown): OpsTestConnectionRequest {
  const body = requestBody(value);
  if (body === undefined) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
  const record = body as Record<string, unknown>;
  const accountId = record["accountId"];
  const kind = record["kind"];
  if (accountId !== undefined && typeof accountId !== "string") throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.mustBeNonEmptyString("accountId"));
  if (kind !== undefined && kind !== "mysql" && kind !== "ssh") throw new ApiError(400, "VALIDATION_ERROR", (t) => t.opsTools.test.invalid("kind must be mysql or ssh"));
  return {
    ...(typeof accountId === "string" ? { accountId } : {}),
    ...(kind === "mysql" || kind === "ssh" ? { kind } : {}),
    ...(record["connection"] === undefined ? {} : { connection: record["connection"] as OpsTestConnectionRequest["connection"] & object }),
    ...(record["secret"] === undefined ? {} : { secret: record["secret"] as OpsTestConnectionRequest["secret"] & object }),
  };
}
