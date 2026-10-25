import {
  REQUIREMENTS_V2_ROOM_SCHEMAS,
  type CreateChangeProposalRequest,
  type DecideChangeProposalRequest,
} from "@suduo/cloud-contracts";
import type { FastifyInstance } from "fastify";
import type { RequirementsEventHub } from "../../application/event-hub.js";
import type { RoomsModule } from "../../application/rooms/module.js";
import { member } from "../../application/access/route-access.js";
import { actorId, emit, idSchema } from "../http-helpers.js";

const SCHEMAS = REQUIREMENTS_V2_ROOM_SCHEMAS;

/**
 * 讨论里的改动提案（需求看板接入 Lark X6，技术设计 七）：房间任务提出（所有者本机）、讨论里的列表与单条、追加决定。全部需登录、只对项目成员开放（访问声明见各路由的 config.access）。
 * 变化推两处：房间事件 `room.change_proposal`（打开着的讨论刷新提案卡；较早的客户端不认识，直接忽略）与需求事件
 * `external_item.changed {what: proposals}`（这一行的 SuDuo 动态与卡片）。
 */
export function registerChangeProposalRoutes(server: FastifyInstance, module: RoomsModule, events: RequirementsEventHub): void {
  const { realtime } = module;

  server.post<{ Params: { runId: string }; Body: CreateChangeProposalRequest }>(
    "/v2/agent-runs/:runId/change-proposals",
    { config: member("agentRun"), schema: { params: idSchema("runId"), body: SCHEMAS.createChangeProposal } },
    async (request, reply) => {
      const { proposal, projectId } = emit(realtime, await module.proposals.create(actorId(request), request.params.runId, request.body));
      events.publish({ type: "external_item.changed", projectId, externalItemId: proposal.externalItemId, what: "proposals" });
      return reply.code(201).send(proposal);
    },
  );

  server.get<{ Params: { roomId: string } }>(
    "/v2/rooms/:roomId/change-proposals",
    { config: member("room"), schema: { params: idSchema("roomId") } },
    async (request) => module.proposals.list(request.params.roomId),
  );

  server.get<{ Params: { proposalId: string } }>(
    "/v2/change-proposals/:proposalId",
    { config: member("changeProposal"), schema: { params: idSchema("proposalId") } },
    async (request) => module.proposals.get(request.params.proposalId),
  );

  server.post<{ Params: { proposalId: string }; Body: DecideChangeProposalRequest }>(
    "/v2/change-proposals/:proposalId/decisions",
    { config: member("changeProposal"), schema: { params: idSchema("proposalId"), body: SCHEMAS.decideChangeProposal } },
    async (request) => {
      const { proposal, projectId } = emit(realtime, await module.proposals.decide(actorId(request), request.params.proposalId, request.body));
      events.publish({ type: "external_item.changed", projectId, externalItemId: proposal.externalItemId, what: "proposals" });
      return proposal;
    },
  );
}
