import type { CapabilityKind, CapabilityProjectOverrideDto, JsonValue } from "@suduo/client-contracts";
import type { DatabasePort } from "../database-port.js";
import { parseJson, serializeJson } from "./repository-json.js";

/** 我的能力库（迁移 027，能力层一期）。config 的结构由 application/capabilities/capability-store.ts 解释。 */
export interface CapabilityRow {
  id: string;
  kind: CapabilityKind;
  name: string;
  shortName: string;
  config: JsonValue;
  installDir: string | null;
  createdAt: number;
  updatedAt: number;
}

interface Row {
  id: string;
  kind: CapabilityKind;
  name: string;
  short_name: string;
  config_json: string;
  install_dir: string | null;
  created_at: number;
  updated_at: number;
}

export class CapabilityRepository {
  constructor(private readonly database: DatabasePort) {}

  insert(row: CapabilityRow): void {
    this.database
      .prepare(
        [
          "INSERT INTO capabilities (id, kind, name, short_name, config_json, install_dir, created_at, updated_at)",
          "VALUES (@id, @kind, @name, @shortName, @config, @installDir, @createdAt, @updatedAt)",
        ].join(" "),
      )
      .run({
        id: row.id,
        kind: row.kind,
        name: row.name,
        shortName: row.shortName,
        config: serializeJson(row.config),
        installDir: row.installDir,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      });
  }

  getById(id: string): CapabilityRow | null {
    const row = this.database.prepare("SELECT * FROM capabilities WHERE id = @id").get<Row>({ id });
    return row ? map(row) : null;
  }

  list(): CapabilityRow[] {
    return this.database.prepare("SELECT * FROM capabilities ORDER BY created_at ASC, id ASC").all<Row>().map(map);
  }

  shortNameTaken(shortName: string): boolean {
    return this.database.prepare("SELECT 1 AS hit FROM capabilities WHERE short_name = @shortName").get<{ hit: number }>({ shortName }) !== undefined;
  }

  update(id: string, patch: { name: string; config: JsonValue; updatedAt: number }): void {
    this.database
      .prepare("UPDATE capabilities SET name = @name, config_json = @config, updated_at = @updatedAt WHERE id = @id")
      .run({ id, name: patch.name, config: serializeJson(patch.config), updatedAt: patch.updatedAt });
  }

  delete(id: string): void {
    this.database.prepare("DELETE FROM capabilities WHERE id = @id").run({ id });
  }

  /** 单独设置过的项目（没有行 = 启用）。 */
  projectOverrides(capabilityId: string): CapabilityProjectOverrideDto[] {
    return this.database
      .prepare("SELECT project_id, enabled FROM capability_projects WHERE capability_id = @capabilityId ORDER BY project_id ASC")
      .all<{ project_id: string; enabled: number }>({ capabilityId })
      .map((row) => ({ projectId: row.project_id, enabled: row.enabled === 1 }));
  }

  /** 整组替换单独设置。 */
  replaceProjectOverrides(capabilityId: string, overrides: readonly CapabilityProjectOverrideDto[], updatedAt: number): void {
    this.database.transaction(() => {
      this.database.prepare("DELETE FROM capability_projects WHERE capability_id = @capabilityId").run({ capabilityId });
      const insert = this.database.prepare(
        "INSERT INTO capability_projects (capability_id, project_id, enabled) VALUES (@capabilityId, @projectId, @enabled)",
      );
      for (const override of overrides) {
        insert.run({ capabilityId, projectId: override.projectId, enabled: override.enabled ? 1 : 0 });
      }
      this.database.prepare("UPDATE capabilities SET updated_at = @updatedAt WHERE id = @capabilityId").run({ capabilityId, updatedAt });
    })();
  }
}

function map(row: Row): CapabilityRow {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    shortName: row.short_name,
    config: parseJson(row.config_json),
    installDir: row.install_dir,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
