import type { UserSummaryDto } from "./auth.js";
import type {
  RequirementsCursorPage,
  RequirementsCursorQuery,
} from "./pagination.js";

/** 项目里的角色（ADR-0024）：管理员管项目设置、成员与外部看板；成员做日常协作。两档，不做访客与自定义角色。 */
export const PROJECT_ROLES = ["admin", "member"] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];

export interface ProjectDto {
  id: string;
  name: string;
  isArchived: boolean;
  createdBy: UserSummaryDto;
  updatedBy: UserSummaryDto;
  createdAt: string;
  updatedAt: string;
  version: number;
  /**
   * 请求人在这个项目里的角色（项目成员与角色，技术设计 K11）。新云端总是返回；较早的云端没有成员与角色，
   * 不返回这一项——客户端据此认出旧云端（成员页提示升级云端，管理类入口不置灰）。
   */
  myRole?: ProjectRole;
}

export interface CreateProjectRequest {
  name: string;
}

/** 至少提供一个字段；并发时后写生效，不做版本校验（ADR-0004）。 */
export interface UpdateProjectRequest {
  name?: string;
  isArchived?: boolean;
}

export interface ListProjectsQuery extends RequirementsCursorQuery {
  includeArchived?: boolean;
}

/** `GET /v2/projects`：只列请求人所在的项目，每个带 `myRole`。 */
export type ListProjectsResponse = RequirementsCursorPage<ProjectDto>;
