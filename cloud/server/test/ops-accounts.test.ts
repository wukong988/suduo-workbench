import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type {
  FinishOpsUsageResponse,
  ListAuditResponse,
  ListOpsAccountsResponse,
  ListOpsUsageResponse,
  OpsAccountDto,
  OpsCredentialResponse,
  OpsTransportDto,
  OpsUsageRecordDto,
  RequirementsEventDto,
  RequirementsHealthDto,
} from "@suduo/cloud-contracts";
import type { ArtifactVersionService } from "../src/application/artifact-version-service.js";
import type { AttachmentService } from "../src/application/attachment-service.js";
import { AuthService } from "../src/application/auth-service.js";
import { CollaborationService } from "../src/application/collaboration-service.js";
import { RequirementsEventHub } from "../src/application/event-hub.js";
import { OpsAccountService } from "../src/application/ops/ops-account-service.js";
import { OpsSecretBox } from "../src/application/ops/secret-box.js";
import type { RequirementsServiceConfig } from "../src/config.js";
import { buildHttpServer } from "../src/http/server.js";
import type { AttachmentStorage } from "../src/infrastructure/attachment-storage.js";
import { CollaborationRepository } from "../src/infrastructure/collaboration-repository.js";
import { OpsAccountRepository } from "../src/infrastructure/ops-account-repository.js";
import { UserRepository } from "../src/infrastructure/user-repository.js";
import { createProject, createUser, setupRoomsTest, type RoomsTestContext, type TestUser } from "./rooms-test-support.js";

/**
 * 团队运维账号的云端接口（需求 suduo-team-ops-accounts-001，技术设计 4.5 / 4.8 / K12–K14 与第五节 ⑧，ADR-0025）：
 * 登记与字段校验、管理员 / 成员的可见性与查看统计、成员调管理接口 403、分配只给项目成员（422）、取凭据先记再给、
 * HTTPS 要求、密钥更换（按指纹选钥、重加密、读不出 409）、使用记录（只看 / 只补自己的、只能从 started 补一次）、
 * 移出成员时取消分配、软删除、事件、凭据从不出现在列表 / 活动 / 事件 / 报错里。
 * 逐路由的非成员 404 与路由声明清单见 project-members.test.ts；加密与 HTTPS 判定的单元用例见 ops-units.test.ts。
 */

let context: RoomsTestContext;
const extraServers: Array<Awaited<ReturnType<typeof buildHttpServer>>> = [];
const events: RequirementsEventDto[] = [];
/** 整个文件推过的全部需求事件（不清空，扫凭据用）。 */
const allEvents: RequirementsEventDto[] = [];

/** 每个凭据都是独一无二的字符串：扫响应体、活动、事件、数据库时按它们找。 */
const SECRETS = {
  mysql: "mysql-秘密-7f3a9e",
  privateKeyMaterial: "ssh-key-material-91c2d4",
  passphrase: "passphrase-口令-55e1b0",
  sshPassword: "ssh-password-a1b2c3",
  rotated: "rotated-password-c0ffee",
};
const PRIVATE_KEY = `-----BEGIN OPENSSH PRIVATE KEY-----\n${SECRETS.privateKeyMaterial}\n-----END OPENSSH PRIVATE KEY-----\n`;
const FINGERPRINT = `SHA256:${Buffer.alloc(32, 3).toString("base64").replace(/=+$/u, "")}`;

const MYSQL_ACCOUNT = {
  kind: "mysql",
  name: "订单库-只读",
  note: "只读，别跑大查询",
  environment: "prod",
  readOnly: true,
  connection: { host: "10.0.1.20", port: 3306, username: "ro_order", database: "order", tls: "required" },
  secret: { password: SECRETS.mysql },
};

const SSH_ACCOUNT = {
  kind: "ssh",
  name: "应用服务器-日志",
  environment: "prod",
  connection: { host: "10.0.1.30", port: 22, username: "deploy", auth: "privateKey", hostKeyFingerprint: `${FINGERPRINT}=` },
  secret: { privateKey: PRIVATE_KEY, passphrase: SECRETS.passphrase },
};

/** 所有非取凭据的响应体（扫凭据用）。 */
const scannedBodies: string[] = [];

beforeAll(async () => {
  context = await setupRoomsTest({ name: "ops_accounts" });
  context.events.subscribe((event) => {
    events.push(event);
    allEvents.push(event);
  });
});

afterAll(async () => {
  for (const server of extraServers) await server.close();
  await context?.close();
});

beforeEach(() => {
  events.length = 0;
});

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Server = Awaited<ReturnType<typeof buildHttpServer>>;

interface CallOptions {
  /** 请求从哪来（缺省 127.0.0.1：直连回环，算加密链路）。 */
  remoteAddress?: string;
  headers?: Record<string, string>;
  server?: Server;
  authorization?: string;
}

async function call(user: TestUser, method: Method, url: string, payload?: unknown, options: CallOptions = {}) {
  const response = await (options.server ?? context.server).inject({
    method,
    url,
    headers: { authorization: options.authorization ?? user.headers.authorization, ...options.headers },
    ...(options.remoteAddress === undefined ? {} : { remoteAddress: options.remoteAddress }),
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
  if (!/\/credential$/u.test(url)) scannedBodies.push(response.body);
  return response;
}

async function json<T>(user: TestUser, method: Method, url: string, payload?: unknown, status = 200, options: CallOptions = {}): Promise<T> {
  const response = await call(user, method, url, payload, options);
  expect(response.statusCode, `${method} ${url} ${response.body}`).toBe(status);
  return response.json<T>();
}

function errorOf(response: { json<T>(): T }): { code: string; message: string; details?: Record<string, unknown> } {
  const { code, message, details } = response.json<{
    error: { code: string; message: string; requestId: string; details?: Record<string, unknown> };
  }>().error;
  return details === undefined ? { code, message } : { code, message, details };
}

async function team(label: string) {
  const admin = await createUser(context, `${label}管理员`);
  const alice = await createUser(context, `${label}小林`);
  const bob = await createUser(context, `${label}老周`);
  const outsider = await createUser(context, `${label}外人`);
  const project = await createProject(context, admin, `${label}项目`, [alice, bob]);
  return { admin, alice, bob, outsider, project };
}

async function createAccount(admin: TestUser, projectId: string, body: unknown = MYSQL_ACCOUNT): Promise<OpsAccountDto> {
  return json<OpsAccountDto>(admin, "POST", `/v2/projects/${projectId}/ops-accounts`, body, 201);
}

async function assign(admin: TestUser, accountId: string, users: TestUser[]): Promise<OpsAccountDto> {
  return json<OpsAccountDto>(admin, "PUT", `/v2/ops-accounts/${accountId}/assignments`, { userIds: users.map((user) => user.id) });
}

async function credential(user: TestUser, accountId: string, payload: unknown, options: CallOptions = {}) {
  return call(user, "POST", `/v2/ops-accounts/${accountId}/credential`, payload, options);
}

const EXECUTE = { purpose: "execute", tool: "suduo_mysql_query", statement: "SELECT count(*) FROM orders", session: { localSessionId: "s-1", title: "查支付失败", agent: "claude-code", requirementNumber: 7 } };

async function usageRows(accountId: string) {
  return (
    await context.pool.query<{ user_id: string; action: string; status: string; statement: string | null; finished_at: Date | null; secret_version: number | null }>(
      "SELECT user_id, action, status, statement, finished_at, secret_version FROM ops_usage_records WHERE account_id = $1 ORDER BY created_at, id",
      [accountId],
    )
  ).rows;
}

/** 与主服务共用数据库、配置不同的另一个云端进程（换密钥、放开 HTTP）。 */
async function serverWith(overrides: Partial<RequirementsServiceConfig>): Promise<Server> {
  const server = await buildHttpServer({
    config: {
      host: "127.0.0.1",
      port: 0,
      databaseUrl: "postgresql://unused",
      databasePoolMax: 4,
      databaseConnectionTimeoutMs: 1_000,
      authSecret: "rooms-test-secret-at-least-thirty-two-characters",
      authTtlSeconds: 3_600,
      authIssuer: "suduo-requirements-service",
      authAudience: "suduo-local-bff",
      attachmentRoot: "/tmp/suduo-ops-test-unused",
      maxAttachmentBytes: 1_024,
      maxAttachmentsPerRequirement: 20,
      allowedAttachmentExtensions: new Set([".txt"]),
      runMigrations: false,
      logger: false,
      ...overrides,
    },
    database: context.database,
    auth: new AuthService(new UserRepository(context.database)),
    collaboration: new CollaborationService(new CollaborationRepository(context.database)),
    attachments: { close: async () => undefined } as unknown as AttachmentService,
    artifactVersions: {} as ArtifactVersionService,
    attachmentStorage: {} as AttachmentStorage,
    events: new RequirementsEventHub(),
  });
  extraServers.push(server);
  return server;
}

function tokenFor(server: Server, user: TestUser): string {
  return `Bearer ${server.jwt.sign({ sub: user.id, loginName: `user-${user.id.slice(0, 8)}` })}`;
}

describe("登记与可见性（4.1 / 4.3）", () => {
  it("管理员登记 MySQL 与 SSH 账号：回不含凭据的 DTO（secretSet），连接信息规整；管理员看全部 + 分配，成员只看分配给自己的", async () => {
    const { admin, alice, bob, project } = await team("可见");
    const mysql = await createAccount(admin, project.id);
    expect(mysql).toMatchObject({
      kind: "mysql",
      name: "订单库-只读",
      note: "只读，别跑大查询",
      environment: "prod",
      readOnly: true,
      connection: MYSQL_ACCOUNT.connection,
      secretSet: true,
      secretUnreadable: false,
      secretVersion: 1,
      createdBy: { id: admin.id, displayName: admin.displayName },
      assignees: [],
    });
    expect(mysql).not.toHaveProperty("secret");
    const ssh = await createAccount(admin, project.id, SSH_ACCOUNT);
    // 指纹末尾的 = 去掉（OpenSSH 的写法）；SSH 没有只读。
    expect(ssh).toMatchObject({ kind: "ssh", readOnly: false, connection: { ...SSH_ACCOUNT.connection, hostKeyFingerprint: FINGERPRINT } });
    // 可以先不带凭据登记：secretSet false、版本 0。
    const draft = await createAccount(admin, project.id, { kind: "mysql", name: " 草稿库 ", environment: "dev", connection: { host: "db.local", port: 3307, username: "dev", tls: "off" } });
    expect(draft).toMatchObject({ name: "草稿库", note: "", readOnly: false, secretSet: false, secretVersion: 0, connection: { host: "db.local", port: 3307, username: "dev", tls: "off" } });

    await assign(admin, mysql.id, [alice]);
    await assign(admin, ssh.id, [alice, bob]);

    const adminList = await json<ListOpsAccountsResponse>(admin, "GET", `/v2/projects/${project.id}/ops-accounts`);
    expect(new Set(adminList.items.map((item) => item.id))).toEqual(new Set([mysql.id, ssh.id, draft.id]));
    const adminSsh = adminList.items.find((item) => item.id === ssh.id)!;
    expect(adminSsh.assignees?.map((assignee) => [assignee.user.id, assignee.assignedBy.id, assignee.revealCount, assignee.lastRevealedAt]).sort()).toEqual(
      [
        [alice.id, admin.id, 0, null],
        [bob.id, admin.id, 0, null],
      ].sort(),
    );

    const aliceList = await json<ListOpsAccountsResponse>(alice, "GET", `/v2/projects/${project.id}/ops-accounts`);
    expect(new Set(aliceList.items.map((item) => item.id))).toEqual(new Set([mysql.id, ssh.id]));
    expect(aliceList.items.every((item) => item.assignees === undefined)).toBe(true);
    const bobList = await json<ListOpsAccountsResponse>(bob, "GET", `/v2/projects/${project.id}/ops-accounts`);
    expect(bobList.items.map((item) => item.id)).toEqual([ssh.id]);
    // 管理员自己没分配也看得到全部（上面）；成员没分配到任何账号时为空列表。
    const carol = await createUser(context, "可见新人");
    await json(admin, "POST", `/v2/projects/${project.id}/members`, { userId: carol.id, role: "member" }, 201);
    expect((await json<ListOpsAccountsResponse>(carol, "GET", `/v2/projects/${project.id}/ops-accounts`)).items).toEqual([]);
  });

  it("字段校验：类型、环境；连接信息按类型（主机、端口 1–65535、用户名、加密连接、认证方式、指纹格式、不认得的字段）；凭据按类型与认证方式；SSH 不能勾只读", async () => {
    const { admin, project } = await team("校验");
    const base = `/v2/projects/${project.id}/ops-accounts`;
    const mysqlConnection = MYSQL_ACCOUNT.connection;
    const invalid: Array<[string, unknown]> = [
      ["类型", { ...MYSQL_ACCOUNT, kind: "redis" }],
      ["环境", { ...MYSQL_ACCOUNT, environment: "staging" }],
      ["名称为空", { ...MYSQL_ACCOUNT, name: "   " }],
      ["名称过长", { ...MYSQL_ACCOUNT, name: "名".repeat(101) }],
      ["主机有空格", { ...MYSQL_ACCOUNT, connection: { ...mysqlConnection, host: "10.0.1.20 ; rm" } }],
      ["端口 0", { ...MYSQL_ACCOUNT, connection: { ...mysqlConnection, port: 0 } }],
      ["端口 70000", { ...MYSQL_ACCOUNT, connection: { ...mysqlConnection, port: 70_000 } }],
      ["端口是字符串", { ...MYSQL_ACCOUNT, connection: { ...mysqlConnection, port: "3306" } }],
      ["缺用户名", { ...MYSQL_ACCOUNT, connection: { host: "h", port: 3306, tls: "off" } }],
      ["加密连接取值", { ...MYSQL_ACCOUNT, connection: { ...mysqlConnection, tls: "preferred" } }],
      ["连接信息里放了密码", { ...MYSQL_ACCOUNT, connection: { ...mysqlConnection, password: SECRETS.mysql } }],
      ["MySQL 连接带 SSH 字段", { ...MYSQL_ACCOUNT, connection: { ...mysqlConnection, auth: "password" } }],
      ["SSH 认证方式", { ...SSH_ACCOUNT, connection: { ...SSH_ACCOUNT.connection, auth: "keyboard" } }],
      ["SSH 指纹格式", { ...SSH_ACCOUNT, connection: { ...SSH_ACCOUNT.connection, hostKeyFingerprint: "MD5:aa:bb" } }],
      ["SSH 勾只读", { ...SSH_ACCOUNT, readOnly: true }],
      ["私钥账号给了密码", { ...SSH_ACCOUNT, secret: { password: SECRETS.sshPassword } }],
      ["私钥给成了公钥", { ...SSH_ACCOUNT, secret: { privateKey: `ssh-ed25519 AAAA${SECRETS.privateKeyMaterial} me@host` } }],
      ["密码账号没给密码", { ...SSH_ACCOUNT, connection: { ...SSH_ACCOUNT.connection, auth: "password" }, secret: { password: "" } }],
      ["MySQL 凭据多了字段", { ...MYSQL_ACCOUNT, secret: { password: SECRETS.mysql, token: SECRETS.rotated } }],
    ];
    for (const [label, body] of invalid) {
      const response = await call(admin, "POST", base, body);
      expect(response.statusCode, `${label} ${response.body}`).toBe(400);
      expect(errorOf(response).code, label).toBe("VALIDATION_ERROR");
    }
    expect((await json<ListOpsAccountsResponse>(admin, "GET", base)).items).toEqual([]);
    // 报错里只有字段路径，不带凭据的值。
    const leaked = await call(admin, "POST", base, { ...SSH_ACCOUNT, secret: { privateKey: `not a key ${SECRETS.privateKeyMaterial}` } });
    expect(errorOf(leaked).details).toEqual({ issues: [expect.objectContaining({ path: "secret.privateKey" })] });
    expect(leaked.body).not.toContain(SECRETS.privateKeyMaterial);

    // 修改：类型不能改（不认得的字段被去掉，等于什么都没改）；SSH 换认证方式必须同时给新凭据；connection 整份按类型校验。
    const ssh = await createAccount(admin, project.id, SSH_ACCOUNT);
    const patch = (body: unknown) => call(admin, "PATCH", `/v2/ops-accounts/${ssh.id}`, body);
    const kindChange = await patch({ kind: "mysql" });
    expect(kindChange.statusCode).toBe(200);
    expect(kindChange.json<OpsAccountDto>()).toMatchObject({ kind: "ssh", secretVersion: 1 });
    const authChange = await patch({ connection: { ...SSH_ACCOUNT.connection, auth: "password" } });
    expect(authChange.statusCode).toBe(400);
    expect(errorOf(authChange).details).toEqual({ issues: [expect.objectContaining({ path: "secret" })] });
    expect((await patch({ readOnly: true })).statusCode).toBe(400);
    const switched = await json<OpsAccountDto>(admin, "PATCH", `/v2/ops-accounts/${ssh.id}`, {
      connection: { ...SSH_ACCOUNT.connection, auth: "password" },
      secret: { password: SECRETS.sshPassword },
    });
    expect(switched).toMatchObject({ connection: { auth: "password" }, secretVersion: 2 });
  });

  it("成员调管理接口：登记、修改、删除、分配都是 403 PROJECT_ADMIN_REQUIRED，什么都不改；列表、取凭据、使用记录不按角色拒绝", async () => {
    const { admin, alice, project } = await team("管理类");
    const account = await createAccount(admin, project.id);
    await assign(admin, account.id, [alice]);
    const auditBefore = await auditCount();
    for (const [method, url, payload] of [
      ["POST", `/v2/projects/${project.id}/ops-accounts`, MYSQL_ACCOUNT],
      ["PATCH", `/v2/ops-accounts/${account.id}`, { name: "成员改的名" }],
      ["PATCH", `/v2/ops-accounts/${account.id}`, { secret: { password: SECRETS.rotated } }],
      ["DELETE", `/v2/ops-accounts/${account.id}`, undefined],
      ["PUT", `/v2/ops-accounts/${account.id}/assignments`, { userIds: [alice.id, admin.id] }],
    ] as Array<[Method, string, unknown]>) {
      const response = await call(alice, method, url, payload);
      expect(response.statusCode, `${method} ${url} ${response.body}`).toBe(403);
      expect(errorOf(response)).toMatchObject({ code: "PROJECT_ADMIN_REQUIRED" });
    }
    expect(await auditCount()).toBe(auditBefore);
    const list = await json<ListOpsAccountsResponse>(alice, "GET", `/v2/projects/${project.id}/ops-accounts`);
    expect(list.items).toEqual([expect.objectContaining({ id: account.id, name: "订单库-只读", secretVersion: 1 })]);
    expect((await credential(alice, account.id, { purpose: "reveal" })).statusCode).toBe(200);
  });

  it("非成员：列表与取凭据都按不存在回应（OPS_ACCOUNT_NOT_FOUND 与不存在的账号完全相同），不留使用记录", async () => {
    const { admin, outsider, project } = await team("非成员");
    const account = await createAccount(admin, project.id);
    const foreign = await credential(outsider, account.id, { purpose: "reveal" });
    const missing = await credential(admin, randomUUID(), { purpose: "reveal" });
    expect(foreign.statusCode).toBe(404);
    expect(errorOf(foreign)).toEqual(errorOf(missing));
    expect(errorOf(foreign)).toMatchObject({ code: "OPS_ACCOUNT_NOT_FOUND", message: "Ops account not found" });
    expect((await call(outsider, "GET", `/v2/projects/${project.id}/ops-accounts`)).statusCode).toBe(404);
    expect(await usageRows(account.id)).toEqual([]);
  });
});

describe("分配（4.2）", () => {
  it("整份替换；只能分给项目成员（含管理员自己）：有不是成员的人 422 OPS_ASSIGNEE_NOT_IN_PROJECT、列出是谁、什么都不改；没变化不记活动不推事件", async () => {
    const { admin, alice, bob, outsider, project } = await team("分配");
    const account = await createAccount(admin, project.id);
    const ghost = randomUUID();
    const before = await auditCount();
    events.length = 0;
    const rejected = await call(admin, "PUT", `/v2/ops-accounts/${account.id}/assignments`, { userIds: [alice.id, outsider.id, ghost] });
    expect(rejected.statusCode).toBe(422);
    expect(errorOf(rejected)).toMatchObject({ code: "OPS_ASSIGNEE_NOT_IN_PROJECT", details: { userIds: [outsider.id, ghost].sort() } });
    expect(await auditCount()).toBe(before);
    expect(events).toEqual([]);
    expect((await json<ListOpsAccountsResponse>(alice, "GET", `/v2/projects/${project.id}/ops-accounts`)).items).toEqual([]);

    const assigned = await assign(admin, account.id, [alice, admin, alice]);
    expect(assigned.assignees?.map((assignee) => assignee.user.id).sort()).toEqual([alice.id, admin.id].sort());
    expect(events.filter((event) => event.type === "ops_accounts.changed").map((event) => event.projectId)).toEqual([project.id]);
    const replaced = await assign(admin, account.id, [bob, admin]);
    expect(replaced.assignees?.map((assignee) => assignee.user.id).sort()).toEqual([bob.id, admin.id].sort());
    const audit = await context.pool.query<{ action: string; before_json: { userId: string } | null; after_json: { userId: string } | null }>(
      "SELECT action, before_json, after_json FROM audit_logs WHERE resource_type = 'ops_account' AND resource_id = $1 AND action LIKE 'ops_account.%assigned' ORDER BY created_at, id",
      [account.id],
    );
    const changes = audit.rows.map((row) => [row.action, (row.after_json ?? row.before_json)?.userId]);
    expect(changes.filter(([action]) => action === "ops_account.assigned").map(([, userId]) => userId).sort()).toEqual([alice.id, admin.id, bob.id].sort());
    expect(changes.filter(([action]) => action === "ops_account.unassigned")).toEqual([["ops_account.unassigned", alice.id]]);

    events.length = 0;
    const unchanged = await auditCount();
    await assign(admin, account.id, [admin, bob]);
    expect(await auditCount()).toBe(unchanged);
    expect(events).toEqual([]);
  });
});

describe("取凭据（K14）", () => {
  it("被分配的成员：先落一条 started 的使用记录（语句、会话、凭据版本），再回凭据；不缓存；execute 必须带工具与语句", async () => {
    const { admin, alice, project } = await team("取凭据");
    const account = await createAccount(admin, project.id);
    await assign(admin, account.id, [alice]);

    const missingStatement = await credential(alice, account.id, { purpose: "execute", tool: "suduo_mysql_query" });
    expect(missingStatement.statusCode).toBe(400);
    expect((await credential(alice, account.id, { purpose: "execute", statement: "SELECT 1" })).statusCode).toBe(400);
    expect(await usageRows(account.id)).toEqual([]);

    const response = await credential(alice, account.id, EXECUTE);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const body = response.json<OpsCredentialResponse>();
    expect(body).toEqual({
      usageId: expect.any(String),
      accountId: account.id,
      kind: "mysql",
      name: "订单库-只读",
      environment: "prod",
      readOnly: true,
      connection: MYSQL_ACCOUNT.connection,
      secret: { password: SECRETS.mysql },
      secretVersion: 1,
    });
    const rows = await usageRows(account.id);
    expect(rows).toEqual([
      { user_id: alice.id, action: "execute", status: "started", statement: EXECUTE.statement, finished_at: null, secret_version: 1 },
    ]);
    const records = await json<ListOpsUsageResponse>(alice, "GET", `/v2/projects/${project.id}/ops-usage`);
    expect(records.items[0]).toMatchObject({
      id: body.usageId,
      account: { id: account.id, name: "订单库-只读", kind: "mysql", environment: "prod", deleted: false },
      user: { id: alice.id },
      action: "execute",
      tool: "suduo_mysql_query",
      session: EXECUTE.session,
      status: "started",
      finishedAt: null,
    });

    // SSH 私钥账号：凭据原样回来（含口令）。
    const ssh = await createAccount(admin, project.id, SSH_ACCOUNT);
    await assign(admin, ssh.id, [alice]);
    const sshCredential = await credential(alice, ssh.id, { purpose: "execute", tool: "suduo_ssh_exec", statement: "grep -c 'pay failed' /var/log/app.log" });
    expect(sshCredential.json<OpsCredentialResponse>()).toMatchObject({ kind: "ssh", secret: { privateKey: PRIVATE_KEY, passphrase: SECRETS.passphrase } });
  });

  it("语句超过 4000 字截断后记录、会话标题截 80 字；查看、测试连接直接记成功；没填凭据的账号回 secret: null（照样记）", async () => {
    const { admin, alice, project } = await team("截断");
    const account = await createAccount(admin, project.id);
    await assign(admin, account.id, [alice]);
    const longStatement = `SELECT '${"长".repeat(5_000)}'`;
    const usage = (await credential(alice, account.id, {
      purpose: "execute",
      tool: "suduo_mysql_query",
      statement: longStatement,
      session: { localSessionId: "s-long", title: "标".repeat(200), agent: "codex" },
    })).json<OpsCredentialResponse>();
    const record = (await json<ListOpsUsageResponse>(alice, "GET", `/v2/projects/${project.id}/ops-usage`)).items.find((item) => item.id === usage.usageId)!;
    expect(Array.from(record.statement!)).toHaveLength(4_000);
    expect(longStatement.startsWith(record.statement!)).toBe(true);
    expect(record.session?.title).toBe("标".repeat(80));

    await credential(alice, account.id, { purpose: "reveal" });
    await credential(admin, account.id, { purpose: "test" });
    const rows = await usageRows(account.id);
    expect(rows.slice(1).map((row) => [row.user_id, row.action, row.status, row.finished_at !== null])).toEqual([
      [alice.id, "reveal", "succeeded", true],
      [admin.id, "test", "succeeded", true],
    ]);

    const draft = await createAccount(admin, project.id, { kind: "mysql", name: "没填密码", environment: "dev", connection: { host: "h", port: 3306, username: "u", tls: "off" } });
    const empty = await credential(admin, draft.id, { purpose: "reveal" });
    expect(empty.json<OpsCredentialResponse>()).toMatchObject({ secret: null, secretVersion: 0 });
    expect(await usageRows(draft.id)).toHaveLength(1);
  });

  it("没分配给请求人：404 OPS_NOT_ASSIGNED、不留记录；本项目管理员没分配也能取（查看、测试连接）", async () => {
    const { admin, alice, bob, project } = await team("未分配");
    const account = await createAccount(admin, project.id);
    await assign(admin, account.id, [alice]);
    const denied = await credential(bob, account.id, { purpose: "reveal" });
    expect(denied.statusCode).toBe(404);
    expect(errorOf(denied)).toEqual({ code: "OPS_NOT_ASSIGNED", message: "This ops account is not assigned to you" });
    expect(await usageRows(account.id)).toEqual([]);
    const adminReveal = await credential(admin, account.id, { purpose: "reveal" });
    expect(adminReveal.statusCode).toBe(200);
    expect(adminReveal.json<OpsCredentialResponse>().secret).toEqual({ password: SECRETS.mysql });
    // 取消分配后立即生效：下一次就是 404。
    await assign(admin, account.id, []);
    expect(errorOf(await credential(alice, account.id, EXECUTE)).code).toBe("OPS_NOT_ASSIGNED");
  });
});

describe("HTTPS 要求（K13）", () => {
  it("不是加密链路：取凭据、带凭据的登记与修改 403 OPS_INSECURE_TRANSPORT、不留记录；不带凭据的登记与修改照常；/v2/ops/transport 如实回报", async () => {
    const { admin, alice, project } = await team("明文");
    const account = await createAccount(admin, project.id);
    await assign(admin, account.id, [alice]);
    const lan = { remoteAddress: "10.0.0.5" };
    const proxiedHttp = { remoteAddress: "127.0.0.1", headers: { "x-forwarded-for": "203.0.113.5" } };
    for (const options of [lan, proxiedHttp, { remoteAddress: "172.17.0.1", headers: { "x-forwarded-proto": "http" } }]) {
      const denied = await credential(alice, account.id, EXECUTE, options);
      expect(denied.statusCode, JSON.stringify(options)).toBe(403);
      expect(errorOf(denied)).toMatchObject({ code: "OPS_INSECURE_TRANSPORT" });
      expect(await json<OpsTransportDto>(alice, "GET", "/v2/ops/transport", undefined, 200, options)).toEqual({ secure: false, allowHttp: false });
    }
    expect(await usageRows(account.id)).toEqual([]);
    const withSecret = await call(admin, "POST", `/v2/projects/${project.id}/ops-accounts`, MYSQL_ACCOUNT, lan);
    expect(withSecret.statusCode).toBe(403);
    expect(errorOf(withSecret).code).toBe("OPS_INSECURE_TRANSPORT");
    const patchSecret = await call(admin, "PATCH", `/v2/ops-accounts/${account.id}`, { secret: { password: SECRETS.rotated } }, lan);
    expect(patchSecret.statusCode).toBe(403);
    const withoutSecret = { kind: "mysql", name: "明文登记", environment: "test", connection: MYSQL_ACCOUNT.connection };
    expect((await call(admin, "POST", `/v2/projects/${project.id}/ops-accounts`, withoutSecret, lan)).statusCode).toBe(201);
    expect((await json<OpsAccountDto>(admin, "PATCH", `/v2/ops-accounts/${account.id}`, { note: "明文改备注" }, 200, lan)).secretVersion).toBe(1);

    // 反向代理终结 TLS（X-Forwarded-Proto: https）、直连回环：可用。
    const proxiedHttps = { remoteAddress: "172.17.0.1", headers: { "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.5" } };
    expect(await json<OpsTransportDto>(alice, "GET", "/v2/ops/transport", undefined, 200, proxiedHttps)).toEqual({ secure: true, allowHttp: false });
    expect((await credential(alice, account.id, EXECUTE, proxiedHttps)).statusCode).toBe(200);
    expect(await json<OpsTransportDto>(alice, "GET", "/v2/ops/transport")).toEqual({ secure: true, allowHttp: false });
  });

  it("部署方显式放开 HTTP（REQUIREMENTS_OPS_ALLOW_HTTP=true）：明文也能取凭据，/v2/ops/transport 回 secure=false、allowHttp=true", async () => {
    const { admin, alice, project } = await team("放开");
    const account = await createAccount(admin, project.id);
    await assign(admin, account.id, [alice]);
    const relaxed = await serverWith({ opsAllowHttp: true });
    const options = { server: relaxed, remoteAddress: "10.0.0.5" };
    expect(await json<OpsTransportDto>(alice, "GET", "/v2/ops/transport", undefined, 200, options)).toEqual({ secure: false, allowHttp: true });
    const response = await credential(alice, account.id, EXECUTE, options);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json<OpsCredentialResponse>().secret).toEqual({ password: SECRETS.mysql });
  });
});

describe("密钥更换（K12）", () => {
  it("之后配上专用密钥：旧密码照样取得出；下次改写账号时用专用密钥重加密（不算修改）；去掉专用密钥后读不出 → 409 OPS_SECRET_UNREADABLE、列表标出，重新填写后恢复", async () => {
    const { admin, alice, project } = await team("换钥");
    const account = await createAccount(admin, project.id);
    await assign(admin, account.id, [alice]);
    const fingerprint = async () =>
      (await context.pool.query<{ secret_ciphertext: string }>("SELECT secret_ciphertext FROM ops_accounts WHERE id = $1", [account.id])).rows[0]!.secret_ciphertext.split(".")[1];
    const derivedFingerprint = await fingerprint();

    const dedicated = await serverWith({ opsSecretKey: Buffer.alloc(32, 0x42) });
    const viaDedicated = await credential(alice, account.id, { purpose: "reveal" }, { server: dedicated });
    expect(viaDedicated.json<OpsCredentialResponse>().secret).toEqual({ password: SECRETS.mysql });
    expect(await fingerprint()).toBe(derivedFingerprint);
    // 一次只改备注的修改：凭据顺手重加密，版本不变、不记 secret_changed。
    const updated = await json<OpsAccountDto>(admin, "PATCH", `/v2/ops-accounts/${account.id}`, { note: "换钥后" }, 200, { server: dedicated });
    expect(updated.secretVersion).toBe(1);
    expect(await fingerprint()).not.toBe(derivedFingerprint);
    expect((await credential(alice, account.id, { purpose: "reveal" }, { server: dedicated })).json<OpsCredentialResponse>().secret).toEqual({
      password: SECRETS.mysql,
    });

    // 回到没有专用密钥的进程：指纹不认得。
    const usageBefore = (await usageRows(account.id)).length;
    const unreadable = await credential(alice, account.id, EXECUTE);
    expect(unreadable.statusCode).toBe(409);
    expect(errorOf(unreadable)).toMatchObject({ code: "OPS_SECRET_UNREADABLE", details: { reason: "key_changed" } });
    expect(await usageRows(account.id)).toHaveLength(usageBefore);
    const listed = (await json<ListOpsAccountsResponse>(admin, "GET", `/v2/projects/${project.id}/ops-accounts`)).items[0]!;
    expect(listed).toMatchObject({ secretSet: true, secretUnreadable: true });
    // 只改名字的修改照常（读不出的密文原样留着）；重新填写密码后恢复。
    expect((await json<OpsAccountDto>(admin, "PATCH", `/v2/ops-accounts/${account.id}`, { name: "换钥库" })).secretUnreadable).toBe(true);
    const refilled = await json<OpsAccountDto>(admin, "PATCH", `/v2/ops-accounts/${account.id}`, { secret: { password: SECRETS.rotated } });
    expect(refilled).toMatchObject({ secretUnreadable: false, secretVersion: 2 });
    expect((await credential(alice, account.id, { purpose: "reveal" })).json<OpsCredentialResponse>().secret).toEqual({ password: SECRETS.rotated });

    // 换了登录密钥又没配专用密钥：同样读不出（部署文档写明）。
    const rotatedAuth = await serverWith({ authSecret: "a-completely-different-auth-secret-of-32-chars-or-more" });
    const rotated = await credential(alice, account.id, { purpose: "reveal" }, { server: rotatedAuth, authorization: tokenFor(rotatedAuth, alice) });
    expect(errorOf(rotated)).toMatchObject({ code: "OPS_SECRET_UNREADABLE" });
  });
});

describe("查看统计与改密码（4.2 收回告知）", () => {
  it("管理员列表带每位被分配者查看当前这版密码的次数与最近时间；改密码后从 0 算起；填回同一个密码不算改（不升版本、不清零、不记活动）", async () => {
    const { admin, alice, bob, project } = await team("统计");
    const account = await createAccount(admin, project.id);
    await assign(admin, account.id, [alice, bob]);
    await credential(alice, account.id, { purpose: "reveal" });
    await credential(alice, account.id, { purpose: "reveal" });
    await credential(alice, account.id, EXECUTE);
    await credential(admin, account.id, { purpose: "reveal" });
    const stats = async () =>
      Object.fromEntries(
        (await json<ListOpsAccountsResponse>(admin, "GET", `/v2/projects/${project.id}/ops-accounts`)).items[0]!.assignees!.map((assignee) => [
          assignee.user.id,
          [assignee.revealCount, assignee.lastRevealedAt !== null],
        ]),
      );
    expect(await stats()).toEqual({ [alice.id]: [2, true], [bob.id]: [0, false] });

    const auditBefore = await auditCount();
    const same = await json<OpsAccountDto>(admin, "PATCH", `/v2/ops-accounts/${account.id}`, { secret: { password: SECRETS.mysql } });
    expect(same.secretVersion).toBe(1);
    expect(await auditCount()).toBe(auditBefore);
    expect(await stats()).toEqual({ [alice.id]: [2, true], [bob.id]: [0, false] });

    const changed = await json<OpsAccountDto>(admin, "PATCH", `/v2/ops-accounts/${account.id}`, { secret: { password: SECRETS.rotated } });
    expect(changed.secretVersion).toBe(2);
    expect(await stats()).toEqual({ [alice.id]: [0, false], [bob.id]: [0, false] });
    await credential(bob, account.id, { purpose: "reveal" });
    expect(await stats()).toEqual({ [alice.id]: [0, false], [bob.id]: [1, true] });
  });
});

describe("使用记录（4.5、K14）", () => {
  it("PATCH：只有记录的主人、只能从 started 补成终态一次（已补过的不改写，200 回原记录并标 alreadyFinished）；别人的记录（含管理员）按不存在回应", async () => {
    const { admin, alice, bob, project } = await team("补结果");
    const account = await createAccount(admin, project.id);
    await assign(admin, account.id, [alice, bob]);
    const { usageId } = (await credential(alice, account.id, EXECUTE)).json<OpsCredentialResponse>();
    for (const intruder of [bob, admin]) {
      const response = await call(intruder, "PATCH", `/v2/ops-usage/${usageId}`, { status: "succeeded" });
      expect(response.statusCode).toBe(404);
      expect(errorOf(response)).toEqual({ code: "NOT_FOUND", message: "Ops usage record not found" });
    }
    const finished = await json<FinishOpsUsageResponse>(alice, "PATCH", `/v2/ops-usage/${usageId}`, {
      status: "succeeded",
      durationMs: 42,
      rowCount: 1,
      error: "x".repeat(3_000),
    });
    expect(finished).toMatchObject({
      status: "succeeded",
      durationMs: 42,
      rowCount: 1,
      affectedRows: null,
      exitCode: null,
      finishedAt: expect.any(String),
      alreadyFinished: false,
    });
    expect(finished.error).toHaveLength(2_000);
    // 再补一次（例如本机重试）：不改写，照常 200 回原记录并告知已经补过。
    const again = await json<FinishOpsUsageResponse>(alice, "PATCH", `/v2/ops-usage/${usageId}`, { status: "failed", durationMs: 999, exitCode: 1 });
    expect(again).toEqual({ ...finished, alreadyFinished: true });
    const stored = (await json<ListOpsUsageResponse>(alice, "GET", `/v2/projects/${project.id}/ops-usage`)).items.find((item) => item.id === usageId)!;
    expect(stored).toMatchObject({ status: "succeeded", durationMs: 42, exitCode: null, finishedAt: finished.finishedAt });
    expect(stored).not.toHaveProperty("alreadyFinished");
    // 查看密码的记录生来就是终态。
    const reveal = (await credential(alice, account.id, { purpose: "reveal" })).json<OpsCredentialResponse>();
    expect(await json<FinishOpsUsageResponse>(alice, "PATCH", `/v2/ops-usage/${reveal.usageId}`, { status: "failed" })).toMatchObject({
      action: "reveal",
      status: "succeeded",
      alreadyFinished: true,
    });
    expect((await call(alice, "PATCH", `/v2/ops-usage/${randomUUID()}`, { status: "succeeded" })).statusCode).toBe(404);
    expect((await call(alice, "PATCH", `/v2/ops-usage/${usageId}`, { status: "started" })).statusCode).toBe(400);
  });

  it("POST：记一条自己的、没有执行的记录（被拒 / 未同意）；账号要属于这个项目（已删除的也行），别的项目的 404", async () => {
    const { admin, alice, project } = await team("未执行");
    const other = await team("别的项目");
    const account = await createAccount(admin, project.id);
    const foreignAccount = await createAccount(other.admin, other.project.id);
    const record = await json<OpsUsageRecordDto>(alice, "POST", `/v2/projects/${project.id}/ops-usage`, {
      accountId: account.id,
      tool: "suduo_mysql_execute",
      statement: "UPDATE orders SET status = 'x'",
      status: "rejected",
      error: "这个账号由管理员标为只读",
    }, 201);
    expect(record).toMatchObject({ user: { id: alice.id }, action: "execute", status: "rejected", secretVersion: null, finishedAt: expect.any(String) });
    const foreign = await call(alice, "POST", `/v2/projects/${project.id}/ops-usage`, { accountId: foreignAccount.id, tool: "suduo_mysql_query", status: "declined" });
    expect(foreign.statusCode).toBe(404);
    expect(errorOf(foreign).code).toBe("OPS_ACCOUNT_NOT_FOUND");
    expect((await call(alice, "POST", `/v2/projects/${project.id}/ops-usage`, { accountId: account.id, tool: "suduo_mysql_query", status: "succeeded" })).statusCode).toBe(400);
    await call(admin, "DELETE", `/v2/ops-accounts/${account.id}`);
    expect((await call(alice, "POST", `/v2/projects/${project.id}/ops-usage`, { accountId: account.id, tool: "suduo_mysql_query", status: "declined" })).statusCode).toBe(201);
  });

  it("GET：成员只看自己的（筛别人为空）；管理员看全部，可按账号、成员筛；新的在前，游标分页", async () => {
    const { admin, alice, bob, project } = await team("记录列表");
    const first = await createAccount(admin, project.id);
    const second = await createAccount(admin, project.id, SSH_ACCOUNT);
    await assign(admin, first.id, [alice, bob]);
    await assign(admin, second.id, [alice]);
    const ids = [
      (await credential(alice, first.id, EXECUTE)).json<OpsCredentialResponse>().usageId,
      (await credential(bob, first.id, { purpose: "reveal" })).json<OpsCredentialResponse>().usageId,
      (await credential(alice, second.id, { purpose: "execute", tool: "suduo_ssh_exec", statement: "uptime" })).json<OpsCredentialResponse>().usageId,
      (await credential(admin, second.id, { purpose: "test" })).json<OpsCredentialResponse>().usageId,
    ];
    const list = async (user: TestUser, query = "") => (await json<ListOpsUsageResponse>(user, "GET", `/v2/projects/${project.id}/ops-usage${query}`)).items.map((item) => item.id);
    expect(await list(admin)).toEqual([...ids].reverse());
    expect(await list(alice)).toEqual([ids[2], ids[0]]);
    expect(await list(bob)).toEqual([ids[1]]);
    expect(await list(bob, `?userId=${alice.id}`)).toEqual([]);
    expect(await list(admin, `?userId=${alice.id}`)).toEqual([ids[2], ids[0]]);
    expect(await list(admin, `?accountId=${first.id}`)).toEqual([ids[1], ids[0]]);
    expect(await list(alice, `?accountId=${second.id}`)).toEqual([ids[2]]);

    const page1 = await json<ListOpsUsageResponse>(admin, "GET", `/v2/projects/${project.id}/ops-usage?limit=3`);
    expect(page1.items.map((item) => item.id)).toEqual([ids[3], ids[2], ids[1]]);
    const page2 = await json<ListOpsUsageResponse>(admin, "GET", `/v2/projects/${project.id}/ops-usage?limit=3&cursor=${page1.nextCursor!}`);
    expect(page2).toEqual({ items: [expect.objectContaining({ id: ids[0] })], nextCursor: null });
  });
});

describe("并发：设置分配与移除成员（K9）", () => {
  /** 直接调服务层（与 HTTP 里的是同一份逻辑、同一个库）。 */
  const service = () =>
    new OpsAccountService(
      context.database,
      new OpsAccountRepository(context.database),
      new OpsSecretBox({ authSecret: "rooms-test-secret-at-least-thirty-two-characters" }),
    );

  /** 等到这个库里有 count 个连接在等锁（确定对方确实被挡住了，而不是靠睡一会儿）。 */
  async function waitForLockWaiters(count: number): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const result = await context.pool.query<{ waiting: number }>(
        "SELECT count(*)::integer AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      );
      if (result.rows[0]!.waiting >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`没有等到 ${String(count)} 个在等锁的连接`);
  }

  async function assignmentOf(accountId: string, userId: string): Promise<number> {
    return (await context.pool.query("SELECT 1 FROM ops_account_assignments WHERE account_id = $1 AND user_id = $2", [accountId, userId])).rowCount ?? 0;
  }

  it("移除先开始、还没提交：设置分配等它提交，再发现他已不是成员 → 422，不留非成员的分配", async () => {
    const { admin, bob, project } = await team("并发甲");
    const account = await createAccount(admin, project.id);
    const removal = await context.pool.connect();
    try {
      await removal.query("BEGIN");
      await removal.query("DELETE FROM project_members WHERE project_id = $1 AND user_id = $2", [project.id, bob.id]);
      const assigning = service().putAssignments(admin.id, account.id, [bob.id]);
      assigning.catch(() => undefined);
      // 设置分配锁成员行（FOR SHARE）时被挡住；没有这把锁时它会按旧快照当他还是成员，直接写进分配。
      await waitForLockWaiters(1);
      await removal.query("COMMIT");
      await expect(assigning).rejects.toMatchObject({ statusCode: 422, code: "OPS_ASSIGNEE_NOT_IN_PROJECT", details: { userIds: [bob.id] } });
    } finally {
      removal.release();
    }
    expect(await assignmentOf(account.id, bob.id)).toBe(0);
  });

  it("设置分配先拿到成员行、还没提交：移除等它提交，再把刚写进的分配一并取消", async () => {
    const { admin, bob, project } = await team("并发乙");
    const account = await createAccount(admin, project.id);
    // 另一条连接先占住同一条分配（不提交），让设置分配停在「已锁成员行、正在写分配」这一步。
    const holder = await context.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("INSERT INTO ops_account_assignments (account_id, user_id, assigned_by) VALUES ($1, $2, $3)", [account.id, bob.id, admin.id]);
      const assigning = service().putAssignments(admin.id, account.id, [bob.id]);
      await waitForLockWaiters(1);
      const removing = call(admin, "DELETE", `/v2/projects/${project.id}/members/${bob.id}`);
      // 移除要删的成员行被设置分配的 FOR SHARE 挡住。
      await waitForLockWaiters(2);
      await holder.query("ROLLBACK");
      const assigned = await assigning;
      expect(assigned.value.assignees?.map((assignee) => assignee.user.id)).toEqual([bob.id]);
      expect((await removing).statusCode).toBe(204);
    } finally {
      holder.release();
    }
    expect(await assignmentOf(account.id, bob.id)).toBe(0);
    const unassigned = await context.pool.query<{ before_json: { userId: string; reason?: string } }>(
      "SELECT before_json FROM audit_logs WHERE resource_type = 'ops_account' AND resource_id = $1 AND action = 'ops_account.unassigned'",
      [account.id],
    );
    expect(unassigned.rows.map((row) => [row.before_json.userId, row.before_json.reason])).toEqual([[bob.id, "member_left_project"]]);
  });
});

describe("删除与移出（4.2、K9）", () => {
  it("软删除：列表里没有了、取凭据与修改 404 OPS_ACCOUNT_NOT_FOUND；云端存的凭据抹掉、分配取消；使用记录保留并标明账号已删除", async () => {
    const { admin, alice, project } = await team("删除");
    const account = await createAccount(admin, project.id);
    await assign(admin, account.id, [alice]);
    const { usageId } = (await credential(alice, account.id, EXECUTE)).json<OpsCredentialResponse>();
    events.length = 0;
    expect((await call(admin, "DELETE", `/v2/ops-accounts/${account.id}`)).statusCode).toBe(204);
    expect(events.map((event) => [event.type, event.projectId])).toEqual([["ops_accounts.changed", project.id]]);
    expect((await json<ListOpsAccountsResponse>(admin, "GET", `/v2/projects/${project.id}/ops-accounts`)).items).toEqual([]);
    for (const response of [
      await credential(alice, account.id, EXECUTE),
      await credential(admin, account.id, { purpose: "reveal" }),
      await call(admin, "PATCH", `/v2/ops-accounts/${account.id}`, { name: "复活" }),
      await call(admin, "DELETE", `/v2/ops-accounts/${account.id}`),
    ]) {
      expect(response.statusCode).toBe(404);
      expect(errorOf(response)).toEqual({ code: "OPS_ACCOUNT_NOT_FOUND", message: "Ops account not found" });
    }
    const row = (await context.pool.query<{ secret_ciphertext: string | null; deleted_at: Date | null; deleted_by: string | null }>(
      "SELECT secret_ciphertext, deleted_at, deleted_by FROM ops_accounts WHERE id = $1",
      [account.id],
    )).rows[0]!;
    expect(row).toMatchObject({ secret_ciphertext: null, deleted_by: admin.id });
    expect(row.deleted_at).not.toBeNull();
    expect((await context.pool.query("SELECT 1 FROM ops_account_assignments WHERE account_id = $1", [account.id])).rowCount).toBe(0);
    // 已经取过凭据的那次执行照样能补结果；记录里标明账号已删除。
    const finished = await json<OpsUsageRecordDto>(alice, "PATCH", `/v2/ops-usage/${usageId}`, { status: "succeeded", durationMs: 5 });
    expect(finished.account).toEqual({ id: account.id, name: "订单库-只读", kind: "mysql", environment: "prod", deleted: true });
  });

  it("成员被移出项目：他在本项目所有运维账号上的分配取消（同一事务，记 unassigned、原因 member_left_project，推 ops_accounts.changed）；别的项目不动；之后取凭据 404", async () => {
    const { admin, alice, bob, project } = await team("移出");
    const first = await createAccount(admin, project.id);
    const second = await createAccount(admin, project.id, SSH_ACCOUNT);
    await assign(admin, first.id, [alice, bob]);
    await assign(admin, second.id, [alice]);
    const elsewhere = await createProject(context, alice, "移出-她自己的项目");
    const own = await createAccount(alice, elsewhere.id);
    await assign(alice, own.id, [alice]);
    await credential(alice, first.id, { purpose: "reveal" });

    events.length = 0;
    expect((await call(admin, "DELETE", `/v2/projects/${project.id}/members/${alice.id}`)).statusCode).toBe(204);
    expect(events.filter((event) => event.type === "ops_accounts.changed").map((event) => event.projectId)).toEqual([project.id]);
    const assignments = await context.pool.query<{ account_id: string; user_id: string }>(
      "SELECT account_id, user_id FROM ops_account_assignments WHERE account_id = ANY($1::uuid[]) ORDER BY account_id, user_id",
      [[first.id, second.id, own.id]],
    );
    expect(assignments.rows).toEqual(
      [
        { account_id: first.id, user_id: bob.id },
        { account_id: own.id, user_id: alice.id },
      ].sort((left, right) => left.account_id.localeCompare(right.account_id) || left.user_id.localeCompare(right.user_id)),
    );
    const audit = await json<ListAuditResponse>(admin, "GET", `/v2/audit?projectId=${project.id}&resourceType=ops_account&limit=100`);
    const departures = audit.items.filter((item) => item.before?.["reason"] === "member_left_project");
    expect(departures.map((item) => [item.action, item.resourceId, item.actor.id, item.before?.["userId"]]).sort()).toEqual(
      [
        ["ops_account.unassigned", first.id, admin.id, alice.id],
        ["ops_account.unassigned", second.id, admin.id, alice.id],
      ].sort(),
    );
    // 她查看过的次数仍在使用记录里（管理员据此决定是否改密码）；她自己已经取不到了。
    expect((await json<ListOpsUsageResponse>(admin, "GET", `/v2/projects/${project.id}/ops-usage?userId=${alice.id}`)).items).toHaveLength(1);
    expect((await credential(alice, first.id, { purpose: "reveal" })).statusCode).toBe(404);
    // 再被加回来不会自动恢复分配。
    await json(admin, "POST", `/v2/projects/${project.id}/members`, { userId: alice.id, role: "member" }, 201);
    expect(errorOf(await credential(alice, first.id, { purpose: "reveal" })).code).toBe("OPS_NOT_ASSIGNED");
  });
});

describe("事件、活动与凭据不外泄", () => {
  it("账号与分配有变动才推 ops_accounts.changed（只带 projectId）；没有变化的修改不推；健康检查声明 ops_accounts_v1", async () => {
    const { admin, alice, project } = await team("事件");
    events.length = 0;
    const account = await createAccount(admin, project.id);
    await json(admin, "PATCH", `/v2/ops-accounts/${account.id}`, { name: "事件库" });
    await json(admin, "PATCH", `/v2/ops-accounts/${account.id}`, { name: "事件库" });
    await assign(admin, account.id, [alice]);
    await credential(alice, account.id, { purpose: "reveal" });
    const opsEvents = events.filter((event) => event.type === "ops_accounts.changed");
    expect(opsEvents).toHaveLength(3);
    expect(opsEvents.every((event) => event.projectId === project.id && Object.keys(event).sort().join() === "id,occurredAt,projectId,type")).toBe(true);
    const health = (await context.server.inject({ method: "GET", url: "/v2/health" })).json<RequirementsHealthDto>();
    expect(health.features).toContain("ops_accounts_v1");
  });

  it("活动：带 resourceType=ops_account 时只给本项目管理员（成员为空页）；默认的项目动态不含运维账号的动作", async () => {
    const { admin, alice, project } = await team("活动");
    const account = await createAccount(admin, project.id);
    await assign(admin, account.id, [alice]);
    await json(admin, "PATCH", `/v2/ops-accounts/${account.id}`, { secret: { password: SECRETS.rotated } });
    const adminAudit = await json<ListAuditResponse>(admin, "GET", `/v2/audit?projectId=${project.id}&resourceType=ops_account`);
    expect(adminAudit.items.map((item) => item.action)).toEqual(["ops_account.secret_changed", "ops_account.assigned", "ops_account.created"]);
    expect(adminAudit.items[0]).toMatchObject({ before: { secretVersion: 1 }, after: { secretVersion: 2 } });
    expect((await json<ListAuditResponse>(alice, "GET", `/v2/audit?projectId=${project.id}&resourceType=ops_account`)).items).toEqual([]);
    const defaultAudit = await json<ListAuditResponse>(admin, "GET", `/v2/audit?projectId=${project.id}&limit=100`);
    expect(defaultAudit.items.map((item) => item.action).filter((action) => action.startsWith("ops_account."))).toEqual([]);
  });

  it("凭据从不出现在取凭据以外的任何响应、活动、事件、报错里，数据库里只有密文", async () => {
    // 上面所有用例的响应体都收在 scannedBodies 里；这里再补一轮会带上凭据的请求（含报错）。
    const { admin, alice, project } = await team("扫描");
    const account = await createAccount(admin, project.id, SSH_ACCOUNT);
    await assign(admin, account.id, [alice]);
    await call(admin, "PATCH", `/v2/ops-accounts/${account.id}`, { connection: { ...SSH_ACCOUNT.connection, auth: "password" }, secret: { password: SECRETS.sshPassword } });
    await call(admin, "PATCH", `/v2/ops-accounts/${account.id}`, { secret: { privateKey: `bad ${SECRETS.privateKeyMaterial}` } });
    await call(admin, "POST", `/v2/projects/${project.id}/ops-accounts`, { ...MYSQL_ACCOUNT, connection: { ...MYSQL_ACCOUNT.connection, password: SECRETS.mysql } });
    await call(admin, "POST", `/v2/projects/${project.id}/ops-accounts`, MYSQL_ACCOUNT, { remoteAddress: "10.0.0.5" });
    await call(alice, "GET", `/v2/projects/${project.id}/ops-accounts`);
    await call(admin, "GET", `/v2/projects/${project.id}/ops-accounts`);
    await call(admin, "GET", `/v2/projects/${project.id}/ops-usage`);
    await call(admin, "GET", `/v2/audit?projectId=${project.id}&resourceType=ops_account&limit=100`);

    const values = Object.values(SECRETS);
    const leaks = (text: string) => values.filter((value) => text.includes(value));
    expect(scannedBodies.length).toBeGreaterThan(50);
    for (const body of scannedBodies) expect(leaks(body), body.slice(0, 200)).toEqual([]);
    expect(allEvents.length).toBeGreaterThan(10);
    expect(leaks(JSON.stringify(allEvents))).toEqual([]);

    const tables = await context.pool.query<{ dump: string }>(
      `SELECT concat_ws('|',
         (SELECT string_agg(concat_ws(',', name, note, connection::text, secret_ciphertext), '|') FROM ops_accounts),
         (SELECT string_agg(concat_ws(',', statement, session::text, error), '|') FROM ops_usage_records),
         (SELECT string_agg(concat_ws(',', before_json::text, after_json::text), '|') FROM audit_logs)
       ) AS dump`,
    );
    expect(leaks(tables.rows[0]!.dump)).toEqual([]);
    const ciphertexts = await context.pool.query<{ secret_ciphertext: string }>("SELECT secret_ciphertext FROM ops_accounts WHERE secret_ciphertext IS NOT NULL");
    expect(ciphertexts.rows.length).toBeGreaterThan(0);
    expect(ciphertexts.rows.every((row) => /^v1\.[A-Za-z0-9_-]{8}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(row.secret_ciphertext))).toBe(true);
  });
});

async function auditCount(): Promise<number> {
  return (await context.pool.query<{ count: number }>("SELECT count(*)::integer AS count FROM audit_logs")).rows[0]!.count;
}
