import { KNOWLEDGE_SYNC_STALE_DAYS, type KnowledgeSyncDto } from "@suduo/client-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CloudDownloadIcon } from "lucide-react";
import { useState } from "react";
import { api } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { InlineError } from "../../feedback/components/index.js";
import { useT } from "../../i18n/provider.js";
import { formatRelativeTime } from "../../ui/format.js";
import { Button } from "@/components/ui/button";
import { knowledgeSyncQuery, projectKnowledgeKeys } from "./queries.js";

/**
 * 知识库和远端差多少（需求「项目记忆、知识库与工作方式」K2-5 同步状态，KG1–KG4）：知识库在团队共用的 git 仓库里才是共享的。
 * 打开时读一次本机 git（不联网）；点「核对远端」才联网取一次远端的最新情况。只告知——SuDuo 不提交、不拉取、不推送。
 * 比不了、数不出来的照实说，不显示成「一致」。不在仓库里的情况由页签原有的提醒说，这里不重复。
 */
export function KnowledgeSync({ projectId }: { projectId: string }) {
  const t = useT();
  const text = t.projectKnowledge.sync;
  const queryClient = useQueryClient();
  const sync = useQuery(knowledgeSyncQuery(projectId));
  const [checking, setChecking] = useState(false);
  // 核对之后的一句话，只对着那一次读到的数据显示：之后点了刷新、数据换了，这句话就不再显示。
  const [notice, setNotice] = useState<{ tone: "warning" | "info"; text: string; at: number } | null>(null);
  const check = async () => {
    setChecking(true);
    setNotice(null);
    const key = projectKnowledgeKeys.sync(projectId);
    const tell = (tone: "warning" | "info", message: string) => setNotice({ tone, text: message, at: queryClient.getQueryState(key)?.dataUpdatedAt ?? 0 });
    try {
      const result = await api.fetchKnowledgeRemote(projectId);
      // 正在路上的那次读取是核对之前发出的：不让它晚到之后把核对后的数据盖回去。
      await queryClient.cancelQueries({ queryKey: key });
      queryClient.setQueryData(key, result.sync);
      if (result.failure === null) tell("info", text.fetched);
      else tell("warning", result.failure === "timeout" ? text.fetchTimeout : result.failure === "no_remote" ? text.fetchNoRemote : text.fetchFailed(result.detail));
    } catch (cause) {
      tell("warning", text.fetchFailed(classifyFailure(cause).message));
    } finally {
      setChecking(false);
    }
  };
  const data = sync.data;
  if (data === undefined) {
    if (!sync.isError) return null;
    const failure = classifyFailure(sync.error);
    return <InlineError kind={failure.kind}>{text.failed(failure.message)}</InlineError>;
  }
  if (data.state === "not_ready" || data.state === "untracked") return null;
  const shownNotice = notice !== null && notice.at === sync.dataUpdatedAt ? notice : null;
  return (
    <section className="flex shrink-0 flex-col gap-1.5 rounded-md border border-border px-3 py-2.5" data-testid="project-knowledge-sync" data-state={data.state}>
      <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="text-small font-medium">{text.title}</span>
          <span className="text-caption text-subtle-foreground">{data.state === "ready" ? text.where(data.branch, data.upstream) : text.hint}</span>
        </div>
        {data.state === "ready" ? (
          <Button size="sm" variant="secondary" loading={checking} title={text.fetchHint} onClick={() => void check()} data-testid="project-knowledge-sync-fetch">
            <CloudDownloadIcon />
            {text.fetch}
          </Button>
        ) : null}
      </div>
      {data.state === "ready" ? (
        <Counts data={data} />
      ) : (
        <p className="m-0 text-caption text-warning" data-testid="project-knowledge-sync-unavailable">
          {data.state === "no_git" ? text.noGit : data.state === "ignored" ? text.ignored : text.unknown}
        </p>
      )}
      {shownNotice === null ? null : (
        <p className={shownNotice.tone === "warning" ? "m-0 text-caption text-warning" : "m-0 text-caption text-muted-foreground"} data-testid="project-knowledge-sync-notice" data-tone={shownNotice.tone}>
          {shownNotice.text}
        </p>
      )}
    </section>
  );
}

function Counts({ data }: { data: KnowledgeSyncDto }) {
  const text = useT().projectKnowledge.sync;
  const differs = [
    ...(data.behind !== null && data.behind > 0 ? [{ kind: "behind", label: text.behind(data.behind) }] : []),
    ...(data.uncommitted !== null && data.uncommitted > 0 ? [{ kind: "uncommitted", label: text.uncommitted(data.uncommitted) }] : []),
    ...(data.unpushed !== null && data.unpushed > 0 ? [{ kind: "unpushed", label: text.unpushed(data.unpushed) }] : []),
  ];
  const ignoredDocs = data.ignoredDocs ?? 0;
  const stale = data.checkedAt !== null && Date.now() - Date.parse(data.checkedAt) > KNOWLEDGE_SYNC_STALE_DAYS * 86_400_000;
  // 「一致」只在三个数都数出来、都是 0、没有被忽略的文档、而且最近核对过时才说（KG3）。
  const same = data.upstream !== null && data.behind === 0 && data.unpushed === 0 && data.uncommitted === 0 && ignoredDocs === 0 && data.checkedAt !== null && !stale;
  return (
    <div className="flex flex-col gap-1 text-caption">
      {differs.length > 0 ? (
        <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-0.5 p-0 text-warning" data-testid="project-knowledge-sync-differs">
          {differs.map((item) => (
            <li key={item.kind} data-kind={item.kind}>
              {item.label}
            </li>
          ))}
        </ul>
      ) : same ? (
        <p className="m-0 text-muted-foreground" data-testid="project-knowledge-sync-same">
          {text.same}
        </p>
      ) : data.uncommitted === 0 ? (
        <p className="m-0 text-muted-foreground" data-testid="project-knowledge-sync-local-clean">
          {text.localClean}
        </p>
      ) : null}
      {ignoredDocs > 0 ? (
        <p className="m-0 text-warning" data-testid="project-knowledge-sync-ignored-docs">
          {text.ignoredDocs(ignoredDocs)}
        </p>
      ) : null}
      {data.uncommitted === null ? <p className="m-0 text-warning">{text.uncommittedUnknown}</p> : null}
      {data.upstream === null ? (
        <p className="m-0 text-warning" data-testid="project-knowledge-sync-no-upstream">
          {text.noUpstream}
        </p>
      ) : (
        <>
          {data.behind === null || data.unpushed === null ? (
            <p className="m-0 text-warning" data-testid="project-knowledge-sync-uncounted">
              {text.uncounted}
            </p>
          ) : null}
          <p
            className={data.checkedAt === null || stale ? "m-0 text-warning" : "m-0 text-subtle-foreground"}
            data-testid="project-knowledge-sync-checked"
            data-known={data.checkedAt === null ? "false" : stale ? "stale" : "true"}
          >
            {data.checkedAt === null ? text.neverChecked : stale ? text.checkedStale(formatRelativeTime(data.checkedAt)) : text.checkedAt(formatRelativeTime(data.checkedAt))}
          </p>
        </>
      )}
    </div>
  );
}
