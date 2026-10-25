import { ApiError } from "../api-error.js";
import { isRemoteRouteMissing, type RequirementsRemoteClient } from "../../infrastructure/requirements-v2/remote-client.js";

/** 问一次「我还在不在这个项目里」最多等多久：工具回包不能因为它多卡太久。 */
const PROBE_TIMEOUT_MS = 3_000;

/**
 * 会话工具失败后的成员确认（项目成员与角色 4.6）：取一次项目，云端回「不存在」（`NOT_FOUND`）= 我已不在这个项目里
 * （非成员一律按不存在回应；云端没有删项目，会话建时项目在）。
 *
 * 只认当前服务器上的项目：本机为当前服务器记着这个项目的目录关联时才去问（与前端会话列表的「已不在项目里」同一判断）。
 * 换过服务器之后，别的服务器上的项目在当前服务器上本来就查不到，不能说成「你已不在这个项目里」，照原错误回。
 * 其他结果（取得到、没有这个接口、离线、超时、别的错误）都算「不确定」，返回 false，工具照原样回。
 */
export function createMembershipProbe(
  remote: Pick<RequirementsRemoteClient, "getProject">,
  scope: {
    /** 本机为当前服务器记着这个项目的目录关联。 */
    mappedOnCurrentServer(remoteProjectId: string): boolean;
    /** 最近从云端读到的项目名（没读到过为 null）。 */
    knownProjectName?(remoteProjectId: string): string | null;
  },
  timeoutMs = PROBE_TIMEOUT_MS,
): { hasLeft(remoteProjectId: string): Promise<boolean>; projectName(remoteProjectId: string): string | null } {
  return {
    projectName: (remoteProjectId) => scope.knownProjectName?.(remoteProjectId) ?? null,
    async hasLeft(remoteProjectId) {
      if (!scope.mappedOnCurrentServer(remoteProjectId)) return false;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      });
      const probe = remote.getProject(remoteProjectId).then(
        () => false,
        (error: unknown) => error instanceof ApiError && error.code === "NOT_FOUND" && !isRemoteRouteMissing(error),
      );
      try {
        return await Promise.race([probe, timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
