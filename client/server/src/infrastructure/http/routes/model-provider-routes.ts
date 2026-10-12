import type { RestoreCodexLegacyProviderRequest } from "@suduo/client-contracts";
import type { FastifyInstance } from "fastify";
import { ApiError } from "../../../application/api-error.js";
import type { ModelProviderService } from "../../../application/model-provider-service.js";

export interface ModelProviderRouteDependencies {
  modelProvider: ModelProviderService;
}

/**
 * Codex 的模型清单与 0.11.0 遗留配置（Agent 接入整合 A2）：SuDuo 不再写 Codex 的配置，原来的保存（PUT）已删；
 * GET 只读出 0.11.0 写进 config.toml 的服务商项（迁移提示），还原由成员点了才做。
 */
export function registerModelProviderRoutes(
  server: FastifyInstance,
  dependencies: ModelProviderRouteDependencies,
): void {
  server.get("/api/v1/settings/model-provider", async () => dependencies.modelProvider.get());

  server.post("/api/v1/settings/model-provider/restore", async (request) => {
    const body = requireObject<Partial<RestoreCodexLegacyProviderRequest>>(request.body);
    if (body.removeModelKeys !== undefined && typeof body.removeModelKeys !== "boolean") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.mustBeBoolean("removeModelKeys"));
    }
    return dependencies.modelProvider.restore({ removeModelKeys: body.removeModelKeys === true });
  });

  server.get("/api/v1/codex/models", async () => {
    // 一次 model/list 分页同时给出旧字段 models（id 列表）与新增的 items（会话级参数选择器用）。
    const items = await dependencies.modelProvider.listModelOptions();
    return {
      models: items.map((item) => item.id),
      items,
    };
  });
}

function requireObject<T>(value: unknown): T {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
  }
  return value as T;
}
