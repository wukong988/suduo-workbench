import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { UPSTREAM_MCP_IDLE_MS, type JsonValue, type UpstreamMcpErrorCode } from "@suduo/client-contracts";
import type { ServerMessages } from "../../i18n/messages/index.js";
import { resolveExecutable } from "../agents/resolver.js";

/**
 * 上游 MCP 连接池（技术设计 D-T13，能力层一期 C1-1）：SuDuo 替成员连「我的 MCP」。
 * - 命令行方式：每台机器每个服务一个子进程，多会话共用；按需启动、空闲 10 分钟停；按 PID 管理（POSIX 下自成进程组，
 *   停的时候连同它拉起的子进程一起停），SuDuo 退出时一并停。凭据在启动时以环境变量注入。
 * - HTTP 方式（Streamable HTTP）：没有进程，只记会话编号；凭据在每次请求时加进请求头。
 * - 一期只做 initialize、tools/list、tools/call（MCP 的推送、反向提问等不转发：对方发来的请求一律回「不支持」，ping 照回）。
 * - 超时与错误如实返回（UpstreamMcpError）；日志只记事件名、能力编号与 PID，不记命令、参数、环境变量、请求头与输出。
 */

/** 交给连接池的连接方式：密钥已经填进去（只在内存里用，不落盘、不进日志）。 */
export type UpstreamMcpTarget =
  | { id: string; transport: "stdio"; command: string; args: string[]; env: Record<string, string> }
  | { id: string; transport: "http"; url: string; headers: Record<string, string> };

/** tools/list 的一项（上游原样，没认出的字段也保留）。 */
export interface UpstreamTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: JsonValue;
  annotations?: Record<string, JsonValue>;
  [key: string]: unknown;
}

export interface UpstreamServerInfo {
  name: string;
  version: string | null;
}

export interface UpstreamToolList {
  server: UpstreamServerInfo | null;
  tools: UpstreamTool[];
}

/** tools/call 的结果（上游原样：content、isError、structuredContent……）。 */
export type UpstreamCallResult = Record<string, JsonValue>;

export interface UpstreamErrorDetail {
  /** 原因的原文（系统报错、对方的错误输出或回包片段）；可能带着密钥，给人看之前要先遮掉（见 scrubSecrets）。 */
  text?: string;
  /** exited：退出码或信号。 */
  status?: string;
  /** http_status：HTTP 状态码。 */
  httpStatus?: number;
  /** rpc_error：JSON-RPC 错误码。 */
  rpcCode?: number;
  /** timeout：等了多久（毫秒）。 */
  timeoutMs?: number;
}

export class UpstreamMcpError extends Error {
  constructor(
    readonly code: UpstreamMcpErrorCode,
    readonly detail: UpstreamErrorDetail = {},
  ) {
    super(`upstream MCP ${code}`);
    this.name = "UpstreamMcpError";
  }
}

/**
 * 给人看的失败说明（按请求的语言）。传了 secrets 就先对原文遮掉密钥、再截断（第二轮复核：先截断的话截断点落在密钥中间时
 * 半截露出来）；secrets 要在调用上游之前取好（调用途中换了密钥，上游拿到的是旧的）。没传时调用方自己 scrubSecrets。
 */
export function describeUpstreamError(error: UpstreamMcpError, t: ServerMessages, secrets: readonly string[] = []): string {
  const text = scrubSecrets(error.detail.text ?? "", secrets);
  const messages = t.capability.upstream;
  switch (error.code) {
    case "spawn_failed":
      return messages.spawnFailed(text);
    case "exited":
      return messages.exited(error.detail.status ?? "unknown", text.split("\n").slice(-5).join("\n").slice(-1_000));
    case "timeout":
      return messages.timeout(Math.round((error.detail.timeoutMs ?? 0) / 1_000));
    case "aborted":
      return messages.aborted;
    case "http_status":
      return messages.httpStatus(error.detail.httpStatus ?? 0, text.slice(0, 500));
    case "unreachable":
      return messages.unreachable(text);
    case "protocol":
      return messages.protocol(text);
    case "rpc_error":
      return messages.rpcError(error.detail.rpcCode ?? 0, text);
  }
}

/**
 * 把说明里出现的密钥换成掩码（上游的错误输出可能把收到的环境变量、请求头原样打出来）。不只换整个值：值里按空白分开的
 * 每一段（`Bearer sk-x` 里的 `sk-x`，至少 8 个字符）与地址里的密码也换（C1-1 复核）。太短的片段不换（会误伤正常文字）。
 */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
  const fragments = new Set<string>();
  for (const secret of secrets) {
    if (secret.length >= 4) fragments.add(secret);
    for (const part of secret.split(/\s+/)) {
      if (part.length >= 8) fragments.add(part);
      const password = urlPassword(part);
      if (password !== null && password.length >= 4) fragments.add(password);
    }
  }
  let result = text;
  for (const fragment of [...fragments].sort((left, right) => right.length - left.length)) {
    result = result.split(fragment).join("••••");
  }
  return result;
}

function urlPassword(value: string): string | null {
  if (!/^[a-z][a-z0-9+.-]*:\/\/[^/\s]*:[^/\s]*@/i.test(value)) return null;
  try {
    const password = new URL(value).password;
    return password === "" ? null : decodeURIComponent(password);
  } catch {
    return null;
  }
}

export interface UpstreamCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface UpstreamMcpPoolOptions {
  /** 子进程继承的环境（SuDuo 交给 Agent 的那份：去掉 SUDUO_*、带出网代理）；能力自己的环境变量叠在上面。 */
  baseEnv?: () => Record<string, string>;
  idleMs?: number;
  /** 启动到 initialize 回来的上限（npx 第一次要下载，给宽一点）。 */
  startTimeoutMs?: number;
  listTimeoutMs?: number;
  callTimeoutMs?: number;
  /** 子进程的工作目录（默认用户主目录：一台机器一个进程，不属于哪个项目）。 */
  cwd?: string;
  clientVersion?: string;
  fetch?: typeof fetch;
  log?: (line: Record<string, unknown>) => void;
}

/** 本服务发起 initialize 时报的协议版本。 */
const PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_START_TIMEOUT_MS = 60_000;
const DEFAULT_LIST_TIMEOUT_MS = 30_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
/** 停进程：先 SIGTERM，等这么久还没退就 SIGKILL。 */
const KILL_GRACE_MS = 3_000;
/** SIGKILL 之后最多再等这么久（孙进程占着输出管道时 close 事件可能一直不来）。 */
const EXIT_WAIT_MS = 2_000;
/** 错误输出只留最后这么多字符（给报错用；从完整的一行开始，不留被截断的半行——里面可能是半截密钥）。 */
const STDERR_TAIL = 4_096;
/** HTTP 错误回包留这么多字符（说明里只给前 500 个，先遮密钥再截断）。 */
const HTTP_ERROR_BODY = 64 * 1024;
/** 一行 JSON-RPC 的上限：超过就当对方坏了。 */
const MAX_LINE = 64 * 1024 * 1024;
const MAX_LIST_PAGES = 50;

interface UpstreamConnection {
  readonly pid: number | null;
  readonly server: UpstreamServerInfo | null;
  request(method: string, params: Record<string, unknown>, options: { timeoutMs: number; signal?: AbortSignal }): Promise<unknown>;
  close(): Promise<void>;
}

interface Entry {
  id: string;
  transport: UpstreamMcpTarget["transport"];
  fingerprint: string;
  connection: Promise<UpstreamConnection>;
  /** 启动成功后的连接（running() 与退出时用）。 */
  ready: UpstreamConnection | null;
  /** 命令行方式：子进程一起来就记下（还在等 initialize 时也要能按 PID 停）。 */
  pid: number | null;
  active: number;
  /** 配置改了 / 删了：手上的调用做完就停，不再接新调用。 */
  retired: boolean;
  closed: boolean;
  idleTimer: NodeJS.Timeout | null;
}

export class UpstreamMcpPool {
  private readonly current = new Map<string, Entry>();
  private readonly all = new Set<Entry>();
  private readonly idleMs: number;
  private readonly log: (line: Record<string, unknown>) => void;
  private exitHook: (() => void) | null = null;
  private shutDown = false;
  /** 还活着的命令行服务的 PID（停到一半的也算，直到进程真的退了）。 */
  private readonly livePids = new Set<number>();
  /**
   * 还没确认清掉的进程组（组长 PID）：组长退了，组里忽略 SIGTERM 的子进程可能还在（还占着管道）。组长退出后宽限期
   * 一到就对整组 SIGKILL（第二轮复核）；SuDuo 退出时对剩下的组一并 SIGKILL。
   */
  private readonly groups = new Set<number>();

  constructor(private readonly options: UpstreamMcpPoolOptions = {}) {
    this.idleMs = options.idleMs ?? UPSTREAM_MCP_IDLE_MS;
    this.log = options.log ?? ((line) => console.warn(JSON.stringify(line)));
  }

  /** 列工具（翻完所有页）。 */
  async listTools(target: UpstreamMcpTarget, options: UpstreamCallOptions = {}): Promise<UpstreamToolList> {
    return this.use(target, async (connection) => {
      const tools: UpstreamTool[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const result = await connection.request("tools/list", cursor === null ? {} : { cursor }, {
          timeoutMs: options.timeoutMs ?? this.options.listTimeoutMs ?? DEFAULT_LIST_TIMEOUT_MS,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        const list = (result as { tools?: unknown } | null)?.tools;
        if (!Array.isArray(list)) throw new UpstreamMcpError("protocol", { text: "tools/list result has no tools array" });
        for (const tool of list) {
          if (tool !== null && typeof tool === "object" && typeof (tool as { name?: unknown }).name === "string") tools.push(tool as UpstreamTool);
        }
        const next = (result as { nextCursor?: unknown }).nextCursor;
        cursor = typeof next === "string" && next !== "" ? next : null;
        if (cursor === null) break;
      }
      return { server: connection.server, tools };
    });
  }

  /** 调一个工具，结果原样返回（isError 的结果不算失败，交给调用方）。 */
  async callTool(target: UpstreamMcpTarget, name: string, args: Record<string, unknown>, options: UpstreamCallOptions = {}): Promise<UpstreamCallResult> {
    return this.use(target, async (connection) => {
      const result = await connection.request("tools/call", { name, arguments: args }, {
        timeoutMs: options.timeoutMs ?? this.options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      if (result === null || typeof result !== "object" || Array.isArray(result)) {
        throw new UpstreamMcpError("protocol", { text: "tools/call result is not an object" });
      }
      return result as UpstreamCallResult;
    });
  }

  /** 能力改了配置或删了：现有连接在手上的调用做完后停（下次用到按新配置启动）。 */
  stop(id: string): void {
    const entry = this.current.get(id);
    if (entry === undefined) return;
    this.current.delete(id);
    entry.retired = true;
    this.settle(entry);
  }

  /** SuDuo 退出：全部立刻停，等进程退完（最多等到 SIGKILL 之后再一会儿）。 */
  async close(): Promise<void> {
    this.shutDown = true;
    const entries = [...this.all];
    this.current.clear();
    await Promise.allSettled(entries.map((entry) => this.closeEntry(entry)));
    const deadline = Date.now() + KILL_GRACE_MS + EXIT_WAIT_MS;
    while (this.livePids.size > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    // 组长都退了（或等到头了）：组里还剩的一律 SIGKILL。
    for (const pid of this.groups) killTree(pid, "SIGKILL");
    this.groups.clear();
    if (this.exitHook !== null) {
      process.removeListener("exit", this.exitHook);
      this.exitHook = null;
    }
  }

  /** 正在跑的连接（测试与诊断用）：命令行方式带 PID。 */
  running(): Array<{ id: string; transport: UpstreamMcpTarget["transport"]; pid: number | null; retired: boolean }> {
    return [...this.all]
      .filter((entry) => entry.ready !== null && !entry.closed)
      .map((entry) => ({ id: entry.id, transport: entry.transport, pid: entry.ready?.pid ?? null, retired: entry.retired }));
  }

  private async use<T>(target: UpstreamMcpTarget, operation: (connection: UpstreamConnection) => Promise<T>): Promise<T> {
    const entry = this.entryFor(target);
    entry.active += 1;
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    try {
      return await operation(await entry.connection);
    } finally {
      entry.active -= 1;
      this.settle(entry);
    }
  }

  private entryFor(target: UpstreamMcpTarget): Entry {
    // SuDuo 正在退出：不再起新进程（起了也没人停）。
    if (this.shutDown) throw new UpstreamMcpError("aborted");
    const fingerprint = fingerprintOf(target);
    const existing = this.current.get(target.id);
    if (existing !== undefined && !existing.closed && existing.fingerprint === fingerprint) return existing;
    if (existing !== undefined) this.stop(target.id);
    const entry: Entry = {
      id: target.id,
      transport: target.transport,
      fingerprint,
      connection: Promise.resolve(null as never),
      ready: null,
      pid: null,
      active: 0,
      retired: false,
      closed: false,
      idleTimer: null,
    };
    const onSpawn = (pid: number) => {
      entry.pid = pid;
      this.livePids.add(pid);
      this.groups.add(pid);
    };
    entry.connection = this.open(target, onSpawn, () => this.onExit(entry)).then(
      (connection) => {
        entry.ready = connection;
        if (connection.pid !== null) this.log({ event: "upstream_mcp.started", capabilityId: target.id, pid: connection.pid });
        // 启动途中已经被停了（关闭、退役）：起来的这个也停掉。
        if (entry.closed) void connection.close();
        return connection;
      },
      (error: unknown) => {
        this.drop(entry);
        throw error;
      },
    );
    // 没人等的时候（启动失败、调用方已经走了）不报未处理的拒绝。
    entry.connection.catch(() => undefined);
    this.current.set(target.id, entry);
    this.all.add(entry);
    return entry;
  }

  private open(target: UpstreamMcpTarget, onSpawn: (pid: number) => void, onExit: (status: string) => void): Promise<UpstreamConnection> {
    const startTimeoutMs = this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    const clientInfo = { name: "suduo", version: this.options.clientVersion ?? "0" };
    if (target.transport === "stdio") {
      this.installExitHook();
      return StdioConnection.start(target, {
        env: { ...(this.options.baseEnv?.() ?? {}), ...target.env },
        cwd: this.options.cwd ?? homedir(),
        timeoutMs: startTimeoutMs,
        clientInfo,
        onSpawn,
        onExit,
      });
    }
    return HttpConnection.start(target, { fetch: this.options.fetch ?? fetch, timeoutMs: startTimeoutMs, clientInfo });
  }

  /** 手上没有调用了：退役的马上停，其余等空闲时间到了再停。 */
  private settle(entry: Entry): void {
    if (entry.closed || entry.active > 0) return;
    if (entry.retired || this.shutDown) {
      void this.closeEntry(entry);
      return;
    }
    if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.active === 0) {
        this.log({ event: "upstream_mcp.idle_stop", capabilityId: entry.id });
        void this.closeEntry(entry);
      }
    }, this.idleMs);
    entry.idleTimer.unref?.();
  }

  private async closeEntry(entry: Entry): Promise<void> {
    if (entry.closed) return;
    this.drop(entry);
    if (entry.ready !== null) {
      await entry.ready.close();
      return;
    }
    // 还在启动（等 initialize，最长 60 秒）：不等它，直接按进程组停；启动那边会收到「进程退出」自己收尾
    // （C1-1 复核：SuDuo 退出的兜底只等 10 秒，等启动会留下孤儿进程）。HTTP 方式没有进程，起来后由 entryFor 收尾。
    if (entry.pid !== null) this.killPid(entry.pid);
  }

  /** 按进程组停一个还没就绪的服务：先 SIGTERM，宽限期到了不管组长退没退，对整组 SIGKILL。 */
  private killPid(pid: number): void {
    killTree(pid, "SIGTERM");
    this.reapGroup(pid);
  }

  /** 宽限期到了对整组 SIGKILL（组已经没了就什么都不发生），然后不再记着它。 */
  private reapGroup(pid: number): void {
    const timer = setTimeout(() => {
      if (!this.groups.has(pid)) return;
      killTree(pid, "SIGKILL");
      this.groups.delete(pid);
    }, KILL_GRACE_MS);
    timer.unref?.();
  }

  /** 从池里拿掉（不停进程：进程已退或另有人负责停）。 */
  private drop(entry: Entry): void {
    entry.closed = true;
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (this.current.get(entry.id) === entry) this.current.delete(entry.id);
    this.all.delete(entry);
  }

  /** 进程自己退了：拿掉，下次用到时重新启动。 */
  private onExit(entry: Entry): void {
    const pid = entry.pid;
    if (pid !== null) {
      this.livePids.delete(pid);
      // 组长退了：组里可能还剩忽略 SIGTERM 的子进程，宽限期后整组 SIGKILL。
      this.reapGroup(pid);
    }
    if (!entry.closed) this.log({ event: "upstream_mcp.exited", capabilityId: entry.id, pid });
    this.drop(entry);
  }

  /** SuDuo 进程退出时（没走 close 的情况，例如兜底的 process.exit）同步停掉还在跑的子进程。 */
  private installExitHook(): void {
    if (this.exitHook !== null) return;
    this.exitHook = () => {
      for (const pid of this.groups) killTree(pid, "SIGKILL");
    };
    process.on("exit", this.exitHook);
  }
}

function fingerprintOf(target: UpstreamMcpTarget): string {
  return createHash("sha256").update(JSON.stringify(target)).digest("hex");
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** 回包里的 result / error 交给等着的请求。 */
function settleResponse(pending: PendingRequest, message: Record<string, unknown>): void {
  const error = message["error"];
  if (error !== undefined && error !== null) {
    const rpc = typeof error === "object" ? (error as { code?: unknown; message?: unknown }) : {};
    pending.reject(
      new UpstreamMcpError("rpc_error", {
        rpcCode: typeof rpc.code === "number" ? rpc.code : 0,
        text: typeof rpc.message === "string" ? rpc.message : JSON.stringify(error),
      }),
    );
    return;
  }
  pending.resolve(message["result"]);
}

function serverInfoOf(result: unknown): UpstreamServerInfo | null {
  const info = (result as { serverInfo?: unknown } | null)?.serverInfo;
  if (info === null || typeof info !== "object") return null;
  const name = (info as { name?: unknown }).name;
  const version = (info as { version?: unknown }).version;
  return typeof name === "string" ? { name, version: typeof version === "string" ? version : null } : null;
}

function initializeParams(clientInfo: { name: string; version: string }): Record<string, unknown> {
  return { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo };
}

/** 命令行方式：换行分隔的 JSON-RPC（MCP stdio）。 */
class StdioConnection implements UpstreamConnection {
  server: UpstreamServerInfo | null = null;
  private readonly pending = new Map<number, PendingRequest>();
  private seq = 0;
  private buffer = "";
  private stderrTail = "";
  private closed = false;
  private readonly exited: Promise<void>;
  private markExited: () => void = () => undefined;

  private constructor(
    private readonly child: ChildProcess,
    onExit: (status: string) => void,
  ) {
    this.exited = new Promise((resolve) => {
      this.markExited = resolve;
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.onData(chunk));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      const tail = this.stderrTail + chunk;
      if (tail.length <= STDERR_TAIL) {
        this.stderrTail = tail;
      } else {
        const cut = tail.slice(-STDERR_TAIL);
        const newline = cut.indexOf("\n");
        this.stderrTail = newline >= 0 ? cut.slice(newline + 1) : cut;
      }
    });
    // 对方先退了还往 stdin 写会报 EPIPE、停进程时的报错：都交给 close 事件处理。
    child.stdin?.on("error", () => undefined);
    child.on("error", () => undefined);
    // 正常以 close 事件（输出管道都关了）为准，回包不会丢；孙进程占着管道时 close 可能一直不来，exit 之后最多再等 1 秒。
    let finished = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (finished) return;
      finished = true;
      const status = signal ?? (code === null ? "unknown" : `exit ${String(code)}`);
      this.closed = true;
      const error = new UpstreamMcpError("exited", { status, text: this.stderrTail.trim() });
      for (const request of this.pending.values()) request.reject(error);
      this.pending.clear();
      this.markExited();
      onExit(status);
    };
    child.once("close", finish);
    child.once("exit", (code, signal) => {
      setTimeout(() => finish(code, signal), 1_000).unref?.();
    });
  }

  get pid(): number | null {
    return this.child.pid ?? null;
  }

  static async start(
    target: Extract<UpstreamMcpTarget, { transport: "stdio" }>,
    options: {
      env: Record<string, string>;
      cwd: string;
      timeoutMs: number;
      clientInfo: { name: string; version: string };
      onSpawn: (pid: number) => void;
      onExit: (status: string) => void;
    },
  ): Promise<StdioConnection> {
    const child = spawnCommand(target.command, target.args, options.env, options.cwd);
    if (child.pid !== undefined) options.onSpawn(child.pid);
    const spawned = new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", (error: NodeJS.ErrnoException) =>
        reject(new UpstreamMcpError("spawn_failed", { text: error.code ?? error.message })),
      );
    });
    let connection: StdioConnection | null = null;
    try {
      await spawned;
      connection = new StdioConnection(child, options.onExit);
      const result = await connection.request("initialize", initializeParams(options.clientInfo), { timeoutMs: options.timeoutMs });
      connection.server = serverInfoOf(result);
      connection.notify("notifications/initialized", {});
      return connection;
    } catch (error) {
      if (connection !== null) await connection.close();
      else if (child.pid !== undefined) killTree(child.pid, "SIGKILL");
      throw error;
    }
  }

  request(method: string, params: Record<string, unknown>, options: { timeoutMs: number; signal?: AbortSignal }): Promise<unknown> {
    if (this.closed) return Promise.reject(new UpstreamMcpError("exited", { status: "closed", text: this.stderrTail.trim() }));
    if (options.signal?.aborted === true) return Promise.reject(new UpstreamMcpError("aborted"));
    this.seq += 1;
    const id = this.seq;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
      };
      const giveUp = (error: UpstreamMcpError) => {
        cleanup();
        // 告诉对方别做了（尽力而为）。
        this.notify("notifications/cancelled", { requestId: id, reason: error.code });
        reject(error);
      };
      const timer = setTimeout(() => giveUp(new UpstreamMcpError("timeout", { timeoutMs: options.timeoutMs })), options.timeoutMs);
      const onAbort = () => giveUp(new UpstreamMcpError("aborted"));
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.child.stdin?.end();
      if (this.child.pid !== undefined) killTree(this.child.pid, "SIGTERM");
      // 宽限期到了对整组 SIGKILL，不看组长退没退（组长退了、组里的子进程可能还在，第二轮复核）。
      const forced = setTimeout(() => {
        if (this.child.pid !== undefined) killTree(this.child.pid, "SIGKILL");
      }, KILL_GRACE_MS);
      forced.unref?.();
      // 等进程退出，但有上限（SIGKILL 之后再等一会儿）。
      let capTimer: NodeJS.Timeout | undefined;
      const cap = new Promise<void>((resolve) => {
        capTimer = setTimeout(resolve, KILL_GRACE_MS + EXIT_WAIT_MS);
        capTimer.unref?.();
      });
      await Promise.race([this.exited, cap]);
      clearTimeout(forced);
      clearTimeout(capTimer);
    }
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.closed) this.write({ jsonrpc: "2.0", method, params });
  }

  private write(message: Record<string, unknown>): void {
    this.child.stdin?.write(JSON.stringify(message) + "\n");
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE) {
      this.buffer = "";
      const error = new UpstreamMcpError("protocol", { text: "message too large" });
      for (const request of this.pending.values()) request.reject(error);
      if (this.child.pid !== undefined) killTree(this.child.pid, "SIGKILL");
      return;
    }
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line !== "") this.onLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // 有的服务往 stdout 打日志：不是 JSON 的行跳过。
      return;
    }
    if (message === null || typeof message !== "object" || Array.isArray(message)) return;
    const record = message as Record<string, unknown>;
    const id = record["id"];
    const method = record["method"];
    if (typeof method === "string") {
      // 对方发来的请求：一期只回 ping，其余回「不支持」；通知不理。
      if (id === undefined || id === null) return;
      if (method === "ping") this.write({ jsonrpc: "2.0", id, result: {} });
      else this.write({ jsonrpc: "2.0", id, error: { code: -32601, message: "not supported by SuDuo" } });
      return;
    }
    if (typeof id !== "number") return;
    const pending = this.pending.get(id);
    if (pending !== undefined) settleResponse(pending, record);
  }
}

/** 启动命令：不是路径时按 PATH 与常见安装目录找（桌面应用从图形界面启动时 PATH 往往不全）；Windows 的 .cmd / .bat 经 cmd.exe。 */
function spawnCommand(command: string, args: readonly string[], env: Record<string, string>, cwd: string): ChildProcess {
  const looksLikePath = isAbsolute(command) || command.includes("/") || command.includes("\\");
  const file = looksLikePath ? command : (resolveExecutable([command], { env }) ?? command);
  if (process.platform === "win32") {
    if (/\.(cmd|bat)$/i.test(file)) {
      // cmd.exe 的 /s 会去掉整行首尾各一个引号：整行外面再包一层，路径里有空格也不会被拆开（同 ACP 运行时）。
      return spawn("cmd.exe", ["/d", "/s", "/c", `"${[file, ...args].map(quoteWindows).join(" ")}"`], {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
    }
    return spawn(file, [...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  }
  // 自成进程组：停的时候按组停，npx 之类拉起的子进程一起停。
  return spawn(file, [...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
}

function quoteWindows(value: string): string {
  return /[\s"&|<>^]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** 按 PID 停一个服务连同它的子进程：POSIX 发给整个进程组，Windows 用 taskkill /T。 */
function killTree(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => undefined);
    } catch {
      // 已经没了。
    }
    return;
  }
  try {
    // 只发给进程组（子进程都是 detached 起的，自成一组）：组已经没了就算了，不退回去按单个 PID 发——
    // 那个 PID 可能已经被别的进程用了。
    process.kill(-pid, signal);
  } catch {
    // 已经没了。
  }
}

/** HTTP 方式（MCP Streamable HTTP）：每个请求一个 POST，回包可能是 JSON，也可能是 SSE 流。 */
class HttpConnection implements UpstreamConnection {
  readonly pid = null;
  server: UpstreamServerInfo | null = null;
  private sessionId: string | null = null;
  private protocolVersion: string | null = null;
  private seq = 0;
  private reinitializing: Promise<void> | null = null;

  private constructor(
    private readonly target: Extract<UpstreamMcpTarget, { transport: "http" }>,
    private readonly fetchImpl: typeof fetch,
    private readonly clientInfo: { name: string; version: string },
  ) {}

  static async start(
    target: Extract<UpstreamMcpTarget, { transport: "http" }>,
    options: { fetch: typeof fetch; timeoutMs: number; clientInfo: { name: string; version: string } },
  ): Promise<HttpConnection> {
    const connection = new HttpConnection(target, options.fetch, options.clientInfo);
    await connection.initialize(options.timeoutMs);
    return connection;
  }

  async request(method: string, params: Record<string, unknown>, options: { timeoutMs: number; signal?: AbortSignal }): Promise<unknown> {
    const used = this.sessionId;
    try {
      return await this.send(method, params, options);
    } catch (error) {
      // 对方丢了会话（规范：带会话编号的请求回 404 = 会话没了，要重新 initialize）：重连一次再发。
      // 同时有几个请求都撞上 404 时只重连一次（还是那个会话编号才重连，别人已经换了新的就直接重发）。
      if (!(error instanceof UpstreamMcpError && error.code === "http_status" && error.detail.httpStatus === 404 && used !== null)) throw error;
      if (this.sessionId === used && this.reinitializing === null) {
        this.reinitializing = (async () => {
          this.sessionId = null;
          await this.initialize(options.timeoutMs);
        })().finally(() => {
          this.reinitializing = null;
        });
      }
      if (this.reinitializing !== null) await this.reinitializing;
      return this.send(method, params, options);
    }
  }

  async close(): Promise<void> {
    const sessionId = this.sessionId;
    this.sessionId = null;
    if (sessionId === null) return;
    // 告诉对方会话结束（尽力而为，不等太久）。
    await this.fetchImpl(this.target.url, {
      method: "DELETE",
      headers: { ...this.target.headers, "mcp-session-id": sessionId },
      redirect: "manual",
      signal: AbortSignal.timeout(2_000),
    })
      .then((response) => response.body?.cancel())
      .catch(() => undefined);
  }

  private async initialize(timeoutMs: number): Promise<void> {
    const result = await this.send("initialize", initializeParams(this.clientInfo), { timeoutMs });
    const negotiated = (result as { protocolVersion?: unknown } | null)?.protocolVersion;
    this.protocolVersion = typeof negotiated === "string" ? negotiated : PROTOCOL_VERSION;
    this.server = serverInfoOf(result);
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, { timeoutMs }, null).catch(() => undefined);
  }

  private send(method: string, params: Record<string, unknown>, options: { timeoutMs: number; signal?: AbortSignal }): Promise<unknown> {
    this.seq += 1;
    const id = this.seq;
    return this.post({ jsonrpc: "2.0", id, method, params }, options, id);
  }

  private headers(): Record<string, string> {
    return {
      ...this.target.headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(this.sessionId === null ? {} : { "mcp-session-id": this.sessionId }),
      ...(this.protocolVersion === null ? {} : { "mcp-protocol-version": this.protocolVersion }),
    };
  }

  /** 发一条消息；id 为 null（通知）时不等回包。 */
  private async post(message: Record<string, unknown>, options: { timeoutMs: number; signal?: AbortSignal }, id: number | null): Promise<unknown> {
    if (options.signal?.aborted === true) throw new UpstreamMcpError("aborted");
    const controller = new AbortController();
    // 为什么中止的（超时 / 调用方取消）：fetch 只报 AbortError，原因记在这里。
    const stopped: { reason: UpstreamMcpError | null } = { reason: null };
    const timer = setTimeout(() => {
      stopped.reason = new UpstreamMcpError("timeout", { timeoutMs: options.timeoutMs });
      controller.abort();
    }, options.timeoutMs);
    const onAbort = () => {
      stopped.reason = new UpstreamMcpError("aborted");
      controller.abort();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(this.target.url, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify(message),
          // 不跟随重定向（C1-1 复核）：跨源 3xx 会把密钥请求头与工具参数带到别处，降级到 http 时还是明文。3xx 按 http_status 如实返回。
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (error) {
        throw stopped.reason ?? new UpstreamMcpError("unreachable", { text: networkDetail(error) });
      }
      const sessionId = response.headers.get("mcp-session-id");
      if (sessionId !== null && sessionId !== "") this.sessionId = sessionId;
      if (!response.ok) {
        const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
        const body = await response.text().catch(() => "");
        const text = location === null ? body.trim().slice(0, HTTP_ERROR_BODY) : `Location: ${location}`;
        throw new UpstreamMcpError("http_status", { httpStatus: response.status, text });
      }
      if (id === null) {
        await response.body?.cancel().catch(() => undefined);
        return undefined;
      }
      try {
        const type = response.headers.get("content-type") ?? "";
        const reply = type.includes("text/event-stream") ? await readSseResponse(response, id) : findResponse(JSON.parse(await response.text()) as unknown, id);
        if (reply === null) throw new UpstreamMcpError("protocol", { text: "no response for request " + String(id) });
        return await new Promise((resolve, reject) => settleResponse({ resolve, reject }, reply));
      } catch (error) {
        if (stopped.reason !== null) throw stopped.reason;
        if (error instanceof UpstreamMcpError) throw error;
        throw new UpstreamMcpError("protocol", { text: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }
}

function findResponse(payload: unknown, id: number): Record<string, unknown> | null {
  const messages = Array.isArray(payload) ? payload : [payload];
  for (const message of messages) {
    if (message !== null && typeof message === "object" && (message as { id?: unknown }).id === id && (message as { method?: unknown }).method === undefined) {
      return message as Record<string, unknown>;
    }
  }
  return null;
}

/** 读 SSE 流，直到拿到这个请求的回包（其间对方推来的通知、请求一期不处理）。 */
async function readSseResponse(response: Response, id: number): Promise<Record<string, unknown> | null> {
  const reader = response.body?.getReader();
  if (reader === undefined) return null;
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n?/g, "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const event = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = event
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n");
        if (data !== "") {
          const found = findResponse(JSON.parse(data) as unknown, id);
          if (found !== null) return found;
        }
        boundary = buffer.indexOf("\n\n");
      }
      if (done) return null;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function networkDetail(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
  if (cause !== undefined && cause !== null) {
    if (typeof cause.code === "string") return cause.code;
    if (typeof cause.message === "string") return cause.message;
  }
  return error instanceof Error ? error.message : String(error);
}
