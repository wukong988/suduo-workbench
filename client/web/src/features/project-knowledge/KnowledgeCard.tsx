import { KNOWLEDGE_SYNC_STALE_DAYS, type KnowledgeSyncDto } from "@suduo/client-contracts";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { BookOpenIcon } from "lucide-react";
import { requestProjectAction } from "../../app/shell/shell-actions.js";
import { useT } from "../../i18n/provider.js";
import { Button } from "@/components/ui/button";
import { summarizeKnowledge } from "./logic.js";
import { knowledgePendingWrapUpQuery, knowledgeSyncQuery, projectKnowledgeQuery } from "./queries.js";

/** 卡片上最多直接列出几条该收尾的需求，其余只给数。 */
const SHOWN_KEYS = 6;

/**
 * 概览页的知识库卡片（需求「项目记忆、知识库与工作方式」4.5，KV3）：没人会主动去查的几件事放在看得见的地方——
 * 有多少文档、和远端差多少、哪些需求在看板上已结束而文档还没收尾。只告知；点「打开知识库」去项目设置的知识库页签。
 * 项目没关联本机目录、没有知识库或里面没有文档时不显示。说不准的（没核对过远端、看板没读全、文档认不出编号）照实说，
 * 不显示成没事。
 */
export function KnowledgeCard({ projectId }: { projectId: string }) {
  const t = useT();
  const text = t.projectKnowledge.card;
  const knowledge = useQuery(projectKnowledgeQuery(projectId));
  const ready = knowledge.data !== undefined && knowledge.data.location.state === "ready" && knowledge.data.docs.length > 0;
  const sync = useQuery({ ...knowledgeSyncQuery(projectId), enabled: ready });
  const pending = useQuery({ ...knowledgePendingWrapUpQuery(projectId), enabled: ready });
  if (!ready || knowledge.data === undefined) return null;
  const summary = summarizeKnowledge(knowledge.data.docs);
  const syncLine = syncSummary(sync.data, sync.isError, knowledge.data.location.versionControlled, t);
  const result = pending.data;
  const pendingTotal = result === undefined ? 0 : result.keys.length + result.more;
  // 有没比上的（看板没读全、文档认不出编号）：列出来的只是比上的那部分。
  const partial = result !== undefined && (result.incomplete || result.uncomparable > 0);
  return (
    <section className="flex flex-col gap-2 rounded-md border border-border px-4 py-3" aria-label={text.title} data-testid="overview-knowledge-card">
      <div className="flex items-center gap-2">
        <BookOpenIcon className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
        <h2 className="m-0 min-w-0 flex-1 text-small font-semibold text-foreground">{text.title}</h2>
        <Button size="sm" variant="ghost" onClick={() => requestProjectAction("manage", { tab: "knowledge" })} data-testid="overview-knowledge-open">
          {text.open}
        </Button>
      </div>
      <p className="m-0 text-small text-muted-foreground" data-testid="overview-knowledge-docs">
        {text.docs(summary.evergreen.count, summary.process.active, summary.process.ended, summary.other.count)}
        {knowledge.data.truncated ? text.docsTruncated : null}
      </p>
      {syncLine === null ? null : (
        <p className={syncLine.warn ? "m-0 text-small text-warning" : "m-0 text-small text-muted-foreground"} data-testid="overview-knowledge-sync" data-warn={syncLine.warn ? "true" : "false"}>
          {syncLine.text}
        </p>
      )}
      {result === undefined ? (
        <p className={pending.isError ? "m-0 text-small text-warning" : "m-0 text-small text-subtle-foreground"} data-testid="overview-knowledge-pending" data-state={pending.isError ? "failed" : "loading"}>
          {pending.isError ? text.pendingFailed : text.pendingLoading}
        </p>
      ) : result.state !== "ready" ? (
        // 两次读取之间知识库目录找不到了：不知道，不写成没有。
        <p className="m-0 text-small text-warning" data-testid="overview-knowledge-pending" data-state="unsure">
          {text.pendingUnsure}
        </p>
      ) : pendingTotal > 0 ? (
        <div className="flex flex-col gap-1" data-testid="overview-knowledge-pending" data-state="pending">
          <p className="m-0 text-small text-warning">{partial ? text.pendingPartial(pendingTotal) : text.pending(pendingTotal)}</p>
          <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
            {result.keys.slice(0, SHOWN_KEYS).map((key) => (
              <li key={key} data-testid="overview-knowledge-pending-key">
                <RequirementKey projectId={projectId} requirementKey={key} />
              </li>
            ))}
            {pendingTotal > SHOWN_KEYS ? <li className="text-caption text-subtle-foreground">{text.pendingMore(pendingTotal - SHOWN_KEYS)}</li> : null}
          </ul>
        </div>
      ) : (
        <p className="m-0 text-small text-muted-foreground" data-testid="overview-knowledge-pending" data-state={result.incomplete ? "unsure" : result.uncomparable > 0 ? "uncomparable" : "none"}>
          {result.incomplete ? text.pendingUnsure : result.uncomparable > 0 ? text.pendingUncomparable(result.uncomparable) : text.pendingNone}
        </p>
      )}
    </section>
  );
}

/** SuDuo 需求的编号点了去那条需求；Lark 行的编号只显示（要去那一行得先知道它在表里是哪一条）。 */
function RequirementKey({ projectId, requirementKey }: { projectId: string; requirementKey: string }) {
  const className = "rounded-sm bg-muted px-1.5 py-0.5 font-mono text-caption text-foreground";
  const number = /^REQ-(\d{1,9})$/u.exec(requirementKey)?.[1];
  if (number === undefined) return <span className={className}>{requirementKey}</span>;
  return (
    <Link to="/p/$projectId/requirements/$number" params={{ projectId, number }} className={`${className} no-underline hover:bg-accent`}>
      {requirementKey}
    </Link>
  );
}

/**
 * 同步情况的一句话，判定同「知识库」页签的同步块：确定有问题的用警示色（有出入、不在版本管理里、目录或文档被忽略）；
 * 确实一致才说一致；说不准的（没核对过、比不了、读不出来）照实说、用普通色。还没读到时不显示。
 */
function syncSummary(sync: KnowledgeSyncDto | undefined, failed: boolean, versionControlled: boolean | null, t: ReturnType<typeof useT>): { text: string; warn: boolean } | null {
  const text = t.projectKnowledge.card;
  const syncText = t.projectKnowledge.sync;
  if (versionControlled === false) return { text: text.notVersioned, warn: true };
  if (sync === undefined) return failed ? { text: text.syncUnsure, warn: false } : null;
  if (sync.state === "ignored") return { text: text.ignored, warn: true };
  if (sync.state !== "ready") return { text: text.syncUnsure, warn: false };
  const differs = [
    ...(sync.behind !== null && sync.behind > 0 ? [syncText.behind(sync.behind)] : []),
    ...(sync.uncommitted !== null && sync.uncommitted > 0 ? [syncText.uncommitted(sync.uncommitted)] : []),
    ...(sync.unpushed !== null && sync.unpushed > 0 ? [syncText.unpushed(sync.unpushed)] : []),
  ];
  if (differs.length > 0) return { text: text.differs(differs), warn: true };
  if ((sync.ignoredDocs ?? 0) > 0) return { text: syncText.ignoredDocs(sync.ignoredDocs ?? 0), warn: true };
  const stale = sync.checkedAt !== null && Date.now() - Date.parse(sync.checkedAt) > KNOWLEDGE_SYNC_STALE_DAYS * 86_400_000;
  const same = sync.upstream !== null && sync.behind === 0 && sync.unpushed === 0 && sync.uncommitted === 0 && sync.checkedAt !== null && !stale;
  return same ? { text: syncText.same, warn: false } : { text: text.syncUnsure, warn: false };
}
