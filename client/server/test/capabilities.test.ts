import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentRuntime,
  ApproveResult,
  CapabilityDto,
  CapabilityListDto,
  CodexTransportFactory,
  McpCapabilityTestDto,
  RuntimeEventDraft,
  StartThreadResult,
  StartTurnResult,
} from "@suduo/client-contracts";
import { ApiError } from "../src/application/api-error.js";
import {
  capabilitySupport,
  exposedToolNames,
  namespacedToolName,
  shortNameBase,
  toolParams,
  toolRisk,
  uniqueShortName,
} from "../src/application/capabilities/capability-rules.js";
import { CapabilityStore } from "../src/application/capabilities/capability-store.js";
import { SkillAdminService } from "../src/application/skill-admin-service.js";
import { SkillInstaller } from "../src/application/capabilities/skill-installer.js";
import { scrubSecrets, UpstreamMcpPool } from "../src/application/capabilities/upstream-mcp-pool.js";
import { LocalSecretStore } from "../src/application/secrets/local-secret-store.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { CapabilityRepository } from "../src/infrastructure/db/repositories/capability-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { createSuDuoApplication } from "../src/server-application.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";
import { localAuthHeader } from "./helpers/local-auth.js";

/**
 * 能力层一期 C1-1（能力库后端基础）：纯规则（D-T10 / D-T11）、能力存储（短名、密钥分开存、删除清理、按项目启用）、
 * Skill 安装（本地目录 / zip / git 与校验）、接口（密钥只回掩码、不进日志）、应用装配（关闭时停连接池）。
 * 连接池本身见 upstream-mcp-pool.test.ts。
 */

const FAKE_UPSTREAM = fileURLToPath(new URL("./fixtures/fake-upstream-mcp.mjs", import.meta.url));
const SECRET = "pg://reader:S3CRET-pass-0042@db.internal/shop";
const SKILL_MD = ["---", "name: commit-style", "description: 本组提交信息的写法", "---", "", "# 提交信息", "", "第一行写动词开头的短句。", "第二行空行。"].join("\n");

const dirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function tempDir(prefix = "suduo-cap-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function setup() {
  const dir = tempDir();
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  cleanups.push(() => database.close());
  const projects = new ProjectRepository(database);
  const project = projects.create({ id: "proj-shop", name: "shop", rootPath: join(dir, "shop"), rootPathKey: join(dir, "shop"), now: 1 });
  const secretsFile = join(dir, "secrets", "access.json");
  const secrets = new LocalSecretStore(secretsFile, Date.now, () => undefined);
  const rootDir = join(dir, "capabilities");
  let clock = 1_000;
  const store = new CapabilityStore({
    repository: new CapabilityRepository(database),
    secrets,
    projectExists: (id) => projects.getById(id) !== null,
    rootDir,
    now: () => (clock += 10),
  });
  const installer = new SkillInstaller({ rootDir });
  return { dir, database, projects, project, secrets, secretsFile, rootDir, store, installer };
}

function readSecrets(file: string): Record<string, { value: string }> {
  return (JSON.parse(readFileSync(file, "utf8")) as { entries: Record<string, { value: string }> }).entries;
}

function stdioConfig(token = SECRET, script = FAKE_UPSTREAM) {
  return {
    transport: "stdio",
    command: process.execPath,
    args: [script],
    env: [
      { name: "FAKE_MCP_TOKEN", secret: true, value: token },
      { name: "MODE", value: "readonly" },
    ],
  };
}

/**
 * 造一个 stored 的 zip：一段 size 字节的数据，count 个中央目录项都指向它，登记的解压后大小全写 0
 * （C1-1 复核的复现手法：fflate 会按 size 给每一项各复制一份）。
 */
function overlappingStoredZip(count: number, size: number): Uint8Array {
  const base = zipSync({ "SKILL.md": new Uint8Array(size).fill(65) }, { level: 0 });
  const view = new DataView(base.buffer, base.byteOffset, base.byteLength);
  let eocd = base.length - 22;
  while (view.getUint32(eocd, true) !== 0x06054b50) eocd -= 1;
  const centralOffset = view.getUint32(eocd + 16, true);
  const header = base.slice(centralOffset, centralOffset + 46);
  const entries: Uint8Array[] = [];
  for (let index = 0; index < count; index += 1) {
    const name = strToU8(index === 0 ? "SKILL.md" : `f${String(index)}.md`);
    const entry = new Uint8Array(46 + name.length);
    entry.set(header);
    entry.set(name, 46);
    const entryView = new DataView(entry.buffer);
    entryView.setUint32(24, 0, true);
    entryView.setUint16(28, name.length, true);
    entryView.setUint16(30, 0, true);
    entryView.setUint16(32, 0, true);
    entries.push(entry);
  }
  const central = Buffer.concat(entries);
  const out = Buffer.alloc(centralOffset + central.length + 22);
  Buffer.from(base.subarray(0, centralOffset)).copy(out, 0);
  central.copy(out, centralOffset);
  const end = out.subarray(centralOffset + central.length);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  return new Uint8Array(out);
}

/** 一段数据（stored 或 deflate）配 count 个中央目录项都指向它（登记的解压后大小写 0）。 */
function sharedDataZip(stream: Uint8Array, method: number, count: number): Uint8Array {
  const name = strToU8("SKILL.md");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(stream.length, 18);
  local.writeUInt16LE(name.length, 26);
  const body = Buffer.concat([local, name, stream]);
  const centrals: Buffer[] = [];
  for (let index = 0; index < count; index += 1) {
    const entryName = Buffer.from(`f${String(index)}.md`);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(method, 10);
    header.writeUInt32LE(stream.length, 20);
    header.writeUInt16LE(entryName.length, 28);
    centrals.push(Buffer.concat([header, entryName]));
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(body.length, 16);
  return new Uint8Array(Buffer.concat([body, central, end]));
}

/** 全是空的固定 Huffman 块（每块 10 位，解出 0 字节）的 deflate 流，约 bytes 字节。 */
function emptyFixedBlocks(bytes: number): Uint8Array {
  const blocks = Math.floor((bytes * 8) / 10) - 1;
  const out = new Uint8Array(bytes + 2);
  let bit = 0;
  const put = (value: number, bits: number) => {
    for (let index = 0; index < bits; index += 1) {
      if ((value >> index) & 1) out[bit >> 3]! |= 1 << (bit & 7);
      bit += 1;
    }
  };
  for (let index = 0; index < blocks; index += 1) {
    put(0, 1);
    put(1, 2);
    put(0, 7);
  }
  put(1, 1);
  put(1, 2);
  put(0, 7);
  return out.subarray(0, (bit + 7) >> 3);
}

/** 把 zip 中央目录里每一项登记的解压后大小改成 0（deflate 条目照样能解出原来那么大）。 */
function understateSizes(zip: Uint8Array): Uint8Array {
  const out = new Uint8Array(zip);
  const view = new DataView(out.buffer);
  for (let offset = 0; offset + 46 <= out.length; offset += 1) {
    if (view.getUint32(offset, true) === 0x02014b50) view.setUint32(offset + 24, 0, true);
  }
  return out;
}

function writeSkill(dir: string, content = SKILL_MD): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), content);
  return dir;
}

function apiError(run: () => unknown): ApiError {
  try {
    run();
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error("expected an ApiError");
}

async function apiErrorAsync(promise: Promise<unknown>): Promise<ApiError> {
  const error = await promise.then(
    () => null,
    (failure: unknown) => failure,
  );
  if (error instanceof ApiError) return error;
  throw new Error("expected an ApiError, got " + String(error));
}

describe("能力规则（纯函数，供 C1-2 复用）", () => {
  it("只读 / 写：只有 annotations.readOnlyHint === true 才算只读", () => {
    expect(toolRisk({ name: "a", annotations: { readOnlyHint: true } })).toBe("read");
    expect(toolRisk({ name: "a", annotations: { readOnlyHint: false } })).toBe("write");
    expect(toolRisk({ name: "a", annotations: { readOnlyHint: "true" } })).toBe("write");
    expect(toolRisk({ name: "a", annotations: { destructiveHint: false } })).toBe("write");
    expect(toolRisk({ name: "a" })).toBe("write");
    expect(toolRisk(null)).toBe("write");
  });

  it("工具名：<短名>__<工具名>；超过 64 字符截断加 6 位哈希；不安全字符换成下划线；同一服务里撞名的改用带哈希的写法", () => {
    expect(namespacedToolName("jira", "create_issue")).toBe("jira__create_issue");
    expect(namespacedToolName("jira", "issues.get/v2")).toBe("jira__issues_get_v2");
    const long = "x".repeat(70);
    const first = namespacedToolName("db_readonly", long + "_one");
    const second = namespacedToolName("db_readonly", long + "_two");
    expect(first).toHaveLength(64);
    expect(second).toHaveLength(64);
    expect(first).not.toBe(second);
    expect(first).toMatch(/^db_readonly__x+_[0-9a-f]{6}$/);
    expect(namespacedToolName("db_readonly", long + "_one")).toBe(first);
    const names = exposedToolNames("svc", ["a.b", "a_b", "c"]);
    expect(names.get("a.b")).toBe("svc__a_b");
    expect(names.get("a_b")).toMatch(/^svc__a_b_[0-9a-f]{6}$/);
    expect(names.get("c")).toBe("svc__c");
  });

  it("短名：小写、只留 [a-z0-9_]、生成不出来用兜底；冲突加序号；不占 suduo", () => {
    expect(shortNameBase("DB Readonly", "mcp")).toBe("db_readonly");
    expect(shortNameBase("  @acme/pg-mcp  ", "mcp")).toBe("acme_pg_mcp");
    expect(shortNameBase("数据库", "mcp")).toBe("mcp");
    expect(shortNameBase("a".repeat(40), "mcp")).toHaveLength(32);
    const taken = new Set(["db_readonly", "db_readonly_2"]);
    expect(uniqueShortName("DB Readonly", "mcp", (candidate) => taken.has(candidate))).toBe("db_readonly_3");
    expect(uniqueShortName("SuDuo", "mcp", () => false)).toBe("suduo_2");
  });

  it("支持矩阵：MCP 对所有已接 Agent 原生；Skill 对 Codex、Claude 原生，ACP 降级", () => {
    expect(capabilitySupport("mcp", "acp")).toBe("native");
    expect(capabilitySupport("mcp", "codex-app-server")).toBe("native");
    expect(capabilitySupport("skill", "codex-app-server")).toBe("native");
    expect(capabilitySupport("skill", "claude-sdk")).toBe("native");
    expect(capabilitySupport("skill", "acp")).toBe("degraded");
  });

  it("inputSchema 摘要：顶层属性、类型、必填", () => {
    expect(toolParams({ type: "object", properties: { id: { type: "string" }, n: { type: ["integer", "null"] }, raw: {} }, required: ["id"] })).toEqual([
      { name: "id", type: "string", required: true },
      { name: "n", type: "integer|null", required: false },
      { name: "raw", type: null, required: false },
    ]);
    expect(toolParams(undefined)).toEqual([]);
  });
});

describe("能力存储", () => {
  it("添加 MCP：密钥存本机密钥文件、config_json 里只有占位；读回只有掩码；短名冲突加序号", () => {
    const { store, database, secretsFile } = setup();
    const created = store.createMcp({ name: "DB Readonly", config: stdioConfig() });
    expect(created.shortName).toBe("db_readonly");
    const row = database.prepare("SELECT config_json FROM capabilities WHERE id = @id").get<{ config_json: string }>({ id: created.id });
    expect(row!.config_json).not.toContain(SECRET);
    expect(JSON.parse(row!.config_json)).toMatchObject({ server: { env: [{ name: "FAKE_MCP_TOKEN", secret: true }, { name: "MODE", secret: false, value: "readonly" }] } });
    expect(readSecrets(secretsFile)[`capability:${created.id}:env.FAKE_MCP_TOKEN`]!.value).toBe(SECRET);

    const dto = store.describe(created);
    expect(JSON.stringify(dto)).not.toContain(SECRET);
    expect(dto.mcp!.env).toEqual([
      { name: "FAKE_MCP_TOKEN", secret: true, value: null, filled: true, masked: "••••shop" },
      { name: "MODE", secret: false, value: "readonly", filled: true, masked: null },
    ]);
    expect(dto.projects).toEqual({ allProjects: true, overrides: [] });
    expect(dto.source.type).toBe("manual");
    expect(dto.support.every((entry) => entry.level === "native")).toBe(true);

    expect(store.createMcp({ name: "db-readonly", config: stdioConfig() }).shortName).toBe("db_readonly_2");
    expect(store.upstreamTarget(created.id)).toMatchObject({ transport: "stdio", env: { FAKE_MCP_TOKEN: SECRET, MODE: "readonly" } });
  });

  it("修改：密钥不带值 = 保留，空串 = 清掉，去掉的字段与换了传输方式的凭据一并删掉；短名不变", () => {
    const { store, secretsFile } = setup();
    const created = store.createMcp({
      name: "Jira",
      config: { transport: "stdio", command: "jira-mcp", env: [{ name: "TOKEN", secret: true, value: "token-aaaa-1111" }, { name: "OTHER", secret: true, value: "other-bbbb-2222" }] },
    });
    const prefix = `capability:${created.id}:`;
    store.updateMcp(created.id, { name: "Jira Cloud", config: { transport: "stdio", command: "jira-mcp", env: [{ name: "TOKEN", secret: true }] } });
    const kept = store.get(created.id);
    expect(kept.name).toBe("Jira Cloud");
    expect(kept.shortName).toBe("jira");
    expect(Object.keys(readSecrets(secretsFile)).filter((ref) => ref.startsWith(prefix))).toEqual([`${prefix}env.TOKEN`]);
    expect(store.describe(kept).mcp!.env[0]).toMatchObject({ filled: true, masked: "••••1111" });

    store.updateMcp(created.id, { config: { transport: "stdio", command: "jira-mcp", env: [{ name: "TOKEN", secret: true, value: "" }] } });
    expect(store.describe(store.get(created.id)).mcp!.env[0]).toMatchObject({ filled: false, masked: null });

    store.updateMcp(created.id, { config: { transport: "stdio", command: "jira-mcp", env: [{ name: "TOKEN", secret: true, value: "token-cccc-3333" }] } });
    store.updateMcp(created.id, { config: { transport: "http", url: "https://jira.example.com/mcp", headers: [{ name: "Authorization", secret: true, value: "Bearer zzzz-4444" }] } });
    expect(Object.keys(readSecrets(secretsFile)).filter((ref) => ref.startsWith(prefix))).toEqual([`${prefix}header.authorization`]);
    expect(store.upstreamTarget(created.id)).toEqual({ id: created.id, transport: "http", url: "https://jira.example.com/mcp", headers: { Authorization: "Bearer zzzz-4444" } });
  });

  it("测试统计：记下；连接方式变了就作废", () => {
    const { store } = setup();
    const created = store.createMcp({ name: "x", config: { transport: "http", url: "https://x.example.com/mcp" } });
    store.recordToolStats(created.id, { total: 3, read: 2, write: 1, testedAt: 5 });
    expect(store.describe(store.updateMcp(created.id, { name: "y" })).mcp!.tools).toEqual({ total: 3, read: 2, write: 1, testedAt: 5 });
    expect(store.describe(store.updateMcp(created.id, { config: { transport: "http", url: "https://y.example.com/mcp" } })).mcp!.tools).toBeNull();
  });

  it("输入校验：报错只带字段名，不带值（值可能是密钥）", () => {
    const { store } = setup();
    const badHeader = apiError(() =>
      store.createMcp({ name: "x", config: { transport: "http", url: "https://x.example.com", headers: [{ name: "Authorization", secret: true, value: `Bearer ${SECRET}\r\nX-Evil: 1` }] } }),
    );
    expect(badHeader.statusCode).toBe(400);
    expect(badHeader.message).toContain("Authorization");
    expect(badHeader.message).not.toContain(SECRET);
    expect(apiError(() => store.createMcp({ name: "", config: stdioConfig() })).code).toBe("VALIDATION_ERROR");
    expect(apiError(() => store.createMcp({ name: "x", config: { transport: "ws", url: "x" } })).code).toBe("VALIDATION_ERROR");
    expect(apiError(() => store.createMcp({ name: "x", config: { transport: "http", url: "file:///etc/passwd" } })).code).toBe("VALIDATION_ERROR");
    expect(apiError(() => store.createMcp({ name: "x", config: { transport: "stdio", command: "a", env: [{ name: "1BAD" }] } })).code).toBe("VALIDATION_ERROR");
    expect(apiError(() => store.createMcp({ name: "x", config: { transport: "http", url: "https://x", headers: [{ name: "A" }, { name: "a" }] } })).code).toBe("VALIDATION_ERROR");
    expect(apiError(() => store.get("missing")).statusCode).toBe(404);
  });

  it("按项目启用：没设置 = 全部启用；关掉的项目不在启用集合里；不存在的项目报错；空数组回到全部启用", () => {
    const { store, project } = setup();
    const created = store.createMcp({ name: "x", config: stdioConfig() });
    expect(store.enabledFor(project.id).map((record) => record.id)).toEqual([created.id]);
    const off = store.setProjects(created.id, { overrides: [{ projectId: project.id, enabled: false }] });
    expect(store.describe(off).projects).toEqual({ allProjects: false, overrides: [{ projectId: project.id, enabled: false }] });
    expect(store.enabledFor(project.id)).toEqual([]);
    expect(store.enabledFor("another-project").map((record) => record.id)).toEqual([created.id]);
    expect(apiError(() => store.setProjects(created.id, { overrides: [{ projectId: "nope", enabled: false }] })).statusCode).toBe(400);
    expect(apiError(() => store.setProjects(created.id, { overrides: "x" })).statusCode).toBe(400);
    expect(store.describe(store.setProjects(created.id, { overrides: [] })).projects).toEqual({ allProjects: true, overrides: [] });
  });

  it("删除：清掉这项能力的全部凭据；Skill 连安装目录一起删；类型对不上当作没有", async () => {
    const { store, secretsFile, installer, dir } = setup();
    const keep = store.createMcp({ name: "keep", config: stdioConfig("keep-token-0001") });
    const doomed = store.createMcp({ name: "doomed", config: stdioConfig() });
    await expect(store.remove(doomed.id, "skill")).rejects.toMatchObject({ statusCode: 404 });
    await store.remove(doomed.id, "mcp");
    expect(Object.keys(readSecrets(secretsFile))).toEqual([`capability:${keep.id}:env.FAKE_MCP_TOKEN`]);
    expect(store.list().map((record) => record.id)).toEqual([keep.id]);

    const skill = store.addSkill(await installer.install({ source: "folder", path: writeSkill(join(dir, "src-skill")) }));
    expect(existsSync(skill.installDir!)).toBe(true);
    await store.remove(skill.id, "skill");
    expect(existsSync(skill.installDir!)).toBe(false);
    expect(store.list().map((record) => record.id)).toEqual([keep.id]);
  });

  it("删 Skill：安装目录不在能力库里（记录被改过）时不碰那些文件、照删记录并告知；删不掉目录时同样照删记录", async () => {
    const { store, database, dir, installer, rootDir } = setup();
    const outside = writeSkill(join(dir, "outside"));
    const skill = store.addSkill({ name: "x", skillName: "x", description: "d", preview: "", installDir: outside, source: { type: "folder", location: outside, ref: null, subdir: null } });
    expect(store.describe(skill).skill!.installDir).toBe(outside);
    expect(await store.remove(skill.id, "skill")).toEqual({ id: skill.id, keptInstallDir: outside });
    expect(existsSync(join(outside, "SKILL.md"))).toBe(true);
    expect(database.prepare("SELECT COUNT(*) AS n FROM capabilities").get<{ n: number }>()!.n).toBe(0);

    // 删不掉（skills/ 只读）：记录照删，告知留下的目录。
    const stuck = store.addSkill(await installer.install({ source: "folder", path: writeSkill(join(dir, "stuck-src")) }));
    chmodSync(join(rootDir, "skills"), 0o555);
    cleanups.push(() => chmodSync(join(rootDir, "skills"), 0o755));
    expect(await store.remove(stuck.id, "skill")).toEqual({ id: stuck.id, keptInstallDir: stuck.installDir });
    expect(store.list()).toEqual([]);
  });

  it("Skill 的安装目录只存目录名：数据目录搬家后照常显示与删除；首版存的绝对路径（…/capabilities/skills/<名>）按目录名认", async () => {
    const { database, dir, secrets, projects } = setup();
    const oldRoot = join(dir, "data-old", "capabilities");
    const first = new CapabilityStore({ repository: new CapabilityRepository(database), secrets, projectExists: () => true, rootDir: oldRoot });
    const skill = first.addSkill(await new SkillInstaller({ rootDir: oldRoot }).install({ source: "folder", path: writeSkill(join(dir, "skill-src")) }));
    expect(database.prepare("SELECT install_dir FROM capabilities WHERE id = @id").get<{ install_dir: string }>({ id: skill.id })!.install_dir).toBe("commit-style");

    // 搬家：整个数据目录挪走，换个能力库目录重新打开。
    const newRoot = join(dir, "data-new", "capabilities");
    mkdirSync(join(dir, "data-new"));
    renameSync(oldRoot, newRoot);
    const moved = new CapabilityStore({ repository: new CapabilityRepository(database), secrets, projectExists: (id) => projects.getById(id) !== null, rootDir: newRoot });
    expect(moved.describe(moved.get(skill.id)).skill!.installDir).toBe(join(newRoot, "skills", "commit-style"));
    expect(await moved.remove(skill.id, "skill")).toEqual({ id: skill.id, keptInstallDir: null });
    expect(existsSync(join(newRoot, "skills", "commit-style"))).toBe(false);

    // 首版的绝对路径。
    writeSkill(join(newRoot, "skills", "legacy"));
    database
      .prepare("INSERT INTO capabilities (id, kind, name, short_name, config_json, install_dir, created_at, updated_at) VALUES ('legacy', 'skill', 'legacy', 'legacy', '{}', @dir, 1, 1)")
      .run({ dir: "/somewhere/else/capabilities/skills/legacy" });
    expect(moved.get("legacy").installDir).toBe(join(newRoot, "skills", "legacy"));
    expect(await moved.remove("legacy", "skill")).toEqual({ id: "legacy", keptInstallDir: null });
    expect(existsSync(join(newRoot, "skills", "legacy"))).toBe(false);
  });

  it("密钥变量：参数与地址里写 ${名}；落盘与读回只有占位与掩码，连上游时才替换；没定义的引用原样留着", () => {
    const { store, database, secretsFile } = setup();
    const created = store.createMcp({
      name: "pg",
      config: {
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-postgres", "${PG_URL}", "${UNDEFINED}"],
        secretVars: [{ name: "PG_URL", value: SECRET }],
      },
    });
    const row = database.prepare("SELECT config_json FROM capabilities WHERE id = @id").get<{ config_json: string }>({ id: created.id });
    expect(row!.config_json).not.toContain(SECRET);
    const dto = store.describe(created);
    expect(JSON.stringify(dto)).not.toContain(SECRET);
    expect(dto.mcp!.args).toEqual(["-y", "@modelcontextprotocol/server-postgres", "${PG_URL}", "${UNDEFINED}"]);
    expect(dto.mcp!.secretVars).toEqual([{ name: "PG_URL", secret: true, value: null, filled: true, masked: "••••shop" }]);
    expect(readSecrets(secretsFile)[`capability:${created.id}:var.PG_URL`]!.value).toBe(SECRET);
    expect(store.upstreamTarget(created.id)).toMatchObject({ args: ["-y", "@modelcontextprotocol/server-postgres", SECRET, "${UNDEFINED}"] });
    expect(store.secretValues(created.id)).toEqual([SECRET]);

    // 不带值 = 保留；换成 HTTP 后照样能在地址里引用。
    store.updateMcp(created.id, { config: { transport: "http", url: "https://mcp.example.com/${PG_URL}/mcp", secretVars: [{ name: "PG_URL" }] } });
    expect(store.upstreamTarget(created.id)).toEqual({ id: created.id, transport: "http", url: `https://mcp.example.com/${SECRET}/mcp`, headers: {} });
    expect(store.describe(store.get(created.id)).mcp!.url).toBe("https://mcp.example.com/${PG_URL}/mcp");
    // 会替换进地址的值不能有换行。
    expect(apiError(() => store.updateMcp(created.id, { config: { transport: "http", url: "https://x.example.com", secretVars: [{ name: "T", value: "a\nb" }] } })).statusCode).toBe(400);
    store.updateMcp(created.id, { config: { transport: "http", url: "https://mcp.example.com/mcp" } });
    expect(Object.keys(readSecrets(secretsFile))).toEqual([]);
  });
});

describe("Skill 安装", () => {
  it("内置流程 Skill 的保留目录名让开：装一个同名的，目录带上序号（不然之后内置的那份会写到同一个目录里）", async () => {
    const { installer, dir, rootDir } = setup();
    const source = writeSkill(join(dir, "mine-src"), ["---", "name: suduo-playbook-design-en", "description: mine", "---", "", "# mine"].join("\n"));
    const installed = await installer.install({ source: "folder", path: source });
    expect(installed).toMatchObject({ name: "suduo-playbook-design-en-2", skillName: "suduo-playbook-design-en", installDir: join(rootDir, "skills", "suduo-playbook-design-en-2") });
    // 只是名字像的不受影响。
    const other = writeSkill(join(dir, "other-src"), ["---", "name: suduo-playbook-notes", "description: other", "---", "", "# other"].join("\n"));
    expect((await installer.install({ source: "folder", path: other })).name).toBe("suduo-playbook-notes");
  });

  it("本地目录：复制到 capabilities/skills/<名>/（不带 .git、不跟符号链接），校验 frontmatter，返回正文预览；同名加序号", async () => {
    const { installer, dir, rootDir, store } = setup();
    const source = writeSkill(join(dir, "commit-style-src"));
    mkdirSync(join(source, ".git"), { recursive: true });
    writeFileSync(join(source, ".git", "HEAD"), "ref: refs/heads/main");
    mkdirSync(join(source, "references"));
    writeFileSync(join(source, "references", "examples.md"), "examples");
    symlinkSync("/etc/hosts", join(source, "hosts-link"));
    const installed = await installer.install({ source: "folder", path: source });
    expect(installed).toMatchObject({
      name: "commit-style",
      skillName: "commit-style",
      description: "本组提交信息的写法",
      preview: "# 提交信息\n\n第一行写动词开头的短句。\n第二行空行。",
      installDir: join(rootDir, "skills", "commit-style"),
      source: { type: "folder", location: source, ref: null, subdir: null },
    });
    expect(readdirSync(installed.installDir).sort()).toEqual(["SKILL.md", "references"]);
    const record = store.addSkill(installed);
    const dto = store.describe(record);
    expect(dto.kind).toBe("skill");
    expect(dto.shortName).toBe("commit_style");
    expect(dto.skill).toMatchObject({ skillName: "commit-style", installDir: installed.installDir });
    expect(dto.support.find((entry) => entry.agentId === "codex")?.level).toBe("native");
    expect(dto.support.find((entry) => entry.agentId === "claude-code")?.level).toBe("native");
    expect(dto.support.find((entry) => entry.agentId === "opencode")?.level).toBe("degraded");

    const again = await installer.install({ source: "folder", path: source });
    expect(again.name).toBe("commit-style-2");
    expect(store.addSkill(again).shortName).toBe("commit_style_2");
    // 暂存目录不留东西。
    expect(readdirSync(join(rootDir, "staging"))).toEqual([]);
  });

  it("校验失败：没有 SKILL.md、没有 frontmatter、缺 name、缺 description——都不留下装到一半的目录", async () => {
    const { installer, dir, rootDir } = setup();
    const cases: Array<[string, string | null]> = [
      ["no-file", null],
      ["no-frontmatter", "# just text"],
      ["no-name", "---\ndescription: d\n---\nbody"],
      ["no-description", "---\nname: n\n---\nbody"],
      ["bad-yaml", "---\nname: [unclosed\n---\nbody"],
    ];
    const messages: string[] = [];
    for (const [name, content] of cases) {
      const source = join(dir, name);
      mkdirSync(source);
      if (content !== null) writeFileSync(join(source, "SKILL.md"), content);
      const error = await apiErrorAsync(installer.install({ source: "folder", path: source }));
      expect(error.statusCode).toBe(400);
      messages.push(error.message);
    }
    expect(messages[0]).toContain("没有找到 SKILL.md");
    expect(messages[1]).toContain("frontmatter");
    expect(messages[2]).toContain("缺少 name");
    expect(messages[3]).toContain("缺少 description");
    expect(messages[4]).toContain("读不懂");
    expect(existsSync(join(rootDir, "skills")) ? readdirSync(join(rootDir, "skills")) : []).toEqual([]);
    expect(readdirSync(join(rootDir, "staging"))).toEqual([]);
    expect((await apiErrorAsync(installer.install({ source: "folder", path: "relative/path" }))).statusCode).toBe(400);
    expect((await apiErrorAsync(installer.install({ source: "folder", path: join(dir, "missing") }))).statusCode).toBe(400);
    expect((await apiErrorAsync(installer.install({ source: "ftp" }))).statusCode).toBe(400);
  });

  it("zip：SKILL.md 在唯一的顶层目录里；跳过 .git；目录穿越、超大（按登记大小，解压前就拦）、文件过多都拒收", async () => {
    const { installer, rootDir } = setup();
    const zip = zipSync({ "my-skill/SKILL.md": strToU8(SKILL_MD), "my-skill/scripts/run.sh": strToU8("echo hi"), "my-skill/.git/config": strToU8("x") });
    const installed = await installer.install({ source: "zip", fileName: "C:\\Users\\me\\my-skill.zip", dataBase64: Buffer.from(zip).toString("base64") });
    expect(installed).toMatchObject({ name: "commit-style", source: { type: "zip", location: "my-skill.zip" } });
    expect(readdirSync(installed.installDir).sort()).toEqual(["SKILL.md", "scripts"]);

    const traversal = zipSync({ "SKILL.md": strToU8(SKILL_MD), "../evil.txt": strToU8("x") });
    expect((await apiErrorAsync(installer.install({ source: "zip", fileName: "t.zip", dataBase64: Buffer.from(traversal).toString("base64") }))).message).toContain("非法路径");

    const bomb = zipSync({ "SKILL.md": strToU8(SKILL_MD), "big.bin": new Uint8Array(51 * 1024 * 1024) }, { level: 1 });
    expect(bomb.length).toBeLessThan(1024 * 1024);
    expect((await apiErrorAsync(installer.install({ source: "zip", fileName: "b.zip", dataBase64: Buffer.from(bomb).toString("base64") }))).message).toContain("50 MiB");

    const many: Record<string, Uint8Array> = { "SKILL.md": strToU8(SKILL_MD) };
    for (let index = 0; index < 2001; index += 1) many[`f/${String(index)}.txt`] = strToU8("x");
    expect((await apiErrorAsync(installer.install({ source: "zip", fileName: "m.zip", dataBase64: Buffer.from(zipSync(many)).toString("base64") }))).message).toContain("2000");

    const noSkill = zipSync({ "a/readme.md": strToU8("x"), "b/SKILL.md": strToU8(SKILL_MD) });
    expect((await apiErrorAsync(installer.install({ source: "zip", fileName: "n.zip", dataBase64: Buffer.from(noSkill).toString("base64") }))).statusCode).toBe(400);
    expect(readdirSync(join(rootDir, "skills"))).toEqual(["commit-style"]);
  });

  it("zip 炸弹：多项指向同一段数据（stored 照抄、deflate 空块重解）按坏文件拦下且很快；登记偏小的 deflate 解到额度就停；0.11.0 的 Skills 页同样", async () => {
    const { installer, dir } = setup();
    const overlapping = overlappingStoredZip(60, 1024 * 1024);
    expect(overlapping.length).toBeLessThan(2 * 1024 * 1024);
    // 一条全是空块（解出 0 字节）的 deflate 流，目录里 200 项都指向它（第二轮复核的 CPU 炸弹）。
    const emptyBlocks = sharedDataZip(emptyFixedBlocks(5 * 1024 * 1024), 8, 200);
    const understated = understateSizes(zipSync({ "SKILL.md": strToU8(SKILL_MD), "big.bin": new Uint8Array(60 * 1024 * 1024) }, { level: 1 }));
    const legacy = new SkillAdminService(join(dir, "legacy-skills"));
    for (const [zip, expected] of [
      [overlapping, "zip 解压失败"],
      [emptyBlocks, "zip 解压失败"],
      [understated, "50 MiB"],
    ] as const) {
      const startedAt = Date.now();
      const error = await apiErrorAsync(installer.install({ source: "zip", fileName: "bomb.zip", dataBase64: Buffer.from(zip).toString("base64") }));
      expect(error.message).toContain(expected);
      const legacyError = await apiErrorAsync(legacy.install({ source: "zip", fileName: "bomb.zip", dataBase64: Buffer.from(zip).toString("base64") }));
      expect(legacyError.message).toContain(expected === "50 MiB" ? "50 MiB" : "解压失败");
      expect(Date.now() - startedAt).toBeLessThan(3_000);
    }
    // 正常的 zip 两边照装。
    const fine = zipSync({ "fine/SKILL.md": strToU8(SKILL_MD), "fine/a.txt": strToU8("a") });
    expect((await installer.install({ source: "zip", fileName: "fine.zip", dataBase64: Buffer.from(fine).toString("base64") })).name).toBe("commit-style");
    expect((await legacy.install({ source: "zip", fileName: "fine.zip", dataBase64: Buffer.from(fine).toString("base64") })).name).toBe("commit-style");
  });

  it("zip 路径含 NUL、或同时有 a 与 a/b：两边都回 400；0.11.0 的 Skills 页不在全局目录里留下写了一半的目录", async () => {
    const { installer, dir, rootDir } = setup();
    const legacyRoot = join(dir, "codex-home", "skills");
    const legacy = new SkillAdminService(legacyRoot);
    const nul = zipSync({ "SKILL.md": strToU8(SKILL_MD), "a\u0000b.txt": strToU8("x") });
    const conflict = zipSync({ "SKILL.md": strToU8(SKILL_MD), a: strToU8("x"), "a/b": strToU8("y") });
    for (const zip of [nul, conflict]) {
      const data = Buffer.from(zip).toString("base64");
      const error = await apiErrorAsync(installer.install({ source: "zip", fileName: "bad.zip", dataBase64: data }));
      expect(error.statusCode).toBe(400);
      expect(error.message).toContain("非法路径");
      const legacyError = await apiErrorAsync(legacy.install({ source: "zip", fileName: "bad.zip", dataBase64: data }));
      expect(legacyError.statusCode).toBe(400);
      expect(legacyError.message).toContain("非法路径");
    }
    expect(existsSync(join(rootDir, "skills")) ? readdirSync(join(rootDir, "skills")) : []).toEqual([]);
    expect(existsSync(legacyRoot) ? readdirSync(legacyRoot) : []).toEqual([]);
    // 暂存目录也收拾干净了。
    expect(readdirSync(join(dir, "codex-home")).filter((name) => name.startsWith(".suduo-skill-staging-"))).toEqual([]);
  });

  it("git：clone --depth 1 到临时目录，按子目录复制、不保留 .git；地址里的凭据不显示；不认的地址拒收", async () => {
    const { installer, dir } = setup();
    const repo = join(dir, "team-skills");
    writeSkill(join(repo, "skills", "commit-style"));
    writeFileSync(join(repo, "README.md"), "team skills");
    // 仓库里指向仓库外的符号链接（比如指到本机的 ~/.ssh）：当子目录用时不认。
    symlinkSync(writeSkill(join(dir, "outside-skill")), join(repo, "linked"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd: repo, stdio: "ignore" });
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("branch", "-M", "main");

    const installed = await installer.install({ source: "git", url: `file://${repo}`, ref: "main", subdir: "skills/commit-style/" });
    expect(installed).toMatchObject({ name: "commit-style", source: { type: "git", location: `file://${repo}`, ref: "main", subdir: "skills/commit-style" } });
    expect(readdirSync(installed.installDir)).toEqual(["SKILL.md"]);

    const whole = await installer.install({ source: "git", url: `file://${repo}`, subdir: "skills/commit-style" });
    expect(whole.name).toBe("commit-style-2");

    expect((await apiErrorAsync(installer.install({ source: "git", url: `file://${repo}`, subdir: "linked" }))).message).toContain("linked");
    const missingDir = await apiErrorAsync(installer.install({ source: "git", url: `file://${repo}`, subdir: "skills/nope" }));
    expect(missingDir.message).toContain("skills/nope");
    const rootWithoutSkill = await apiErrorAsync(installer.install({ source: "git", url: `file://${repo}` }));
    expect(rootWithoutSkill.message).toContain("SKILL.md");
    const badClone = await apiErrorAsync(installer.install({ source: "git", url: `file://${join(dir, "no-such-repo")}` }));
    expect(badClone.message).toContain("git clone 失败");

    for (const url of ["ext::sh -c touch% /tmp/pwned", "-uhelp", "relative/repo", ""]) {
      expect((await apiErrorAsync(installer.install({ source: "git", url }))).statusCode).toBe(400);
    }
    expect((await apiErrorAsync(installer.install({ source: "git", url: `file://${repo}`, subdir: "../x" }))).statusCode).toBe(400);
    expect((await apiErrorAsync(installer.install({ source: "git", url: `file://${repo}`, ref: "--upload-pack=x" }))).statusCode).toBe(400);
  });

  it("git：显示的地址去掉用户名与密码；git 报错里的凭据也遮掉", async () => {
    const { dir } = setup();
    const calls: string[][] = [];
    const envs: NodeJS.ProcessEnv[] = [];
    const installer = new SkillInstaller({
      rootDir: join(dir, "capabilities"),
      runGit: async (args, options) => {
        calls.push(args);
        envs.push(options.env);
        return { exitCode: 128, stderr: "fatal: unable to access 'https://bob:ghp_SECRET123@git.example.com/team/skills.git/': 403", timedOut: false, notFound: false };
      },
    });
    const error = await apiErrorAsync(installer.install({ source: "git", url: "https://bob:ghp_SECRET123@git.example.com/team/skills.git" }));
    expect(error.message).not.toContain("ghp_SECRET123");
    expect(error.message).toContain("https://***@git.example.com");
    expect(calls[0]).toEqual(expect.arrayContaining(["clone", "--depth", "1", "--", "https://bob:ghp_SECRET123@git.example.com/team/skills.git"]));
    expect(calls[0]!.slice(0, 2)).toEqual(["-c", "protocol.ext.allow=never"]);
    // 不改成员自己的 ssh 设置（GIT_SSH_COMMAND 会盖掉 core.sshCommand）；git 自己不问。
    expect(envs[0]!["GIT_SSH_COMMAND"]).toBe(process.env["GIT_SSH_COMMAND"]);
    expect(envs[0]!["GIT_TERMINAL_PROMPT"]).toBe("0");

    const notFound = new SkillInstaller({ rootDir: join(dir, "capabilities"), runGit: async () => ({ exitCode: null, stderr: "", timedOut: false, notFound: true }) });
    expect((await apiErrorAsync(notFound.install({ source: "git", url: "https://git.example.com/x.git" }))).message).toContain("没找到 git");
  });
});

class IdleRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  async startThread(): Promise<StartThreadResult> {
    throw new Error("unused");
  }
  async startTurn(): Promise<StartTurnResult> {
    throw new Error("unused");
  }
  async approve(): Promise<ApproveResult> {
    return { acknowledged: true };
  }
  async interrupt(): Promise<void> {}
  async *subscribe(): AsyncIterable<RuntimeEventDraft> {
    yield* [];
  }
}

const WRITE_HEADERS = { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" };

describe("能力接口", () => {
  it("增删改查、测试、按项目启用、Skill 安装与卸载；密钥只回掩码、请求日志与控制台都没有密钥", async () => {
    const { store, installer, project, dir, secretsFile } = setup();
    const pool = new UpstreamMcpPool({ log: () => undefined, baseEnv: () => ({ PATH: process.env["PATH"] ?? "" }) });
    cleanups.push(() => pool.close());
    const logLines: string[] = [];
    const consoleLines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void consoleLines.push(args.map(String).join(" ")));
    }
    const context = createMinimalHttpContext(new IdleRuntime(), {
      capabilities: { store, pool, skills: installer },
      logger: { level: "trace", stream: { write: (line: string) => void logLines.push(line) } },
    });
    cleanups.push(() => context.close());
    const server = context.server;

    const created = await server.inject({ method: "POST", url: "/api/v1/capabilities/mcp", headers: WRITE_HEADERS, payload: { name: "DB Readonly", config: stdioConfig() } });
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain(SECRET);
    const capability = created.json<CapabilityDto>();
    expect(capability).toMatchObject({ kind: "mcp", name: "DB Readonly", shortName: "db_readonly", mcp: { transport: "stdio", tools: null } });
    expect(capability.mcp!.env[0]).toEqual({ name: "FAKE_MCP_TOKEN", secret: true, value: null, filled: true, masked: "••••shop" });

    const tested = await server.inject({ method: "POST", url: `/api/v1/capabilities/mcp/${capability.id}/test`, headers: WRITE_HEADERS });
    expect(tested.statusCode).toBe(200);
    const test = tested.json<McpCapabilityTestDto>();
    expect(test).toMatchObject({ ok: true, error: null, server: { name: "fake-upstream", version: "1.0.0" } });
    expect(test.tools).toEqual([
      {
        name: "lookup",
        exposedName: "db_readonly__lookup",
        title: "Lookup",
        description: "Look up a record (read only).",
        risk: "read",
        params: [
          { name: "id", type: "string", required: true },
          { name: "verbose", type: "boolean|null", required: false },
        ],
      },
      {
        name: "create_item",
        exposedName: "db_readonly__create_item",
        title: null,
        description: "Create an item.",
        risk: "write",
        params: [
          { name: "title", type: "string", required: false },
          { name: "crash", type: "boolean", required: false },
        ],
      },
    ]);
    expect(test.capability.mcp!.tools).toMatchObject({ total: 2, read: 1, write: 1 });
    expect(tested.body).not.toContain(SECRET);

    // 测试失败：如实返回原因，说明里的密钥被遮掉。
    const broken = await server.inject({
      method: "POST",
      url: "/api/v1/capabilities/mcp",
      headers: WRITE_HEADERS,
      payload: { name: "broken", config: { transport: "stdio", command: process.execPath, args: [FAKE_UPSTREAM], env: [{ name: "FAKE_MCP_FAIL_START", secret: true, value: SECRET }] } },
    });
    const failed = await server.inject({ method: "POST", url: `/api/v1/capabilities/mcp/${broken.json<CapabilityDto>().id}/test?locale=en`, headers: WRITE_HEADERS });
    expect(failed.statusCode).toBe(200);
    expect(failed.json<McpCapabilityTestDto>()).toMatchObject({ ok: false, tools: [], error: { code: "exited" } });
    expect(failed.json<McpCapabilityTestDto>().error!.message).toBe("The MCP process exited (exit 2): fatal: cannot connect with ••••");
    expect(failed.body).not.toContain(SECRET);

    // 输入不合法：报错里没有值。
    const invalid = await server.inject({
      method: "PUT",
      url: `/api/v1/capabilities/mcp/${capability.id}`,
      headers: WRITE_HEADERS,
      payload: { config: { transport: "http", url: "https://x.example.com", headers: [{ name: "X-Token", secret: true, value: `${SECRET}\n` }] } },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).not.toContain(SECRET);

    const renamed = await server.inject({ method: "PUT", url: `/api/v1/capabilities/mcp/${capability.id}`, headers: WRITE_HEADERS, payload: { name: "DB (read only)" } });
    expect(renamed.json<CapabilityDto>()).toMatchObject({ name: "DB (read only)", shortName: "db_readonly", mcp: { tools: { total: 2 } } });

    const scoped = await server.inject({ method: "PUT", url: `/api/v1/capabilities/${capability.id}/projects`, headers: WRITE_HEADERS, payload: { overrides: [{ projectId: project.id, enabled: false }] } });
    expect(scoped.json<CapabilityDto>().projects).toEqual({ allProjects: false, overrides: [{ projectId: project.id, enabled: false }] });

    const skill = await server.inject({ method: "POST", url: "/api/v1/capabilities/skills", headers: WRITE_HEADERS, payload: { source: "folder", path: writeSkill(join(dir, "skill-src")) } });
    expect(skill.statusCode).toBe(201);
    const skillDto = skill.json<CapabilityDto>();
    expect(skillDto).toMatchObject({ kind: "skill", name: "commit-style", skill: { skillName: "commit-style", description: "本组提交信息的写法" } });

    const list = await server.inject({ method: "GET", url: "/api/v1/capabilities" });
    const listed = list.json<CapabilityListDto>();
    expect(listed.items.map((item) => item.name)).toEqual(["DB (read only)", "broken", "commit-style"]);
    expect(listed.agents.map((agent) => agent.id)).toEqual(expect.arrayContaining(["codex", "claude-code", "opencode"]));
    expect(listed.items[2]!.support).toHaveLength(listed.agents.length);
    expect(list.body).not.toContain(SECRET);

    // 类型对不上当作没有。
    expect((await server.inject({ method: "DELETE", url: `/api/v1/capabilities/skills/${capability.id}`, headers: WRITE_HEADERS })).statusCode).toBe(404);
    expect((await server.inject({ method: "DELETE", url: `/api/v1/capabilities/mcp/${skillDto.id}`, headers: WRITE_HEADERS })).statusCode).toBe(404);
    expect((await server.inject({ method: "DELETE", url: `/api/v1/capabilities/skills/${skillDto.id}`, headers: WRITE_HEADERS })).statusCode).toBe(204);
    expect(existsSync(skillDto.skill!.installDir)).toBe(false);
    expect((await server.inject({ method: "DELETE", url: `/api/v1/capabilities/mcp/${capability.id}`, headers: WRITE_HEADERS })).statusCode).toBe(204);
    expect((await server.inject({ method: "DELETE", url: `/api/v1/capabilities/mcp/${broken.json<CapabilityDto>().id}`, headers: WRITE_HEADERS })).statusCode).toBe(204);
    expect((await server.inject({ method: "GET", url: "/api/v1/capabilities" })).json<CapabilityListDto>().items).toEqual([]);
    expect(Object.keys(readSecrets(secretsFile))).toEqual([]);
    expect(pool.running().filter((entry) => !entry.retired)).toEqual([]);

    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines.join("\n")).not.toContain(SECRET);
    expect(consoleLines.join("\n")).not.toContain(SECRET);
  });
});

describe("能力接口：复核后补的", () => {
  function routeContext() {
    const base = setup();
    const pool = new UpstreamMcpPool({ log: () => undefined, baseEnv: () => ({ PATH: process.env["PATH"] ?? "" }) });
    cleanups.push(() => pool.close());
    const context = createMinimalHttpContext(new IdleRuntime(), { capabilities: { store: base.store, pool, skills: base.installer } });
    cleanups.push(() => context.close());
    return { ...base, pool, server: context.server, projectRoot: context.projectRoot };
  }

  it("参数里的 ${名} 在启动时才替换：上游收到的是值；测试失败的说明里值被遮掉", async () => {
    const { server } = routeContext();
    const created = await server.inject({
      method: "POST",
      url: "/api/v1/capabilities/mcp",
      headers: WRITE_HEADERS,
      payload: { name: "pg", config: { transport: "stdio", command: process.execPath, args: [FAKE_UPSTREAM, "--fail-with", "${PG_URL}"], secretVars: [{ name: "PG_URL", value: SECRET }] } },
    });
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain(SECRET);
    const tested = await server.inject({ method: "POST", url: `/api/v1/capabilities/mcp/${created.json<CapabilityDto>().id}/test`, headers: WRITE_HEADERS });
    const result = tested.json<McpCapabilityTestDto>();
    expect(result.error).toEqual({ code: "exited", message: "MCP 进程已退出（exit 2）：fatal: bad argument ••••" });
    expect(tested.body).not.toContain(SECRET);
    // 只有密码那一段被上游打出来也遮掉（片段替换）。
    expect(scrubSecrets("auth failed for S3CRET-pass-0042", [SECRET])).toBe("auth failed for ••••");
    expect(scrubSecrets("invalid key sk-live-1234567890 (Bearer)", ["Bearer sk-live-1234567890"])).toBe("invalid key •••• (Bearer)");
  });

  it("测试途中改了连接方式：结果照给，不记成新配置的统计", async () => {
    const { server } = routeContext();
    const config = { transport: "stdio", command: process.execPath, args: [FAKE_UPSTREAM], env: [{ name: "FAKE_MCP_SLOW_LIST_MS", value: "400" }] };
    const id = (await server.inject({ method: "POST", url: "/api/v1/capabilities/mcp", headers: WRITE_HEADERS, payload: { name: "slow", config } })).json<CapabilityDto>().id;
    const pending = server.inject({ method: "POST", url: `/api/v1/capabilities/mcp/${id}/test`, headers: WRITE_HEADERS });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const changed = await server.inject({ method: "PUT", url: `/api/v1/capabilities/mcp/${id}`, headers: WRITE_HEADERS, payload: { config: { ...config, args: [FAKE_UPSTREAM, "--other"] } } });
    expect(changed.statusCode).toBe(200);
    const result = (await pending).json<McpCapabilityTestDto>();
    expect(result.ok).toBe(true);
    expect(result.tools).toHaveLength(2);
    expect(result.capability.mcp!.tools).toBeNull();
  });

  it("请求体超过上限回 413（不是 500）；0.11.0 的 Skills 页收得下 1 MiB 以上的 zip", async () => {
    const { server, projectRoot } = routeContext();
    const huge = await server.inject({
      method: "POST",
      url: "/api/v1/capabilities/skills",
      headers: { ...WRITE_HEADERS, "content-type": "application/json" },
      payload: JSON.stringify({ source: "zip", fileName: "x.zip", dataBase64: "A".repeat(43 * 1024 * 1024) }),
    });
    expect(huge.statusCode).toBe(413);
    expect(huge.json<{ error: { code: string; message: string } }>().error).toMatchObject({ code: "VALIDATION_ERROR", message: "请求体超过上限（Skill 的 zip 最大 30 MiB）" });

    const random = new Uint8Array(2 * 1024 * 1024);
    for (let index = 0; index < random.length; index += 1) random[index] = (index * 2654435761) >>> 24;
    const zip = zipSync({ "big-skill/SKILL.md": strToU8(SKILL_MD), "big-skill/blob.bin": random }, { level: 0 });
    expect(zip.length).toBeGreaterThan(1024 * 1024);
    const legacy = await server.inject({ method: "POST", url: "/api/v1/skills/install", headers: WRITE_HEADERS, payload: { source: "zip", fileName: "big-skill.zip", dataBase64: Buffer.from(zip).toString("base64") } });
    expect(legacy.statusCode).toBe(200);
    expect(existsSync(join(projectRoot, ".test-global-skills", "big-skill", "blob.bin"))).toBe(true);
  });
});

describe("应用装配", () => {
  it("createSuDuoApplication 装上能力接口；关闭时停掉上游 MCP 进程", async () => {
    const root = tempDir("suduo-cap-app-");
    const transport: CodexTransportFactory = {
      kind: "stdio",
      connect: async () => {
        throw new Error("Codex is not used here");
      },
    };
    const application = createSuDuoApplication({
      databasePath: join(root, "suduo.sqlite"),
      settingsFile: join(root, "settings.json"),
      codexHome: join(root, "codex-home"),
      codexBin: "fixture-codex",
      runtimeTransport: transport,
      webRoot: root,
      prewarmAgents: false,
    });
    let closed = false;
    cleanups.push(async () => {
      if (!closed) await application.close();
    });
    // 假上游复制一份到这个测试自己的目录：按命令行找进程时不会找到别的测试起的。
    const script = join(root, "fake-upstream-app.mjs");
    copyFileSync(FAKE_UPSTREAM, script);
    const created = await application.server.inject({ method: "POST", url: "/api/v1/capabilities/mcp", headers: { ...WRITE_HEADERS, ...localAuthHeader(application) }, payload: { name: "fake", config: stdioConfig(SECRET, script) } });
    expect(created.statusCode).toBe(201);
    const id = created.json<CapabilityDto>().id;
    const tested = await application.server.inject({ method: "POST", url: `/api/v1/capabilities/mcp/${id}/test`, headers: { ...WRITE_HEADERS, ...localAuthHeader(application) } });
    expect(tested.json<McpCapabilityTestDto>().ok).toBe(true);
    // 凭据在数据目录的本机密钥文件里（与 Agent 的 Key 同一个），不在数据库里。
    expect(readSecrets(join(root, "secrets", "access.json"))[`capability:${id}:env.FAKE_MCP_TOKEN`]!.value).toBe(SECRET);
    // Skill 默认装在数据库所在目录的 capabilities/skills/ 下。
    const skill = await application.server.inject({ method: "POST", url: "/api/v1/capabilities/skills", headers: { ...WRITE_HEADERS, ...localAuthHeader(application) }, payload: { source: "folder", path: writeSkill(join(root, "skill-src")) } });
    expect(skill.json<CapabilityDto>().skill!.installDir).toBe(join(root, "capabilities", "skills", "commit-style"));
    const pids = execFileSync("pgrep", ["-f", script]).toString().trim().split("\n").map(Number);
    expect(pids).toHaveLength(1);
    await application.close();
    closed = true;
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  });
});
