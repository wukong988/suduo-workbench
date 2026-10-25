import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { LOCAL_AUTH_LAUNCH_CODE_TTL_MS, localAuthCookieName } from "@suduo/client-contracts";

/**
 * 本机接口的口令（ADR-0026 第 2 条，技术设计 4.9 H2）。
 *
 * - 口令：每次启动生成 32 字节随机数，写进数据目录 `secrets/local-api.key`（600，覆盖旧的）；只在本进程内存与这个文件里。
 * - 启动码：启动器带口令来换，内存里只存哈希，60 秒、用一次。
 * - 会话令牌：启动码换来，放进 Cookie；内存里只存哈希，本进程有效（本机服务重启后旧 Cookie 失效）。
 *
 * 讨论里的任务读不到数据目录（同一 ADR 第 1 条），所以拿不到口令；连得上本机端口也调不动接口。
 */
export class LocalAuth {
  private readonly key: Buffer;
  private readonly keyHash: Buffer;
  private readonly codes = new Map<string, number>();
  private readonly sessions = new Set<string>();
  private readonly now: () => number;
  private readonly codeTtlMs: number;

  constructor(options: { key: string; now?: () => number; codeTtlMs?: number }) {
    this.key = Buffer.from(options.key, "utf8");
    this.keyHash = sha256(this.key);
    this.now = options.now ?? Date.now;
    this.codeTtlMs = options.codeTtlMs ?? LOCAL_AUTH_LAUNCH_CODE_TTL_MS;
  }

  /** 生成新口令（只在内存里；拿到端口后再 writeKeyFile，免得同一数据目录上起不来的实例把运行中那个的口令覆盖掉）。 */
  static generate(options: { now?: () => number; codeTtlMs?: number } = {}): LocalAuth {
    return new LocalAuth({ key: randomBytes(32).toString("base64url"), ...options });
  }

  /** 生成新口令并马上写进口令文件。 */
  static createWithKeyFile(keyFile: string, options: { now?: () => number; codeTtlMs?: number } = {}): LocalAuth {
    const auth = LocalAuth.generate(options);
    auth.writeKeyFile(keyFile);
    return auth;
  }

  /** 把口令写进口令文件（目录 700、文件 600，覆盖旧的；先写临时文件再换名，读的人不会读到半截）。 */
  writeKeyFile(keyFile: string): void {
    mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
    const temporary = `${keyFile}.${String(process.pid)}.tmp`;
    writeFileSync(temporary, this.key.toString("utf8") + "\n", { mode: 0o600 });
    renameSync(temporary, keyFile);
    try {
      chmodSync(keyFile, 0o600);
    } catch {
      // Windows 不认 POSIX 权限位：文件在用户自己的数据目录里，照常用。
    }
  }

  /** 脚本口令的请求头（同一进程里的测试与工具用；口令不出进程）。 */
  authorizationHeader(): string {
    return "Bearer " + this.key.toString("utf8");
  }

  /** 发一个一次性启动码（60 秒）。 */
  mintLaunchCode(): { code: string; expiresInMs: number } {
    this.prune();
    const code = randomBytes(32).toString("base64url");
    this.codes.set(hashText(code), this.now() + this.codeTtlMs);
    return { code, expiresInMs: this.codeTtlMs };
  }

  /** 用启动码换会话令牌：码不对、过期、用过都返回 null。 */
  exchange(code: string): string | null {
    this.prune();
    const hash = hashText(code);
    const expiresAt = this.codes.get(hash);
    if (expiresAt === undefined) return null;
    this.codes.delete(hash);
    if (expiresAt < this.now()) return null;
    const token = randomBytes(32).toString("base64url");
    this.sessions.add(hashText(token));
    return token;
  }

  /** 请求头里带了脚本口令（Authorization: Bearer）。常量时间比较。 */
  hasKey(authorization: string | undefined): boolean {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? "");
    if (match === null) return false;
    return timingSafeEqual(sha256(Buffer.from(match[1]!, "utf8")), this.keyHash);
  }

  /**
   * 请求带了这个端口的有效会话 Cookie。同名的可能有几个（浏览器的 Cookie 不分端口，别的程序能在同一主机名下种一个 Path 更长的
   * 同名 Cookie 排在前面）：任一有效即可。
   */
  hasSession(cookieHeader: string | undefined, port: number | string): boolean {
    return cookieValues(cookieHeader, localAuthCookieName(port)).some((token) => this.sessions.has(hashText(token)));
  }

  /** 会话 Cookie 或脚本口令，任一有效即通过。 */
  verify(headers: { authorization?: string | undefined; cookie?: string | undefined }, port: number | string): boolean {
    return this.hasKey(headers.authorization) || this.hasSession(headers.cookie, port);
  }

  private prune(): void {
    const now = this.now();
    for (const [hash, expiresAt] of this.codes) {
      if (expiresAt < now) this.codes.delete(hash);
    }
  }
}

/** 会话 Cookie 的 Set-Cookie 值：HttpOnly、SameSite=Strict、Path=/，不设过期（关掉浏览器即失效，本机服务重启也失效）。 */
export function localAuthSetCookie(port: number | string, token: string): string {
  return `${localAuthCookieName(port)}=${token}; HttpOnly; SameSite=Strict; Path=/`;
}

/** 从 Cookie 请求头里取某个名字的全部值（非空的）。 */
export function cookieValues(header: string | undefined, name: string): string[] {
  if (header === undefined || header === "") return [];
  const values: string[] = [];
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0 || part.slice(0, index).trim() !== name) continue;
    const value = part.slice(index + 1).trim();
    if (value !== "") values.push(value);
  }
  return values;
}

function sha256(value: Buffer): Buffer {
  return createHash("sha256").update(value).digest();
}

function hashText(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
