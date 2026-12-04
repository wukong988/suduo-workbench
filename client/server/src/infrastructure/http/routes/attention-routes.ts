import type { FastifyInstance } from "fastify";
import type { AttentionResponse } from "@suduo/client-contracts";
import type { AttentionService } from "../../../application/attention/attention-service.js";

export interface AttentionRouteDependencies {
  attention?: AttentionService;
}

/** 「需要我」汇总路由（本机与已配对远程设备均可调用）。 */
export function registerAttentionRoutes(
  server: FastifyInstance,
  dependencies: AttentionRouteDependencies,
): void {
  if (dependencies.attention === undefined) return;
  const attention = dependencies.attention;

  server.get("/api/v1/attention", async (request, reply) => {
    const body: AttentionResponse = attention.list(request.locale);
    return reply.header("Cache-Control", "no-store").send(body);
  });
}
