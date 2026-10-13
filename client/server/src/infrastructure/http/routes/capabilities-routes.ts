import type { FastifyInstance } from "fastify";
import type { CapabilityListDto, CapabilityToolDto, McpCapabilityTestDto } from "@suduo/client-contracts";
import { exposedToolNames, toolParams, toolRisk } from "../../../application/capabilities/capability-rules.js";
import type { CapabilityStore } from "../../../application/capabilities/capability-store.js";
import type { SkillInstaller } from "../../../application/capabilities/skill-installer.js";
import {
  describeUpstreamError,
  scrubSecrets,
  UpstreamMcpError,
  type UpstreamMcpPool,
  type UpstreamTool,
} from "../../../application/capabilities/upstream-mcp-pool.js";
import { messagesFor } from "../../../i18n/messages/index.js";

export interface CapabilitiesRouteDependencies {
  /** 我的能力（能力层一期 C1-1）；不给时不注册（保持旧 HTTP 测试工厂兼容）。 */
  capabilities?: {
    store: CapabilityStore;
    pool: Pick<UpstreamMcpPool, "listTools" | "stop">;
    skills: Pick<SkillInstaller, "install">;
  };
}

/** zip 以 base64 放在 JSON 里上送：30 MiB 的 zip 编码后约 40 MiB（0.11.0 的 Skills 页同用）。 */
export const SKILL_BODY_LIMIT = 42 * 1024 * 1024;

/**
 * 能力层一期接口（需求第十节）。请求体里的密钥不进日志：这里不记请求体，报错说明只带字段名；
 * 读回（列表、添加、修改、测试的结果）里密钥只有已填 / 掩码（ADR-0018）。
 */
export function registerCapabilitiesRoutes(server: FastifyInstance, dependencies: CapabilitiesRouteDependencies): void {
  const capabilities = dependencies.capabilities;
  if (capabilities === undefined) return;
  const { store, pool, skills } = capabilities;

  server.get("/api/v1/capabilities", async (): Promise<CapabilityListDto> => store.listDto());

  server.post("/api/v1/capabilities/mcp", async (request, reply) => reply.code(201).send(store.describe(store.createMcp(request.body))));

  server.put<{ Params: { id: string } }>("/api/v1/capabilities/mcp/:id", async (request) => {
    const record = store.updateMcp(request.params.id, request.body);
    // 改了连接方式：在跑的连接做完手上的调用就停，下次用到按新配置启动（只改名称不动它）。
    const body = request.body as Record<string, unknown> | null;
    if (body !== null && typeof body === "object" && body["config"] !== undefined) pool.stop(record.id);
    return store.describe(record);
  });

  server.delete<{ Params: { id: string } }>("/api/v1/capabilities/mcp/:id", async (request, reply) => {
    store.upstreamTarget(request.params.id);
    pool.stop(request.params.id);
    await store.remove(request.params.id, "mcp");
    return reply.code(204).send();
  });

  // 测试：连上游、列工具与只读 / 写判定。连不上不是接口错误：ok = false，原因如实给出（密钥值遮掉）。
  server.post<{ Params: { id: string } }>("/api/v1/capabilities/mcp/:id/test", async (request): Promise<McpCapabilityTestDto> => {
    const id = request.params.id;
    const record = store.get(id);
    const target = store.upstreamTarget(id);
    // 密钥在调用之前取好：测试途中换了密钥，上游拿到（可能打出来）的是这一份。
    const secrets = store.secretValues(id);
    const startedAt = Date.now();
    try {
      const list = await pool.listTools(target);
      const names = exposedToolNames(record.shortName, list.tools.map((tool) => tool.name));
      const tools = list.tools.map((tool) => toolDto(tool, names.get(tool.name) ?? tool.name));
      const read = tools.filter((tool) => tool.risk === "read").length;
      // 测试期间被删了：照常 404；连接方式被改了：结果照给，但不记成新配置的统计（C1-1 复核）。
      const current = store.get(id);
      const unchanged = JSON.stringify(store.upstreamTarget(id)) === JSON.stringify(target);
      const updated = unchanged ? store.recordToolStats(id, { total: tools.length, read, write: tools.length - read, testedAt: Date.now() }) : current;
      return { ok: true, durationMs: Date.now() - startedAt, server: list.server, tools, error: null, capability: store.describe(updated) };
    } catch (error) {
      if (!(error instanceof UpstreamMcpError)) throw error;
      // 先遮密钥再截断（describeUpstreamError 带 secrets）；外面再遮一遍兜底（说明文字以外的地方不会有密钥，遮了也无妨）。
      const message = scrubSecrets(describeUpstreamError(error, messagesFor(request.locale), secrets), secrets);
      return { ok: false, durationMs: Date.now() - startedAt, server: null, tools: [], error: { code: error.code, message }, capability: store.describe(store.get(id)) };
    }
  });

  server.post("/api/v1/capabilities/skills", { bodyLimit: SKILL_BODY_LIMIT }, async (request, reply) =>
    reply.code(201).send(store.describe(store.addSkill(await skills.install(request.body)))),
  );

  // 留下了安装目录（不在能力库里 / 删不掉）时回 200 告知是哪个目录，记录照删。
  server.delete<{ Params: { id: string } }>("/api/v1/capabilities/skills/:id", async (request, reply) => {
    const result = await store.remove(request.params.id, "skill");
    return result.keptInstallDir === null ? reply.code(204).send() : reply.code(200).send(result);
  });

  server.put<{ Params: { id: string } }>("/api/v1/capabilities/:id/projects", async (request) =>
    store.describe(store.setProjects(request.params.id, request.body)),
  );
}

function toolDto(tool: UpstreamTool, exposedName: string): CapabilityToolDto {
  const annotations = tool.annotations;
  const annotatedTitle = annotations !== undefined && typeof annotations["title"] === "string" ? annotations["title"] : null;
  return {
    name: tool.name,
    exposedName,
    title: typeof tool.title === "string" ? tool.title : annotatedTitle,
    description: typeof tool.description === "string" ? tool.description : "",
    risk: toolRisk(tool),
    params: toolParams(tool.inputSchema),
  };
}
