export const REQUIREMENTS_V2_ERROR_CODES = [
  "AUTH_REQUIRED",
  "AUTH_INVALID",
  "LOGIN_CREDENTIALS_INVALID",
  "LOGIN_NAME_TAKEN",
  "VALIDATION_ERROR",
  "NOT_FOUND",
  "VERSION_CONFLICT",
  "PROJECT_ARCHIVED",
  "WORKSPACE_MAPPING_REQUIRED",
  "ATTACHMENT_INVALID",
  "ATTACHMENT_TOO_LARGE",
  "DEPENDENCY_UNAVAILABLE",
  "REMOTE_SERVICE_NOT_CONFIGURED",
  "WORKSPACE_MAPPING_CONFLICT",
  /** 房间已归档：只读，不能再发消息（需求 4.1）。 */
  "ROOM_ARCHIVED",
  /** 管理类操作（项目改名 / 归档 / 恢复、外部看板、成员与角色）只给项目管理员（403，ADR-0024）。 */
  "PROJECT_ADMIN_REQUIRED",
  /** 项目至少要有一位管理员：最后一位管理员不能退出、降级或被移除（409，需求 R3）。 */
  "PROJECT_LAST_ADMIN",
  /** 拉进讨论的人不是这个项目的成员（422，技术设计 K8）。 */
  "ROOM_MEMBER_NOT_IN_PROJECT",
  "INTERNAL_ERROR",
] as const;

export type RequirementsV2ErrorCode =
  (typeof REQUIREMENTS_V2_ERROR_CODES)[number];

export interface RequirementsV2ErrorResponse {
  error: {
    code: RequirementsV2ErrorCode;
    message: string;
    requestId: string;
    details?: Record<string, unknown>;
  };
}
