import type { FastifyInstance } from "fastify";
import type { LarkConnectionDto, LarkLoginStatusDto, LarkLogoutResponse, StartLarkLoginResponse } from "@suduo/client-contracts";
import type { LarkAuth } from "../../../application/lark/lark-auth.js";

export interface LarkRouteDependencies {
  /** Lark 账号（需求看板接入 Lark X2）；optional 保持旧 HTTP 测试工厂兼容。 */
  lark?: Pick<LarkAuth, "connection" | "putApp" | "deleteApp" | "startLogin" | "loginStatus" | "cancelLogin" | "logout">;
}

/**
 * Lark 账号（技术设计第七节「本机」）：连接状态、应用设置、设备授权码登录（开始 / 查进度 / 取消）、退出。
 * 请求体里的 App Secret 不进日志：这里不记请求体；读回只给掩码与是否已保存（ADR-0018）。
 * 写请求照常过全局的本机守卫（只认 loopback Host + 同源 Origin）；不做幂等表（ADR-0004：重复点只是多开一次登录或多退一次）。
 */
export function registerLarkRoutes(server: FastifyInstance, dependencies: LarkRouteDependencies): void {
  const lark = dependencies.lark;
  if (lark === undefined) return;
  server.get("/api/v1/lark/connection", async (_request, reply): Promise<LarkConnectionDto> => {
    void reply.header("Cache-Control", "no-store");
    return lark.connection();
  });
  server.put("/api/v1/lark/app", async (request): Promise<LarkConnectionDto> => lark.putApp(request.body));
  server.delete("/api/v1/lark/app", async (): Promise<LarkLogoutResponse> => lark.deleteApp());
  server.post("/api/v1/lark/login", async (request): Promise<StartLarkLoginResponse> => lark.startLogin(request.body ?? {}));
  server.get<{ Params: { loginId: string } }>("/api/v1/lark/login/:loginId", async (request): Promise<LarkLoginStatusDto> =>
    lark.loginStatus(request.params.loginId),
  );
  server.post<{ Params: { loginId: string } }>("/api/v1/lark/login/:loginId/cancel", async (request): Promise<LarkLoginStatusDto> =>
    lark.cancelLogin(request.params.loginId),
  );
  server.post("/api/v1/lark/logout", async (): Promise<LarkLogoutResponse> => lark.logout());
}
