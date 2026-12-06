import { describe, expect, expectTypeOf, it } from "vitest";
import {
  REMOTE_ACCESS_KEY_MAX_LENGTH,
  REMOTE_ACCESS_KEY_MIN_LENGTH,
  REMOTE_ACCESS_KEY_PATH,
  REMOTE_DEVICE_COOKIE,
  REMOTE_DEVICE_COOKIE_MAX_AGE_SECONDS,
  REMOTE_KEY_LOGIN_PATH,
  REMOTE_PAIRING_CODE_TTL_MS,
  REMOTE_PAIR_PATH,
  normalizeRemoteAccessKey,
  validateRemoteAccessKey,
  type ErrorCode,
  type RemoteAccessAction,
  type RemoteAccessActivity,
  type RemoteAccessKeyActionRequest,
  type RemoteAccessKeyState,
  type RemoteDevicePairedBy,
  type RemoteDeviceView,
  type RemoteDevicesResponse,
  type RemotePairingCodeResponse,
} from "../src/index.js";

describe("远程访问设备契约", () => {
  it("导出远程设备常量与错误码", () => {
    expect(REMOTE_DEVICE_COOKIE).toBe("suduo_device");
    expect(REMOTE_PAIR_PATH).toBe("/auth/pair");
    expect(REMOTE_KEY_LOGIN_PATH).toBe("/auth/key");
    expect(REMOTE_ACCESS_KEY_PATH).toBe("/api/v1/remote-access/key");
    expect(REMOTE_PAIRING_CODE_TTL_MS).toBe(5 * 60_000);
    expect(REMOTE_DEVICE_COOKIE_MAX_AGE_SECONDS).toBe(34_560_000);
    expect(REMOTE_ACCESS_KEY_MIN_LENGTH).toBe(6);
    expect(REMOTE_ACCESS_KEY_MAX_LENGTH).toBe(64);

    const required: ErrorCode = "REMOTE_DEVICE_REQUIRED";
    const notConnected: ErrorCode = "REMOTE_ACCESS_NOT_CONNECTED";
    expect(required).toBe("REMOTE_DEVICE_REQUIRED");
    expect(notConnected).toBe("REMOTE_ACCESS_NOT_CONNECTED");
  });

  it("保持远程设备与操作记录类型结构", () => {
    expectTypeOf<RemoteDevicePairedBy>().toEqualTypeOf<
      { kind: "local" } | { kind: "key" } | { kind: "device"; deviceId: string; name: string }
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
      | "install_cloudflared"
      | "key_login"
      | "key_regenerate"
      | "key_set"
      | "key_enable"
      | "key_disable"
      | "key_unpause"
      | "key_login_paused"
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
    expectTypeOf<RemoteAccessKeyState>().toEqualTypeOf<{
      key: string;
      custom: boolean;
      enabled: boolean;
      paused: { until: string } | null;
    }>();
    expectTypeOf<RemoteAccessKeyActionRequest>().toEqualTypeOf<
      | { action: "regenerate" }
      | { action: "set"; key: string }
      | { action: "enable" }
      | { action: "disable" }
      | { action: "unpause" }
    >();
  });

  it("规整与校验访问密钥", () => {
    expect(normalizeRemoteAccessKey("  ab 12\tcd ")).toBe("AB12CD");
    expect(validateRemoteAccessKey("ab12")).toEqual({ ok: false, reason: "too_short" });
    expect(validateRemoteAccessKey("a1".repeat(33))).toEqual({ ok: false, reason: "too_long" });
    expect(validateRemoteAccessKey("ABCDEF")).toEqual({ ok: false, reason: "need_letter_and_digit" });
    expect(validateRemoteAccessKey("123456")).toEqual({ ok: false, reason: "need_letter_and_digit" });
    expect(validateRemoteAccessKey("  ab 12 cd ")).toEqual({ ok: true, key: "AB12CD" });
  });
});
