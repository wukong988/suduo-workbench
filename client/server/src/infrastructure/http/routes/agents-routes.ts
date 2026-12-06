import type { FastifyInstance } from "fastify";
import type {
  AgentAccessCheckDto,
  AgentLoginResultDto,
  AgentModelsResponse,
  CodexModelOptionDto,
  SaveWorkModePresetRequest,
  SetAgentKeyRequest,
  SetDefaultWorkModeRequest,
  UpdateAgentSettingsRequest,
} from "@suduo/client-contracts";
import type { AgentAccessChecker } from "../../../application/agents/agent-access-check.js";
import type { AgentCatalogService } from "../../../application/agents/agent-catalog-service.js";
import type { AgentModelCache } from "../../../application/agents/agent-model-cache.js";
import type { AgentUpdateService } from "../../../application/agents/agent-update-service.js";
import { agentModelList } from "../../../application/agents/agent-models.js";
import type { OpenTerminal } from "../../../application/agents/terminal-login.js";
import { ApiError } from "../../../application/api-error.js";

export interface AgentsRouteDependencies {
  /** 多 Agent（ADR-0014）；optional 保持旧 HTTP 测试工厂兼容。 */
  agents?: AgentCatalogService;
  openTerminal?: OpenTerminal;
  /** Codex 的 model/list 投影（Codex 会话的模型选择器）。 */
  codexModelOptions?: () => Promise<CodexModelOptionDto[]>;
  /** 用当前接入检测（Agent 接入整合 A2）；不给时不注册检测接口。 */
  agentAccessCheck?: AgentAccessChecker;
  /** 各家 Agent 上一次报的模型列表（A4）；没有时 Claude 给兜底、ACP 先不给。 */
  agentModels?: AgentModelCache;
  /** Claude Code 跟随默认时实际会用的模型（它自己的设置）；模型列表据此标「默认」。 */
  claudeDefaultModel?: () => Promise<string | null>;
  /** Agent 版本检查与升级（ADR-0035）；不给时不注册这几个接口。 */
  agentUpdates?: AgentUpdateService;
}

export function registerAgentsRoutes(server: FastifyInstance, dependencies: AgentsRouteDependencies): void {
  const agents = dependencies.agents;
  if (!agents) {
    return;
  }
  // ?wait=false：不等检测，先回缓存与「检测中」（界面轮询补状态）；默认等全部检测完（兼容 S1 的调用方）。
  server.get<{ Querystring: { wait?: string } }>("/api/v1/agents", async (request) =>
    request.query.wait === "false" ? agents.listNow() : agents.list(),
  );

  const updates = dependencies.agentUpdates;
  if (updates !== undefined) {
    // 版本与升级状态（ADR-0035）：?refresh=true 在后台重查最新版本（打开设置页时），这次先回缓存。
    server.get<{ Querystring: { refresh?: string } }>("/api/v1/agents/updates", async (request) => updates.overview(request.query.refresh === "true"));
    // 开始升级：立即返回（job 为 running），界面轮询下面的 GET；正在升级就回进行中的那一次。
    server.post<{ Params: { agentId: string } }>("/api/v1/agents/:agentId/upgrade", async (request) => updates.upgrade(request.params.agentId));
    server.get<{ Params: { agentId: string } }>("/api/v1/agents/:agentId/upgrade", async (request) => updates.status(request.params.agentId));
  }

  server.post<{ Params: { agentId: string } }>("/api/v1/agents/:agentId/recheck", async (request) =>
    agents.recheck(request.params.agentId),
  );

  // 一家的状态（有没过期的缓存就用缓存，没有就检测一次；A3 复核：Codex 登录成功后取一次，不强制重测）。
  server.get<{ Params: { agentId: string } }>("/api/v1/agents/:agentId", async (request) => agents.agentStatus(request.params.agentId));

  server.post<{ Params: { agentId: string } }>("/api/v1/agents/:agentId/login", async (request): Promise<AgentLoginResultDto> => {
    const command = agents.loginCommand(request.params.agentId);
    const opened = dependencies.openTerminal ? await dependencies.openTerminal(command) : false;
    return { opened, command };
  });

  // 模型选择器按 Agent 取选项（与 /api/v1/codex/models 同形），另带来源（A4：agent / cached / fallback / none）。
  server.get<{ Params: { agentId: string } }>("/api/v1/agents/:agentId/models", async (request): Promise<AgentModelsResponse> => {
    agents.descriptor(request.params.agentId);
    const list = await agentModelList(request.params.agentId, {
      codexModels: dependencies.codexModelOptions ?? (async () => []),
      cache: dependencies.agentModels,
      claudeDefaultModel: dependencies.claudeDefaultModel,
    });
    return { models: list.items.map((item) => item.id), items: list.items, source: list.source, updatedAt: list.updatedAt };
  });

  server.get("/api/v1/settings/agents", async () => agents.settings());

  server.put("/api/v1/settings/agents", async (request) => agents.updateSettings(requireObject<UpdateAgentSettingsRequest>(request.body)));

  // SuDuo 保管的 Key（A2，ADR-0018）：只写；读回只有 GET /api/v1/settings/agents 里的掩码。请求体不进日志。
  server.put<{ Params: { agentId: string } }>("/api/v1/settings/agents/:agentId/key", async (request) =>
    agents.setKey(request.params.agentId, requireObject<Partial<SetAgentKeyRequest>>(request.body).key),
  );

  server.delete<{ Params: { agentId: string } }>("/api/v1/settings/agents/:agentId/key", async (request) =>
    agents.deleteKey(request.params.agentId),
  );

  const accessCheck = dependencies.agentAccessCheck;
  if (accessCheck !== undefined) {
    server.post<{ Params: { agentId: string } }>("/api/v1/settings/agents/:agentId/check", async (request): Promise<AgentAccessCheckDto> => {
      agents.descriptor(request.params.agentId);
      return accessCheck.check(request.params.agentId);
    });
  }

  // 分工组合（分工组合需求 R1）：本机保存的「主理 + 执行」组合与默认分工。
  server.get("/api/v1/settings/work-mode-presets", async () => agents.workModePresets());

  server.post("/api/v1/settings/work-mode-presets", async (request) =>
    agents.createWorkModePreset(requireObject<SaveWorkModePresetRequest>(request.body)),
  );

  server.put<{ Params: { presetId: string } }>("/api/v1/settings/work-mode-presets/:presetId", async (request) =>
    agents.updateWorkModePreset(request.params.presetId, requireObject<SaveWorkModePresetRequest>(request.body)),
  );

  server.delete<{ Params: { presetId: string } }>("/api/v1/settings/work-mode-presets/:presetId", async (request) =>
    agents.deleteWorkModePreset(request.params.presetId),
  );

  server.put("/api/v1/settings/work-mode-default", async (request) =>
    agents.setDefaultWorkMode(requireObject<SetDefaultWorkModeRequest>(request.body)),
  );
}

function requireObject<T>(body: unknown): T {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
  }
  return body as T;
}
