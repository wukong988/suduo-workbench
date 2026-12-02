import type { ProjectRole, RequirementsV2ErrorCode } from "@suduo/cloud-contracts";

/**
 * 路由的访问声明（项目成员与角色，技术设计 K1 / K2，ADR-0024）。
 *
 * 每个 `/v2` 路由在注册时用 `config.access` 声明：怎么找到所属项目、要成员还是管理员；或者不属于任何项目。
 * 统一的前置钩子按声明执行（见 `http/access-guard.ts`），启动时检查所有 `/v2` 路由都声明了。
 */

/** 一种定位方式：路径参数、查不到时报的资源名，以及（有专用错误码的资源）查不到时的错误码。 */
interface ProjectLocatorDefinition {
  param: string;
  label: string;
  /** 查不到 / 不是成员时的错误码；缺省 `NOT_FOUND`。 */
  code?: RequirementsV2ErrorCode;
}

/**
 * 资源怎么找到所属项目（K2）：每种对应路径里的一个参数与一条按主键的查询（`infrastructure/project-access-repository.ts`）。
 * `label`（与 `code`）是查不到时报的资源名与错误码，与该资源原有的「不存在」一致（K3）。
 */
export const PROJECT_LOCATORS = {
  project: { param: "projectId", label: "Project" },
  requirement: { param: "requirementId", label: "Requirement" },
  room: { param: "roomId", label: "Room" },
  externalItem: { param: "externalItemId", label: "External item" },
  artifactVersion: { param: "versionId", label: "Confirmed version" },
  attachment: { param: "attachmentId", label: "Attachment" },
  commentFile: { param: "fileId", label: "Comment file" },
  sharedItem: { param: "itemId", label: "Shared item" },
  roomFile: { param: "fileId", label: "File" },
  agentShare: { param: "shareId", label: "Share" },
  sessionShare: { param: "shareId", label: "Session share" },
  roomShareCard: { param: "cardId", label: "Share card" },
  shareRequest: { param: "requestId", label: "Share request" },
  agentRun: { param: "runId", label: "Agent run" },
  changeProposal: { param: "proposalId", label: "Change proposal" },
  // 运维账号（团队运维账号 4.5）：已删除的账号与不存在相同；有专用错误码，本机据此说「账号已不存在」。
  // 使用记录的补结果只认记录的主人（不要求仍是成员），声明为 user、在服务层判断，不需要定位方式。
  opsAccount: { param: "accountId", label: "Ops account", code: "OPS_ACCOUNT_NOT_FOUND" },
} as const satisfies Record<string, ProjectLocatorDefinition>;

export type ProjectLocator = keyof typeof PROJECT_LOCATORS;

/** 这种定位方式查不到时的错误码（缺省 `NOT_FOUND`）。 */
export function locatorNotFoundCode(locator: ProjectLocator): RequirementsV2ErrorCode {
  return (PROJECT_LOCATORS[locator] as ProjectLocatorDefinition).code ?? "NOT_FOUND";
}

/** 属于某个项目的路由：非成员一律按资源不存在回应（404）；`admin` 时成员 403 `PROJECT_ADMIN_REQUIRED`。 */
export interface ProjectRouteAccess {
  project: ProjectLocator;
  role: ProjectRole;
  /** 查不到 / 不是成员时报的资源名；缺省取定位方式的。与这个路由原有的「不存在」一致（K3）。 */
  notFound?: string;
  /**
   * Agent 任务的所有者本机回写自己 Agent 的任务时，不要求仍是项目成员：被移出项目后，执行中的任务还要能回写为已停止，
   * 不留一直「执行中」的任务（服务层照旧只认所有者）。只用于 `agentRun` / `agentShare` 定位。
   */
  agentOwner?: true;
}

/**
 * - `public`：不用登录（健康检查、注册、登录）。
 * - `user`：要登录、不属于任何项目（当前用户、建项目、用户列表、Agent 登记与心跳、实时事件流的连接本身）。
 * - `cross`：要登录、跨项目：处理函数按请求人所在的项目过滤（项目列表、按 id 批量取需求、活动、Agent 任务列表）。
 */
export type RouteAccess = "public" | "user" | "cross" | ProjectRouteAccess;

/** 前置钩子判断后的结果，放在 `request.access`。 */
export interface RequestAccess {
  /** 路由所属的项目；`public` / `user` / `cross` 为 null。 */
  projectId: string | null;
  /** 请求人在这个项目里的角色；不属于项目的路由、或按 Agent 所有者放行时为 null。 */
  role: ProjectRole | null;
}

/** 注册路由时用的声明（`{ config: member("requirement"), schema: … }`）。 */
export const PUBLIC_ACCESS = { access: "public" } as const satisfies { access: RouteAccess };
export const USER_ACCESS = { access: "user" } as const satisfies { access: RouteAccess };
export const CROSS_ACCESS = { access: "cross" } as const satisfies { access: RouteAccess };

export function member(
  project: ProjectLocator,
  options: { notFound?: string; agentOwner?: true } = {},
): { access: ProjectRouteAccess } {
  return { access: { project, role: "member", ...options } };
}

export function admin(project: ProjectLocator, options: { notFound?: string } = {}): { access: ProjectRouteAccess } {
  return { access: { project, role: "admin", ...options } };
}
