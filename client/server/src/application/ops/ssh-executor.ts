import { createHash } from "node:crypto";
import ssh2 from "ssh2";
import type { ClientChannel, ConnectConfig } from "ssh2";
import { OpsExecError, toOpsError } from "./ops-errors.js";

/**
 * SSH 执行器（团队运维账号 D10、R11、4.4；技术设计 K20、K21）：每次调用一条新连接，执行一条非交互命令（不分配终端），
 * 用完就断。服务器指纹先固定：账号没有指纹或指纹不符都不连（不把密码、私钥发给认不出的服务器，ADR-0004「不可逆」）。
 * 不用本机的 ssh-agent、不转发 agent：只用分配下来的这一份凭据。
 */

export type SshAuth = { password: string } | { privateKey: string; passphrase?: string };

export interface SshTarget {
  host: string;
  port: number;
  username: string;
  auth: SshAuth;
  /** 登记的服务器指纹（`SHA256:…`）；没有时不连。 */
  hostKeyFingerprint: string | null;
}

export interface SshLimits {
  /** 握手超时（毫秒），默认 10 秒。 */
  connectTimeoutMs?: number;
  /** 命令最长跑多久（毫秒），默认 60 秒。 */
  timeoutMs?: number;
  /** 标准输出 / 错误输出各最多多少字节，默认 64 KB。 */
  outputMax?: number;
  signal?: AbortSignal;
}

export interface SshCommandResult {
  /** 命令的退出码；被信号结束、超时或输出超限停止时为 null。 */
  exitCode: number | null;
  exitSignal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  /** 到了时限还没结束：已停止并断开。 */
  timedOut: boolean;
  /** 输出超过上限：已停止读取并断开（退出码未知）。 */
  stoppedAtLimit: boolean;
  durationMs: number;
}

export const SSH_DEFAULTS = {
  connectTimeoutMs: 10_000,
  timeoutMs: 60_000,
  timeoutMaxMs: 600_000,
  outputMax: 64 * 1024,
} as const;

/** OpenSSH 写法的服务器指纹：`SHA256:` + 公钥的 SHA-256 的 base64（去掉末尾的 `=`）。 */
export function sshFingerprint(hostKey: Buffer): string {
  return "SHA256:" + createHash("sha256").update(hostKey).digest("base64").replace(/=+$/u, "");
}

/** 规整指纹写法（去掉末尾的 `=`、两头空白），比对时用。 */
export function normalizeFingerprint(value: string): string {
  return value.trim().replace(/=+$/u, "");
}

/** 执行一条命令。指纹没有 / 不符、认证失败、连不上都抛 OpsExecError（已抹凭据）；命令本身失败（退出码非 0）照常返回。 */
export async function runSshCommand(target: SshTarget, command: string, limits: SshLimits = {}): Promise<SshCommandResult> {
  const timeoutMs = limits.timeoutMs ?? SSH_DEFAULTS.timeoutMs;
  const outputMax = limits.outputMax ?? SSH_DEFAULTS.outputMax;
  const secrets = secretsOf(target.auth);
  const expected = requireFingerprint(target);
  const started = Date.now();
  const client = new ssh2.Client();
  try {
    await connect(client, target, expected, limits);
    return await new Promise<SshCommandResult>((resolve, reject) => {
      const stdout = new Capture(outputMax);
      const stderr = new Capture(outputMax);
      let exitCode: number | null = null;
      let exitSignal: string | null = null;
      let timedOut = false;
      let stoppedAtLimit = false;
      let channel: ClientChannel | null = null;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        limits.signal?.removeEventListener("abort", onAbort);
        resolve({
          exitCode: timedOut || stoppedAtLimit ? null : exitCode,
          exitSignal,
          stdout: stdout.text(),
          stderr: stderr.text(),
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
          timedOut,
          stoppedAtLimit,
          durationMs: Date.now() - started,
        });
      };
      const stop = (why: "timeout" | "limit" | "abort") => {
        if (settled) return;
        if (why === "timeout") timedOut = true;
        if (why === "limit") stoppedAtLimit = true;
        try {
          channel?.signal("KILL");
        } catch {
          // 服务器不支持发信号：直接断开。
        }
        try {
          channel?.close();
        } catch {
          // 已经关了。
        }
        client.end();
        if (why === "abort") {
          settled = true;
          clearTimeout(timer);
          reject(new OpsExecError("other", "aborted"));
          return;
        }
        finish();
      };
      const timer = setTimeout(() => stop("timeout"), timeoutMs);
      timer.unref?.();
      const onAbort = () => stop("abort");
      if (limits.signal?.aborted === true) {
        stop("abort");
        return;
      }
      limits.signal?.addEventListener("abort", onAbort, { once: true });
      client.exec(command, (error, stream) => {
        if (error) {
          settled = true;
          clearTimeout(timer);
          reject(error);
          return;
        }
        channel = stream;
        stream.on("data", (chunk: Buffer) => {
          if (!stdout.push(chunk)) stop("limit");
        });
        stream.stderr.on("data", (chunk: Buffer) => {
          if (!stderr.push(chunk)) stop("limit");
        });
        stream.on("exit", (code: number | null, signalName?: string) => {
          if (typeof code === "number") exitCode = code;
          if (typeof signalName === "string") exitSignal = signalName;
        });
        stream.on("close", () => finish());
        stream.on("error", (streamError: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(streamError);
        });
      });
    });
  } catch (error) {
    throw toOpsError(error, secrets);
  } finally {
    client.end();
  }
}

/**
 * 测试连接（K22）：账号有指纹时核对后登录并执行一条空命令（`true`），返回实际指纹；没有指纹时只取指纹、不登录
 * （不把凭据发给还没核对过的服务器），由管理员核对后填入再测。指纹不符时也不登录，返回实际指纹。
 */
export async function testSsh(
  target: SshTarget,
  limits: SshLimits = {},
): Promise<{ outcome: "connected" | "fingerprint_only" | "mismatch"; fingerprint: string; durationMs: number }> {
  const started = Date.now();
  const expected = target.hostKeyFingerprint === null || target.hostKeyFingerprint.trim() === "" ? null : normalizeFingerprint(target.hostKeyFingerprint);
  if (expected === null) {
    const fingerprint = await probeSshHostKey(target.host, target.port, limits);
    return { outcome: "fingerprint_only", fingerprint, durationMs: Date.now() - started };
  }
  try {
    await runSshCommand(target, "true", { ...limits, timeoutMs: limits.timeoutMs ?? 15_000 });
    return { outcome: "connected", fingerprint: expected, durationMs: Date.now() - started };
  } catch (error) {
    if (error instanceof OpsExecError && error.kind === "host_key_mismatch" && error.extra.actualFingerprint !== undefined) {
      return { outcome: "mismatch", fingerprint: error.extra.actualFingerprint, durationMs: Date.now() - started };
    }
    throw error;
  }
}

/** 只取服务器指纹（握手到交换密钥为止，不登录）。 */
export async function probeSshHostKey(host: string, port: number, limits: SshLimits = {}): Promise<string> {
  const client = new ssh2.Client();
  let seen: string | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      client.on("error", (error: unknown) => (seen === null ? reject(error) : resolve()));
      client.on("ready", () => resolve());
      client.on("close", () => (seen === null ? reject(new OpsExecError("unreachable", "connection closed before the host key was received")) : resolve()));
      client.connect({
        host,
        port,
        username: "suduo-probe",
        readyTimeout: limits.connectTimeoutMs ?? SSH_DEFAULTS.connectTimeoutMs,
        hostVerifier: (key: Buffer) => {
          seen = sshFingerprint(key);
          // 拒掉：只要指纹，不往下登录。
          return false;
        },
      });
    });
  } catch (error) {
    if (seen === null) throw toOpsError(error, []);
  } finally {
    client.end();
  }
  if (seen === null) throw new OpsExecError("unreachable", "no host key received");
  return seen;
}

function requireFingerprint(target: SshTarget): string {
  if (target.hostKeyFingerprint === null || target.hostKeyFingerprint.trim() === "") {
    throw new OpsExecError("host_key_missing", "this account has no pinned host key fingerprint");
  }
  return normalizeFingerprint(target.hostKeyFingerprint);
}

/** 连接并登录：指纹不符时 hostVerifier 拒掉（不发凭据），报错里写出两个指纹。 */
function connect(client: InstanceType<typeof ssh2.Client>, target: SshTarget, expected: string, limits: SshLimits): Promise<void> {
  return new Promise((resolve, reject) => {
    let actual: string | null = null;
    let settled = false;
    const settle = (error?: unknown) => {
      if (settled) return;
      settled = true;
      if (error === undefined) resolve();
      else reject(error);
    };
    const mismatch = () =>
      actual !== null && actual !== expected
        ? new OpsExecError("host_key_mismatch", `expected ${expected}, got ${actual}`, { expectedFingerprint: expected, actualFingerprint: actual })
        : null;
    client.on("ready", () => settle());
    client.on("error", (error: unknown) => settle(mismatch() ?? error));
    client.on("close", () => settle(mismatch() ?? new OpsExecError("unreachable", "connection closed")));
    if ("password" in target.auth) {
      const password = target.auth.password;
      // 只开密码登录的服务器常用 keyboard-interactive 问密码：照样只答这一个密码。
      client.on("keyboard-interactive", (_name, _instructions, _lang, prompts, finish) => finish(prompts.map(() => password)));
    }
    const config: ConnectConfig = {
      host: target.host,
      port: target.port,
      username: target.username,
      readyTimeout: limits.connectTimeoutMs ?? SSH_DEFAULTS.connectTimeoutMs,
      keepaliveInterval: 15_000,
      hostVerifier: (key: Buffer) => {
        actual = sshFingerprint(key);
        return actual === expected;
      },
      ...("password" in target.auth
        ? { password: target.auth.password, tryKeyboard: true }
        : { privateKey: target.auth.privateKey, ...(target.auth.passphrase === undefined || target.auth.passphrase === "" ? {} : { passphrase: target.auth.passphrase }) }),
    };
    try {
      client.connect(config);
    } catch (error) {
      // 私钥解析失败等同步错误。
      settle(error);
    }
  });
}

function secretsOf(auth: SshAuth): string[] {
  if ("password" in auth) return auth.password === "" ? [] : [auth.password];
  return [auth.privateKey, ...(auth.passphrase === undefined || auth.passphrase === "" ? [] : [auth.passphrase])];
}

/** 输出收集：到上限为止（按字节），之后的丢弃并标截断。 */
class Capture {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  constructor(private readonly max: number) {}

  /** 收下这一块；超过上限时只收到上限并返回 false（调用方停止读取）。 */
  push(chunk: Buffer): boolean {
    if (this.truncated) return false;
    const room = this.max - this.size;
    if (chunk.length <= room) {
      this.chunks.push(chunk);
      this.size += chunk.length;
      return true;
    }
    if (room > 0) this.chunks.push(chunk.subarray(0, room));
    this.size = this.max;
    this.truncated = true;
    return false;
  }

  text(): string {
    // 截断处可能切开一个多字节字符：解码时换成替换符，不报错。
    return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(this.chunks));
  }
}
