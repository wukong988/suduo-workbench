import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  REMOTE_ACCESS_CLOUDFLARED_PATH,
  REMOTE_ACCESS_CLOUDFLARE_LOGIN_PATH,
  REMOTE_ACCESS_CLOUDFLARE_PATH,
  REMOTE_ACCESS_ENABLED_PATH,
  REMOTE_ACCESS_EVENTS_PATH,
  REMOTE_ACCESS_PATH,
  REMOTE_ACCESS_TUNNEL_PATH,
  REMOTE_PAIR_PATH,
  type RemoteAccessState,
  type RemoteAccessTunnelResponse,
  type RemoteAccessUnbindResponse,
} from "@suduo/client-contracts";
import {
  RemoteAccessService,
  TunnelSupervisor,
  normalizeAndValidateHostname,
  type RemoteAccessLifecycleEvent,
} from "../src/application/remote-access/index.js";
import { SettingsService } from "../src/application/settings-service.js";
import { createSuDuoApplication, type SuDuoApplication } from "../src/server-application.js";

interface FakeCloudflaredConfig {
  version?: string;
  loginMode?: "succeed" | "fail" | "hang";
  loginUrlDelayMs?: number;
  loginDelayMs?: number;
  loginUrl?: string;
  createMode?: "json" | "text" | "fail";
  tunnelId?: string;
  conflictHosts?: string[];
  deleteSucceeds?: boolean;
  runMode?: "connect" | "crash" | "connect_after_crash";
  runConnectDelayMs?: number;
  runNoiseLines?: number;
}

interface FakeInvocation {
  ts: number;
  pid: number;
  args: string[];
  home: string;
}

interface FakeCloudflaredFixture {
  binPath: string;
  binDir: string;
  setConfig(next: Partial<FakeCloudflaredConfig>): void;
  invocations(): FakeInvocation[];
  trackedPids(): number[];
}

const cleanupDirs: string[] = [];
const cleanupServices: Array<{ close(): Promise<void> }> = [];
const cleanupApps: SuDuoApplication[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const app of cleanupApps.splice(0)) {
    await app.close();
  }
  for (const service of cleanupServices.splice(0)) {
    await service.close();
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempDir(prefix = "suduo-remote-access-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function createFakeCloudflared(
  baseDir: string,
  initial: FakeCloudflaredConfig = {},
): FakeCloudflaredFixture {
  const binDir = join(baseDir, "fake-bin");
  mkdirSync(binDir, { recursive: true });
  const configPath = join(baseDir, "fake-cloudflared-config.json");
  const logPath = join(baseDir, "fake-cloudflared-log.jsonl");
  const pidPath = join(baseDir, "fake-cloudflared-pids.jsonl");
  const runCountPath = join(baseDir, "fake-cloudflared-run-count.txt");
  const binPath = join(binDir, "cloudflared");

  let config: FakeCloudflaredConfig = {
    version: "2025.4.0",
    loginMode: "succeed",
    loginDelayMs: 40,
    loginUrl:
      "https://dash.cloudflare.com/argotunnel?aud=&callback=https%3A%2F%2Flogin.cloudflareaccess.org%2Ffake-token",
    createMode: "json",
    tunnelId: "11111111-2222-3333-4444-555555555555",
    conflictHosts: [],
    deleteSucceeds: true,
    runMode: "connect",
    runConnectDelayMs: 40,
    runNoiseLines: 0,
    ...initial,
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2));

  const script = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");

const config = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(
  ${JSON.stringify(logPath)},
  JSON.stringify({ ts: Date.now(), pid: process.pid, args, home: process.env.HOME || "" }) + "\\n",
);

if (args.includes("--version")) {
  process.stdout.write("cloudflared version " + config.version + " (built 2025-04-01-0000 UTC)\\n");
  process.exit(0);
}

if (args[0] === "tunnel" && args[1] === "login") {
  fs.appendFileSync(${JSON.stringify(pidPath)}, String(process.pid) + "\\n");
  process.on("SIGTERM", () => process.exit(0));
  const emitUrlAndContinue = () => {
    process.stdout.write("Please open the following URL and log in with your Cloudflare account:\\n\\n");
    process.stdout.write(config.loginUrl + "\\n\\n");
    process.stdout.write("Leave cloudflared running to download the cert automatically.\\n");

    if (config.loginMode === "hang") {
      setInterval(() => {}, 60000);
      return;
    }

    setTimeout(() => {
      if (config.loginMode === "fail") {
        process.stderr.write("failed to login: authorization timed out\\n");
        process.exit(1);
      }
      const certDir = path.join(process.env.HOME, ".cloudflared");
      fs.mkdirSync(certDir, { recursive: true });
      fs.writeFileSync(path.join(certDir, "cert.pem"), "-----BEGIN CERTIFICATE-----\\nFAKE-CERT\\n-----END CERTIFICATE-----\\n");
      process.stdout.write("You have successfully logged in.\\n");
      process.exit(0);
    }, config.loginDelayMs ?? 40);
  };
  if (config.loginUrlDelayMs && config.loginUrlDelayMs > 0) {
    setTimeout(emitUrlAndContinue, config.loginUrlDelayMs);
  } else {
    emitUrlAndContinue();
  }
  return;
}

const createIdx = args.indexOf("create");
if (args[0] === "tunnel" && createIdx > 0) {
  if (config.createMode === "fail") {
    process.stderr.write("error creating tunnel: unauthorized\\n");
    process.exit(1);
  }
  const credIdx = args.indexOf("--credentials-file");
  const credFile = credIdx >= 0 ? args[credIdx + 1] : null;
  const tunnelName = args[args.length - 1];
  const id = config.tunnelId;
  if (credFile) {
    fs.mkdirSync(path.dirname(credFile), { recursive: true });
    fs.writeFileSync(
      credFile,
      JSON.stringify({ AccountTag: "acc-1", TunnelSecret: "secret-1", TunnelID: id }),
    );
  }
  if (config.createMode === "text") {
    process.stdout.write("Created tunnel " + tunnelName + " with id " + id + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ id, name: tunnelName }) + "\\n");
  }
  process.exit(0);
}

const routeIdx = args.indexOf("route");
if (args[0] === "tunnel" && routeIdx > 0 && args[routeIdx + 1] === "dns") {
  const overwrite = args.includes("--overwrite-dns");
  const hostname = args[args.length - 1];
  if (!overwrite && Array.isArray(config.conflictHosts) && config.conflictHosts.includes(hostname)) {
    process.stderr.write(
      "Failed to add route: code: 1003, reason: An A, AAAA, or CNAME record with that host already exists.\\n",
    );
    process.exit(1);
  }
  process.stdout.write("Added CNAME " + hostname + " which will route to this tunnel\\n");
  process.exit(0);
}

const deleteIdx = args.indexOf("delete");
if (args[0] === "tunnel" && deleteIdx > 0) {
  if (config.deleteSucceeds === false) {
    process.stderr.write("failed to delete tunnel\\n");
    process.exit(1);
  }
  process.stdout.write("Deleted tunnel\\n");
  process.exit(0);
}

const runIdx = args.indexOf("run");
if (args[0] === "tunnel" && runIdx > 0) {
  fs.appendFileSync(${JSON.stringify(pidPath)}, String(process.pid) + "\\n");
  let count = 0;
  try {
    count = Number(fs.readFileSync(${JSON.stringify(runCountPath)}, "utf8")) || 0;
  } catch {}
  count += 1;
  fs.writeFileSync(${JSON.stringify(runCountPath)}, String(count));

  for (let i = 1; i <= (config.runNoiseLines || 0); i += 1) {
    process.stderr.write("INF noise line " + i + "\\n");
  }

  if (config.runMode === "crash" || (config.runMode === "connect_after_crash" && count <= 2)) {
    process.stderr.write("ERR tunnel run failed attempt " + count + "\\n");
    process.exit(1);
  }

  process.stderr.write("INF Starting tunnel\\n");
  setTimeout(() => {
    process.stderr.write("INF Registered tunnel connection connIndex=0 location=sin01\\n");
  }, config.runConnectDelayMs ?? 40);
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 60000);
  return;
}

process.stderr.write("unexpected args: " + args.join(" ") + "\\n");
process.exit(2);
`;

  writeFileSync(binPath, script, { mode: 0o755 });
  chmodSync(binPath, 0o755);

  return {
    binPath,
    binDir,
    setConfig(next) {
      config = { ...config, ...next };
      writeFileSync(configPath, JSON.stringify(config, null, 2));
    },
    invocations() {
      if (!existsSync(logPath)) return [];
      return readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeInvocation);
    },
    trackedPids() {
      if (!existsSync(pidPath)) return [];
      return [
        ...new Set(
          readFileSync(pidPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => Number(line)),
        ),
      ];
    },
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out after ${String(timeoutMs)}ms waiting for condition`);
}

describe("SettingsService remoteAccess 持久化", () => {
  it("写入 remoteAccess 到 settings.json 并在重启后读回", () => {
    const dir = createTempDir();
    const settingsPath = join(dir, "settings.json");

    const first = new SettingsService(settingsPath);
    expect(first.remoteAccess()).toBeNull();

    first.setRemoteAccess({
      enabled: true,
      hostname: "su.suduo.dev",
      tunnelId: "11111111-2222-3333-4444-555555555555",
      cloudflaredPath: "/opt/homebrew/bin/cloudflared",
    });

    const raw = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    expect(raw["remoteAccess"]).toEqual({
      enabled: true,
      hostname: "su.suduo.dev",
      tunnelId: "11111111-2222-3333-4444-555555555555",
      cloudflaredPath: "/opt/homebrew/bin/cloudflared",
    });

    const restarted = new SettingsService(settingsPath);
    expect(restarted.remoteAccess()).toEqual({
      enabled: true,
      hostname: "su.suduo.dev",
      tunnelId: "11111111-2222-3333-4444-555555555555",
      cloudflaredPath: "/opt/homebrew/bin/cloudflared",
    });

    restarted.setRemoteAccess(null);
    const cleared = new SettingsService(settingsPath);
    expect(cleared.remoteAccess()).toBeNull();
  });
});

describe("域名规整与校验", () => {
  it("规范化为小写并拒绝非法域名", () => {
    expect(normalizeAndValidateHostname("  Su.SuDuo.DEV  ")).toBe("su.suduo.dev");
    expect(normalizeAndValidateHostname("a-1.b-2.example.co.uk")).toBe("a-1.b-2.example.co.uk");
    expect(normalizeAndValidateHostname("")).toBeNull();
    expect(normalizeAndValidateHostname("localhost")).toBeNull();
    expect(normalizeAndValidateHostname("127.0.0.1")).toBeNull();
    expect(normalizeAndValidateHostname("https://su.suduo.dev")).toBeNull();
    expect(normalizeAndValidateHostname("-bad.suduo.dev")).toBeNull();
    expect(normalizeAndValidateHostname("bad-.suduo.dev")).toBeNull();
    expect(normalizeAndValidateHostname("a..b.com")).toBeNull();
  });
});

describe("TunnelSupervisor 退避重启与上限", () => {
  it("意外退出按 1 秒起翻倍、最长 60 秒退避重启，连上后清零", async () => {
    vi.useFakeTimers();

    const children: Array<{ child: ChildProcess; stderr: PassThrough }> = [];
    const spawnRun = vi.fn(() => {
      const child = new EventEmitter() as ChildProcess;
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      Object.assign(child, { stdout, stderr, pid: undefined });
      children.push({ child, stderr });
      return child;
    });

    const states: string[] = [];
    const supervisor = new TunnelSupervisor({
      spawnRun,
      onStateChange: (state) => states.push(state.status),
    });

    await supervisor.start({
      executablePath: "/fake/cloudflared",
      configPath: "/fake/config.yml",
      credentialsPath: "/fake/tunnel.json",
      tunnelId: "tid-1",
      port: 8787,
    });
    expect(spawnRun).toHaveBeenCalledTimes(1);
    expect(supervisor.snapshot().status).toBe("connecting");

    const expectedDelays = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
    for (let i = 0; i < expectedDelays.length; i += 1) {
      const current = children[i]!;
      current.stderr.write(`ERR crash #${String(i + 1)}\n`);
      current.child.emit("close", 1, null);
      expect(supervisor.snapshot().status).toBe("error");

      const delay = expectedDelays[i]!;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(spawnRun).toHaveBeenCalledTimes(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(spawnRun).toHaveBeenCalledTimes(i + 2);
      expect(supervisor.snapshot().status).toBe("connecting");
    }

    // 连上后退避清零回 1 秒。
    const connectedChild = children[children.length - 1]!;
    connectedChild.stderr.write("INF Registered tunnel connection connIndex=0\n");
    expect(supervisor.snapshot().status).toBe("connected");

    // 之后再次意外退出，应当 1 秒后就重启，而不是 60 秒。
    connectedChild.child.emit("close", 1, null);
    expect(supervisor.snapshot().status).toBe("error");
    await vi.advanceTimersByTimeAsync(999);
    expect(spawnRun).toHaveBeenCalledTimes(expectedDelays.length + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(spawnRun).toHaveBeenCalledTimes(expectedDelays.length + 2);

    await supervisor.close();
    expect(states).toContain("connected");
    expect(states).toContain("error");
  });

  it("start() 等待旧进程退出期间被 close() 或 stop()，回来后不再 launch；close() 后再 start() 不做事", async () => {
    const dir = createTempDir();
    // 造一个忽略首次 SIGTERM、延后 80ms 才退出的假进程，确保 start() 的 stopInternal 处于 await 窗口。
    const slowBin = join(dir, "slow-cloudflared");
    const pidLog = join(dir, "slow-pids.txt");
    writeFileSync(
      slowBin,
      `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + "\\n");
process.on("SIGTERM", () => {
  setTimeout(() => process.exit(0), 80);
});
setInterval(() => {}, 60000);
`,
      { mode: 0o755 },
    );
    chmodSync(slowBin, 0o755);

    const target = {
      executablePath: slowBin,
      configPath: join(dir, "config.yml"),
      credentialsPath: join(dir, "tunnel.json"),
      tunnelId: "tid-race",
      port: 8787,
    };

    const supervisor = new TunnelSupervisor({ killGraceMs: 500 });
    await supervisor.start(target);
    await waitFor(() => existsSync(pidLog));

    // 第二次 start() 进入 stopInternal 等待第一个进程退出；期间立刻调用 close()
    const restartPromise = supervisor.start(target);
    await new Promise((r) => setTimeout(r, 15));
    const closePromise = supervisor.close();
    await Promise.all([restartPromise, closePromise]);

    // close() 后再调用 start() 也不应起任何进程
    await supervisor.start(target);

    const pids = readFileSync(pidLog, "utf8").trim().split("\n").filter(Boolean).map(Number);
    expect(pids).toHaveLength(1);
    expect(supervisor.snapshot().status).toBe("stopped");
    for (const pid of pids) {
      expect(isProcessAlive(pid)).toBe(false);
    }
  });
});

describe("RemoteAccessService 完整状态机与假 cloudflared", () => {
  it("状态推导、登录成功移证书并删 home、登录失败回落、重复登录复用同一链接", async () => {
    const dir = createTempDir();
    const fake = createFakeCloudflared(dir, { loginMode: "hang" });
    const settings = new SettingsService(join(dir, "settings.json"));
    const secretsDir = join(dir, "secrets");
    let currentTime = Date.parse("2026-12-02T10:00:00.000Z");

    const service = new RemoteAccessService({
      settings,
      secretsDir,
      env: () => ({ ...process.env, PATH: "" }),
      isExecutable: (candidate) => candidate.startsWith(dir) && existsSync(candidate),
      now: () => currentTime,
    });
    cleanupServices.push(service);

    // 1. 找不到 cloudflared → not_installed
    expect((await service.getState()).status).toBe("not_installed");
    expect(service.remoteHost()).toBeNull();

    // 2. 指定手动路径 → signed_out
    const detectedState = await service.setCloudflaredPath(fake.binPath);
    expect(detectedState.status).toBe("signed_out");
    expect(detectedState.cloudflared).toEqual({ path: fake.binPath, version: "2025.4.0" });

    // 3. 登录进行中：HOME 指向 secrets/cloudflared/home；重复调用返回同一个链接
    const login1 = await service.startLogin();
    expect(login1.url).toContain("https://dash.cloudflare.com/argotunnel");
    expect(login1.expiresAt).toBe("2026-12-02T10:08:00.000Z");
    const login2 = await service.startLogin();
    expect(login2).toEqual(login1);
    expect(service.snapshot().login).toEqual(login1);

    const loginCalls = fake.invocations().filter((inv) => inv.args[0] === "tunnel" && inv.args[1] === "login");
    expect(loginCalls).toHaveLength(1);
    expect(loginCalls[0]!.home).toBe(join(secretsDir, "cloudflared", "home"));

    // 关闭登录（经 unbind 取消）后改为失败模式测试回落
    await service.unbind();
    await service.setCloudflaredPath(fake.binPath);
    fake.setConfig({ loginMode: "fail", loginDelayMs: 30 });
    await service.startLogin();
    await waitFor(() => service.snapshot().login === null);
    expect(service.snapshot().status).toBe("signed_out");
    expect(existsSync(join(secretsDir, "cloudflared", "home"))).toBe(false);
    expect(existsSync(join(secretsDir, "cloudflared", "cert.pem"))).toBe(false);

    // 4. 登录成功 → 证书移到 secrets/cloudflared/cert.pem (600)，home 被删，状态变 no_tunnel
    currentTime = Date.parse("2026-12-02T10:15:00.000Z");
    fake.setConfig({ loginMode: "succeed", loginDelayMs: 30 });
    const loginOk = await service.startLogin();
    expect(loginOk.expiresAt).toBe("2026-12-02T10:23:00.000Z");
    await waitFor(() => service.snapshot().status === "no_tunnel");

    const certPath = join(secretsDir, "cloudflared", "cert.pem");
    const cfDir = join(secretsDir, "cloudflared");
    expect(existsSync(certPath)).toBe(true);
    expect(existsSync(join(cfDir, "home"))).toBe(false);
    expect(service.snapshot().login).toBeNull();
    if (process.platform !== "win32") {
      expect(statSync(certPath).mode & 0o777).toBe(0o600);
      expect(statSync(cfDir).mode & 0o777).toBe(0o700);
    }
  });

  it("startLogin 等授权链接期间调用 unbind()，拿到 handle 后立刻 cancel 并删 home 目录", async () => {
    const dir = createTempDir();
    const fake = createFakeCloudflared(dir, {
      loginMode: "hang",
      loginUrlDelayMs: 120,
    });
    const settings = new SettingsService(join(dir, "settings.json"));
    const secretsDir = join(dir, "secrets");

    const service = new RemoteAccessService({
      settings,
      secretsDir,
      env: () => ({ ...process.env, PATH: fake.binDir }),
      isExecutable: (candidate) => candidate.startsWith(dir) && existsSync(candidate),
    });
    cleanupServices.push(service);

    const loginPromise = service.startLogin();
    // 等登录子进程已启动但尚未吐出授权 URL
    await waitFor(() => fake.trackedPids().length > 0);
    await service.unbind();

    await expect(loginPromise).rejects.toMatchObject({
      statusCode: 503,
      code: "REMOTE_ACCESS_COMMAND_FAILED",
    });
    expect(service.snapshot().login).toBeNull();
    expect(existsSync(join(secretsDir, "cloudflared", "home"))).toBe(false);
    for (const pid of fake.trackedPids()) {
      await waitFor(() => !isProcessAlive(pid));
    }
  });

  it("建隧道：无证书报 REMOTE_ACCESS_LOGIN_REQUIRED；已有记录返回 conflict 与 DoH 记录；overwrite 成功并删证书；文本回退解析 tunnelId", async () => {
    const dir = createTempDir();
    const fake = createFakeCloudflared(dir, {
      loginMode: "succeed",
      loginDelayMs: 20,
      createMode: "text",
      tunnelId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      conflictHosts: ["taken.suduo.dev"],
    });
    const settings = new SettingsService(join(dir, "settings.json"));
    const secretsDir = join(dir, "secrets");

    const dohCalls: Array<{ url: string; accept: string | null }> = [];
    let dohShouldFail = false;
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      dohCalls.push({ url, accept: headers.get("accept") });
      if (dohShouldFail) {
        throw new Error("network down");
      }
      const parsed = new URL(url);
      const qtype = parsed.searchParams.get("type");
      const answer =
        qtype === "A"
          ? [{ name: "taken.suduo.dev.", type: 1, data: "203.0.113.10" }]
          : qtype === "CNAME"
            ? [{ name: "taken.suduo.dev.", type: 5, data: "old.example.net." }]
            : [];
      return new Response(JSON.stringify({ Status: 0, Answer: answer }), {
        status: 200,
        headers: { "content-type": "application/dns-json" },
      });
    };

    const service = new RemoteAccessService({
      settings,
      secretsDir,
      env: () => ({ ...process.env, PATH: fake.binDir }),
      isExecutable: (candidate) => candidate.startsWith(dir) && existsSync(candidate),
      fetch: fakeFetch,
    });
    cleanupServices.push(service);

    // 没证书 → 400 REMOTE_ACCESS_LOGIN_REQUIRED
    await expect(service.createTunnel({ hostname: "taken.suduo.dev" })).rejects.toMatchObject({
      statusCode: 400,
      code: "REMOTE_ACCESS_LOGIN_REQUIRED",
    });

    // 登录拿到证书
    await service.startLogin();
    await waitFor(() => service.snapshot().status === "no_tunnel");

    // 已有记录且未 overwrite → 返回 conflict，不删证书，查 DoH
    const conflictResult = await service.createTunnel({ hostname: "TAKEN.SUDUO.DEV" });
    expect(conflictResult.conflict).not.toBeNull();
    expect(conflictResult.conflict!.message).toContain("already exists");
    expect(conflictResult.conflict!.records).toEqual([
      { type: "A", value: "203.0.113.10" },
      { type: "CNAME", value: "old.example.net." },
    ]);
    expect(dohCalls).toHaveLength(3);
    expect(dohCalls.every((call) => call.accept === "application/dns-json")).toBe(true);
    expect(dohCalls.map((call) => call.url).sort()).toEqual([
      "https://cloudflare-dns.com/dns-query?name=taken.suduo.dev&type=A",
      "https://cloudflare-dns.com/dns-query?name=taken.suduo.dev&type=AAAA",
      "https://cloudflare-dns.com/dns-query?name=taken.suduo.dev&type=CNAME",
    ]);
    expect(existsSync(join(secretsDir, "cloudflared", "cert.pem"))).toBe(true);
    expect(settings.remoteAccess()).toBeNull();

    // DoH 失败时 records 为空数组
    dohShouldFail = true;
    const conflictNoDoh = await service.createTunnel({ hostname: "taken.suduo.dev" });
    expect(conflictNoDoh.conflict).not.toBeNull();
    expect(conflictNoDoh.conflict!.records).toEqual([]);

    // overwrite=true → 复用已建隧道，不重复 create，成功后写设置（首次建隧道自动开启）并删证书
    const okResult = await service.createTunnel({ hostname: "taken.suduo.dev", overwrite: true });
    expect(okResult.conflict).toBeNull();
    expect(okResult.state.enabled).toBe(true);
    expect(okResult.state.status).toBe("connecting");
    expect(okResult.state.hostname).toBe("taken.suduo.dev");
    expect(existsSync(join(secretsDir, "cloudflared", "cert.pem"))).toBe(false);
    expect(existsSync(join(secretsDir, "cloudflared", "tunnel.json"))).toBe(true);
    expect(settings.remoteAccess()).toEqual({
      enabled: true,
      hostname: "taken.suduo.dev",
      tunnelId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      cloudflaredPath: null,
    });

    const configPath = join(secretsDir, "cloudflared", "config.yml");
    expect(existsSync(configPath)).toBe(true);
    expect(readFileSync(configPath, "utf8")).toBe("no-autoupdate: true\nprotocol: http2\n");
    if (process.platform !== "win32") {
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }

    const createCalls = fake.invocations().filter((inv) => inv.args.includes("create"));
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]!.args.slice(0, 3)).toEqual(["tunnel", "--config", configPath]);
    const routeCalls = fake.invocations().filter((inv) => inv.args.includes("route"));
    expect(routeCalls[routeCalls.length - 1]!.args.slice(0, 3)).toEqual(["tunnel", "--config", configPath]);
    expect(routeCalls[routeCalls.length - 1]!.args).toContain("--overwrite-dns");
    const loginCalls = fake.invocations().filter((inv) => inv.args[0] === "tunnel" && inv.args[1] === "login");
    expect(loginCalls.every((inv) => !inv.args.includes("--config"))).toBe(true);
  });

  it("首次建隧道自动开启并连上、改域名不改开关、remoteHost() 判定、最近 40 行输出、事件订阅与解绑删除隧道", async () => {
    const dir = createTempDir();
    const fake = createFakeCloudflared(dir, {
      loginMode: "succeed",
      loginDelayMs: 20,
      runMode: "connect_after_crash",
      runConnectDelayMs: 40,
      runNoiseLines: 50,
    });
    const settings = new SettingsService(join(dir, "settings.json"));
    const secretsDir = join(dir, "secrets");
    const configPath = join(secretsDir, "cloudflared", "config.yml");
    const events: RemoteAccessLifecycleEvent[] = [];

    const service = new RemoteAccessService({
      settings,
      secretsDir,
      env: () => ({ ...process.env, PATH: fake.binDir }),
      isExecutable: (candidate) => candidate.startsWith(dir) && existsSync(candidate),
      supervisorOptions: { initialBackoffMs: 40, maxBackoffMs: 160 },
    });
    cleanupServices.push(service);
    service.subscribeEvents((event) => events.push(event));

    await service.onServerListen(18787);
    await service.startLogin();
    await waitFor(() => service.snapshot().status === "no_tunnel");

    // 首次建隧道自动开启（enabled: true）并拉起看护：先因 crash 进入 error（保留最近 40 行），退避重启后进入 connected
    const created = await service.createTunnel({ hostname: "first.suduo.dev" });
    expect(created.state.enabled).toBe(true);
    expect(service.remoteHost()).toBe("first.suduo.dev");

    await waitFor(() => service.snapshot().status === "error");
    expect(service.remoteHost()).toBeNull();
    expect(service.snapshot().error).not.toBeNull();
    expect(service.snapshot().error!.recentOutput.length).toBeLessThanOrEqual(40);

    await waitFor(() => service.snapshot().status === "connected");
    expect(service.remoteHost()).toBe("first.suduo.dev");

    // 检查 tunnel run 参数带 --config 且配置文件非空、600
    expect(readFileSync(configPath, "utf8")).toBe("no-autoupdate: true\nprotocol: http2\n");
    if (process.platform !== "win32") {
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }
    const runCalls = fake.invocations().filter((inv) => inv.args.includes("run"));
    expect(runCalls.length).toBeGreaterThanOrEqual(3);
    expect(runCalls[0]!.args).toEqual([
      "tunnel",
      "--config",
      configPath,
      "--no-autoupdate",
      "run",
      "--credentials-file",
      join(secretsDir, "cloudflared", "tunnel.json"),
      "--url",
      "http://127.0.0.1:18787",
      "11111111-2222-3333-4444-555555555555",
    ]);

    // 开着时改域名 → 保持 enabled: true，发出 hostname-changed 事件并重启隧道
    fake.setConfig({ runMode: "connect", runNoiseLines: 0 });
    await service.startLogin();
    await waitFor(() => existsSync(join(secretsDir, "cloudflared", "cert.pem")));
    const changedWhileOn = await service.createTunnel({ hostname: "second.suduo.dev" });
    expect(changedWhileOn.state.enabled).toBe(true);
    expect(events).toContainEqual({
      type: "hostname-changed",
      previousHostname: "first.suduo.dev",
      hostname: "second.suduo.dev",
    });
    await waitFor(() => service.snapshot().status === "connected");
    expect(service.remoteHost()).toBe("second.suduo.dev");

    // 关掉开关 → 发出 disabled 事件，remoteHost() 返回 null
    await service.setEnabled(false);
    expect(service.snapshot().status).toBe("off");
    expect(service.remoteHost()).toBeNull();
    expect(events).toContainEqual({ type: "disabled" });

    // 关着时改域名 → 保持 enabled: false，不拉起看护进程
    const runCountBeforeOffRename = fake.invocations().filter((inv) => inv.args.includes("run")).length;
    await service.startLogin();
    await waitFor(() => existsSync(join(secretsDir, "cloudflared", "cert.pem")));
    const changedWhileOff = await service.createTunnel({ hostname: "third.suduo.dev" });
    expect(changedWhileOff.state.enabled).toBe(false);
    expect(changedWhileOff.state.status).toBe("off");
    expect(service.remoteHost()).toBeNull();
    expect(fake.invocations().filter((inv) => inv.args.includes("run")).length).toBe(runCountBeforeOffRename);

    // 解绑（有证书时调用 delete，参数带 --config，返回 tunnelDeleted: true 与 dnsRecordHostname）
    await service.startLogin();
    await waitFor(() => existsSync(join(secretsDir, "cloudflared", "cert.pem")));
    const unbindResult = await service.unbind();
    expect(unbindResult.tunnelDeleted).toBe(true);
    expect(unbindResult.dnsRecordHostname).toBe("third.suduo.dev");
    expect(unbindResult.state.status).toBe("signed_out");
    expect(settings.remoteAccess()).toBeNull();
    expect(existsSync(join(secretsDir, "cloudflared", "tunnel.json"))).toBe(false);
    expect(existsSync(join(secretsDir, "cloudflared", "cert.pem"))).toBe(false);
    expect(events).toContainEqual({ type: "unbound", hostname: "third.suduo.dev" });

    const deleteCalls = fake.invocations().filter((inv) => inv.args.includes("delete"));
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]!.args).toEqual([
      "tunnel",
      "--config",
      configPath,
      "--origincert",
      join(secretsDir, "cloudflared", "cert.pem"),
      "delete",
      "-f",
      "11111111-2222-3333-4444-555555555555",
    ]);
  });

  it("无证书时解绑不调用 delete，返回 tunnelDeleted: false", async () => {
    const dir = createTempDir();
    const fake = createFakeCloudflared(dir, { loginMode: "succeed", loginDelayMs: 20 });
    const settings = new SettingsService(join(dir, "settings.json"));
    const secretsDir = join(dir, "secrets");

    const service = new RemoteAccessService({
      settings,
      secretsDir,
      env: () => ({ ...process.env, PATH: fake.binDir }),
      isExecutable: (candidate) => candidate.startsWith(dir) && existsSync(candidate),
    });
    cleanupServices.push(service);

    await service.startLogin();
    await waitFor(() => service.snapshot().status === "no_tunnel");
    await service.createTunnel({ hostname: "nocert.suduo.dev" });
    expect(existsSync(join(secretsDir, "cloudflared", "cert.pem"))).toBe(false);

    const unbind = await service.unbind();
    expect(unbind.tunnelDeleted).toBe(false);
    expect(unbind.dnsRecordHostname).toBe("nocert.suduo.dev");
    expect(fake.invocations().filter((inv) => inv.args.includes("delete"))).toHaveLength(0);
  });
});

describe("HTTP 路由、SSE、中英文报错、重启自动拉起与 close() 无残留子进程", () => {
  it("完整驱动 7 个端点、SSE 推送、双语报错、重启自动起隧道以及 close() 清理子进程", async () => {
    const dir = createTempDir();
    const fake = createFakeCloudflared(dir, {
      loginMode: "succeed",
      loginDelayMs: 40,
      runMode: "connect",
      runConnectDelayMs: 40,
      conflictHosts: ["conflict.suduo.dev"],
    });
    const dbPath = join(dir, "suduo.db");
    const settingsFile = join(dir, "settings.json");
    const secretsFile = join(dir, "secrets", "access.json");
    const v2DataDirectory = join(dir, "requirements-v2");

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const qtype = new URL(url).searchParams.get("type");
      const answer = qtype === "A" ? [{ name: "conflict.suduo.dev.", type: 1, data: "198.51.100.7" }] : [];
      return new Response(JSON.stringify({ Status: 0, Answer: answer }), { status: 200 });
    };

    const app1 = createSuDuoApplication({
      databasePath: dbPath,
      dataDir: dir,
      codexBin: "codex",
      settingsFile,
      secretsFile,
      v2DataDirectory,
      prewarmAgents: false,
      sseHeartbeatMs: 500,
      remoteAccess: {
        env: () => ({ ...process.env, PATH: "" }),
        isExecutable: (candidate) => candidate.startsWith(dir) && existsSync(candidate),
        fetch: fakeFetch,
      },
    });
    cleanupApps.push(app1);

    const address1 = await app1.server.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl1 = address1;
    const authHeaders = (locale?: "zh-CN" | "en"): Record<string, string> => ({
      ...app1.localAuthHeader(),
      origin: baseUrl1,
      ...(locale ? { "x-suduo-locale": locale } : {}),
    });

    // 1. GET /api/v1/remote-access → not_installed
    const get0 = await fetch(`${baseUrl1}${REMOTE_ACCESS_PATH}`, { headers: authHeaders() });
    expect(get0.status).toBe(200);
    expect((await get0.json()) as RemoteAccessState).toMatchObject({
      status: "not_installed",
      enabled: false,
      hostname: null,
      cloudflared: null,
    });

    // 双语报错校验（zh-CN & en）
    const badPathZh = await fetch(`${baseUrl1}${REMOTE_ACCESS_CLOUDFLARED_PATH}`, {
      method: "PUT",
      headers: { ...authHeaders("zh-CN"), "content-type": "application/json" },
      body: JSON.stringify({ path: 123 }),
    });
    expect(badPathZh.status).toBe(400);
    const badPathZhBody = (await badPathZh.json()) as { error: { code: string; message: string } };
    expect(badPathZhBody.error.code).toBe("VALIDATION_ERROR");
    expect(badPathZhBody.error.message).toContain("路径");

    const badPathEn = await fetch(`${baseUrl1}${REMOTE_ACCESS_CLOUDFLARED_PATH}`, {
      method: "PUT",
      headers: { ...authHeaders("en"), "content-type": "application/json" },
      body: JSON.stringify({ path: 123 }),
    });
    expect(badPathEn.status).toBe(400);
    const badPathEnBody = (await badPathEn.json()) as { error: { code: string; message: string } };
    expect(badPathEnBody.error.message).toContain("path");

    // 2. 开启 SSE 流监听状态变化
    const sseAbort = new AbortController();
    const sseEvents: RemoteAccessState[] = [];
    const sseResponse = await fetch(`${baseUrl1}${REMOTE_ACCESS_EVENTS_PATH}`, {
      headers: authHeaders(),
      signal: sseAbort.signal,
    });
    expect(sseResponse.status).toBe(200);
    expect(sseResponse.headers.get("content-type")).toContain("text/event-stream");

    const reader = sseResponse.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = "";
    const sseLoop = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
          const frames = sseBuffer.split("\n\n");
          sseBuffer = frames.pop() ?? "";
          for (const frame of frames) {
            const dataLine = frame
              .split("\n")
              .find((line) => line.startsWith("data: "));
            if (dataLine) {
              sseEvents.push(JSON.parse(dataLine.slice(6)) as RemoteAccessState);
            }
          }
        }
      } catch {
        // 主动取消 SSE 连接。
      }
    })();

    await waitFor(() => sseEvents.some((s) => s.status === "not_installed"));

    // 3. PUT /api/v1/remote-access/cloudflared → signed_out
    const putCf = await fetch(`${baseUrl1}${REMOTE_ACCESS_CLOUDFLARED_PATH}`, {
      method: "PUT",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ path: fake.binPath }),
    });
    expect(putCf.status).toBe(200);
    expect((await putCf.json()) as RemoteAccessState).toMatchObject({
      status: "signed_out",
      cloudflared: { path: fake.binPath, version: "2025.4.0" },
    });

    // 无证书 POST /api/v1/remote-access/tunnel → 400 REMOTE_ACCESS_LOGIN_REQUIRED (英文)
    const noCertEn = await fetch(`${baseUrl1}${REMOTE_ACCESS_TUNNEL_PATH}`, {
      method: "POST",
      headers: { ...authHeaders("en"), "content-type": "application/json" },
      body: JSON.stringify({ hostname: "su.suduo.dev" }),
    });
    expect(noCertEn.status).toBe(400);
    expect(await noCertEn.json()).toMatchObject({
      error: { code: "REMOTE_ACCESS_LOGIN_REQUIRED" },
    });

    // 4. POST /api/v1/remote-access/cloudflare/login
    const loginRes = await fetch(`${baseUrl1}${REMOTE_ACCESS_CLOUDFLARE_LOGIN_PATH}`, {
      method: "POST",
      headers: authHeaders(),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { url: string; expiresAt: string };
    expect(loginBody.url).toContain("https://dash.cloudflare.com/argotunnel");
    expect(Number.isNaN(Date.parse(loginBody.expiresAt))).toBe(false);

    await waitFor(() => sseEvents.some((s) => s.status === "no_tunnel"));

    // 5. POST /api/v1/remote-access/tunnel（先命中 conflict，再 overwrite 成功）
    const conflictRes = await fetch(`${baseUrl1}${REMOTE_ACCESS_TUNNEL_PATH}`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ hostname: "conflict.suduo.dev" }),
    });
    expect(conflictRes.status).toBe(200);
    const conflictPayload = (await conflictRes.json()) as RemoteAccessTunnelResponse;
    expect(conflictPayload.conflict).toEqual({
      message: expect.stringContaining("already exists"),
      records: [{ type: "A", value: "198.51.100.7" }],
    });

    const createRes = await fetch(`${baseUrl1}${REMOTE_ACCESS_TUNNEL_PATH}`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ hostname: "conflict.suduo.dev", overwrite: true }),
    });
    expect(createRes.status).toBe(200);
    const createPayload = (await createRes.json()) as RemoteAccessTunnelResponse;
    expect(createPayload.conflict).toBeNull();
    expect(createPayload.state.enabled).toBe(true);
    expect(createPayload.state.hostname).toBe("conflict.suduo.dev");

    // 6. 首次建隧道后自动连上（经 SSE 收到 connected），也可以关掉再打开
    await waitFor(() => sseEvents.some((s) => s.status === "connected"));
    expect(app1.remoteAccess.remoteHost()).toBe("conflict.suduo.dev");

    const disableRes = await fetch(`${baseUrl1}${REMOTE_ACCESS_ENABLED_PATH}`, {
      method: "PUT",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    await waitFor(() => sseEvents.some((s) => s.status === "off"));
    expect(app1.remoteAccess.remoteHost()).toBeNull();

    const enableRes = await fetch(`${baseUrl1}${REMOTE_ACCESS_ENABLED_PATH}`, {
      method: "PUT",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(enableRes.status).toBe(200);
    await waitFor(() => app1.remoteAccess.snapshot().status === "connected");
    expect(app1.remoteAccess.remoteHost()).toBe("conflict.suduo.dev");

    const port1 = new URL(baseUrl1).port;
    const runCalls1 = fake.invocations().filter((inv) => inv.args.includes("run"));
    expect(runCalls1[runCalls1.length - 1]!.args).toContain(`http://127.0.0.1:${port1}`);

    // 结束 SSE 并关闭 app1 → 所有假 cloudflared 子进程必须全部退出
    sseAbort.abort();
    await sseLoop;
    await app1.close();
    cleanupApps.splice(cleanupApps.indexOf(app1), 1);

    const pidsAfterApp1 = fake.trackedPids();
    expect(pidsAfterApp1.length).toBeGreaterThan(0);
    for (const pid of pidsAfterApp1) {
      expect(isProcessAlive(pid)).toBe(false);
    }

    // 7. 重启服务（开关开着）→ onListen 自动按新端口重新拉起隧道
    const app2 = createSuDuoApplication({
      databasePath: dbPath,
      dataDir: dir,
      codexBin: "codex",
      settingsFile,
      secretsFile,
      v2DataDirectory,
      prewarmAgents: false,
      remoteAccess: {
        env: () => ({ ...process.env, PATH: "" }),
        isExecutable: (candidate) => candidate.startsWith(dir) && existsSync(candidate),
        fetch: fakeFetch,
      },
    });
    cleanupApps.push(app2);

    const baseUrl2 = await app2.server.listen({ host: "127.0.0.1", port: 0 });
    const port2 = new URL(baseUrl2).port;
    await waitFor(() => app2.remoteAccess.snapshot().status === "connected");
    expect(app2.remoteAccess.remoteHost()).toBe("conflict.suduo.dev");

    const runCalls2 = fake.invocations().filter((inv) => inv.args.includes("run"));
    expect(runCalls2[runCalls2.length - 1]!.args).toContain(`http://127.0.0.1:${port2}`);

    // 8. DELETE /api/v1/remote-access/cloudflare → 解绑
    const unbindRes = await fetch(`${baseUrl2}${REMOTE_ACCESS_CLOUDFLARE_PATH}`, {
      method: "DELETE",
      headers: { ...app2.localAuthHeader(), origin: baseUrl2 },
    });
    expect(unbindRes.status).toBe(200);
    const unbindPayload = (await unbindRes.json()) as RemoteAccessUnbindResponse;
    expect(unbindPayload.tunnelDeleted).toBe(false);
    expect(unbindPayload.dnsRecordHostname).toBe("conflict.suduo.dev");
    expect(unbindPayload.state.enabled).toBe(false);
    expect(unbindPayload.state.hostname).toBeNull();

    // 开启一个挂起的登录进程，验证 close() 也会清掉登录子进程
    await fetch(`${baseUrl2}${REMOTE_ACCESS_CLOUDFLARED_PATH}`, {
      method: "PUT",
      headers: {
        ...app2.localAuthHeader(),
        origin: baseUrl2,
        "content-type": "application/json",
      },
      body: JSON.stringify({ path: fake.binPath }),
    });
    fake.setConfig({ loginMode: "hang" });
    const hangLoginRes = await fetch(`${baseUrl2}${REMOTE_ACCESS_CLOUDFLARE_LOGIN_PATH}`, {
      method: "POST",
      headers: { ...app2.localAuthHeader(), origin: baseUrl2 },
    });
    expect(hangLoginRes.status).toBe(200);

    await app2.close();
    cleanupApps.splice(cleanupApps.indexOf(app2), 1);

    for (const pid of fake.trackedPids()) {
      expect(isProcessAlive(pid)).toBe(false);
    }
  });
});

describe("隧道与配对接在一起", () => {
  it("连上后域名放行、扫码配对能用；远程管理操作从事件流推出；关掉后配对清空、域名不再放行", async () => {
    const dir = createTempDir();
    const fake = createFakeCloudflared(dir, { runMode: "connect", runConnectDelayMs: 40 });
    const app = createSuDuoApplication({
      databasePath: join(dir, "suduo.db"),
      dataDir: dir,
      codexBin: "codex",
      settingsFile: join(dir, "settings.json"),
      secretsFile: join(dir, "secrets", "access.json"),
      v2DataDirectory: join(dir, "requirements-v2"),
      prewarmAgents: false,
      sseHeartbeatMs: 500,
      remoteAccess: {
        env: () => ({ ...process.env, PATH: "" }),
        isExecutable: (candidate) => candidate.startsWith(dir) && existsSync(candidate),
      },
    });
    cleanupApps.push(app);
    const baseUrl = await app.server.listen({ host: "127.0.0.1", port: 0 });
    const local = (method: string, path: string, body?: unknown) =>
      fetch(`${baseUrl}${path}`, {
        method,
        headers: { ...app.localAuthHeader(), origin: baseUrl, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const remoteHost = "su.suduo.test";

    expect((await local("PUT", REMOTE_ACCESS_CLOUDFLARED_PATH, { path: fake.binPath })).status).toBe(200);
    expect((await local("POST", REMOTE_ACCESS_CLOUDFLARE_LOGIN_PATH)).status).toBe(200);
    await waitFor(() => app.remoteAccess.snapshot().status === "no_tunnel");
    // 首次建隧道自动开启并连上，域名立即放行。
    expect((await local("POST", REMOTE_ACCESS_TUNNEL_PATH, { hostname: remoteHost })).status).toBe(200);
    await waitFor(() => app.remoteAccess.remoteHost() === remoteHost);

    // 本机生成配对码，远程经确认页 POST 换设备凭据。
    const minted = (await (await local("POST", "/api/v1/remote-access/pairing-codes")).json()) as { url: string };
    const pairUrl = new URL(minted.url);
    expect(pairUrl.host).toBe(remoteHost);
    const paired = await app.server.inject({
      method: "POST",
      url: REMOTE_PAIR_PATH,
      headers: {
        host: remoteHost,
        origin: `https://${remoteHost}`,
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) Safari/605.1.15",
      },
      payload: new URLSearchParams({ code: pairUrl.searchParams.get("code")! }).toString(),
    });
    expect(paired.statusCode).toBe(303);
    const cookie = String(paired.headers["set-cookie"]).split(";")[0]!;
    expect(cookie.startsWith("suduo_device=")).toBe(true);
    const remoteGet = await app.server.inject({ method: "GET", url: REMOTE_ACCESS_PATH, headers: { host: remoteHost, cookie } });
    expect(remoteGet.statusCode).toBe(200);

    // 远程做一次管理操作：事件流里收到 activity。
    const sseAbort = new AbortController();
    const sse = await fetch(`${baseUrl}${REMOTE_ACCESS_EVENTS_PATH}`, { headers: app.localAuthHeader(), signal: sseAbort.signal });
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();
    let raw = "";
    const loop = (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          raw += decoder.decode(value, { stream: true });
        }
      } catch {
        // 主动断开。
      }
    })();
    await waitFor(() => raw.includes("event: state"));
    const remotePut = await app.server.inject({
      method: "PUT",
      url: REMOTE_ACCESS_CLOUDFLARED_PATH,
      headers: { host: remoteHost, cookie, origin: `https://${remoteHost}`, "content-type": "application/json" },
      payload: JSON.stringify({ path: fake.binPath }),
    });
    expect(remotePut.statusCode).toBe(200);
    await waitFor(() => raw.includes("event: activity"));
    expect(raw).toContain('"action":"set_cloudflared_path"');
    expect(raw).toContain("iPad");
    sseAbort.abort();
    await loop;

    // 设备列表变了（这里是移除）：事件流里收到 devices。
    raw = "";
    const devicesAbort = new AbortController();
    const devicesSse = await fetch(`${baseUrl}${REMOTE_ACCESS_EVENTS_PATH}`, { headers: app.localAuthHeader(), signal: devicesAbort.signal });
    const devicesReader = devicesSse.body!.getReader();
    const devicesLoop = (async () => {
      try {
        for (;;) {
          const { done, value } = await devicesReader.read();
          if (done) break;
          raw += decoder.decode(value, { stream: true });
        }
      } catch {
        // 主动断开。
      }
    })();
    await waitFor(() => raw.includes("event: state"));
    const [device] = app.remoteDevices.list(null).devices;
    expect((await local("DELETE", `/api/v1/remote-access/devices/${device!.id}`)).status).toBe(204);
    await waitFor(() => raw.includes("event: devices"));
    devicesAbort.abort();
    await devicesLoop;

    // 关掉：配对清空，域名不再放行。
    expect((await local("PUT", REMOTE_ACCESS_ENABLED_PATH, { enabled: false })).status).toBe(200);
    expect(app.remoteDevices.list(null).devices).toEqual([]);
    expect((await app.server.inject({ method: "GET", url: REMOTE_ACCESS_PATH, headers: { host: remoteHost, cookie } })).statusCode).toBe(403);
  });

  it("远程关掉 / 改域名 / 解除绑定先回响应再断隧道且记录操作；建隧道命中 conflict 不记操作记录", async () => {
    const dir = createTempDir();
    const fake = createFakeCloudflared(dir, {
      loginMode: "succeed",
      loginDelayMs: 20,
      runMode: "connect",
      runConnectDelayMs: 30,
      conflictHosts: ["taken.suduo.test"],
    });
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ Status: 0, Answer: [] }), { status: 200 });

    const app = createSuDuoApplication({
      databasePath: join(dir, "suduo.db"),
      dataDir: dir,
      codexBin: "codex",
      settingsFile: join(dir, "settings.json"),
      secretsFile: join(dir, "secrets", "access.json"),
      v2DataDirectory: join(dir, "requirements-v2"),
      prewarmAgents: false,
      remoteAccess: {
        env: () => ({ ...process.env, PATH: fake.binDir }),
        isExecutable: (candidate) => candidate.startsWith(dir) && existsSync(candidate),
        fetch: fakeFetch,
      },
    });
    cleanupApps.push(app);
    const baseUrl = await app.server.listen({ host: "127.0.0.1", port: 0 });
    const local = (method: string, path: string, body?: unknown) =>
      fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          ...app.localAuthHeader(),
          origin: baseUrl,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    const pairRemote = async (host: string): Promise<string> => {
      const minted = (await (await local("POST", "/api/v1/remote-access/pairing-codes")).json()) as { url: string };
      const code = new URL(minted.url).searchParams.get("code")!;
      const res = await app.server.inject({
        method: "POST",
        url: REMOTE_PAIR_PATH,
        headers: {
          host,
          origin: `https://${host}`,
          "content-type": "application/x-www-form-urlencoded",
          "user-agent": "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) Safari/605.1.15",
        },
        payload: new URLSearchParams({ code }).toString(),
      });
      expect(res.statusCode).toBe(303);
      return String(res.headers["set-cookie"]).split(";")[0]!;
    };

    const host1 = "one.suduo.test";
    expect((await local("PUT", REMOTE_ACCESS_CLOUDFLARED_PATH, { path: fake.binPath })).status).toBe(200);
    expect((await local("POST", REMOTE_ACCESS_CLOUDFLARE_LOGIN_PATH)).status).toBe(200);
    await waitFor(() => app.remoteAccess.snapshot().status === "no_tunnel");
    expect((await local("POST", REMOTE_ACCESS_TUNNEL_PATH, { hostname: host1 })).status).toBe(200);
    await waitFor(() => app.remoteAccess.snapshot().status === "connected");

    // 1. 远程建隧道遇到 DNS conflict → 不记 create_tunnel 操作记录
    let cookie = await pairRemote(host1);
    expect((await local("POST", REMOTE_ACCESS_CLOUDFLARE_LOGIN_PATH)).status).toBe(200);
    await waitFor(() => existsSync(join(dir, "secrets", "cloudflared", "cert.pem")));
    const conflictRes = await app.server.inject({
      method: "POST",
      url: REMOTE_ACCESS_TUNNEL_PATH,
      headers: { host: host1, origin: `https://${host1}`, cookie, "content-type": "application/json" },
      payload: JSON.stringify({ hostname: "taken.suduo.test" }),
    });
    expect(conflictRes.statusCode).toBe(200);
    expect(conflictRes.json<RemoteAccessTunnelResponse>().conflict).not.toBeNull();
    expect(app.remoteDevices.list(null).activity.some((a) => a.action === "create_tunnel")).toBe(false);

    // 2. 远程关掉：响应先返回（此时 cloudflared 子进程还没立刻被杀），设置与配对已立刻清，操作记录记上，随后进程才停
    const runPidBeforeDisable = fake.invocations().filter((inv) => inv.args.includes("run")).at(-1)!.pid;
    expect(isProcessAlive(runPidBeforeDisable)).toBe(true);
    const remoteDisable = await app.server.inject({
      method: "PUT",
      url: REMOTE_ACCESS_ENABLED_PATH,
      headers: { host: host1, origin: `https://${host1}`, cookie, "content-type": "application/json" },
      payload: JSON.stringify({ enabled: false }),
    });
    expect(remoteDisable.statusCode).toBe(200);
    expect(remoteDisable.json<RemoteAccessState>().status).toBe("off");
    expect(app.remoteDevices.list(null).devices).toEqual([]);
    expect(app.remoteDevices.list(null).activity[0]).toMatchObject({ action: "disable" });
    // 刚收到响应时看护进程尚未被杀，等 300ms 延迟后进程停止
    expect(isProcessAlive(runPidBeforeDisable)).toBe(true);
    await waitFor(() => !isProcessAlive(runPidBeforeDisable));

    // 3. 重新打开后远程改域名：响应先回且记 create_tunnel，随后才重启看护进程
    expect((await local("PUT", REMOTE_ACCESS_ENABLED_PATH, { enabled: true })).status).toBe(200);
    await waitFor(() => app.remoteAccess.snapshot().status === "connected");
    cookie = await pairRemote(host1);
    const runCountBeforeRename = fake.invocations().filter((inv) => inv.args.includes("run")).length;
    const host2 = "two.suduo.test";
    const remoteRename = await app.server.inject({
      method: "POST",
      url: REMOTE_ACCESS_TUNNEL_PATH,
      headers: { host: host1, origin: `https://${host1}`, cookie, "content-type": "application/json" },
      payload: JSON.stringify({ hostname: host2 }),
    });
    expect(remoteRename.statusCode).toBe(200);
    expect(remoteRename.json<RemoteAccessTunnelResponse>().conflict).toBeNull();
    expect(app.remoteDevices.list(null).devices).toEqual([]);
    expect(app.remoteDevices.list(null).activity[0]).toMatchObject({ action: "create_tunnel", detail: host2 });
    expect(fake.invocations().filter((inv) => inv.args.includes("run")).length).toBe(runCountBeforeRename);
    await waitFor(() => fake.invocations().filter((inv) => inv.args.includes("run")).length > runCountBeforeRename);
    await waitFor(() => app.remoteAccess.snapshot().status === "connected");

    // 4. 远程解除绑定（带证书）：响应立刻回 tunnelDeleted: true、本机凭据与配对立刻清、记 unbind；随后才停进程并执行 tunnel delete
    cookie = await pairRemote(host2);
    expect((await local("POST", REMOTE_ACCESS_CLOUDFLARE_LOGIN_PATH)).status).toBe(200);
    await waitFor(() => existsSync(join(dir, "secrets", "cloudflared", "cert.pem")));
    const runPidBeforeUnbind = fake.invocations().filter((inv) => inv.args.includes("run")).at(-1)!.pid;
    expect(isProcessAlive(runPidBeforeUnbind)).toBe(true);
    const remoteUnbind = await app.server.inject({
      method: "DELETE",
      url: REMOTE_ACCESS_CLOUDFLARE_PATH,
      headers: { host: host2, origin: `https://${host2}`, cookie },
    });
    expect(remoteUnbind.statusCode).toBe(200);
    const unbindBody = remoteUnbind.json<RemoteAccessUnbindResponse>();
    expect(unbindBody.tunnelDeleted).toBe(true);
    expect(unbindBody.dnsRecordHostname).toBe(host2);
    expect(unbindBody.state.status).toBe("signed_out");
    expect(existsSync(join(dir, "secrets", "cloudflared", "tunnel.json"))).toBe(false);
    expect(existsSync(join(dir, "secrets", "cloudflared", "cert.pem"))).toBe(false);
    expect(app.remoteDevices.list(null).devices).toEqual([]);
    expect(app.remoteDevices.list(null).activity[0]).toMatchObject({ action: "unbind" });
    expect(isProcessAlive(runPidBeforeUnbind)).toBe(true);
    await waitFor(() => !isProcessAlive(runPidBeforeUnbind));
    await waitFor(() => fake.invocations().filter((inv) => inv.args.includes("delete")).length === 1);
  });
});
