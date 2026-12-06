import { formatRequirementNumber } from "@suduo/cloud-contracts";
import { VOICE_TERMS_MAX } from "@suduo/client-contracts";
import { QueryClientContext, type QueryClient } from "@tanstack/react-query";
import { useContext } from "react";

/** 上次使用的项目（与 app/project-context 同一个存储键；这里直接读，免得语音输入依赖项目上下文模块）。 */
const LAST_PROJECT_KEY = "suduo.v2.remoteProjectId";

function lastProjectId(): string | null {
  try {
    return window.localStorage.getItem(LAST_PROJECT_KEY);
  } catch {
    return null;
  }
}

/**
 * 从页面上已经取过的数据里挑词（不额外请求）：需求编号与标题（["req", …] 下的列表）、
 * 当前项目名（项目列表里 id 对得上的那项）、项目成员名（成员列表里带 displayName 的）。
 */
function cachedTerms(client: QueryClient, projectId: string | null): string[] {
  const requirements: string[] = [];
  const projectNames: string[] = [];
  const people: string[] = [];
  for (const query of client.getQueryCache().getAll()) {
    const key = query.queryKey;
    const data = query.state.data;
    if (data === undefined) continue;
    const isRequirement = key[0] === "req" && (projectId === null || key.includes(projectId));
    const visit = (value: unknown, depth: number): void => {
      if (depth > 4 || value === null || typeof value !== "object") return;
      if (Array.isArray(value)) {
        value.forEach((item) => visit(item, depth + 1));
        return;
      }
      const record = value as Record<string, unknown>;
      if (isRequirement && typeof record["number"] === "number" && typeof record["title"] === "string") {
        requirements.push(formatRequirementNumber(record["number"]), record["title"]);
        return;
      }
      if (projectId !== null && record["id"] === projectId && typeof record["name"] === "string") projectNames.push(record["name"]);
      if (typeof record["displayName"] === "string" && (typeof record["userId"] === "string" || String(key[0]).includes("member"))) {
        people.push(record["displayName"]);
      }
      for (const child of ["items", "pages", "data", "projects"]) if (child in record) visit(record[child], depth + 1);
    };
    visit(data, 0);
  }
  return [...projectNames, ...people, ...requirements];
}

/**
 * 语音输入的词表（需求：语音输入 R3）：调用方给的（房间名、需求标题等）排最前，再加当前项目名、成员名、
 * 页面上已经取过的需求编号与标题。去重，最多 VOICE_TERMS_MAX 项。返回函数：真正要转写时才取，拿到那一刻页面上已有的。
 */
export function useVoiceTerms(projectId: string | null, extra: readonly (string | null | undefined)[] = []): () => string[] {
  const client = useContext(QueryClientContext);
  return () => {
    const terms: string[] = [];
    for (const value of extra) if (value !== null && value !== undefined) terms.push(value);
    if (client !== undefined) terms.push(...cachedTerms(client, projectId ?? lastProjectId()));
    const unique = [...new Set(terms.map((term) => term.trim()).filter((term) => term !== ""))];
    return unique.slice(0, VOICE_TERMS_MAX);
  };
}
