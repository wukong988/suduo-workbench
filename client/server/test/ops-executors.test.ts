import { afterEach, describe, expect, it } from "vitest";
import { OpsExecError } from "../src/application/ops/ops-errors.js";
import { renderCell, runMysqlExecute, runMysqlQuery, testMysql, type MysqlTarget } from "../src/application/ops/mysql-executor.js";
import { probeSshHostKey, runSshCommand, sshFingerprint, testSsh, type SshTarget } from "../src/application/ops/ssh-executor.js";
import { EvilMysql, FakeMysql, FakeSsh, TlsMysql, testCertificate } from "./helpers/fake-ops-servers.js";

/**
 * 运维执行器（团队运维账号 4.4；技术设计 K19–K21、K23）：用 mysql2 自带的服务端实现、ssh2 的 Server 当假服务，
 * 测流式读与截断、只读事务、超时、指纹、报错抹凭据。
 */

const PASSWORD = "Sup3r-Secret-pw!";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function mysqlServer(): Promise<{ fake: FakeMysql; target: MysqlTarget }> {
  const fake = await new FakeMysql({ user: "ro_order", password: PASSWORD }).start();
  cleanups.push(() => fake.close());
  return { fake, target: { host: "127.0.0.1", port: fake.port, username: "ro_order", password: PASSWORD, database: "shop", tls: "off" } };
}

async function sshServer(): Promise<{ fake: FakeSsh; target: SshTarget }> {
  const fake = await new FakeSsh({ user: "deploy", password: PASSWORD }).start();
  cleanups.push(() => fake.close());
  return { fake, target: { host: "127.0.0.1", port: fake.port, username: "deploy", auth: { password: PASSWORD }, hostKeyFingerprint: fake.fingerprint } };
}

describe("MySQL 执行器", () => {
  it("查询：先设执行时限、开只读事务，读完回滚；返回列与行；关掉 LOCAL INFILE 与多语句", async () => {
    const { fake, target } = await mysqlServer();
    fake.handler = () => ({ type: "rows", columns: ["id", "status", "note"], rows: [[1, "failed", null], [2, "paid", "ok"]] });
    const result = await runMysqlQuery(target, "SELECT id, status, note FROM orders");
    expect(result.columns).toEqual(["id", "status", "note"]);
    expect(result.rows).toEqual([["1", "failed", null], ["2", "paid", "ok"]]);
    expect(result.truncatedRows || result.truncatedBytes || result.truncatedCells).toBe(false);
    expect(result.serverVersion).toBe("8.4.0-fake");
    expect(fake.queries).toEqual(["SET SESSION MAX_EXECUTION_TIME=30000", "START TRANSACTION READ ONLY", "SELECT id, status, note FROM orders", "ROLLBACK"]);
    const LOCAL_FILES = 0x80;
    const MULTI_STATEMENTS = 0x10000;
    expect(fake.clientFlags[0]! & LOCAL_FILES).toBe(0);
    expect(fake.clientFlags[0]! & MULTI_STATEMENTS).toBe(0);
  });

  it("行数到上限即停止读取并断开（标截断）；总长与单元格上限", async () => {
    const { fake, target } = await mysqlServer();
    fake.handler = () => ({ type: "rows", columns: ["n"], rows: Array.from({ length: 50 }, (_, index) => [index]) });
    const limited = await runMysqlQuery(target, "SELECT n FROM t", { maxRows: 10 });
    expect(limited.rows).toHaveLength(10);
    expect(limited.truncatedRows).toBe(true);
    // 截断后断开，不再发 ROLLBACK（断开即回滚）。
    expect(fake.queries.at(-1)).toBe("SELECT n FROM t");

    fake.handler = () => ({ type: "rows", columns: ["blob"], rows: Array.from({ length: 20 }, () => ["x".repeat(1_000)]) });
    const bytes = await runMysqlQuery(target, "SELECT blob FROM t", { totalBytes: 5_000 });
    expect(bytes.truncatedBytes).toBe(true);
    expect(bytes.rows.length).toBeLessThan(5);

    // 先抹凭据再截单元格：截断点落在密码中间也不会露出半截。
    fake.handler = () => ({ type: "rows", columns: ["v"], rows: [["z".repeat(1_995) + PASSWORD]] });
    const clipped = await runMysqlQuery(target, "SELECT v FROM t");
    expect(String(clipped.rows[0]![0])).not.toContain(PASSWORD.slice(0, 5));

    fake.handler = () => ({ type: "rows", columns: ["long"], rows: [["y".repeat(3_000)]] });
    const cells = await runMysqlQuery(target, "SELECT long FROM t");
    expect(cells.truncatedCells).toBe(true);
    expect(String(cells.rows[0]![0]).length).toBe(2_001);
  });

  it("执行：返回影响行数、自增 id；有警告时取 SHOW WARNINGS", async () => {
    const { fake, target } = await mysqlServer();
    fake.handler = (sql) =>
      sql.startsWith("SHOW WARNINGS") ? { type: "rows", columns: ["Level", "Code", "Message"], rows: [["Warning", 1265, "Data truncated for column 'a'"]] } : { type: "ok", affectedRows: 3, insertId: 7, warningStatus: 1 };
    const result = await runMysqlExecute(target, "UPDATE orders SET a = 'x' WHERE status = 'failed'");
    expect(result).toMatchObject({ affectedRows: 3, insertId: 7, warningCount: 1, warnings: [{ level: "Warning", code: "1265", message: "Data truncated for column 'a'" }], resultSet: null });
    // 执行不进只读事务。
    expect(fake.queries).not.toContain("START TRANSACTION READ ONLY");
  });

  it("认证失败归为 auth_failed；报错里抹掉密码", async () => {
    const { target } = await mysqlServer();
    const error = await runMysqlQuery({ ...target, username: `bad-${PASSWORD}` }, "SELECT 1").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OpsExecError);
    expect((error as OpsExecError).kind).toBe("auth_failed");
    expect((error as OpsExecError).detail).not.toContain(PASSWORD);
    expect((error as OpsExecError).detail).toContain("••••");
  });

  it("服务器报错归为 server_error（带错误码）", async () => {
    const { fake, target } = await mysqlServer();
    fake.handler = () => ({ type: "error", code: 1146, message: "Table 'shop.nope' doesn't exist" });
    await expect(runMysqlQuery(target, "SELECT * FROM nope")).rejects.toMatchObject({ kind: "server_error", extra: { code: 1146 } });
  });

  it("本机计时到点：报超时并断开（另起连接 KILL QUERY）", async () => {
    const { fake, target } = await mysqlServer();
    fake.handler = () => ({ type: "hang" });
    const started = Date.now();
    await expect(runMysqlQuery(target, "SELECT SLEEP(100)", { timeoutMs: 300 })).rejects.toMatchObject({ kind: "timeout" });
    expect(Date.now() - started).toBeLessThan(5_000);
    await expect.poll(() => fake.queries.some((sql) => sql.startsWith("KILL QUERY"))).toBe(true);
  });

  it("连不上归为 unreachable", async () => {
    const { target } = await mysqlServer();
    await expect(testMysql({ ...target, port: 1 })).rejects.toMatchObject({ kind: "unreachable" });
  });

  it("测试连接：登录并 SELECT 1，返回服务器版本", async () => {
    const { fake, target } = await mysqlServer();
    expect(await testMysql(target)).toMatchObject({ serverVersion: "8.4.0-fake" });
    expect(fake.queries).toContain("SELECT 1");
  });

  it("单元格渲染：NULL、数字、二进制、JSON 对象、超长截断", () => {
    expect(renderCell(null)).toEqual({ value: null, clipped: false });
    expect(renderCell(12)).toEqual({ value: 12, clipped: false });
    expect(renderCell(Buffer.from([0xde, 0xad]))).toEqual({ value: "0xdead", clipped: false });
    expect(renderCell({ a: 1 })).toEqual({ value: '{"a":1}', clipped: false });
    expect(renderCell("中文".repeat(10), 5)).toEqual({ value: "中文中文中…", clipped: true });
  });
});

describe("MySQL 认证加固（ADR-0004「凭据泄露不可逆」，同官方客户端默认）", () => {
  const target = (port: number, tls: "off" | "required" = "off"): MysqlTarget => ({ host: "127.0.0.1", port, username: "ro_order", password: PASSWORD, tls });
  const leaked = (fake: EvilMysql) => fake.received.some((packet) => packet.includes(Buffer.from(PASSWORD)));

  it("「不要求」= PREFERRED：服务器不支持 TLS 时退回明文照常登录", async () => {
    const { fake, target: plain } = await mysqlServer();
    expect(await testMysql({ ...plain, tls: "off" })).toMatchObject({ serverVersion: "8.4.0-fake" });
    // 先试过一次 TLS（服务器不支持，没发任何东西就断开），再用明文连上。
    expect(fake.connections).toBe(2);
  });

  it("「要求」：服务器不支持 TLS 就不连（报加密连接失败），不退回明文", async () => {
    const { fake, target: plain } = await mysqlServer();
    await expect(testMysql({ ...plain, tls: "required" })).rejects.toMatchObject({ kind: "tls" });
    expect(fake.users).toEqual([]);
  });

  it("冒充的服务器在明文连接上要完整认证（caching_sha2_password）：不发密码、不要公钥，报「需要加密连接」", async () => {
    const fake = await new EvilMysql("full_auth").start();
    cleanups.push(() => fake.close());
    const error = (await testMysql(target(fake.port)).catch((caught: unknown) => caught)) as OpsExecError;
    expect(error).toBeInstanceOf(OpsExecError);
    expect(error).toMatchObject({ kind: "auth_failed", extra: { code: "OPS_MYSQL_NEEDS_TLS" } });
    expect(leaked(fake)).toBe(false);
    // 握手应答 + 快速认证令牌，之后什么都没发（0x02 = 向服务器要公钥）。
    expect(fake.received).toHaveLength(2);
    expect(fake.received[1]).toHaveLength(32);
    expect(fake.received.some((packet) => packet.length === 1 && packet[0] === 0x02)).toBe(false);
  });

  it("冒充的服务器要 mysql_clear_password：一律不发，报认证类错误", async () => {
    const fake = await new EvilMysql("cleartext").start();
    cleanups.push(() => fake.close());
    await expect(testMysql(target(fake.port))).rejects.toMatchObject({ kind: "auth_failed", extra: { code: "OPS_MYSQL_CLEARTEXT_REFUSED" } });
    expect(leaked(fake)).toBe(false);
    expect(fake.received).toHaveLength(1);
  });

  it("冒充的服务器在明文连接上切到 sha256_password：不发密码、不要公钥", async () => {
    const fake = await new EvilMysql("sha256").start();
    cleanups.push(() => fake.close());
    await expect(testMysql(target(fake.port))).rejects.toMatchObject({ kind: "auth_failed", extra: { code: "OPS_MYSQL_NEEDS_TLS" } });
    expect(leaked(fake)).toBe(false);
    expect(fake.received).toHaveLength(1);
  });
});

describe("MySQL 证书指纹固定（需求 D10 延伸）", () => {
  const genuine = testCertificate("genuine");
  const impostor = testCertificate("impostor");
  const target = (port: number, tlsFingerprint?: string): MysqlTarget => ({ host: "127.0.0.1", port, username: "ro_order", password: PASSWORD, tls: "off", ...(tlsFingerprint === undefined ? {} : { tlsFingerprint }) });
  const sentCredentials = (fake: TlsMysql) => fake.received.some((packet) => packet.includes(Buffer.from("ro_order")));

  it("指纹对上：TLS 握手后照常发认证数据并登录；测试连接带回证书指纹（末尾带 = 也认）", async () => {
    const fake = await new TlsMysql(genuine, "ok").start();
    cleanups.push(() => fake.close());
    expect(await testMysql(target(fake.port, genuine.fingerprint + "="))).toMatchObject({ serverVersion: "8.4.0-tls-fake", tlsFingerprint: genuine.fingerprint });
    expect(fake.sslRequests).toBe(1);
    expect(sentCredentials(fake)).toBe(true);
  });

  it("指纹不符（冒充的服务器用自己的证书）：在发出任何认证数据之前断开，报证书指纹不符并写出两个指纹", async () => {
    const fake = await new TlsMysql(impostor, "ok").start();
    cleanups.push(() => fake.close());
    const error = (await testMysql(target(fake.port, genuine.fingerprint)).catch((caught: unknown) => caught)) as OpsExecError;
    expect(error).toBeInstanceOf(OpsExecError);
    expect(error).toMatchObject({ kind: "tls_fingerprint_mismatch", extra: { expectedFingerprint: genuine.fingerprint, actualFingerprint: impostor.fingerprint } });
    // 只收到 SSL 请求（不含用户名与认证数据）。
    expect(fake.received).toHaveLength(1);
    expect(sentCredentials(fake)).toBe(false);
    expect(fake.received.some((packet) => packet.includes(Buffer.from(PASSWORD)))).toBe(false);
  });

  it("没固定指纹：照常走 TLS（不校验证书），测试连接带回这次的证书指纹", async () => {
    const fake = await new TlsMysql(impostor, "ok").start();
    cleanups.push(() => fake.close());
    expect(await testMysql(target(fake.port))).toMatchObject({ tlsFingerprint: impostor.fingerprint });
  });

  it("固定了指纹、服务器却不提供 TLS：不退回明文（冒充方声称不支持 TLS 也绕不过核对），什么都没发", async () => {
    const { fake, target: plain } = await mysqlServer();
    await expect(testMysql({ ...plain, tlsFingerprint: genuine.fingerprint })).rejects.toMatchObject({ kind: "tls" });
    expect(fake.users).toEqual([]);
    expect(fake.connections).toBe(1);
  });

  it("指纹对上、认证失败：照常报认证失败（不是指纹不符）", async () => {
    const fake = await new TlsMysql(genuine, "reject").start();
    cleanups.push(() => fake.close());
    await expect(testMysql(target(fake.port, genuine.fingerprint))).rejects.toMatchObject({ kind: "auth_failed" });
  });
});

describe("SSH 执行器", () => {
  it("执行一条命令：退出码、标准输出与错误输出", async () => {
    const { fake, target } = await sshServer();
    fake.handler = () => ({ stdout: "3\n", stderr: "warn\n", exitCode: 1 });
    const result = await runSshCommand(target, "grep -c 'pay failed' /var/log/app.log");
    expect(result).toMatchObject({ exitCode: 1, stdout: "3\n", stderr: "warn\n", timedOut: false, stoppedAtLimit: false, stdoutTruncated: false });
    expect(fake.commands).toEqual(["grep -c 'pay failed' /var/log/app.log"]);
    expect(fake.authAttempts).toContain("password");
  });

  it("没有登记指纹：不连（一个连接都没有）", async () => {
    const { fake, target } = await sshServer();
    await expect(runSshCommand({ ...target, hostKeyFingerprint: null }, "uptime")).rejects.toMatchObject({ kind: "host_key_missing" });
    expect(fake.connections).toBe(0);
  });

  it("指纹不符：不登录（服务器收不到任何认证与密码），报错写出两个指纹", async () => {
    const { fake, target } = await sshServer();
    const wrong = "SHA256:" + "A".repeat(43);
    const error = (await runSshCommand({ ...target, hostKeyFingerprint: wrong }, "uptime").catch((caught: unknown) => caught)) as OpsExecError;
    expect(error.kind).toBe("host_key_mismatch");
    expect(error.extra).toEqual({ expectedFingerprint: wrong, actualFingerprint: fake.fingerprint });
    expect(fake.authAttempts).toEqual([]);
    expect(fake.passwordsSeen).toEqual([]);
  });

  it("指纹末尾带 = 也认", async () => {
    const { target } = await sshServer();
    expect((await runSshCommand({ ...target, hostKeyFingerprint: target.hostKeyFingerprint + "=" }, "true")).exitCode).toBe(0);
  });

  it("认证失败归为 auth_failed，报错不带密码", async () => {
    const { target } = await sshServer();
    const error = (await runSshCommand({ ...target, auth: { password: "wrong-" + PASSWORD } }, "uptime").catch((caught: unknown) => caught)) as OpsExecError;
    expect(error.kind).toBe("auth_failed");
    expect(error.detail).not.toContain(PASSWORD);
  });

  it("超时：停止并断开，保留已有输出，退出码未知", async () => {
    const { fake, target } = await sshServer();
    fake.handler = () => ({ stdout: "partial\n", hang: true });
    const result = await runSshCommand(target, "tail -f /var/log/app.log", { timeoutMs: 400 });
    expect(result).toMatchObject({ timedOut: true, exitCode: null, stdout: "partial\n" });
  });

  it("输出超过上限：停止读取并断开，标截断", async () => {
    const { fake, target } = await sshServer();
    fake.handler = () => ({ flood: true });
    const result = await runSshCommand(target, "yes", { outputMax: 40_000 });
    expect(result.stoppedAtLimit).toBe(true);
    expect(result.stdoutTruncated).toBe(true);
    expect(Buffer.byteLength(result.stdout)).toBe(40_000);
    expect(result.exitCode).toBeNull();
  });

  it("私钥格式不对归为 invalid_key，报错不带私钥", async () => {
    const { target } = await sshServer();
    const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nnot-a-real-key-material-0123456789\n-----END OPENSSH PRIVATE KEY-----";
    const error = (await runSshCommand({ ...target, auth: { privateKey: key } }, "uptime").catch((caught: unknown) => caught)) as OpsExecError;
    expect(error.kind).toBe("invalid_key");
    expect(error.detail).not.toContain("not-a-real-key-material");
  });

  it("测试连接：没有指纹时只取指纹不登录；有指纹且一致时登录；不符时不登录并给出实际指纹", async () => {
    const { fake, target } = await sshServer();
    expect(await probeSshHostKey("127.0.0.1", target.port)).toBe(fake.fingerprint);
    expect(await testSsh({ ...target, hostKeyFingerprint: null })).toMatchObject({ outcome: "fingerprint_only", fingerprint: fake.fingerprint });
    expect(fake.authAttempts).toEqual([]);
    expect(await testSsh(target)).toMatchObject({ outcome: "connected", fingerprint: fake.fingerprint });
    const before = fake.passwordsSeen.length;
    expect(await testSsh({ ...target, hostKeyFingerprint: "SHA256:" + "B".repeat(43) })).toMatchObject({ outcome: "mismatch", fingerprint: fake.fingerprint });
    expect(fake.passwordsSeen.length).toBe(before);
  });

  it("指纹写法同 OpenSSH：SHA256: + base64 去掉末尾 =", () => {
    expect(sshFingerprint(Buffer.from("abc"))).toBe("SHA256:ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0");
  });
});
