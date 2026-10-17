import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * 测试用的本地假 Lark（需求看板接入 Lark X2，技术设计第五节「集成（本机，假 Lark 服务）」）：
 * 设备授权、令牌（设备码与续期，refresh token 单次有效、每次换新）、撤销、user_info、头像与一个开放接口；
 * X3 起加多维表格（app、tables、fields、views、records/search、records/batch_get）与知识库 get_node，数据放在 `bases` / `wikiNodes` 里。
 * 默认行为照真实接口的形状写（字段名按飞书开放平台文档核对，见 lark-bitable.ts）；每个端点都可以用 `on(...)` 覆盖。测试从不访问真实的 Lark。
 */
export interface FakeRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: string;
  /** 表单或 JSON 解析后的请求体。 */
  fields: Record<string, string>;
  /** 查询参数。 */
  query: URLSearchParams;
}

/** 假多维表格里的字段（与 fields 接口的 items 同形）。 */
export interface FakeField {
  field_id: string;
  field_name: string;
  type: number;
  ui_type?: string;
  is_primary?: boolean;
  property?: { options?: Array<{ id: string; name: string; color: number }> } | null;
}

/** 假多维表格里的行：fields 以字段名为键（与 search / batch_get 同形）。 */
export interface FakeRecord {
  record_id: string;
  fields: Record<string, unknown>;
}

export interface FakeTable {
  table_id: string;
  name: string;
  fields: FakeField[];
  views: Array<{ view_id: string; view_name: string; view_type: string }>;
  records: FakeRecord[];
  /** 按视图筛的行（没有的视图就是全部行）。 */
  viewRecords?: Record<string, string[]>;
  /** batch_get 时没有权限的行（高级权限）。 */
  forbidden?: string[];
}

export interface FakeBase {
  name: string;
  tables: FakeTable[];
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
  /** 多维表格（app_token → 内容）。 */
  readonly bases = new Map<string, FakeBase>();
  /** 知识库节点（token → 实际的文档）。 */
  readonly wikiNodes = new Map<string, { obj_type: string; obj_token: string; title: string }>();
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
            query: url.searchParams,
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
      case "GET /open-apis/wiki/v2/spaces/get_node": {
        if (!this.authorized(request)) return { status: 401, json: { code: 99991668, msg: "Invalid access token for authorization" } };
        const node = this.wikiNodes.get(request.query.get("token") ?? "");
        if (node === undefined) return { status: 400, json: { code: 131005, msg: "node not found" } };
        return { json: { code: 0, msg: "success", data: { node: { ...node, node_token: request.query.get("token"), space_id: "space-1", obj_edit_time: "1700000000" } } } };
      }
      default: {
        const bitable = this.bitableReply(request);
        if (bitable !== null) return bitable;
        return { status: 404, json: { code: 404, msg: "not found" } };
      }
    }
  }

  private authorized(request: FakeRequest): boolean {
    return this.liveAccess.has((request.headers.authorization ?? "").replace(/^Bearer /u, ""));
  }

  /** 多维表格接口（app、tables、fields、views、records/search、records/batch_get），按 `bases` 里的数据回。 */
  private bitableReply(request: FakeRequest): FakeReply | null {
    const match = /^\/open-apis\/bitable\/v1\/apps\/([^/]+)(?:\/tables(?:\/([^/]+)\/(fields|views|records\/search|records\/batch_get))?)?$/u.exec(request.path);
    if (match === null) return null;
    if (!this.authorized(request)) return { status: 401, json: { code: 99991668, msg: "Invalid access token for authorization" } };
    const [, appToken, tableId, part] = match;
    const base = this.bases.get(decodeURIComponent(appToken!));
    if (base === undefined) return { json: { code: 1254040, msg: "BaseTokenNotFound" } };
    const path = request.path;
    if (request.method === "GET" && tableId === undefined && !path.endsWith("/tables")) {
      return { json: { code: 0, msg: "success", data: { app: { app_token: appToken, name: base.name, revision: 1, is_advanced: false, time_zone: "Asia/Shanghai" } } } };
    }
    if (request.method === "GET" && tableId === undefined) {
      return ok(page(base.tables.map((table) => ({ table_id: table.table_id, revision: 1, name: table.name })), request.query));
    }
    const table = base.tables.find((candidate) => candidate.table_id === decodeURIComponent(tableId!));
    if (table === undefined) return { json: { code: 1254041, msg: "TableIdNotFound" } };
    if (part === "fields" && request.method === "GET") return ok(page(table.fields, request.query));
    if (part === "views" && request.method === "GET") return ok(page(table.views.map((view) => ({ ...view, view_public_level: "Public" })), request.query));
    const body = parseJson(request.body);
    if (part === "records/search" && request.method === "POST") {
      const viewId = typeof body["view_id"] === "string" ? body["view_id"] : null;
      let rows = table.records;
      if (viewId !== null) {
        if (!table.views.some((view) => view.view_id === viewId)) return { json: { code: 1254042, msg: "ViewIdNotFound" } };
        const ids = table.viewRecords?.[viewId];
        if (ids !== undefined) rows = ids.map((id) => table.records.find((record) => record.record_id === id)!).filter(Boolean);
      }
      const withAuto = body["automatic_fields"] === true;
      return ok(
        page(
          rows.map((record) => ({
            record_id: record.record_id,
            fields: record.fields,
            ...(withAuto ? { created_time: 1_700_000_000_000, last_modified_time: 1_700_000_100_000 } : {}),
          })),
          request.query,
          500,
        ),
      );
    }
    if (part === "records/batch_get" && request.method === "POST") {
      const ids = Array.isArray(body["record_ids"]) ? (body["record_ids"] as string[]) : [];
      const forbidden = ids.filter((id) => table.forbidden?.includes(id) === true);
      const found = table.records.filter((record) => ids.includes(record.record_id) && !forbidden.includes(record.record_id));
      const absent = ids.filter((id) => !forbidden.includes(id) && !found.some((record) => record.record_id === id));
      return ok({
        records: found.map((record) => ({
          record_id: record.record_id,
          fields: record.fields,
          ...(body["with_shared_url"] === true ? { shared_url: `https://example.larksuite.com/record/${record.record_id}` } : {}),
        })),
        absent_record_ids: absent,
        forbidden_record_ids: forbidden,
      });
    }
    return { status: 404, json: { code: 404, msg: "not found" } };
  }
}

function ok(data: unknown): FakeReply {
  return { json: { code: 0, msg: "success", data } };
}

/** 分页：page_token 是起始下标。 */
function page<T>(items: readonly T[], query: URLSearchParams, max = 100): { items: T[]; has_more: boolean; page_token?: string; total: number } {
  const size = Math.min(Number(query.get("page_size") ?? "20") || 20, max);
  const start = Number(query.get("page_token") ?? "0") || 0;
  const slice = items.slice(start, start + size);
  const more = start + size < items.length;
  return { items: slice, has_more: more, ...(more ? { page_token: String(start + size) } : {}), total: items.length };
}

function parseJson(body: string): Record<string, unknown> {
  try {
    const value = JSON.parse(body) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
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
