import { describe, expect, expectTypeOf, it } from "vitest";
import {
  REMOTE_ACCESS_CLOUDFLARED_PATH,
  REMOTE_ACCESS_CLOUDFLARE_LOGIN_PATH,
  REMOTE_ACCESS_CLOUDFLARE_PATH,
  REMOTE_ACCESS_ENABLED_PATH,
  REMOTE_ACCESS_ERROR_CODES,
  REMOTE_ACCESS_EVENTS_PATH,
  REMOTE_ACCESS_PATH,
  REMOTE_ACCESS_STATUSES,
  REMOTE_ACCESS_TUNNEL_PATH,
  type ErrorCode,
  type RemoteAccessErrorCode,
  type RemoteAccessState,
  type RemoteAccessStatus,
  type RemoteAccessTunnelRequest,
  type RemoteAccessTunnelResponse,
  type RemoteAccessUnbindResponse,
} from "../src/index.js";

describe("远程访问契约（P1）", () => {
  it("导出全部端点路径常量与状态枚举", () => {
    expect(REMOTE_ACCESS_PATH).toBe("/api/v1/remote-access");
    expect(REMOTE_ACCESS_EVENTS_PATH).toBe("/api/v1/remote-access/events");
    expect(REMOTE_ACCESS_CLOUDFLARED_PATH).toBe("/api/v1/remote-access/cloudflared");
    expect(REMOTE_ACCESS_CLOUDFLARE_LOGIN_PATH).toBe("/api/v1/remote-access/cloudflare/login");
    expect(REMOTE_ACCESS_TUNNEL_PATH).toBe("/api/v1/remote-access/tunnel");
    expect(REMOTE_ACCESS_ENABLED_PATH).toBe("/api/v1/remote-access/enabled");
    expect(REMOTE_ACCESS_CLOUDFLARE_PATH).toBe("/api/v1/remote-access/cloudflare");

    expect(REMOTE_ACCESS_STATUSES).toEqual([
      "not_installed",
      "signed_out",
      "no_tunnel",
      "off",
      "connecting",
      "connected",
      "error",
    ]);
    expect(REMOTE_ACCESS_ERROR_CODES).toContain("REMOTE_ACCESS_LOGIN_REQUIRED");
  });

  it("保持状态与请求响应类型形状", () => {
    expectTypeOf<RemoteAccessStatus>().toEqualTypeOf<
      "not_installed" | "signed_out" | "no_tunnel" | "off" | "connecting" | "connected" | "error"
    >();
    expectTypeOf<RemoteAccessState>().toMatchTypeOf<{
      status: RemoteAccessStatus;
      enabled: boolean;
      hostname: string | null;
      cloudflared: { path: string; version: string } | null;
      login: { url: string; expiresAt: string } | null;
      error: { message: string; recentOutput: string[] } | null;
    }>();
    expectTypeOf<RemoteAccessTunnelRequest>().toEqualTypeOf<{
      hostname: string;
      overwrite?: boolean;
    }>();
    expectTypeOf<RemoteAccessTunnelResponse>().toMatchTypeOf<{
      state: RemoteAccessState;
      conflict: { message: string; records: { type: string; value: string }[] } | null;
    }>();
    expectTypeOf<RemoteAccessUnbindResponse>().toEqualTypeOf<{
      state: RemoteAccessState;
      tunnelDeleted: boolean;
      dnsRecordHostname: string | null;
    }>();
    expectTypeOf<RemoteAccessErrorCode>().toExtend<ErrorCode>();
  });
});
