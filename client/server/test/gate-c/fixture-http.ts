import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * gate-c 假云端（requirements-service-fixture.ts、collab-fixture.ts）共用的 HTTP 小工具。
 * 报错正文与远程服务一致用英文（中英双语 S5 起云端报错是英文）：英文冒烟里原样透出的报错不该带中文。
 */

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** 为夹具里的资源生成有效的 UUID 形状（远程契约要求资源 id 为 UUID）。 */
export function fixtureUuid(sequence: number): string {
  return `10000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
}

/** 非负整数查询参数：没带为 undefined，写错为 null。 */
export function queryInteger(url: URL, name: string): number | undefined | null {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 && String(value) === raw ? value : null;
}

export function remoteUnavailable(response: ServerResponse): void {
  json(response, 503, {
    error: { code: "REMOTE_UNAVAILABLE", message: "Gate C fixture: the remote read model is switched off by the test" },
  });
}

export function notFound(response: ServerResponse): void {
  json(response, 404, { error: { code: "NOT_FOUND", message: "Gate C fixture: resource not found" } });
}

export function validationError(response: ServerResponse): void {
  json(response, 400, { error: { code: "VALIDATION_ERROR", message: "Gate C fixture: invalid parameters" } });
}

/** 类型参数让每个成功响应都按契约 DTO 编译期校验。 */
export function json<T>(response: ServerResponse, status: number, body: T): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

export async function requestJson(request: IncomingMessage): Promise<unknown> {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return body === "" ? {} : JSON.parse(body) as unknown;
}

/** 请求体按对象读（不是对象时给空对象，由各端点按缺字段报参数错）。 */
export async function requestObject(request: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await requestJson(request);
  return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}
