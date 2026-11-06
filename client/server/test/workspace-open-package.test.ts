import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceService } from "../src/application/workspace-service.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import type * as systemOpen from "../src/infrastructure/platform/system-open.js";
import { openWithSystemApp } from "../src/infrastructure/platform/system-open.js";

vi.mock("../src/infrastructure/platform/system-open.js", async (importOriginal) => ({
  ...(await importOriginal<typeof systemOpen>()),
  openWithSystemApp: vi.fn(async () => undefined),
}));

/** 会话回答里生成文件与项目外路径可点击 R4：项目内的目录「打开」时，程序包只显示位置，项目根目录照常打开。 */

const temporaryPaths: string[] = [];
beforeEach(() => vi.mocked(openWithSystemApp).mockClear());
afterEach(() => {
  for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function setup() {
  const parent = mkdtempSync(join(tmpdir(), "suduo-open-package-"));
  temporaryPaths.push(parent);
  // 根目录名字带点：不是程序包，是用户自己选的项目。
  const root = realpathSync(parent) + "/foo.com";
  mkdirSync(join(root, "tools/Evil.app"), { recursive: true });
  mkdirSync(join(root, "docs"));
  symlinkSync(join(root, "tools/Evil.app"), join(root, "docs/preview"));
  writeFileSync(join(root, "docs/a.md"), "# a");
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  const projects = new ProjectRepository(database);
  const project = projects.create({ name: "p", rootPath: root, rootPathKey: root });
  const service = new WorkspaceService(projects, new SessionRepository(database), { roots: () => [] }, undefined, {
    baselineRoot: join(parent, "baselines"),
  });
  return { root, service, projectId: project.id };
}

describe("项目内的目录「打开」", () => {
  it("项目根目录名字带点也照常打开；普通目录打开；程序包与指向它的链接只显示位置；文件不受影响", async () => {
    const { root, service, projectId } = setup();
    for (const path of ["", "docs", "tools/Evil.app", "docs/preview", "docs/a.md"]) {
      await service.openWithSystem(projectId, path, "open");
    }
    expect(vi.mocked(openWithSystemApp).mock.calls.map(([path, mode]) => [path, mode])).toEqual([
      [root, "open"],
      [join(root, "docs"), "open"],
      [join(root, "tools/Evil.app"), "reveal"],
      [join(root, "tools/Evil.app"), "reveal"],
      [join(root, "docs/a.md"), "open"],
    ]);
  });

  it("其余打开方式不降级，用编辑器打开时带上行号", async () => {
    const { root, service, projectId } = setup();
    await service.openWithSystem(projectId, "tools/Evil.app", "terminal");
    await service.openWithSystem(projectId, "docs/a.md", "vscode", 3);
    expect(vi.mocked(openWithSystemApp).mock.calls).toEqual([
      [join(root, "tools/Evil.app"), "terminal", undefined],
      [join(root, "docs/a.md"), "vscode", 3],
    ]);
  });
});
