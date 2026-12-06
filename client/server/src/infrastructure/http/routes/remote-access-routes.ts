import { once } from "node:events";
import type { ServerResponse } from "node:http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  REMOTE_ACCESS_CLOUDFLARED_INSTALL_PATH,
  REMOTE_ACCESS_CLOUDFLARED_PATH,
  REMOTE_ACCESS_CLOUDFLARE_LOGIN_PATH,
  REMOTE_ACCESS_CLOUDFLARE_PATH,
  REMOTE_ACCESS_ENABLED_PATH,
  REMOTE_ACCESS_EVENTS_PATH,
  REMOTE_ACCESS_PATH,
  REMOTE_ACCESS_TUNNEL_PATH,
  type RemoteAccessLoginResponse,
  type RemoteAccessState,
  type RemoteAccessTunnelRequest,
  type RemoteAccessTunnelResponse,
  type RemoteAccessUnbindResponse,
} from "@suduo/client-contracts";
import { ApiError } from "../../../application/api-error.js";
import { formatSseHeartbeat } from "../../../application/event-stream.js";
import type {
  RemoteAccessDeferOptions,
  RemoteAccessService,
} from "../../../application/remote-access/remote-access-service.js";
import type { RemoteDeviceService } from "../../../application/remote-access/remote-devices.js";

/** 远程发起关掉 / 改域名 / 解除绑定时，等响应发出后再断隧道的宽限时间。 */
const REMOTE_TUNNEL_DEFER_MS = 300;

export interface RemoteAccessRouteDependencies {
  /** 远程访问隧道管理服务；optional 保持旧 HTTP 测试工厂兼容。 */
  remoteAccess?: RemoteAccessService;
  /** 远程设备服务：远程管理操作的记录也从事件流推出去（桌面外壳据此弹通知）。 */
  remoteDevices?: RemoteDeviceService;
  sseHeartbeatMs?: number;
  activity?: { retainStream(): () => void };
}

/** 远程访问（P1 隧道管理）7 个端点；照常经过现有的本机守卫与口令。 */
export function registerRemoteAccessRoutes(
  server: FastifyInstance,
  dependencies: RemoteAccessRouteDependencies,
): void {
  const remoteAccess = dependencies.remoteAccess;
  if (remoteAccess === undefined) {
    return;
  }

  server.get(REMOTE_ACCESS_PATH, async (_request, reply): Promise<RemoteAccessState> => {
    void reply.header("Cache-Control", "no-store");
    return remoteAccess.getState();
  });

  server.get(REMOTE_ACCESS_EVENTS_PATH, async (request, reply) => {
    await remoteAccess.getState();
    const releaseStream = dependencies.activity?.retainStream();
    try {
      await streamRemoteAccessState(
        request,
        reply,
        remoteAccess,
        dependencies.remoteDevices,
        dependencies.sseHeartbeatMs ?? 15_000,
      );
    } finally {
      releaseStream?.();
    }
  });

  server.put(REMOTE_ACCESS_CLOUDFLARED_PATH, async (request): Promise<RemoteAccessState> => {
    const body = requireObject(request.body);
    const pathValue = body["path"];
    if (pathValue !== null && typeof pathValue !== "string") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remoteAccess.cloudflaredPathInvalid);
    }
    return remoteAccess.setCloudflaredPath(pathValue);
  });

  server.post(REMOTE_ACCESS_CLOUDFLARED_INSTALL_PATH, async (): Promise<RemoteAccessState> => remoteAccess.installCloudflaredTool());

  server.post(
    REMOTE_ACCESS_CLOUDFLARE_LOGIN_PATH,
    async (): Promise<RemoteAccessLoginResponse> => remoteAccess.startLogin(),
  );

  server.post(
    REMOTE_ACCESS_TUNNEL_PATH,
    async (request, reply): Promise<RemoteAccessTunnelResponse> => {
      const body = requireObject(request.body);
      const hostname = body["hostname"];
      const overwrite = body["overwrite"];
      if (typeof hostname !== "string") {
        throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remoteAccess.hostnameInvalid);
      }
      if (overwrite !== undefined && typeof overwrite !== "boolean") {
        throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remoteAccess.overwriteInvalid);
      }
      const payload: RemoteAccessTunnelRequest =
        overwrite === undefined ? { hostname } : { hostname, overwrite };
      const result = await remoteAccess.createTunnel(payload, deferAfterResponse(request, reply));
      // 命中已有 DNS 记录冲突时未修改隧道，跳过 onResponse 的远程操作记录与通知。
      if (result.conflict !== null) {
        request.skipRemoteActivity = true;
      }
      return result;
    },
  );

  server.put(REMOTE_ACCESS_ENABLED_PATH, async (request, reply): Promise<RemoteAccessState> => {
    const body = requireObject(request.body);
    const enabled = body["enabled"];
    if (typeof enabled !== "boolean") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remoteAccess.enabledInvalid);
    }
    return remoteAccess.setEnabled(enabled, deferAfterResponse(request, reply));
  });

  server.delete(
    REMOTE_ACCESS_CLOUDFLARE_PATH,
    async (request, reply): Promise<RemoteAccessUnbindResponse> =>
      remoteAccess.unbind(deferAfterResponse(request, reply)),
  );
}

function deferAfterResponse(
  request: FastifyRequest,
  reply: FastifyReply,
): RemoteAccessDeferOptions | undefined {
  if (!request.remote) {
    return undefined;
  }
  return {
    log: request.log,
    deferTunnelWork(work) {
      let scheduled = false;
      const schedule = () => {
        if (scheduled) return;
        scheduled = true;
        const timer = setTimeout(() => {
          void work().catch((error: unknown) => {
            request.log.error(error, "deferred remote access tunnel work failed");
          });
        }, REMOTE_TUNNEL_DEFER_MS);
        timer.unref?.();
      };
      if (reply.raw.writableEnded || reply.raw.destroyed) {
        schedule();
      } else {
        reply.raw.once("finish", schedule);
        reply.raw.once("close", schedule);
      }
    },
  };
}

async function streamRemoteAccessState(
  request: FastifyRequest,
  reply: FastifyReply,
  remoteAccess: RemoteAccessService,
  remoteDevices: RemoteDeviceService | undefined,
  heartbeatMs: number,
): Promise<void> {
  reply.hijack();
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  reply.raw.write("retry: 3000\n\n");

  const abort = new AbortController();
  request.raw.once("close", () => abort.abort());
  reply.raw.once("close", () => abort.abort());
  const unsubscribeClose = remoteAccess.onClose(() => abort.abort());

  const heartbeat = setInterval(() => {
    if (!reply.raw.destroyed) {
      reply.raw.write(formatSseHeartbeat());
    }
  }, heartbeatMs);
  heartbeat.unref();

  // 三种事件：state（状态变了才推）、activity（远程设备做了管理操作）、devices（设备列表变了）。
  const queue = new EventQueue(abort.signal);
  let lastSentJson = JSON.stringify(remoteAccess.snapshot());
  const unsubscribe = remoteAccess.subscribeState((state) => {
    const serialized = JSON.stringify(state);
    if (serialized === lastSentJson) return;
    lastSentJson = serialized;
    queue.push(formatRemoteAccessStateEvent(serialized));
  });
  const unsubscribeActivity =
    remoteDevices?.subscribeActivity((activity) => queue.push(formatRemoteAccessActivityEvent(JSON.stringify(activity)))) ??
    (() => undefined);
  const unsubscribeDevices =
    remoteDevices?.subscribeDevices(() => queue.push(REMOTE_ACCESS_DEVICES_EVENT)) ?? (() => undefined);

  try {
    await writeWithTimeout(reply.raw, formatRemoteAccessStateEvent(lastSentJson));
    while (!abort.signal.aborted) {
      const next = await queue.shift();
      if (next === null) {
        return;
      }
      await writeWithTimeout(reply.raw, next);
    }
  } finally {
    unsubscribe();
    unsubscribeActivity();
    unsubscribeDevices();
    unsubscribeClose();
    queue.close();
    clearInterval(heartbeat);
    abort.abort();
    if (!reply.raw.destroyed) {
      reply.raw.end();
    }
  }
}

export function formatRemoteAccessStateEvent(serializedState: string): string {
  return "event: state\ndata: " + serializedState + "\n\n";
}

/** 设备列表变了（不带内容，页面收到后重取）。 */
export const REMOTE_ACCESS_DEVICES_EVENT = "event: devices\ndata: {}\n\n";

export function formatRemoteAccessActivityEvent(serializedActivity: string): string {
  return "event: activity\ndata: " + serializedActivity + "\n\n";
}

/** 待写出的 SSE 事件（已格式化的文本）。 */
class EventQueue {
  private readonly values: string[] = [];
  private readonly waiters: Array<(value: string | null) => void> = [];
  private closed = false;

  constructor(signal: AbortSignal) {
    if (signal.aborted) {
      this.close();
    } else {
      signal.addEventListener("abort", () => this.close(), { once: true });
    }
  }

  push(chunk: string): void {
    if (this.closed) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(chunk);
      return;
    }
    this.values.push(chunk);
  }

  shift(): Promise<string | null> {
    const chunk = this.values.shift();
    if (chunk !== undefined) {
      return Promise.resolve(chunk);
    }
    if (this.closed) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter(null);
    }
  }
}

async function writeWithTimeout(response: ServerResponse, chunk: string): Promise<void> {
  if (response.write(chunk)) {
    return;
  }
  await Promise.race([
    once(response, "drain"),
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("SSE client blocked for 30 seconds")),
        30_000,
      );
      timer.unref();
    }),
  ]);
}

function requireObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
  }
  return value as Record<string, unknown>;
}
