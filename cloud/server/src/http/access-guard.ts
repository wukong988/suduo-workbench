import { Readable } from "node:stream";
import type { FastifyInstance, FastifyRequest, RouteOptions } from "fastify";
import {
  PROJECT_LOCATORS,
  locatorNotFoundCode,
  type ProjectRouteAccess,
  type RequestAccess,
  type RouteAccess,
} from "../application/access/route-access.js";
import { ApplicationError } from "../application/errors.js";
import { projectAdminRequired } from "../application/project-member-service.js";
import type { ProjectAccessRepository } from "../infrastructure/project-access-repository.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /** 访问声明（技术设计 K1）：每个 `/v2` 路由必须有，没有即启动失败。 */
    access?: RouteAccess;
  }
  interface FastifyRequest {
    /** 访问守卫判断后的结果：所属项目与请求人的角色。守卫之前（onRequest）为 null。 */
    access: RequestAccess | null;
  }
  interface FastifyInstance {
    /** 全部 `/v2` 路由的访问声明（测试据此逐个路由验证）。 */
    readonly routeAccess: readonly DeclaredRouteAccess[];
  }
}

export interface DeclaredRouteAccess {
  method: string;
  url: string;
  access: RouteAccess;
}

const NO_PROJECT: RequestAccess = { projectId: null, role: null };

/** 与 ajv 的 uuid 格式同口径（不收 urn 前缀）：不像 uuid 的交给参数校验报 400，不去查库。 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * 项目成员守卫（技术设计 K1–K4，ADR-0024）：
 * - `onRoute`：`/v2` 路由没有 `config.access` 即抛错（启动失败）；属于项目的路由，定位参数必须按 uuid 校验。
 * - `onRequest`（在 server.ts）：`public` 之外都要登录。
 * - `preValidation`：按声明查到所属项目与请求人的角色——查不到或不是成员按资源原有的「不存在」回应（404，不暴露存在）；
 *   要管理员而请求人只是成员 → 403 `PROJECT_ADMIN_REQUIRED`。放在参数与请求体校验之前：非成员不管带什么请求体都是 404。
 * - `preHandler`：兜底，属于项目的路由走到这里还没有判断结果的一律 404。
 * 每次请求都查库（主键查询），移除、改角色立即生效（K4）。
 */
export function installAccessGuard(server: FastifyInstance, repository: ProjectAccessRepository): void {
  const declared: DeclaredRouteAccess[] = [];
  server.decorate("routeAccess", declared);
  server.decorateRequest("access", null);

  server.addHook("onRoute", (route) => {
    if (!route.url.startsWith("/v2")) return;
    const methods = [route.method].flat();
    const access = route.config?.access;
    if (access === undefined) {
      // 开发期错误（启动即失败），不进界面。
      throw new Error(`Route ${methods.join(",")} ${route.url} has no access declaration (config.access)`);
    }
    if (typeof access === "object") assertLocatorParamValidated(route, access);
    for (const method of methods) {
      // Fastify 给每个 GET 自动加的 HEAD 与 GET 同一份声明，不单列。
      if (method !== "HEAD") declared.push({ method, url: route.url, access });
    }
  });

  server.addHook("preValidation", async (request) => {
    normalizeUuidParams(request);
    const access = request.routeOptions.config.access;
    if (access === undefined || typeof access === "string") {
      request.access = NO_PROJECT;
      return;
    }
    try {
      request.access = await resolveProjectAccess(request, access, repository);
    } catch (error) {
      // 上传类路由的请求体是还没读的流：拒绝时放掉，不让连接卡住。
      if (request.body instanceof Readable) request.body.resume();
      throw error;
    }
  });

  server.addHook("preHandler", async (request) => {
    const access = request.routeOptions.config.access;
    if (typeof access === "object" && (request.access === null || request.access.projectId === null)) {
      throw locatorNotFound(access);
    }
  });
}

/**
 * 路径里的 uuid 一律规整成小写（库里的 uuid 是小写）：处理函数拿路径参数发事件、比身份时与库里、令牌里的 id 同形，
 * 不会因为调用方写了大写就对不上（实时事件按项目 id 过滤、「移除的是不是自己」的判断）。
 */
function normalizeUuidParams(request: FastifyRequest): void {
  const params = request.params as Record<string, unknown> | undefined;
  if (params === undefined || params === null) return;
  for (const [name, value] of Object.entries(params)) {
    if (typeof value === "string" && UUID.test(value)) params[name] = value.toLowerCase();
  }
}

async function resolveProjectAccess(
  request: FastifyRequest,
  access: ProjectRouteAccess,
  repository: ProjectAccessRepository,
): Promise<RequestAccess | null> {
  const locator = PROJECT_LOCATORS[access.project];
  const resourceId = (request.params as Record<string, unknown> | undefined)?.[locator.param];
  // 不像 uuid：交给参数校验报 400（启动时已确认这个参数按 uuid 校验）；万一没被拦下，preHandler 兜底 404。
  if (typeof resourceId !== "string" || !UUID.test(resourceId)) return null;
  const userId = request.user.sub;
  const resolved = await repository.resolve(access.project, resourceId, userId);
  const missing = () => locatorNotFound(access);
  if (resolved === null) throw missing();
  if (resolved.role === null) {
    if (access.agentOwner === true && resolved.agentOwnerId === userId) return { projectId: resolved.projectId, role: null };
    throw missing();
  }
  if (access.role === "admin" && resolved.role !== "admin") throw projectAdminRequired();
  return { projectId: resolved.projectId, role: resolved.role };
}

/** 查不到或不是成员：与这个资源原有的「不存在」完全相同（K3）。 */
function locatorNotFound(access: ProjectRouteAccess): ApplicationError {
  return new ApplicationError(404, locatorNotFoundCode(access.project), `${access.notFound ?? PROJECT_LOCATORS[access.project].label} not found`);
}

/** 定位参数必须在路径参数的 schema 里按 uuid 校验：守卫遇到不像 uuid 的值时交给校验报 400，不能漏过去。 */
function assertLocatorParamValidated(route: RouteOptions, access: ProjectRouteAccess): void {
  const param = PROJECT_LOCATORS[access.project].param;
  const params = route.schema?.params as { properties?: Record<string, { format?: string }> } | undefined;
  if (params?.properties?.[param]?.format !== "uuid") {
    throw new Error(`Route ${String(route.method)} ${route.url} locates its project by ${access.project}, but path param ${param} is not validated as a uuid`);
  }
  if (
    access.agentOwner === true &&
    access.project !== "agentRun" &&
    access.project !== "agentShare" &&
    access.project !== "sessionShare"
  ) {
    throw new Error(`Route ${String(route.method)} ${route.url}: agentOwner only applies to agentRun / agentShare / sessionShare`);
  }
}

/** 处理函数取守卫的结果（属于项目的路由才有项目）。 */
export function projectAccess(request: FastifyRequest): RequestAccess & { projectId: string } {
  const access = request.access;
  if (access === null || access.projectId === null) throw new Error("This route is not declared with a project access rule");
  return { projectId: access.projectId, role: access.role };
}
