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
  /** 运维账号不存在、已删除，或请求人不是这个项目的成员（404，与不存在相同、不暴露存在）。 */
  "OPS_ACCOUNT_NOT_FOUND",
  /** 运维账号没有分配给请求人（404，需求 4.6「这个账号已不再分配给你」）。 */
  "OPS_NOT_ASSIGNED",
  /** 涉及运维凭据的接口只在 HTTPS 下提供（403，需求 R10）：服务器没启用 HTTPS，也没在云端配置里显式放开 HTTP。 */
  "OPS_INSECURE_TRANSPORT",
  /** 服务器现在的密钥解不开这个账号存的凭据（409，技术设计 K12）：管理员需要重新填写密码。 */
  "OPS_SECRET_UNREADABLE",
  /** 运维账号只能分配给项目成员（422）：details.userIds 列出不是成员的人。 */
  "OPS_ASSIGNEE_NOT_IN_PROJECT",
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
