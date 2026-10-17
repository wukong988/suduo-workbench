import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * 测试用的本地假 Lark（需求看板接入 Lark X2，技术设计第五节「集成（本机，假 Lark 服务）」）：
 * 设备授权、令牌（设备码与续期，refresh token 单次有效、每次换新）、撤销、user_info、头像与一个开放接口。
 * 默认行为照真实接口的形状写；每个端点都可以用 `on(...)` 覆盖。测试从不访问真实的 Lark。
 */
export interface FakeRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: string;
  /** 表单或 JSON 解析后的请求体。 */
  fields: Record<string, string>;
}

export interface FakeReply {
  status?: number;
  json?: unknown;
  raw?: string;
  bytes?: Buffer;
  headers?: Record<string, string>;
  /** 直接断开连接（模拟网络错误）。 */
  destroy?: boolean;
}

type Handler = (request: FakeRequest) => FakeReply | Promise<FakeReply>;

export const FAKE_APP_ID = "cli_a1b2c3d4e5f6";
export const FAKE_APP_SECRET = "SeCrEt-0123456789abcdef";
export const FAKE_DEVICE_CODE = "dev-code-0123456789abcdef";
export const FAKE_USER_CODE = "KXQPM7TZM";
/** 带特殊字符的授权页链接：必须原样交给前端（K16）。 */
export const FAKE_VERIFICATION_URI = "https://accounts.lark.test/oauth/v1/device/verify?flow_id=Ab%2Fc%3D&user_code=KXQPM7TZM";
/** 1x1 PNG。 */
export const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
  "hex",
);

export class FakeLark {
  readonly requests: FakeRequest[] = [];
  readonly revoked: string[] = [];
  /** 发出去、还能用的 refresh token；用过一次就作废（K17）。 */
  readonly liveRefresh = new Set<string>();
  readonly liveAccess = new Set<string>();
  /** 设备码接下来几次轮询的结果（用完后发令牌）。 */
  devicePolls: FakeReply[] = [];
  /** 发令牌时的 scope。 */
  scope = "offline_access bitable:app docx:document:readonly";
  accessExpiresIn = 7_200;
  refreshExpiresIn: number | null = 604_800;
  userName = "Sue";
  openId = "ou_0123456789";
  private counter = 0;
  private readonly handlers = new Map<string, Handler>();
  private server: Server | null = null;
  base = "";

  on(route: string, handler: Handler): void {
    this.handlers.set(route, handler);
  }

  off(route: string): void {
    this.handlers.delete(route);
  }

  count(route: string): number {
    return this.requests.filter((request) => `${request.method} ${request.path}` === route).length;
  }

  /** 发一对新令牌（登录或续期）。 */
  issue(prefix = "u"): { access_token: string; refresh_token: string; expires_in: number; refresh_token_expires_in?: number; scope: string; token_type: string } {
    this.counter += 1;
    const access = `${prefix}-access-${String(this.counter).padStart(4, "0")}-aaaaaaaaaaaaaaaa`;
    const refresh = `ur-refresh-${String(this.counter).padStart(4, "0")}-bbbbbbbbbbbbbbbb`;
    this.liveAccess.add(access);
    this.liveRefresh.add(refresh);
    return {
      access_token: access,
      refresh_token: refresh,
      expires_in: this.accessExpiresIn,
      ...(this.refreshExpiresIn === null ? {} : { refresh_token_expires_in: this.refreshExpiresIn }),
      scope: this.scope,
      token_type: "Bearer",
    };
  }

  async start(): Promise<this> {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        void (async () => {
          const body = Buffer.concat(chunks).toString("utf8");
          const url = new URL(request.url ?? "/", "http://fake");
          const recorded: FakeRequest = {
            method: request.method ?? "GET",
            path: url.pathname,
            headers: request.headers,
            body,
            fields: parseFields(request.headers["content-type"], body),
          };
          this.requests.push(recorded);
          const route = `${recorded.method} ${recorded.path}`;
          const handler = this.handlers.get(route) ?? ((value: FakeRequest) => this.defaultReply(value));
          const reply = await handler(recorded);
          if (reply.destroy === true) {
            request.socket.destroy();
            return;
          }
          const headers = { ...(reply.bytes === undefined ? { "content-type": "application/json" } : {}), ...reply.headers };
          response.writeHead(reply.status ?? 200, headers);
          response.end(reply.bytes ?? reply.raw ?? JSON.stringify(reply.json ?? {}));
        })();
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.base = `http://127.0.0.1:${String((this.server!.address() as AddressInfo).port)}`;
    return this;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private defaultReply(request: FakeRequest): FakeReply {
    switch (`${request.method} ${request.path}`) {
      case "POST /oauth/v1/device_authorization":
        return {
          json: {
            device_code: FAKE_DEVICE_CODE,
            user_code: FAKE_USER_CODE,
            verification_uri: "https://accounts.lark.test/oauth/v1/device/verify",
            verification_uri_complete: FAKE_VERIFICATION_URI,
            expires_in: 600,
            interval: 5,
            message: "use the verification uri as is",
          },
        };
      case "POST /oauth/v3/token": {
        if (request.fields["grant_type"] === "urn:ietf:params:oauth:grant-type:device_code") {
          const next = this.devicePolls.shift();
          return next ?? { json: { code: 0, ...this.issue() } };
        }
        if (request.fields["grant_type"] === "refresh_token") {
          const token = request.fields["refresh_token"] ?? "";
          if (!this.liveRefresh.has(token)) return { status: 400, json: { code: 20073, error: "invalid_grant", error_description: "refresh token already used" } };
          this.liveRefresh.delete(token);
          return { json: { code: 0, ...this.issue() } };
        }
        return { status: 400, json: { error: "unsupported_grant_type" } };
      }
      case "POST /oauth/v1/revoke": {
        const token = request.fields["token"] ?? "";
        this.revoked.push(token);
        this.liveRefresh.delete(token);
        return { json: { code: 0 } };
      }
      case "GET /open-apis/authen/v1/user_info": {
        const token = (request.headers.authorization ?? "").replace(/^Bearer /u, "");
        if (!this.liveAccess.has(token)) return { status: 401, json: { code: 99991668, msg: "Invalid access token for authorization" } };
        return {
          json: {
            code: 0,
            data: {
              name: this.userName,
              en_name: "Sue",
              avatar_url: "https://avatar.lark.test/big.png",
              avatar_thumb: "https://avatar.lark.test/thumb.png",
              open_id: this.openId,
              union_id: "on_0123456789",
              tenant_key: "tenant-1",
            },
          },
        };
      }
      case "GET /thumb.png":
        return { bytes: PNG, headers: { "content-type": "image/png" } };
      case "GET /open-apis/test/thing": {
        const token = (request.headers.authorization ?? "").replace(/^Bearer /u, "");
        if (!this.liveAccess.has(token)) return { status: 401, json: { code: 99991668, msg: "Invalid access token for authorization" } };
        return { json: { code: 0, msg: "success", data: { ok: true } } };
      }
      default:
        return { status: 404, json: { code: 404, msg: "not found" } };
    }
  }
}

function parseFields(contentType: string | undefined, body: string): Record<string, string> {
  if (contentType?.startsWith("application/x-www-form-urlencoded") === true) return Object.fromEntries(new URLSearchParams(body));
  if (contentType?.startsWith("application/json") === true) {
    try {
      const value = JSON.parse(body) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, String(entry)]));
    } catch {
      return {};
    }
  }
  return {};
}

/** 把头像地址（https://avatar.lark.test/…）指到假服务上；其余原样。 */
export function fakeFetch(fake: FakeLark): typeof fetch {
  return (input, init) => {
    const url = String(input).replace("https://avatar.lark.test", fake.base);
    return fetch(url, init);
  };
}
