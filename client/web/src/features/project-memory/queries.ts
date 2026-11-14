import { queryOptions } from "@tanstack/react-query";
import { api } from "../../api/client.js";

/** 项目记忆的查询（ADR-0028）：只存本机，按远程项目分。打开「记忆」页签时取一次；Agent 在会话里记了新的，重新打开就看得到。 */
export const projectMemoryKeys = {
  all: ["project-memory"] as const,
  project: (projectId: string) => ["project-memory", projectId] as const,
  revisions: (projectId: string, id: string) => ["project-memory", projectId, "revisions", id] as const,
  /** 导入的预览：不放在 `project` 的键下面——导入后刷新记忆列表时不用跟着重读来源。 */
  importPreview: (projectId: string) => ["project-memory-import", projectId] as const,
};

export function projectMemoryQuery(projectId: string) {
  return queryOptions({
    queryKey: projectMemoryKeys.project(projectId),
    queryFn: ({ signal }) => api.getProjectMemory(projectId, { signal }),
    staleTime: 0,
  });
}
