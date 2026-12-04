import type { FastifyInstance, FastifyRequest } from "fastify";
import type {
  PushSubscriptionResponse,
  PushTestResponse,
  PushVapidPublicKeyResponse,
  UpsertPushSubscriptionRequest,
} from "@suduo/client-contracts";
import { ApiError } from "../../../application/api-error.js";
import type { PushService } from "../../../application/push/push-service.js";
import type { RemoteDeviceIdentity } from "../../../application/remote-access/remote-devices.js";

export interface PushRouteDependencies {
  push?: PushService;
}

/**
 * 网页推送路由（技术设计 7.2）：
 * 只认远程配对设备（`request.remoteDevice`）；本机调用统一回 400 说明「推送只给配对的远程设备」。
 */
export function registerPushRoutes(
  server: FastifyInstance,
  dependencies: PushRouteDependencies,
): void {
  if (dependencies.push === undefined) return;
  const push = dependencies.push;

  server.get("/api/v1/push/vapid-public-key", async (request, reply) => {
    requireRemoteDevice(request);
    const body: PushVapidPublicKeyResponse = {
      publicKey: push.vapidPublicKey(),
    };
    return reply.header("Cache-Control", "no-store").send(body);
  });

  server.put<{ Body: unknown }>("/api/v1/push/subscription", async (request, reply) => {
    const device = requireRemoteDevice(request);
    const payload = parseUpsertBody(request.body);
    const body: PushSubscriptionResponse = push.upsertSubscription(device.id, payload);
    return reply.header("Cache-Control", "no-store").send(body);
  });

  server.delete("/api/v1/push/subscription", async (request, reply) => {
    const device = requireRemoteDevice(request);
    push.removeSubscription(device.id);
    return reply.code(204).send();
  });

  server.post("/api/v1/push/test", async (request, reply) => {
    const device = requireRemoteDevice(request);
    const body: PushTestResponse = await push.sendTest(device.id, request.locale);
    return reply.header("Cache-Control", "no-store").send(body);
  });
}

function requireRemoteDevice(request: FastifyRequest): RemoteDeviceIdentity {
  if (request.remoteDevice === null) {
    throw new ApiError(400, "PUSH_REMOTE_DEVICE_ONLY", (t) => t.http.pushRemoteDeviceOnly);
  }
  return request.remoteDevice;
}

function parseUpsertBody(raw: unknown): UpsertPushSubscriptionRequest {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
  }
  const obj = raw as Record<string, unknown>;
  const endpoint = obj["endpoint"];
  const keysRaw = obj["keys"];
  if (typeof endpoint !== "string") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.pushInvalidEndpoint);
  }
  if (keysRaw === null || typeof keysRaw !== "object" || Array.isArray(keysRaw)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.pushInvalidKeys);
  }
  const keysObj = keysRaw as Record<string, unknown>;
  if (typeof keysObj["p256dh"] !== "string" || typeof keysObj["auth"] !== "string") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.pushInvalidKeys);
  }
  const prefsRaw = obj["prefs"];
  if (prefsRaw !== undefined && (prefsRaw === null || typeof prefsRaw !== "object" || Array.isArray(prefsRaw))) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
  }
  const parsed: UpsertPushSubscriptionRequest = {
    endpoint,
    keys: {
      p256dh: keysObj["p256dh"],
      auth: keysObj["auth"],
    },
  };
  if (prefsRaw !== undefined) {
    parsed.prefs = prefsRaw as NonNullable<UpsertPushSubscriptionRequest["prefs"]>;
  }
  return parsed;
}
