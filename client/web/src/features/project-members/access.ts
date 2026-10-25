import type { ProjectRole } from "@suduo/cloud-contracts";
import type { RequirementsProjectDto } from "../../api/client.js";

/**
 * 我在项目里的角色与能做的管理类操作（项目成员与角色 4.3，技术设计 K11）：
 * - 新云端总是带 `myRole`；管理员能改名、归档 / 恢复、接入 / 修改 / 断开外部看板、管成员；成员这些入口置灰并写旁注。
 * - 较早的云端没有成员与角色、不带 `myRole`：照旧谁都能做（旧云端不区分），成员页提示升级云端。
 */
export interface ProjectAccess {
  myRole: ProjectRole | undefined;
  /** 管理类入口可不可用：管理员，或旧云端。 */
  canManage: boolean;
  /** 云端较旧（没有成员与角色）。 */
  legacyCloud: boolean;
}

export function projectAccessOf(project: Pick<RequirementsProjectDto, "myRole"> | null | undefined): ProjectAccess {
  const myRole = project?.myRole;
  return { myRole, canManage: myRole === "admin" || myRole === undefined, legacyCloud: project !== null && project !== undefined && myRole === undefined };
}

/**
 * 云端回的是框架默认的 404（较早的云端没有这个接口）：本机服务在错误详情里标 `remoteRouteMissing`。
 * 与云端自己回的「不存在」（资源不存在，或我不是这个项目的成员）区分。
 */
export function isRemoteRouteMissing(error: unknown): boolean {
  const failure = asApiFailure(error);
  return failure !== null && failure.code === "NOT_FOUND" && failure.details?.["remoteRouteMissing"] === true;
}

/** 云端说「不存在」（不是没有接口）：对项目里的东西来说就是我已不在这个项目里（非成员一律按不存在回应）。 */
export function isNotFound(error: unknown): boolean {
  const failure = asApiFailure(error);
  return failure !== null && failure.status === 404 && !isRemoteRouteMissing(error);
}

/** 按形状认 `ApiClientError`（状态码、错误码、详情），不依赖类本身：测试里替换掉 api 模块时也成立。 */
function asApiFailure(error: unknown): { status: number; code: string; details?: Record<string, unknown> | undefined } | null {
  if (typeof error !== "object" || error === null) return null;
  const record = error as { status?: unknown; code?: unknown; details?: unknown };
  if (typeof record.status !== "number" || typeof record.code !== "string") return null;
  const details = typeof record.details === "object" && record.details !== null ? (record.details as Record<string, unknown>) : undefined;
  return { status: record.status, code: record.code, details };
}
