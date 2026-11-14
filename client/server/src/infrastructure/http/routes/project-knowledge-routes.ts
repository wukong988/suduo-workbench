import type {
  KnowledgeDocContentResponse,
  KnowledgeHealthResponse,
  KnowledgePendingWrapUpResponse,
  KnowledgeScaffoldPlanResponse,
  KnowledgeScaffoldResult,
  KnowledgeSyncDto,
  KnowledgeSyncFetchResponse,
  PlaybookInfoResponse,
  ProjectKnowledgeResponse,
  ProjectKnowledgeSettingsDto,
} from "@suduo/client-contracts";
import type { FastifyInstance } from "fastify";
import { ApiError } from "../../../application/api-error.js";
import type { ProjectKnowledgeService } from "../../../application/knowledge/project-knowledge-service.js";
import { messagesFor } from "../../../i18n/messages/index.js";

export interface ProjectKnowledgeRouteDependencies {
  projectKnowledge: ProjectKnowledgeService;
}

type ProjectParams = { projectId: string };

/**
 * 项目知识库的本机接口（需求「项目记忆、知识库与工作方式」K2-1）：项目设置「知识库」与会话右栏「相关文档」用。
 * 全部只读文档（KR2）；写的只有两个本机设置。按远程项目 id 找它关联的本机目录，不向云端核对成员身份。
 */
export function registerProjectKnowledgeRoutes(server: FastifyInstance, dependencies: ProjectKnowledgeRouteDependencies): void {
  const knowledge = dependencies.projectKnowledge;

  server.get<{ Params: ProjectParams }>("/api/v1/project-knowledge/:projectId", async (request): Promise<ProjectKnowledgeResponse> =>
    knowledge.overview(projectIdOf(request.params)),
  );

  server.put<{ Params: ProjectParams }>("/api/v1/project-knowledge/:projectId/settings", async (request): Promise<ProjectKnowledgeSettingsDto> =>
    knowledge.saveSettings(projectIdOf(request.params), request.body),
  );

  // 体检（K2-4）：只读；人点了才算（读各篇正文、问看板上的需求状态）。
  server.get<{ Params: ProjectParams }>("/api/v1/project-knowledge/:projectId/health", async (request): Promise<KnowledgeHealthResponse> =>
    knowledge.health(projectIdOf(request.params)),
  );

  // 文档结构脚手架（K3，4.3.3）：先看要建什么（不写任何东西），人确认后才生成；只新建、不覆盖。
  server.post<{ Params: ProjectParams }>("/api/v1/project-knowledge/:projectId/scaffold/plan", async (request): Promise<KnowledgeScaffoldPlanResponse> =>
    knowledge.scaffoldPlan(projectIdOf(request.params), request.body),
  );

  server.post<{ Params: ProjectParams }>("/api/v1/project-knowledge/:projectId/scaffold", async (request): Promise<KnowledgeScaffoldResult> =>
    knowledge.scaffoldApply(projectIdOf(request.params), request.body),
  );

  // 内置的工作方式（K3）给人看的说明：「文档驱动」会加进开场的规则全文、会挂上的内置 Skill（按请求的语言）。
  server.get("/api/v1/playbook", async (request): Promise<PlaybookInfoResponse> => {
    const text = messagesFor(request.locale).playbook;
    return { rules: [...text.prompt.rules], skills: text.skills.map((skill) => ({ ...skill })) };
  });

  // 该收尾的需求（KV3，概览页的知识库卡片）：只读；要问看板上的需求状态，不读文档正文。
  server.get<{ Params: ProjectParams }>("/api/v1/project-knowledge/:projectId/pending-wrap-up", async (request): Promise<KnowledgePendingWrapUpResponse> =>
    knowledge.pendingWrapUp(projectIdOf(request.params)),
  );

  // 同步状态（K2-5）：读本机 git，不联网。
  server.get<{ Params: ProjectParams }>("/api/v1/project-knowledge/:projectId/sync", async (request): Promise<KnowledgeSyncDto> =>
    knowledge.sync(projectIdOf(request.params)),
  );

  // 核对远端：人点了才联网（git fetch）。没核对上回 200 带原因，不当成错误。
  server.post<{ Params: ProjectParams }>("/api/v1/project-knowledge/:projectId/sync/fetch", async (request): Promise<KnowledgeSyncFetchResponse> =>
    knowledge.syncFetch(projectIdOf(request.params)),
  );

  server.get<{ Params: ProjectParams; Querystring: { path?: string } }>(
    "/api/v1/project-knowledge/:projectId/doc",
    async (request): Promise<KnowledgeDocContentResponse> => knowledge.readDoc(projectIdOf(request.params), request.query.path),
  );
}

function projectIdOf(params: ProjectParams): string {
  const projectId = params.projectId;
  if (projectId.trim() === "" || projectId.trim() !== projectId || projectId.length > 200) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.memory.validation.projectInvalid);
  }
  return projectId;
}
