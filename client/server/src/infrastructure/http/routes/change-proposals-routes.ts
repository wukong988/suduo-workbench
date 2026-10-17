import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ApplyChangeProposalResponse, ChangeProposalPreviewDto } from "@suduo/client-contracts";
import { ApiError } from "../../../application/api-error.js";
import type { ChangeProposalService } from "../../../application/lark/change-proposal-service.js";
import type { RequirementsRemoteClient } from "../../requirements-v2/remote-client.js";

export interface ChangeProposalRouteDependencies {
  /** 讨论里的改动提案（需求看板接入 Lark X6）；optional 保持旧 HTTP 测试工厂兼容。 */
  changeProposals?: {
    service: Pick<ChangeProposalService, "preview" | "apply">;
    remote: Pick<RequirementsRemoteClient, "forward">;
  };
}

/**
 * 讨论里的改动提案的本机端点（技术设计 七）：
 * - `GET /api/v2/change-proposals/:id/preview`、`POST /api/v2/change-proposals/:id/apply`：以看的人 / 点按者本人的 Lark 身份预览、执行
 *   （ADR-0022：在点按者本机、用点按者的身份）；
 * - 讨论里的提案列表、单条与「不用了」等决定一比一转发到云端（同 rooms-routes 的写法，状态码与正文原样交回）。
 * 不做幂等表、不加锁、不按状态拒绝（ADR-0004 / K7：决定只追加，谁点谁写）。执行失败不自动重试，重试由人点。
 */
export function registerChangeProposalRoutes(server: FastifyInstance, dependencies: ChangeProposalRouteDependencies): void {
  const proposals = dependencies.changeProposals;
  if (proposals === undefined) return;
  const { service, remote } = proposals;

  server.get<{ Params: { proposalId: string } }>(
    "/api/v2/change-proposals/:proposalId/preview",
    async (request, reply): Promise<ChangeProposalPreviewDto> => {
      void reply.header("Cache-Control", "no-store");
      return service.preview(request.params.proposalId, request.locale);
    },
  );

  server.post<{ Params: { proposalId: string } }>(
    "/api/v2/change-proposals/:proposalId/apply",
    async (request): Promise<ApplyChangeProposalResponse> => service.apply(request.params.proposalId, request.locale),
  );

  const forward = (method: "GET" | "POST", remotePath: (params: Record<string, string>) => string) => async (request: FastifyRequest, reply: FastifyReply) => {
    const params = request.params as Record<string, string>;
    const body = method === "GET" ? undefined : requestBody(request.body);
    const result = await remote.forward({ method, path: remotePath(params), ...(body === undefined ? {} : { body }) });
    if (result.status === 204 || result.body === null) return reply.code(result.status).send();
    return reply.code(result.status).send(result.body);
  };
  const id = (params: Record<string, string>, key: string) => encodeURIComponent(params[key] ?? "");

  server.get("/api/v2/rooms/:roomId/change-proposals", forward("GET", (p) => `/v2/rooms/${id(p, "roomId")}/change-proposals`));
  server.get("/api/v2/change-proposals/:proposalId", forward("GET", (p) => `/v2/change-proposals/${id(p, "proposalId")}`));
  // 浏览器只能记「不用了」：「已写入」「写入失败」只由上面的 apply 在本机真的执行之后记（带的 Lark 账号是本机登录的那个），
  // 不转发浏览器自己报的（X7 复核 L1）。这是谁能记哪种决定的界线，不是一致性守卫：不按提案现在的状态拦（K7）。
  server.post<{ Params: { proposalId: string } }>("/api/v2/change-proposals/:proposalId/decisions", async (request, reply) => {
    const body = requestBody(request.body);
    const decision = body === undefined ? undefined : (body as Record<string, unknown>)["decision"];
    if (decision !== "dismissed") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.proposal.decisionLocalOnly);
    }
    const result = await remote.forward({
      method: "POST",
      path: `/v2/change-proposals/${id(request.params, "proposalId")}/decisions`,
      body: { decision: "dismissed" },
    });
    if (result.status === 204 || result.body === null) return reply.code(result.status).send();
    return reply.code(result.status).send(result.body);
  });
}

/** 浏览器没带体就不带；带了必须是 JSON object。 */
function requestBody(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.bodyInvalid);
  }
  return value;
}
