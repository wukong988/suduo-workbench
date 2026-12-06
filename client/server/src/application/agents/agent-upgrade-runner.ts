import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync } from "node:fs";
import path from "node:path";
import type { AgentUpgradeCommand } from "./catalog.js";
import { defaultIsExecutable, resolveExecutable } from "./resolver.js";

/**
 * 升级命令怎么跑（ADR-0035）：
 * - run：在本机运行；
 * - manual：不运行（要管理员权限、看不出装法），把命令交给用户自己在终端里跑。
 */
export type UpgradePlan =
  | { kind: "run"; file: string; args: string[]; display: string }
  | { kind: "manual"; reasonCode: "needs_elevation" | "unknown_install"; command: string };

export interface PlanUpgradeOptions {
  platform?: NodeJS.Platform;
  /** 测试注入。 */
  realpath?: (file: string) => string;
  isWritable?: (dir: string) => boolean;
  isExecutable?: (file: string) => boolean;
  /** 按 PATH 找 npm（prefix 里没有时用）。 */
  resolveNpm?: () => string | null;
}

/** 给人看、给人复制的命令。 */
export function displayCommand(command: AgentUpgradeCommand, executablePath: string | null, platform: NodeJS.Platform = process.platform): string {
  if (command.kind === "npm-global") return `npm install -g ${command.packageName}@latest`;
  const name = executablePath === null ? "" : commandName(executablePath, platform);
  return [name, ...command.args].filter((part) => part !== "").join(" ");
}

/**
 * 定下怎么升级：self 直接用这家的可执行文件；npm-global 顺着可执行文件的真实路径找到 npm 的全局目录（prefix），
 * 用同一个 prefix 里的 npm 跑，目录不可写就不跑（不提权，ADR-0035 第 3 条），路径里没有这个包说明不是 npm 装的，也不跑。
 */
export function planUpgrade(command: AgentUpgradeCommand, executablePath: string, options: PlanUpgradeOptions = {}): UpgradePlan {
  const platform = options.platform ?? process.platform;
  const display = displayCommand(command, executablePath, platform);
  if (command.kind === "self") {
    return { kind: "run", file: executablePath, args: [...command.args], display };
  }
  const realpath = options.realpath ?? realpathSync;
  const isWritable = options.isWritable ?? defaultIsWritable;
  const isExecutable = options.isExecutable ?? defaultIsExecutable(platform);
  let real: string;
  try {
    real = realpath(executablePath);
  } catch {
    return { kind: "manual", reasonCode: "unknown_install", command: display };
  }
  const prefix = npmPrefix(real, command.packageName, platform);
  if (prefix === null) return { kind: "manual", reasonCode: "unknown_install", command: display };
  const p = platform === "win32" ? path.win32 : path.posix;
  const modulesDir = platform === "win32" ? p.join(prefix, "node_modules") : p.join(prefix, "lib", "node_modules");
  if (!isWritable(modulesDir)) return { kind: "manual", reasonCode: "needs_elevation", command: display };
  const local = platform === "win32" ? p.join(prefix, "npm.cmd") : p.join(prefix, "bin", "npm");
  const resolveNpm = options.resolveNpm ?? (() => resolveExecutable(["npm"], { platform }));
  const npm = isExecutable(local) ? local : resolveNpm();
  if (npm === null) return { kind: "manual", reasonCode: "unknown_install", command: display };
  return { kind: "run", file: npm, args: ["install", "-g", `${command.packageName}@latest`], display };
}

/** `<prefix>/lib/node_modules/<包>/…`（Windows 为 `<prefix>\node_modules\<包>\…`）里的 prefix；不在里面为 null。 */
export function npmPrefix(realPath: string, packageName: string, platform: NodeJS.Platform): string | null {
  if (platform === "win32") {
    const marker = `\\node_modules\\${packageName.replace(/\//g, "\\")}\\`;
    const index = realPath.toLowerCase().indexOf(marker.toLowerCase());
    return index <= 0 ? null : realPath.slice(0, index);
  }
  const marker = `/lib/node_modules/${packageName}/`;
  const index = realPath.indexOf(marker);
  return index < 0 ? null : realPath.slice(0, index) || "/";
}

function commandName(executablePath: string, platform: NodeJS.Platform): string {
  const base = (platform === "win32" ? path.win32 : path.posix).basename(executablePath);
  return platform === "win32" ? base.replace(/\.(cmd|bat|exe)$/i, "") : base;
}

function defaultIsWritable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export interface UpgradeRunResult {
  exitCode: number | null;
  timedOut: boolean;
  /** 进程起不来（找不到、无权限）。 */
  spawnError: string | null;
}

export type UpgradeSpawn = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number; onOutput: (chunk: string) => void },
) => Promise<UpgradeRunResult>;

/**
 * 跑升级命令：不接 stdin（要交互的命令直接结束，不会卡住），stdout 与 stderr 边跑边交出去。
 * 超时先结束整个进程组（npm 会再起 node 子进程，只杀直接子进程时它们还占着输出管道）：SIGTERM，5 秒后 SIGKILL，
 * 再过 5 秒还没收到 close 也按超时结束，不让升级一直停在「升级中」。Windows 用 taskkill /T /F 结束进程树；
 * .cmd / .bat 经 cmd.exe 执行（同 execAgentCommand）。
 */
export const spawnUpgrade: UpgradeSpawn = (file, args, options) =>
  new Promise((resolve) => {
    const windowsScript = process.platform === "win32" && /\.(cmd|bat)$/i.test(file);
    const command = windowsScript ? "cmd.exe" : file;
    const commandArgs = windowsScript ? ["/d", "/s", "/c", `"${[quoteWindows(file), ...args.map(quoteWindows)].join(" ")}"`] : [...args];
    let settled = false;
    let timedOut = false;
    const finish = (result: UpgradeRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const windows = process.platform === "win32";
    const child = spawn(command, commandArgs, {
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: !windows,
      windowsHide: true,
      windowsVerbatimArguments: windowsScript,
    });
    const killTree = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        if (windows) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        else process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree("SIGTERM");
      setTimeout(() => killTree("SIGKILL"), 5_000).unref();
      setTimeout(() => finish({ exitCode: null, timedOut: true, spawnError: null }), 10_000).unref();
    }, options.timeoutMs);
    timer.unref();
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => options.onOutput(chunk));
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => options.onOutput(chunk));
    child.on("error", (error: NodeJS.ErrnoException) => finish({ exitCode: null, timedOut: false, spawnError: error.code ?? error.message }));
    child.on("close", (code) => finish({ exitCode: code, timedOut, spawnError: null }));
  });

function quoteWindows(value: string): string {
  return /[\s"&|<>^]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
}
