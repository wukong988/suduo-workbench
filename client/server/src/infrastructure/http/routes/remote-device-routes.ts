import type { FastifyInstance } from "fastify";
import {
  REMOTE_ACCESS_KEY_PATH,
  REMOTE_PAIR_PATH,
  type RemoteAccessKeyState,
  type RemoteDevicePairedBy,
  type RemoteDevicesResponse,
  type RemotePairingCodeResponse,
} from "@suduo/client-contracts";
import { ApiError } from "../../../application/api-error.js";
import type { RemoteAccessKeyService } from "../../../application/remote-access/remote-access-key.js";
import type { RemoteDeviceService } from "../../../application/remote-access/remote-devices.js";
import { normalizeRemoteHost } from "../loopback-guard.js";

export interface RemoteDeviceRouteDependencies {
  remoteDevices: RemoteDeviceService;
  remoteHost: () => string | null;
  remoteAccessKey?: RemoteAccessKeyService;
}

/** 远程访问设备配对、访问密钥与管理路由（本机和已配对远程设备均可调用）。 */
export function registerRemoteDeviceRoutes(
  server: FastifyInstance,
  dependencies: RemoteDeviceRouteDependencies,
): void {
  server.post("/api/v1/remote-access/pairing-codes", async (request, reply) => {
    const host = normalizeRemoteHost(dependencies.remoteHost());
    if (host === null) {
      throw new ApiError(
        400,
        "REMOTE_ACCESS_NOT_CONNECTED",
        (t) => t.http.remoteAccessNotConnected,
      );
    }
    const pairedBy: RemoteDevicePairedBy =
      request.remoteDevice !== null
        ? { kind: "device", deviceId: request.remoteDevice.id, name: request.remoteDevice.name }
        : { kind: "local" };
    const { code, expiresAt } = dependencies.remoteDevices.mintPairingCode(pairedBy);
    const body: RemotePairingCodeResponse = {
      url: `https://${host}${REMOTE_PAIR_PATH}?code=${encodeURIComponent(code)}`,
      expiresAt,
    };
    return reply.header("Cache-Control", "no-store").send(body);
  });

  server.get("/api/v1/remote-access/devices", async (request, reply) => {
    const body: RemoteDevicesResponse = dependencies.remoteDevices.list(
      request.remoteDevice?.id ?? null,
    );
    return reply.header("Cache-Control", "no-store").send(body);
  });

  server.delete<{ Params: { id: string } }>(
    "/api/v1/remote-access/devices/:id",
    async (request, reply) => {
      const actor: RemoteDevicePairedBy =
        request.remoteDevice !== null
          ? { kind: "device", deviceId: request.remoteDevice.id, name: request.remoteDevice.name }
          : { kind: "local" };
      dependencies.remoteDevices.remove(request.params.id, actor);
      return reply.code(204).send();
    },
  );

  if (dependencies.remoteAccessKey !== undefined) {
    const remoteAccessKey = dependencies.remoteAccessKey;
    server.get(REMOTE_ACCESS_KEY_PATH, async (_request, reply) => {
      const body: RemoteAccessKeyState = remoteAccessKey.getState();
      return reply.header("Cache-Control", "no-store").send(body);
    });

    server.post(REMOTE_ACCESS_KEY_PATH, async (request, reply) => {
      if (request.body === null || typeof request.body !== "object" || Array.isArray(request.body)) {
        throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
      }
      const body = request.body as Record<string, unknown>;
      const action = body["action"];
      let next: RemoteAccessKeyState;
      switch (action) {
        case "regenerate":
          next = remoteAccessKey.regenerate();
          break;
        case "set":
          if (typeof body["key"] !== "string") {
            throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remoteAccess.keyRequired);
          }
          next = remoteAccessKey.setKey(body["key"]);
          break;
        case "enable":
          next = remoteAccessKey.setEnabled(true);
          break;
        case "disable":
          next = remoteAccessKey.setEnabled(false);
          break;
        case "unpause":
          next = remoteAccessKey.unpause();
          break;
        default:
          throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remoteAccess.keyActionInvalid);
      }
      return reply.header("Cache-Control", "no-store").send(next);
    });
  }
}
