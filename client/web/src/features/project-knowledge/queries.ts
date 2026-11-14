import { queryOptions } from "@tanstack/react-query";
import { api } from "../../api/client.js";

/**
 * 项目知识库的查询（需求「项目记忆、知识库与工作方式」K2-1）：清点结果每次从目录里读（本机服务按文件的修改时间缓存），
 * 这里只保留很短的时间——项目设置的页签与会话右栏的「相关文档」共用同一份。
 */
export const projectKnowledgeKeys = {
  all: ["project-knowledge"] as const,
  project: (projectId: string) => ["project-knowledge", projectId] as const,
  doc: (projectId: string, path: string) => ["project-knowledge", projectId, "doc", path] as const,
  /** 在项目键之下：点页签右上角的刷新时一起重读。 */
  sync: (projectId: string) => ["project-knowledge", projectId, "sync"] as const,
};

export function projectKnowledgeQuery(projectId: string) {
  return queryOptions({
    queryKey: projectKnowledgeKeys.project(projectId),
    queryFn: ({ signal }) => api.getProjectKnowledge(projectId, { signal }),
    staleTime: 10_000,
  });
}

/** 同步状态（K2-5）：每次读本机 git，不联网。 */
export function knowledgeSyncQuery(projectId: string) {
  return queryOptions({
    queryKey: projectKnowledgeKeys.sync(projectId),
    queryFn: ({ signal }) => api.getKnowledgeSync(projectId, { signal }),
    staleTime: 10_000,
  });
}

export function knowledgeDocQuery(projectId: string, path: string) {
  return queryOptions({
    queryKey: projectKnowledgeKeys.doc(projectId, path),
    queryFn: ({ signal }) => api.getKnowledgeDoc(projectId, path, { signal }),
    staleTime: 0,
  });
}
