import type { IncomingHttpHeaders } from "node:http";
import type { OpsTransportDto } from "@suduo/cloud-contracts";
import type { FastifyRequest } from "fastify";
import { ApplicationError } from "../errors.js";

/**
 * 涉及运维凭据的接口只走加密链路（技术设计 K13、需求 D9 / R10）：凭据在明文链路上被截获不可逆（ADR-0004 红线）。
 *
 * 判定 `isSecureTransport`（以下任一）：
 * 1. 连接本身是 TLS；
 * 2. `X-Forwarded-Proto` 首个值为 https（没有它时看 RFC 7239 `Forwarded` 首段的 `proto`）——反向代理终结了 TLS。
 * 不认「直连回环地址」：nginx 缺省的 proxy_pass、frp / socat / ssh -R 之类的中转都不加代理头，同机的明文中转看起来与本机直连一样。
 * 代理头可以被客户端伪造，但伪造只害伪造者自己：这条防的是明文链路被窃听，不是防请求人。
 *
 * 部署方确实要用 HTTP 时（内网、本地开发与测试），设 `REQUIREMENTS_OPS_ALLOW_HTTP=true` 显式放开；
 * 界面据 `GET /v2/ops/transport` 持续警示。
 */

export interface TransportFacts {
  /** 连接本身是 TLS。 */
  encrypted: boolean;
  headers: IncomingHttpHeaders;
}

export function isSecureTransport(facts: TransportFacts): boolean {
  return facts.encrypted || firstForwardedProto(facts.headers) === "https";
}

/** `X-Forwarded-Proto` 的首个值；没有时取 `Forwarded` 首段的 proto；都没有为 null。小写。 */
function firstForwardedProto(headers: IncomingHttpHeaders): string | null {
  const xForwarded = firstHeader(headers["x-forwarded-proto"]);
  if (xForwarded !== undefined) {
    const value = xForwarded.split(",")[0]?.trim().toLowerCase();
    if (value !== undefined && value !== "") return value;
  }
  const forwarded = firstHeader(headers["forwarded"]);
  if (forwarded !== undefined) {
    const firstElement = forwarded.split(",")[0] ?? "";
    for (const pair of firstElement.split(";")) {
      const [name, raw] = pair.split("=", 2);
      if (name?.trim().toLowerCase() === "proto" && raw !== undefined) {
        const value = raw.trim().replace(/^"(.*)"$/u, "$1").toLowerCase();
        if (value !== "") return value;
      }
    }
  }
  return null;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function transportFacts(request: FastifyRequest): TransportFacts {
  const socket = request.raw.socket as { encrypted?: unknown } | undefined;
  return { encrypted: socket?.encrypted === true, headers: request.headers };
}

export function opsInsecureTransport(): ApplicationError {
  return new ApplicationError(
    403,
    "OPS_INSECURE_TRANSPORT",
    "This server is not using HTTPS, so ops account credentials are unavailable. Ask whoever runs it to set up HTTPS, or to allow HTTP explicitly in the server configuration",
  );
}

/** 按请求判断能不能收发运维凭据（加密链路，或部署方显式放开了 HTTP）。 */
export class OpsTransportPolicy {
  constructor(private readonly allowHttp: boolean) {}

  describe(request: FastifyRequest): OpsTransportDto {
    return { secure: isSecureTransport(transportFacts(request)), allowHttp: this.allowHttp };
  }

  allows(request: FastifyRequest): boolean {
    return this.allowHttp || isSecureTransport(transportFacts(request));
  }
}
