import { createHash, generateKeyPairSync, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { Duplex } from "node:stream";
import { TLSSocket } from "node:tls";
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from "node:net";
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
        // 不声明 SSL（0x800）：mysql2 的服务端实现做不了 TLS，客户端按 PREFERRED 退回明文。
        capabilityFlags: 0xffffff & ~0x800,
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

/**
 * 冒充的 MySQL（认证加固的测试，原始协议手写）：握手后把认证切到 mode 指定的方式，
 * 记下客户端发来的每个包——看密码原文有没有发出来、有没有向服务器要公钥。
 * - full_auth：caching_sha2_password，收到令牌后回「要完整认证」（0x04）；
 * - cleartext：切到 mysql_clear_password；
 * - sha256：切到 sha256_password。
 */
export class EvilMysql {
  /** 客户端发来的包（不含包头）。 */
  readonly received: Buffer[] = [];
  connections = 0;
  private server: TcpServer | null = null;

  constructor(private readonly mode: "full_auth" | "cleartext" | "sha256") {}

  async start(): Promise<this> {
    const server = createTcpServer((socket) => {
      this.connections += 1;
      socket.on("error", () => undefined);
      let buffer = Buffer.alloc(0);
      let step = 0;
      const send = (sequence: number, payload: Buffer) => {
        const header = Buffer.alloc(4);
        header.writeUIntLE(payload.length, 0, 3);
        header[3] = sequence;
        socket.write(Buffer.concat([header, payload]));
      };
      const scramble = Buffer.from("abcdefghijklmnopqrst");
      const plugin = this.mode === "cleartext" ? "mysql_clear_password" : this.mode === "sha256" ? "sha256_password" : "caching_sha2_password";
      // 能力位：LONG_PASSWORD | FOUND_ROWS | LONG_FLAG | CONNECT_WITH_DB | PROTOCOL_41 | TRANSACTIONS | SECURE_CONNECTION | MULTI_RESULTS | PLUGIN_AUTH（不含 SSL）。
      const flags = 0x1 | 0x2 | 0x4 | 0x8 | 0x200 | 0x2000 | 0x8000 | 0x20000 | 0x80000;
      const handshake = Buffer.concat([
        Buffer.from([0x0a]),
        Buffer.from("8.4.0-evil\0"),
        Buffer.from([1, 0, 0, 0]),
        scramble.subarray(0, 8),
        Buffer.from([0]),
        Buffer.from([flags & 0xff, (flags >> 8) & 0xff]),
        Buffer.from([0x21]),
        Buffer.from([2, 0]),
        Buffer.from([(flags >> 16) & 0xff, (flags >> 24) & 0xff]),
        Buffer.from([21]),
        Buffer.alloc(10),
        scramble.subarray(8, 20),
        Buffer.from([0]),
        Buffer.from(plugin + "\0"),
      ]);
      send(0, handshake);
      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 4) {
          const length = buffer.readUIntLE(0, 3);
          if (buffer.length < 4 + length) break;
          const sequence = buffer[3]!;
          const payload = buffer.subarray(4, 4 + length);
          buffer = buffer.subarray(4 + length);
          this.received.push(Buffer.from(payload));
          step += 1;
          if (step === 1) {
            // 握手应答之后：切到要的认证方式（插件数据 = 20 字节 scramble + 0）。
            send(sequence + 1, Buffer.concat([Buffer.from([0xfe]), Buffer.from(plugin + "\0"), scramble, Buffer.from([0])]));
          } else if (step === 2 && this.mode === "full_auth") {
            // 收到快速认证令牌：回「要完整认证」。
            send(sequence + 1, Buffer.from([0x01, 0x04]));
          } else if (step >= 2) {
            // 别的情况下客户端不该再发东西过来；发来了就记下、回认证失败。
            send(sequence + 1, Buffer.concat([Buffer.from([0xff, 0x15, 0x04]), Buffer.from("#28000Access denied")]));
          }
        }
      });
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    return this;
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

/** 测试用的自签证书（test/fixtures/ops-tls，只用于测试，与任何真实服务无关）。 */
export function testCertificate(name: "genuine" | "impostor"): { cert: string; key: string; fingerprint: string } {
  const directory = new URL("../fixtures/ops-tls/", import.meta.url);
  const cert = readFileSync(new URL(`${name}.cert.pem`, directory), "utf8");
  const key = readFileSync(new URL(`${name}.key.pem`, directory), "utf8");
  const der = Buffer.from(cert.replace(/-----[^-]+-----/gu, "").replace(/\s+/gu, ""), "base64");
  return { cert, key, fingerprint: "SHA256:" + createHash("sha256").update(der).digest("base64").replace(/=+$/u, "") };
}

/**
 * 支持 TLS 的 MySQL（证书指纹固定的测试，原始协议手写）：握手时声明 SSL，客户端发 SSL 请求后用给定的证书升级到 TLS，
 * 再读握手应答（含用户名与认证数据）。mode：reject = 回认证失败；ok = 登录成功，`SELECT 1` 回一行。
 * 记下客户端发来的每个包——看指纹不符时握手应答（认证数据）有没有发出来。
 */
export class TlsMysql {
  readonly received: Buffer[] = [];
  /** 客户端发来 SSL 请求的次数。 */
  sslRequests = 0;
  private server: TcpServer | null = null;

  constructor(
    private readonly certificate: { cert: string; key: string },
    private readonly mode: "reject" | "ok",
  ) {}

  async start(): Promise<this> {
    const server = createTcpServer((socket) => {
      socket.on("error", () => undefined);
      let buffer = Buffer.alloc(0);
      let secure: TLSSocket | null = null;
      const write = (data: Buffer) => (secure === null ? socket.write(data) : secure.write(data));
      const send = (sequence: number, payload: Buffer) => {
        const header = Buffer.alloc(4);
        header.writeUIntLE(payload.length, 0, 3);
        header[3] = sequence;
        write(Buffer.concat([header, payload]));
      };
      const scramble = Buffer.from("abcdefghijklmnopqrst");
      // 能力位：同 EvilMysql，另加 SSL（0x800）。
      const flags = 0x1 | 0x2 | 0x4 | 0x8 | 0x200 | 0x800 | 0x2000 | 0x8000 | 0x20000 | 0x80000;
      send(
        0,
        Buffer.concat([
          Buffer.from([0x0a]),
          Buffer.from("8.4.0-tls-fake\0"),
          Buffer.from([1, 0, 0, 0]),
          scramble.subarray(0, 8),
          Buffer.from([0]),
          Buffer.from([flags & 0xff, (flags >> 8) & 0xff]),
          Buffer.from([0x21]),
          Buffer.from([2, 0]),
          Buffer.from([(flags >> 16) & 0xff, (flags >> 24) & 0xff]),
          Buffer.from([21]),
          Buffer.alloc(10),
          scramble.subarray(8, 20),
          Buffer.from([0]),
          Buffer.from("mysql_native_password\0"),
        ]),
      );
      const lenenc = (text: string) => Buffer.concat([Buffer.from([Buffer.byteLength(text)]), Buffer.from(text)]);
      const eof = () => Buffer.from([0xfe, 0, 0, 2, 0]);
      const handle = (sequence: number, payload: Buffer) => {
        this.received.push(Buffer.from(payload));
        if (secure === null) {
          // SSL 请求（32 字节、只有能力位等，不含用户名与认证数据）：之后的字节都走 TLS。
          this.sslRequests += 1;
          return "upgrade" as const;
        }
        if (this.received.length === 2) {
          // TLS 上的握手应答。
          if (this.mode === "reject") send(sequence + 1, Buffer.concat([Buffer.from([0xff, 0x15, 0x04]), Buffer.from("#28000Access denied")]));
          else send(sequence + 1, Buffer.from([0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]));
          return "continue" as const;
        }
        // 命令：SELECT 1 回一行，其余回 OK。
        const text = payload.subarray(1).toString("utf8");
        if (payload[0] === 0x03 && /^SELECT 1$/iu.test(text.trim())) {
          send(1, Buffer.from([0x01]));
          send(2, Buffer.concat([lenenc("def"), lenenc(""), lenenc(""), lenenc(""), lenenc("1"), lenenc(""), Buffer.from([0x0c, 0x3f, 0x00, 1, 0, 0, 0, 0x08, 0x81, 0x00, 0x00, 0x00, 0x00])]));
          send(3, eof());
          send(4, lenenc("1"));
          send(5, eof());
        } else if (payload[0] === 0x01) {
          socket.end();
        } else {
          send(1, Buffer.from([0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]));
        }
        return "continue" as const;
      };
      const drain = (incoming: Buffer): Buffer | null => {
        buffer = Buffer.concat([buffer, incoming]);
        while (buffer.length >= 4) {
          const length = buffer.readUIntLE(0, 3);
          if (buffer.length < 4 + length) break;
          const sequence = buffer[3]!;
          const payload = buffer.subarray(4, 4 + length);
          buffer = buffer.subarray(4 + length);
          if (handle(sequence, payload) === "upgrade") {
            const rest = buffer;
            buffer = Buffer.alloc(0);
            return rest;
          }
        }
        return null;
      };
      const onPlain = (chunk: Buffer) => {
        const rest = drain(chunk);
        if (rest === null) return;
        // 升级到 TLS：SSL 请求之后的字节（可能已经带着 ClientHello）交给 TLS 层。
        socket.removeListener("data", onPlain);
        const tunnel = new Duplex({
          read() {},
          write(data: Buffer, _encoding, callback) {
            socket.write(data, () => callback());
          },
        });
        socket.on("data", (data: Buffer) => tunnel.push(data));
        socket.on("end", () => tunnel.push(null));
        if (rest.length > 0) tunnel.push(rest);
        secure = new TLSSocket(tunnel, { isServer: true, cert: this.certificate.cert, key: this.certificate.key });
        secure.on("error", () => undefined);
        secure.on("data", (data: Buffer) => void drain(data));
      };
      socket.on("data", onPlain);
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    return this;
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
