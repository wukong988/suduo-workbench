import type { ChildProcess } from "node:child_process";
import {
  isCloudflaredConnectedOutput,
  killProcessTree,
  spawnCloudflaredTunnelRun,
  type CloudflaredTunnelRunInput,
} from "./cloudflared.js";

const DEFAULT_INITIAL_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_KILL_GRACE_MS = 5_000;
const DEFAULT_EXIT_WAIT_MS = 1_500;
const DEFAULT_MAX_OUTPUT_LINES = 40;

export type TunnelSupervisorState =
  | { status: "stopped" }
  | { status: "connecting"; recentOutput: string[] }
  | { status: "connected"; recentOutput: string[] }
  | { status: "error"; message: string; recentOutput: string[] };

export interface TunnelRunTarget {
  executablePath: string;
  configPath: string;
  credentialsPath: string;
  tunnelId: string;
  port: number;
}

export interface TunnelSupervisorOptions {
  spawnRun?: (input: CloudflaredTunnelRunInput) => ChildProcess;
  env?: () => NodeJS.ProcessEnv;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  killGraceMs?: number;
  maxOutputLines?: number;
  onStateChange?: (state: TunnelSupervisorState) => void;
}

interface ActiveProcess {
  child: ChildProcess;
  pid: number | null;
  exited: Promise<void>;
}

/**
 * 看护 `cloudflared tunnel run` 子进程：
 * - detached 成组；停的时候先对进程组 SIGTERM，5 秒后 SIGKILL；挂 `process.on("exit")` 兜底。
 * - 输出里出现 `Registered tunnel connection` → `connected`，之前是 `connecting`；内存保留最近 40 行输出。
 * - 意外退出 → `error`（附原因与最近输出），按 1s 起翻倍、最长 60s 退避重启，连上后清零。
 */
export class TunnelSupervisor {
  private readonly spawnRun: (input: CloudflaredTunnelRunInput) => ChildProcess;
  private readonly envProvider: () => NodeJS.ProcessEnv;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly killGraceMs: number;
  private readonly maxOutputLines: number;
  private readonly onStateChange: ((state: TunnelSupervisorState) => void) | undefined;

  private state: TunnelSupervisorState = { status: "stopped" };
  private target: TunnelRunTarget | null = null;
  private wanted = false;
  private generation = 0;
  private startToken = 0;
  private closed = false;
  private backoffMs: number;
  private recentOutput: string[] = [];
  private active: ActiveProcess | null = null;
  private readonly liveGroups = new Set<number>();
  private readonly pendingExits = new Set<Promise<void>>();
  private restartTimer: NodeJS.Timeout | null = null;
  private exitHook: (() => void) | null = null;

  constructor(options: TunnelSupervisorOptions = {}) {
    this.spawnRun = options.spawnRun ?? spawnCloudflaredTunnelRun;
    this.envProvider = options.env ?? (() => process.env);
    this.initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.maxOutputLines = options.maxOutputLines ?? DEFAULT_MAX_OUTPUT_LINES;
    this.onStateChange = options.onStateChange;
    this.backoffMs = this.initialBackoffMs;
  }

  snapshot(): TunnelSupervisorState {
    if (this.state.status === "stopped") {
      return { status: "stopped" };
    }
    return { ...this.state, recentOutput: [...this.state.recentOutput] };
  }

  /** 启动（或按新配置重启）隧道看护。 */
  async start(target: TunnelRunTarget): Promise<void> {
    if (this.closed) {
      return;
    }
    const token = ++this.startToken;
    await this.stopInternal(false);
    if (this.closed || token !== this.startToken) {
      return;
    }
    this.wanted = true;
    this.generation += 1;
    this.target = { ...target };
    this.backoffMs = this.initialBackoffMs;
    this.recentOutput = [];
    this.installExitHook();
    this.launch(this.generation);
  }

  /** 停止隧道看护与子进程，确保不留孤儿进程。 */
  async stop(): Promise<void> {
    this.startToken += 1;
    await this.stopInternal(true);
  }

  /** 服务关闭时调用：停进程、清理 `process.on("exit")` 钩子。 */
  async close(): Promise<void> {
    this.closed = true;
    this.startToken += 1;
    await this.stopInternal(true);
    for (const pid of this.liveGroups) {
      killProcessTree(pid, "SIGKILL");
    }
    this.liveGroups.clear();
    if (this.exitHook !== null) {
      process.off("exit", this.exitHook);
      this.exitHook = null;
    }
  }

  private async stopInternal(emitStopped: boolean): Promise<void> {
    this.wanted = false;
    this.generation += 1;
    this.target = null;
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    const active = this.active;
    this.active = null;
    if (active !== null && active.pid !== null) {
      killProcessTree(active.pid, "SIGTERM");
      const pid = active.pid;
      const forced = setTimeout(() => {
        if (this.liveGroups.has(pid)) {
          killProcessTree(pid, "SIGKILL");
        }
      }, this.killGraceMs);
      forced.unref?.();

      let capTimer: NodeJS.Timeout | undefined;
      const cap = new Promise<void>((resolve) => {
        capTimer = setTimeout(resolve, this.killGraceMs + DEFAULT_EXIT_WAIT_MS);
        capTimer.unref?.();
      });
      await Promise.race([active.exited, cap]);
      clearTimeout(forced);
      clearTimeout(capTimer);
      if (this.liveGroups.has(pid)) {
        killProcessTree(pid, "SIGKILL");
        this.liveGroups.delete(pid);
      }
    } else if (this.liveGroups.size > 0 && this.pendingExits.size > 0) {
      let capTimer: NodeJS.Timeout | undefined;
      const cap = new Promise<void>((resolve) => {
        capTimer = setTimeout(resolve, this.killGraceMs + DEFAULT_EXIT_WAIT_MS);
        capTimer.unref?.();
      });
      await Promise.race([Promise.all([...this.pendingExits]).then(() => undefined), cap]);
      clearTimeout(capTimer);
    }

    if (emitStopped) {
      this.recentOutput = [];
      this.transition({ status: "stopped" });
    }
  }

  private launch(generation: number): void {
    if (generation !== this.generation || !this.wanted || this.target === null) {
      return;
    }
    const target = this.target;
    this.transition({ status: "connecting", recentOutput: [...this.recentOutput] });

    const child = this.spawnRun({
      executablePath: target.executablePath,
      configPath: target.configPath,
      credentialsPath: target.credentialsPath,
      port: target.port,
      tunnelId: target.tunnelId,
      env: this.envProvider(),
    });
    const pid = child.pid ?? null;
    if (pid !== null) {
      this.liveGroups.add(pid);
    }

    let resolveExited!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });
    this.pendingExits.add(exited);
    void exited.finally(() => this.pendingExits.delete(exited));

    const entry: ActiveProcess = { child, pid, exited };
    this.active = entry;

    let stdoutBuffer = "";
    let stderrBuffer = "";
    let spawnErrorMessage: string | null = null;
    let finished = false;
    let exitFallbackTimer: NodeJS.Timeout | null = null;

    const handleLine = (rawLine: string): void => {
      const line = rawLine.replace(/\r$/, "");
      if (line === "") return;
      this.pushOutputLine(line);
      if (generation !== this.generation || !this.wanted) return;
      if (isCloudflaredConnectedOutput(line)) {
        // 连上后退避清零（照 runtime-consumer.ts）。
        this.backoffMs = this.initialBackoffMs;
        if (this.state.status !== "connected") {
          this.transition({ status: "connected", recentOutput: [...this.recentOutput] });
        }
      }
    };

    const consumeStream = (chunk: string, isStderr: boolean): void => {
      let buffer = (isStderr ? stderrBuffer : stdoutBuffer) + chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        handleLine(line);
        newline = buffer.indexOf("\n");
      }
      if (isStderr) stderrBuffer = buffer;
      else stdoutBuffer = buffer;
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => consumeStream(chunk, false));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => consumeStream(chunk, true));

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (finished) return;
      finished = true;
      if (exitFallbackTimer !== null) {
        clearTimeout(exitFallbackTimer);
        exitFallbackTimer = null;
      }
      if (stdoutBuffer !== "") {
        handleLine(stdoutBuffer);
        stdoutBuffer = "";
      }
      if (stderrBuffer !== "") {
        handleLine(stderrBuffer);
        stderrBuffer = "";
      }
      if (pid !== null) {
        // 组长退出后清掉可能残留的组内进程。
        killProcessTree(pid, "SIGKILL");
        this.liveGroups.delete(pid);
      }
      if (this.active === entry) {
        this.active = null;
      }
      resolveExited();

      if (generation !== this.generation || !this.wanted) {
        return;
      }

      const reason =
        spawnErrorMessage !== null
          ? `cloudflared failed to start: ${spawnErrorMessage}`
          : signal !== null
            ? `cloudflared exited with signal ${signal}`
            : `cloudflared exited with code ${String(code ?? "unknown")}`;
      this.transition({
        status: "error",
        message: reason,
        recentOutput: [...this.recentOutput],
      });

      const delayMs = this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        this.launch(generation);
      }, delayMs);
      this.restartTimer.unref?.();
    };

    child.once("error", (error: NodeJS.ErrnoException) => {
      spawnErrorMessage = error.code ?? error.message;
      finish(null, null);
    });
    child.once("close", finish);
    child.once("exit", (code, signal) => {
      exitFallbackTimer = setTimeout(() => finish(code, signal), 1_000);
      exitFallbackTimer.unref?.();
    });
  }

  private pushOutputLine(line: string): void {
    this.recentOutput.push(line);
    if (this.recentOutput.length > this.maxOutputLines) {
      this.recentOutput.splice(0, this.recentOutput.length - this.maxOutputLines);
    }
  }

  private transition(next: TunnelSupervisorState): void {
    this.state = next;
    this.onStateChange?.(this.snapshot());
  }

  /** SuDuo 进程意外退出时同步停掉还在跑的 cloudflared 进程组（照 upstream-mcp-pool.ts）。 */
  private installExitHook(): void {
    if (this.exitHook !== null) return;
    this.exitHook = () => {
      for (const pid of this.liveGroups) {
        killProcessTree(pid, "SIGKILL");
      }
    };
    process.on("exit", this.exitHook);
  }
}
