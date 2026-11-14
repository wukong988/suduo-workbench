import { DEFAULT_KNOWLEDGE_DOCS_PATH, type ProjectKnowledgeSettingsDto } from "@suduo/client-contracts";
import type { DatabasePort } from "../database-port.js";

export const DEFAULT_PROJECT_KNOWLEDGE_SETTINGS: ProjectKnowledgeSettingsDto = { enabled: true, docsPath: DEFAULT_KNOWLEDGE_DOCS_PATH };

/**
 * 项目知识库的设置（迁移 034；需求「项目记忆、知识库与工作方式」KR1）：用不用、知识库位置。按远程项目分，只存本机；
 * 没有行 = 缺省（启用、位置 `docs`）。个人偏好，以最后一次写为准（ADR-0004）。
 */
export class ProjectKnowledgeSettingsRepository {
  constructor(private readonly database: DatabasePort) {}

  get(projectId: string): ProjectKnowledgeSettingsDto {
    const row = this.database
      .prepare("SELECT enabled, docs_path FROM project_knowledge_settings WHERE remote_project_id = @projectId")
      .get<{ enabled: number; docs_path: string }>({ projectId });
    return row === undefined ? { ...DEFAULT_PROJECT_KNOWLEDGE_SETTINGS } : { enabled: row.enabled === 1, docsPath: row.docs_path };
  }

  save(projectId: string, patch: Partial<ProjectKnowledgeSettingsDto>, now = Date.now()): ProjectKnowledgeSettingsDto {
    const next = { ...this.get(projectId), ...patch };
    this.database
      .prepare(
        "INSERT INTO project_knowledge_settings (remote_project_id, enabled, docs_path, updated_at) VALUES (@projectId, @enabled, @docsPath, @now) " +
          "ON CONFLICT (remote_project_id) DO UPDATE SET enabled = excluded.enabled, docs_path = excluded.docs_path, updated_at = excluded.updated_at",
      )
      .run({ projectId, enabled: next.enabled ? 1 : 0, docsPath: next.docsPath, now });
    return next;
  }
}
