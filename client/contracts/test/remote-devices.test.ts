import { describe, expect, expectTypeOf, it } from "vitest";
import {
  REMOTE_DEVICE_COOKIE,
  REMOTE_DEVICE_COOKIE_MAX_AGE_SECONDS,
  REMOTE_PAIRING_CODE_TTL_MS,
  REMOTE_PAIR_PATH,
  type ErrorCode,
  type RemoteAccessAction,
  type RemoteAccessActivity,
  type RemoteDevicePairedBy,
  type RemoteDeviceView,
  type RemoteDevicesResponse,
  type RemotePairingCodeResponse,
} from "../src/index.js";

describe("远程访问设备契约", () => {
  it("导出远程设备常量与错误码", () => {
    expect(REMOTE_DEVICE_COOKIE).toBe("suduo_device");
    expect(REMOTE_PAIR_PATH).toBe("/auth/pair");
    expect(REMOTE_PAIRING_CODE_TTL_MS).toBe(5 * 60_000);
    expect(REMOTE_DEVICE_COOKIE_MAX_AGE_SECONDS).toBe(34_560_000);

    const required: ErrorCode = "REMOTE_DEVICE_REQUIRED";
    const notConnected: ErrorCode = "REMOTE_ACCESS_NOT_CONNECTED";
    expect(required).toBe("REMOTE_DEVICE_REQUIRED");
    expect(notConnected).toBe("REMOTE_ACCESS_NOT_CONNECTED");
  });

  it("保持远程设备与操作记录类型结构", () => {
    expectTypeOf<RemoteDevicePairedBy>().toEqualTypeOf<
      { kind: "local" } | { kind: "device"; deviceId: string; name: string }
    >();
    expectTypeOf<RemoteAccessAction>().toEqualTypeOf<
      | "pair_device"
      | "remove_device"
      | "enable"
      | "disable"
      | "login"
      | "create_tunnel"
      | "unbind"
      | "set_cloudflared_path"
    >();
    expectTypeOf<RemoteDevicesResponse>().toEqualTypeOf<{
      devices: RemoteDeviceView[];
      activity: RemoteAccessActivity[];
      currentDeviceId: string | null;
    }>();
    expectTypeOf<RemotePairingCodeResponse>().toEqualTypeOf<{
      url: string;
      expiresAt: string;
    }>();
  });
});
