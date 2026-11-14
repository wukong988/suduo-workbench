import type { KnowledgeDocDto, KnowledgeHealthResponse } from "@suduo/client-contracts";
import { REQUIREMENT_STATUSES, type RequirementStatus } from "@suduo/cloud-contracts";
import { StethoscopeIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { api } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { InlineError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { useT } from "../../i18n/provider.js";
import { formatDate } from "../../ui/format.js";
import { requirementStatusLabel } from "../../ui/requirement-status.js";
import { Button } from "@/components/ui/button";

/**
 * 知识库体检（需求「项目记忆、知识库与工作方式」K2-4，KH1–KH6）：人点了才跑——需求文档写的状态和看板对不上的、
 * 上次更新之后又有需求结束的常青文档（可能过时）、失效的相对链接。只列出来、点开看，SuDuo 不改任何文档。
 * 看板读不到时那一项写明没查（不显示成没问题）。
 */
export function KnowledgeHealth({ projectId, docs, onPreview }: { projectId: string; docs: readonly KnowledgeDocDto[]; onPreview(doc: KnowledgeDocDto): void }) {
  const t = useT();
  const text = t.projectKnowledge.health;
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<KnowledgeHealthResponse | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const run = async () => {
    setRunning(true);
    setFailure(null);
    try {
      setResult(await api.getKnowledgeHealth(projectId));
    } catch (cause) {
      setFailure(classifyFailure(cause));
    } finally {
      setRunning(false);
    }
  };
  // 看板状态的显示名；本机服务比界面新、给了不认识的取值时原样显示。
  const boardLabel = (status: string): string =>
    (REQUIREMENT_STATUSES as readonly string[]).includes(status) ? requirementStatusLabel(status as RequirementStatus, t) : status;
  const open = (path: string) => {
    const doc = docs.find((entry) => entry.path === path);
    if (doc !== undefined) onPreview(doc);
  };
  const statusTotal = result === null ? 0 : result.statusMismatches.length + result.statusMismatchMore;
  const staleTotal = result === null ? 0 : result.stale.length + result.staleMore;
  const nothingFound = result !== null && statusTotal === 0 && staleTotal === 0 && result.brokenLinkTotal === 0;
  // Lark 行比了没有（K4）：较早的本机服务不给这一项，有没比的就按读不到算。
  const larkState = result === null ? "none" : (result.lark ?? (result.larkSkipped > 0 ? "unavailable" : "none"));
  const larkCompared = larkState === "checked" || larkState === "partial";
  const larkColumns = result === null || !larkCompared ? [] : (result.larkEndedColumns ?? []);
  // 只认出取消、归档这类的列：「文档标了结束而表里没结束」这一向没比。
  const larkOneWay = result !== null && larkCompared && result.larkDoneRecognized === false;
  // 团队指定的结束列在表里找不到了（多半改了名）：那一列的行按没结束算，结果不全。
  const larkMissing = result?.larkEndedMissing ?? [];
  const larkConfigured = result?.larkEndedConfigured === true;
  // 有没查、没查全的：只能说「查到的部分没有发现问题」，不说成没问题（三态表达）。
  const incomplete =
    result !== null &&
    (result.board !== "checked" || result.statusUncomparable > 0 || result.larkSkipped > 0 || larkState === "partial" || larkOneWay || larkMissing.length > 0 || result.staleUndated > 0 || result.linksTruncated || result.scanTruncated || result.unreadable > 0);
  return (
    <section className="flex shrink-0 flex-col gap-2 rounded-md border border-border px-3 py-2.5" data-testid="project-knowledge-health">
      <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="text-small font-medium">{text.title}</span>
          <span className="text-caption text-subtle-foreground">{result === null || result.state !== "ready" ? text.hint : text.checked(result.docs)}</span>
        </div>
        <Button size="sm" variant="secondary" loading={running} onClick={() => void run()} data-testid="project-knowledge-health-run">
          <StethoscopeIcon />
          {result === null ? text.run : text.rerun}
        </Button>
      </div>
      {failure === null ? null : <InlineError kind={failure.kind}>{text.failed(failure.message)}</InlineError>}
      {result === null ? null : result.state !== "ready" ? (
        // 点的那一刻知识库目录找不到了（被挪走、换了分支）：说清楚是这个原因，不显示成「查了 0 篇」。
        <p className="m-0 text-caption text-warning" data-testid="project-knowledge-health-not-ready">
          {text.notReady}
        </p>
      ) : (
        <div className="flex flex-col gap-2 text-caption" data-testid="project-knowledge-health-result">
          {nothingFound ? (
            <p className="m-0 text-muted-foreground" data-testid="project-knowledge-health-clean" data-complete={incomplete ? "false" : "true"}>
              {incomplete ? text.cleanPartial : text.clean}
            </p>
          ) : null}
          {result.board === "unavailable" ? (
            <p className="m-0 text-warning" data-testid="project-knowledge-health-board-unavailable">
              {text.status.unavailable}
            </p>
          ) : null}
          {statusTotal === 0 ? null : (
            <Group title={text.status.title(statusTotal)} kind="status" more={result.statusMismatchMore}>
              {result.statusMismatches.map((item) => (
                <Finding key={item.path} path={item.path} title={item.title} onOpen={open}>
                  {item.managedBy === "lark"
                    ? item.kind === "board_completed"
                      ? text.status.larkEnded(item.requirementKey, item.boardStatus, item.docStatus)
                      : text.status.larkOpen(item.requirementKey, item.docStatus ?? "", item.boardStatus)
                    : item.kind === "board_completed"
                      ? text.status.boardCompleted(item.requirementKey, item.docStatus)
                      : text.status.docEnded(item.requirementKey, item.docStatus ?? "", boardLabel(item.boardStatus))}
                </Finding>
              ))}
            </Group>
          )}
          {result.board === "partial" ? <p className="m-0 text-warning">{text.status.partial}</p> : null}
          {result.statusUncomparable > 0 ? <p className="m-0 text-warning">{text.status.uncomparable(result.statusUncomparable)}</p> : null}
          {larkState === "partial" ? <p className="m-0 text-warning">{text.status.larkPartial}</p> : null}
          {larkMissing.length > 0 ? (
            <p className="m-0 text-warning" data-testid="project-knowledge-health-lark-missing">
              {text.status.larkEndedMissing(larkMissing)}
            </p>
          ) : null}
          {larkOneWay ? (
            <p className="m-0 text-warning" data-testid="project-knowledge-health-lark-one-way">
              {text.status.larkDoneUnrecognized(larkConfigured)}
            </p>
          ) : null}
          {result.larkSkipped > 0 ? (
            <p className="m-0 text-warning" data-testid="project-knowledge-health-lark-skipped" data-reason={larkState}>
              {larkState === "unavailable"
                ? text.status.larkUnavailable(result.larkSkipped)
                : larkState === "unrecognized"
                  ? text.status.larkUnrecognized(result.larkSkipped, !larkConfigured ? "guessed" : larkMissing.length > 0 ? "missing" : "none")
                  : text.status.larkRowMissing(result.larkSkipped)}
            </p>
          ) : null}
          {larkColumns.length > 0 ? (
            <p className="m-0 text-subtle-foreground" data-testid="project-knowledge-health-lark-columns">
              {text.status.larkColumns(larkColumns, larkConfigured)}
            </p>
          ) : null}
          {staleTotal === 0 ? null : (
            <Group title={text.stale.title(staleTotal)} kind="stale" more={result.staleMore}>
              {result.stale.map((item) => (
                <Finding key={item.path} path={item.path} title={item.title} onOpen={open}>
                  {text.stale.item(formatDate(item.updatedAt), item.declared, item.endedAfter, item.referencedBy)}
                </Finding>
              ))}
            </Group>
          )}
          {result.brokenLinkTotal === 0 ? null : (
            <Group title={text.links.title(result.brokenLinkTotal, result.brokenLinkDocs)} kind="links" more={result.brokenLinkTotal - result.brokenLinks.length}>
              {result.brokenLinks.map((item, index) => (
                <Finding key={`${String(index)}:${item.path}:${String(item.line)}`} path={item.path} title={item.title} onOpen={open}>
                  {text.links.item(item.line, item.target)}
                </Finding>
              ))}
            </Group>
          )}
          {result.staleUndated > 0 ? <p className="m-0 text-subtle-foreground">{text.stale.undated(result.staleUndated)}</p> : null}
          {result.linksTruncated ? <p className="m-0 text-warning">{text.linksTruncated}</p> : null}
          {result.scanTruncated ? <p className="m-0 text-warning">{text.scanTruncated}</p> : null}
          {result.unreadable > 0 ? <p className="m-0 text-warning">{text.unreadable(result.unreadable)}</p> : null}
        </div>
      )}
    </section>
  );
}

/** 一类发现：标题、各条、没列出的还有几条。 */
function Group({ title, kind, more, children }: { title: string; kind: "status" | "stale" | "links"; more: number; children: ReactNode }) {
  const t = useT();
  return (
    <div className="flex flex-col gap-1" data-testid="project-knowledge-health-group" data-kind={kind}>
      <span className="font-medium text-foreground">{title}</span>
      <ul className="m-0 flex max-h-56 list-none flex-col gap-0.5 overflow-y-auto p-0">{children}</ul>
      {more > 0 ? <span className="text-subtle-foreground">{t.projectKnowledge.health.more(more)}</span> : null}
    </div>
  );
}

/** 一条发现：点文档名打开只读预览，后面是说明。 */
function Finding({ path, title, onOpen, children }: { path: string; title: string; onOpen(path: string): void; children: ReactNode }) {
  return (
    <li className="flex flex-wrap items-baseline gap-x-2" data-testid="project-knowledge-health-item" data-path={path}>
      <button
        type="button"
        className="max-w-full cursor-pointer truncate border-0 bg-transparent p-0 text-left text-caption text-foreground underline-offset-2 hover:underline"
        title={path}
        onClick={() => onOpen(path)}
      >
        {title}
      </button>
      <span className="min-w-0 break-all text-muted-foreground">{children}</span>
    </li>
  );
}
