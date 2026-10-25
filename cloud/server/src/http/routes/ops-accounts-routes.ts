import {
  REQUIREMENTS_V2_SCHEMAS,
  type CreateOpsAccountRequest,
  type FinishOpsUsageRequest,
  type ListOpsUsageQuery,
  type OpsCredentialRequest,
  type PutOpsAccountAssignmentsRequest,
  type RecordOpsUsageRequest,
  type UpdateOpsAccountRequest,
} from "@suduo/cloud-contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { USER_ACCESS, admin, member } from "../../application/access/route-access.js";
import type { RequirementsEventHub } from "../../application/event-hub.js";
import type { OpsAccountService, OpsChange, OpsViewer } from "../../application/ops/ops-account-service.js";
import type { OpsTransportPolicy } from "../../application/ops/transport.js";
import { projectAccess } from "../access-guard.js";
import { actorId, idSchema } from "../http-helpers.js";

export interface OpsAccountRouteDependencies {
  ops: OpsAccountService;
  transport: OpsTransportPolicy;
  events: RequirementsEventHub;
}

/**
 * 团队运维账号（需求 suduo-team-ops-accounts-001，技术设计 4.5）。
 * 账号的登记、修改、删除、分配是管理类（ADR-0024 的凭据类操作）；列表、取凭据、使用记录是成员（服务层再按分配 / 主人收窄）。
 * 账号与分配有变动时在提交后推 `ops_accounts.changed { projectId }`（按项目推给成员）。
 */
export function registerOpsAccountRoutes(server: FastifyInstance, dependencies: OpsAccountRouteDependencies): void {
  const { ops, transport, events } = dependencies;

  const announce = <T>(outcome: OpsChange<T>): T => {
    if (outcome.changed) events.publish({ type: "ops_accounts.changed", projectId: outcome.projectId });
    return outcome.value;
  };
  const viewer = (request: FastifyRequest): OpsViewer => ({ userId: actorId(request), role: projectAccess(request).role });

  // 云端看到的这条连接是否加密、部署方是否放开了 HTTP：客户端据此事先置灰密码字段、显示警示（K13）。
  server.get("/v2/ops/transport", { config: USER_ACCESS }, async (request) => transport.describe(request));

  server.get<{ Params: { projectId: string } }>(
    "/v2/projects/:projectId/ops-accounts",
    { config: member("project"), schema: { params: idSchema("projectId") } },
    async (request) => ops.list(request.params.projectId, viewer(request)),
  );

  server.post<{ Params: { projectId: string }; Body: CreateOpsAccountRequest }>(
    "/v2/projects/:projectId/ops-accounts",
    { config: admin("project"), schema: { params: idSchema("projectId"), body: REQUIREMENTS_V2_SCHEMAS.createOpsAccount } },
    async (request, reply) => {
      const outcome = await ops.create(actorId(request), request.params.projectId, request.body, transport.allows(request));
      return reply.code(201).send(announce(outcome));
    },
  );

  server.patch<{ Params: { accountId: string }; Body: UpdateOpsAccountRequest }>(
    "/v2/ops-accounts/:accountId",
    { config: admin("opsAccount"), schema: { params: idSchema("accountId"), body: REQUIREMENTS_V2_SCHEMAS.updateOpsAccount } },
    async (request) => announce(await ops.update(actorId(request), request.params.accountId, request.body, transport.allows(request))),
  );

  server.delete<{ Params: { accountId: string } }>(
    "/v2/ops-accounts/:accountId",
    { config: admin("opsAccount"), schema: { params: idSchema("accountId") } },
    async (request, reply) => {
      announce(await ops.delete(actorId(request), request.params.accountId));
      return reply.code(204).send();
    },
  );

  server.put<{ Params: { accountId: string }; Body: PutOpsAccountAssignmentsRequest }>(
    "/v2/ops-accounts/:accountId/assignments",
    {
      config: admin("opsAccount"),
      schema: { params: idSchema("accountId"), body: REQUIREMENTS_V2_SCHEMAS.putOpsAccountAssignments },
    },
    // 只分给项目成员，不在项目里的人跳过、列在 skippedUserIds 里（ADR-0004，同拉人进讨论）。
    async (request) => announce(await ops.putAssignments(actorId(request), request.params.accountId, request.body.userIds)),
  );

  // 取凭据：被分配者或本项目管理员（服务层判断，没分配 404 OPS_NOT_ASSIGNED）；只在加密链路上（K13）；先记再给（K14）。
  server.post<{ Params: { accountId: string }; Body: OpsCredentialRequest }>(
    "/v2/ops-accounts/:accountId/credential",
    { config: member("opsAccount"), schema: { params: idSchema("accountId"), body: REQUIREMENTS_V2_SCHEMAS.opsCredential } },
    async (request, reply) => {
      const credential = await ops.credential(viewer(request), request.params.accountId, request.body, transport.allows(request));
      reply.header("Cache-Control", "no-store");
      return credential;
    },
  );

  server.get<{ Params: { projectId: string }; Querystring: ListOpsUsageQuery }>(
    "/v2/projects/:projectId/ops-usage",
    { config: member("project"), schema: { params: idSchema("projectId"), querystring: REQUIREMENTS_V2_SCHEMAS.listOpsUsage } },
    async (request) => ops.listUsage(viewer(request), request.params.projectId, request.query),
  );

  server.post<{ Params: { projectId: string }; Body: RecordOpsUsageRequest }>(
    "/v2/projects/:projectId/ops-usage",
    { config: member("project"), schema: { params: idSchema("projectId"), body: REQUIREMENTS_V2_SCHEMAS.recordOpsUsage } },
    async (request, reply) => reply.code(201).send(await ops.recordUsage(actorId(request), request.params.projectId, request.body)),
  );

  // 记录的主人补结果：不要求仍是项目成员（取了凭据之后被移出的人也能补上执行结果），只能补结果字段。
  // 服务层判断：不是自己的 404（与不存在相同）；已补过的不改写，回原记录并标 alreadyFinished。
  server.patch<{ Params: { usageId: string }; Body: FinishOpsUsageRequest }>(
    "/v2/ops-usage/:usageId",
    { config: USER_ACCESS, schema: { params: idSchema("usageId"), body: REQUIREMENTS_V2_SCHEMAS.finishOpsUsage } },
    async (request) => ops.finishUsage(actorId(request), request.params.usageId, request.body),
  );
}
