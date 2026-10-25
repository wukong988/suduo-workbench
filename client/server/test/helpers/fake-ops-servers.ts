import { createHash, generateKeyPairSync, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createServer } from "mysql2";
import ssh2 from "ssh2";
import type { AuthContext, ServerChannel } from "ssh2";

/**
 * 运维执行器测试用的假服务（团队运维账号，技术设计第五节「执行器用假服务」）：mysql2 自带的服务端实现与 ssh2 的 Server。
 * 只在 127.0.0.1 上监听随机端口。
 */

export type FakeMysqlReply =
  | { type: "rows"; columns: string[]; rows: Array<Array<string | number | null>> }
  | { type: "ok"; affectedRows?: number; insertId?: number; warningStatus?: number }
  | { type: "error"; code: number; message: string }
  /** 一直不回（测本机计时）。 */
  | { type: "hang" };

interface MysqlConnectionLike {
  serverHandshake(args: Record<string, unknown>): void;
  on(event: string, listener: (...args: never[]) => void): void;
  writeOk(args?: Record<string, unknown>): void;
  writeError(args: { code: number; message: string }): void;
  writeColumns(columns: Array<Record<string, unknown>>): void;
  writeTextRow(row: Array<string | number | null>): void;
  writeEof(warnings?: number, statusFlags?: number): void;
}

/** MySQL 的 mysql_native_password：SHA1(pw) XOR SHA1(scramble + SHA1(SHA1(pw)))。 */
function nativeToken(password: string, scramble: Buffer): Buffer {
  if (password === "") return Buffer.alloc(0);
  const stage1 = createHash("sha1").update(password).digest();
  const stage2 = createHash("sha1").update(stage1).digest();
  const mix = createHash("sha1").update(scramble).update(stage2).digest();
  return Buffer.from(stage1.map((byte, index) => byte ^ mix[index]!));
}

export class FakeMysql {
  readonly queries: string[] = [];
  readonly users: string[] = [];
  /** 客户端握手时声明的能力位（看有没有关掉 LOCAL_FILES、多语句）。 */
  readonly clientFlags: number[] = [];
  connections = 0;
  handler: (sql: string) => FakeMysqlReply = () => ({ type: "rows", columns: ["1"], rows: [[1]] });
  private server: ReturnType<typeof createServer> | null = null;
  private nextId = 1;

  constructor(private readonly credentials: { user: string; password: string }) {}

  async start(): Promise<this> {
    const server = createServer((raw: unknown) => {
      const connection = raw as MysqlConnectionLike & { clientHelloReply?: { clientFlags?: number } };
      this.connections += 1;
      const id = this.nextId++;
      connection.on("error", () => undefined);
      connection.serverHandshake({
        protocolVersion: 10,
        serverVersion: "8.4.0-fake",
        connectionId: id,
        statusFlags: 2,
        characterSet: 8,
        capabilityFlags: 0xffffff,
        authCallback: (
          params: { user: string; authToken: Buffer; authPluginData1: Buffer; authPluginData2: Buffer },
          callback: (error: null, mysqlError?: { message: string; code: number }) => void,
        ) => {
          this.users.push(params.user);
          if (typeof connection.clientHelloReply?.clientFlags === "number") this.clientFlags.push(connection.clientHelloReply.clientFlags);
          const expected = nativeToken(this.credentials.password, Buffer.concat([params.authPluginData1, params.authPluginData2]));
          const ok = params.user === this.credentials.user && expected.length === params.authToken.length && (expected.length === 0 || timingSafeEqual(expected, params.authToken));
          if (ok) callback(null);
          else callback(null, { message: `Access denied for user '${params.user}'@'localhost' (using password: YES)`, code: 1045 });
        },
      });
      const sequenced = connection as unknown as { sequenceId: number };
      const answer = (sql: string) => {
        this.queries.push(sql);
        // mysql2 的服务端不会为新命令重置包序号：回包从 1 开始、回完等下一条命令从 0 开始（免得两边都打「包乱序」警告）。
        sequenced.sequenceId = 1;
        try {
          this.reply(connection, sql);
        } finally {
          sequenced.sequenceId = 0;
        }
      };
      connection.on("query", answer as never);
      // mysql2 的服务端把 SET / PREPARE 开头的语句当作预处理语句派发。
      connection.on("stmt_prepare", answer as never);
    });
    this.server = server;
    // mysql2 的 Server.listen 原样转给 net.Server.listen（类型只声明了端口一个参数）。
    const listen = server.listen.bind(server) as unknown as (port: number, host: string, callback: () => void) => void;
    await new Promise<void>((resolve) => listen(0, "127.0.0.1", () => resolve()));
    return this;
  }

  private reply(connection: MysqlConnectionLike, sql: string): void {
    if (/^(SET|START TRANSACTION|ROLLBACK|KILL)\b/iu.test(sql)) {
      connection.writeOk();
      return;
    }
    const reply = this.handler(sql);
    if (reply.type === "hang") return;
    if (reply.type === "error") {
      connection.writeError({ code: reply.code, message: reply.message });
      return;
    }
    if (reply.type === "ok") {
      connection.writeOk({ affectedRows: reply.affectedRows ?? 0, insertId: reply.insertId ?? 0, warningCount: reply.warningStatus ?? 0 });
      return;
    }
    connection.writeColumns(reply.columns.map((name) => ({ catalog: "def", schema: "shop", table: "t", orgTable: "t", name, orgName: name, characterSet: 33, columnLength: 255, columnType: 253, flags: 0, decimals: 0 })));
    for (const row of reply.rows) connection.writeTextRow(row);
    connection.writeEof();
  }

  get port(): number {
    return ((this.server as unknown as { _server: { address(): AddressInfo } })._server.address()).port;
  }

  async close(): Promise<void> {
    const server = this.server as unknown as { _server: { close(cb: () => void): void } } | null;
    if (server === null) return;
    // 还挂着的连接（测超时时故意不回）不等：最多等 1 秒。
    await new Promise<void>((resolve) => {
      server._server.close(() => resolve());
      setTimeout(resolve, 1_000).unref();
    });
  }
}

export interface FakeSshCommand {
  stdout?: string | Buffer;
  stderr?: string;
  exitCode?: number;
  /** 不结束（测超时）。 */
  hang?: boolean;
  /** 一直输出（测输出上限）。 */
  flood?: boolean;
}

export class FakeSsh {
  readonly commands: string[] = [];
  /** 收到的认证尝试（方法名）：指纹不符时应当一次都没有。 */
  readonly authAttempts: string[] = [];
  /** 收到的密码（测「指纹不符不发凭据」）。 */
  readonly passwordsSeen: string[] = [];
  connections = 0;
  handler: (command: string) => FakeSshCommand = (command) => ({ stdout: `ran: ${command}\n`, exitCode: 0 });
  /**
   * 服务器的主机密钥：用 Node 生成 PKCS#1 的 RSA（ssh2 自己生成的 ed25519 偶尔会被它自己判为格式不对）。
   */
  readonly hostKey = { private: generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey };
  private server: InstanceType<typeof ssh2.Server> | null = null;

  constructor(private readonly credentials: { user: string; password: string }) {}

  /** 这台假服务器的指纹（OpenSSH 写法）。 */
  get fingerprint(): string {
    const parsed = ssh2.utils.parseKey(this.hostKey.private);
    const key = Array.isArray(parsed) ? parsed[0] : parsed;
    if (key instanceof Error || key === undefined) throw new Error("bad host key");
    return "SHA256:" + createHash("sha256").update(key.getPublicSSH()).digest("base64").replace(/=+$/u, "");
  }

  async start(): Promise<this> {
    const server = new ssh2.Server({ hostKeys: [this.hostKey.private] }, (client) => {
      this.connections += 1;
      client.on("error", () => undefined);
      client.on("authentication", (context: AuthContext) => {
        this.authAttempts.push(context.method);
        if (context.method === "password") {
          this.passwordsSeen.push(context.password);
          if (context.username === this.credentials.user && context.password === this.credentials.password) {
            context.accept();
            return;
          }
        }
        context.reject(["password"]);
      });
      client.on("ready", () => {
        client.on("session", (acceptSession) => {
          const session = acceptSession();
          session.on("exec", (accept, _reject, info) => {
            const stream = accept();
            this.commands.push(info.command);
            this.run(this.handler(info.command), stream);
          });
        });
      });
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    return this;
  }

  private run(reply: FakeSshCommand, stream: ServerChannel): void {
    stream.on("error", () => undefined);
    if (reply.flood === true) {
      const chunk = Buffer.alloc(16 * 1024, 0x61);
      const pump = () => {
        if (stream.destroyed) return;
        while (stream.write(chunk)) {
          if (stream.destroyed) return;
        }
        stream.once("drain", pump);
      };
      stream.on("close", () => undefined);
      pump();
      return;
    }
    if (reply.stdout !== undefined) stream.write(reply.stdout);
    if (reply.stderr !== undefined) stream.stderr.write(reply.stderr);
    if (reply.hang === true) return;
    stream.exit(reply.exitCode ?? 0);
    stream.end();
  }

  get port(): number {
    return (this.server!.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    const server = this.server;
    if (server === null) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      setTimeout(resolve, 1_000).unref();
    });
  }
}
