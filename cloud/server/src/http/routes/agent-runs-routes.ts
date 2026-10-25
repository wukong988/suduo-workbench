import {
  REQUIREMENTS_V2_ROOM_SCHEMAS,
  type AgentRunProgressRequest,
  type CompleteAgentRunRequest,
  type FinishAgentRunRequest,
  type ListAgentRunsQuery,
} from "@suduo/cloud-contracts";
import type { FastifyInstance } from "fastify";
import type { RoomsModule } from "../../application/rooms/module.js";
import { CROSS_ACCESS, member } from "../../application/access/route-access.js";
import { actorId, emit, idSchema } from "../http-helpers.js";

const SCHEMAS = REQUIREMENTS_V2_ROOM_SCHEMAS;

/**
 * 任务所在讨论的项目成员；或这个任务的 Agent 的所有者——只放行收尾需要的：看详情（停止请求）、开始（共享已关时直接置停止）、
 * 回写为失败 / 已停止、停止。被移出项目后不留一直「执行中」的任务；服务层照旧按所有者 / 触发人授权。
 * 进度与完成会往讨论里写内容（回答是一条消息），只认项目成员：被移出的人写不进去（非成员 404）。
 */
const OWNER_OR_MEMBER = member("agentRun", { agentOwner: true });
const MEMBER_ONLY = member("agentRun");

/** 执行过程（本机截到 1.5MB）连同回答一起回写，放宽到 8MiB。 */
const RUN_WRITE_BODY_LIMIT = 8 * 1024 * 1024;

/** Agent 任务（模块「Agent」）：接收器拉取、所有者本机回写、触发人停止 / 重试。授权不符一律 404。 */
export function registerAgentRunRoutes(server: FastifyInstance, module: RoomsModule): void {
  const { realtime } = module;
  const runParams = idSchema("runId");

  server.get<{ Querystring: ListAgentRunsQuery }>(
    "/v2/agent-runs",
    // 跨项目（K6）：Agent 所有者看自己 Agent 的全部（接收器拉任务），其他人只看自己所在项目讨论里的。
    { config: CROSS_ACCESS, schema: { querystring: SCHEMAS.listAgentRuns } },
    async (request) => module.runs.list(actorId(request), request.query),
  );

  server.get<{ Params: { runId: string } }>(
    "/v2/agent-runs/:runId",
    { config: OWNER_OR_MEMBER, schema: { params: runParams } },
    async (request) => module.runs.detail(request.params.runId),
  );

  server.post<{ Params: { runId: string } }>(
    "/v2/agent-runs/:runId/start",
    { config: OWNER_OR_MEMBER, schema: { params: runParams } },
    async (request) => emit(realtime, await module.runs.start(actorId(request), request.params.runId)),
  );

  server.post<{ Params: { runId: string }; Body: AgentRunProgressRequest }>(
    "/v2/agent-runs/:runId/progress",
    { config: MEMBER_ONLY, bodyLimit: RUN_WRITE_BODY_LIMIT, schema: { params: runParams, body: SCHEMAS.agentRunProgress } },
    async (request) =>
      emit(realtime, await module.runs.progress(actorId(request), request.params.runId, request.body)),
  );

  server.post<{ Params: { runId: string }; Body: CompleteAgentRunRequest }>(
    "/v2/agent-runs/:runId/complete",
    { config: MEMBER_ONLY, bodyLimit: RUN_WRITE_BODY_LIMIT, schema: { params: runParams, body: SCHEMAS.completeAgentRun } },
    async (request) =>
      emit(realtime, await module.runs.complete(actorId(request), request.params.runId, request.body)),
  );

  server.post<{ Params: { runId: string }; Body: FinishAgentRunRequest }>(
    "/v2/agent-runs/:runId/finish",
    { config: OWNER_OR_MEMBER, bodyLimit: RUN_WRITE_BODY_LIMIT, schema: { params: runParams, body: SCHEMAS.finishAgentRun } },
    async (request) =>
      emit(realtime, await module.runs.finish(actorId(request), request.params.runId, request.body)),
  );

  server.post<{ Params: { runId: string } }>(
    "/v2/agent-runs/:runId/stop",
    { config: OWNER_OR_MEMBER, schema: { params: runParams } },
    async (request) => emit(realtime, await module.runs.stop(actorId(request), request.params.runId)),
  );

  server.post<{ Params: { runId: string } }>(
    "/v2/agent-runs/:runId/retry",
    { config: MEMBER_ONLY, schema: { params: runParams } },
    async (request) => emit(realtime, await module.runs.retry(actorId(request), request.params.runId)),
  );
}
