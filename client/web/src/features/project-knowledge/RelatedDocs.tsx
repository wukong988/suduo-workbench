import type { KnowledgeDocDto } from "@suduo/client-contracts";
import { useQuery } from "@tanstack/react-query";
import { FileTextIcon, ListChecksIcon } from "lucide-react";
import { useId, useState } from "react";
import { classifyFailure } from "../../feedback/classify.js";
import { useT } from "../../i18n/provider.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DocPreviewDialog } from "./DocPreviewDialog.js";
import { docAbsolutePath, docsForRequirement } from "./logic.js";
import { projectKnowledgeQuery } from "./queries.js";

/**
 * 会话右栏「需求」标签里的「相关文档」（需求「项目记忆、知识库与工作方式」KR10）：知识库里关联到这条需求的文档
 * （需求文档、技术设计……），点开在右侧预览。没有关联文档时整段不显示（它是辅助信息，不占地方）；知识库读不出来时
 * 说「查不到：原因」并给重试，不显示成「没有」（同这个面板其余部分的约定）。
 * `onOpenDoc` 收文档的绝对路径（会话的文件预览认绝对路径）；没给时用自带的只读预览。
 * 需求详情页、Lark 行详情页的侧栏也用它（K4，KB5）：不给 `onOpenDoc` 与 `wrapUp`，`headingLevel` 给 2（侧栏各段是二级标题）。
 *
 * `wrapUp`（K2-4，KW1–KW4）：给了就在这里放「交付收尾」——人点了，由会话替人给 Agent 发一条预置的话（SuDuo 自己不改文档）。
 * `completed` 是这条需求在看板上是不是做完了（SuDuo 需求看状态，Lark 行按所在的列名认；不知道为 null）：做完了而文档里还有没写成已结束的，
 * 提示「文档还没收尾」。
 * 项目没有可用的知识库（没找到目录、开关关着）时不放这个入口；有知识库而这条需求还没有文档时，照样放（常青文档、决策、记忆也要收尾）。
 */
export function RelatedDocs({
  projectId,
  requirementKey,
  onOpenDoc,
  wrapUp,
  headingLevel = 3,
}: {
  projectId: string;
  requirementKey: string | null;
  onOpenDoc?: ((path: string) => void) | undefined;
  wrapUp?: { completed: boolean | null; onRequest(): void } | undefined;
  headingLevel?: 2 | 3;
}) {
  const t = useT();
  const text = t.projectKnowledge;
  const knowledge = useQuery({ ...projectKnowledgeQuery(projectId), enabled: requirementKey !== null });
  const [previewing, setPreviewing] = useState<KnowledgeDocDto | null>(null);
  const headingId = useId();
  const Heading = headingLevel === 2 ? "h2" : "h3";
  const docs = docsForRequirement(knowledge.data?.docs ?? [], requirementKey);
  if (requirementKey !== null && knowledge.isError && knowledge.data === undefined) {
    return (
      <section className="flex flex-col gap-1.5" aria-labelledby={headingId} data-testid="requirement-related-docs" data-state="error">
        <Heading id={headingId} className="m-0 text-small font-semibold text-foreground">
          {text.related.title}
        </Heading>
        <div className="flex items-center gap-2 rounded-sm bg-danger-soft px-2.5 py-1.5 text-small text-foreground" role="alert">
          <span className="min-w-0 flex-1">{text.related.failed(classifyFailure(knowledge.error).message)}</span>
          <Button size="sm" variant="ghost" loading={knowledge.isFetching} onClick={() => void knowledge.refetch()} data-testid="requirement-related-docs-retry">
            {text.related.retry}
          </Button>
        </div>
      </section>
    );
  }
  const canWrapUp = wrapUp !== undefined && requirementKey !== null && knowledge.data !== undefined && knowledge.data.location.state === "ready" && knowledge.data.settings.enabled;
  if (docs.length === 0 && !canWrapUp) return null;
  // 只看这条需求的过程文档（需求、技术设计……）：关联的常青文档、决策记录没有「已交付」这回事，不能让提示永远消不掉。
  const pending = canWrapUp && wrapUp.completed === true && docs.some((doc) => doc.lifecycle === "process" && !doc.ended);
  const root = knowledge.data?.location.projectRoot ?? null;
  const open = (doc: KnowledgeDocDto) => {
    if (onOpenDoc !== undefined && root !== null) onOpenDoc(docAbsolutePath(root, doc.path));
    else setPreviewing(doc);
  };
  return (
    <section className="flex flex-col gap-1.5" aria-labelledby={headingId} data-testid="requirement-related-docs">
      <div className="flex items-center gap-2">
        <Heading id={headingId} className="m-0 min-w-0 flex-1 text-small font-semibold text-foreground" title={onOpenDoc === undefined ? text.related.hintPreview : text.related.hint}>
          {text.related.title}
          <span className="ml-1.5 font-normal text-subtle-foreground">{docs.length}</span>
        </Heading>
        {canWrapUp ? (
          <Button size="sm" variant={pending ? "secondary" : "ghost"} title={text.wrapUp.hint} onClick={() => wrapUp.onRequest()} data-testid="requirement-wrap-up">
            <ListChecksIcon />
            {text.wrapUp.action}
          </Button>
        ) : null}
      </div>
      {pending ? (
        <p className="m-0 rounded-sm bg-warning-soft px-2.5 py-1.5 text-caption text-foreground" data-testid="requirement-wrap-up-pending">
          {text.wrapUp.pending}
        </p>
      ) : null}
      {docs.length === 0 ? <p className="m-0 text-caption text-subtle-foreground">{text.related.none}</p> : null}
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {docs.map((doc) => (
          <li key={doc.path}>
            <button
              type="button"
              className="flex w-full cursor-pointer items-center gap-2 rounded-sm border-0 bg-transparent px-1.5 py-1 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              title={doc.path}
              onClick={() => open(doc)}
              data-testid="requirement-related-doc"
              data-path={doc.path}
            >
              <FileTextIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-small">{doc.title}</span>
              <Badge variant="neutral">{text.types[doc.docType]}</Badge>
              <span className="shrink-0 text-caption text-subtle-foreground">{t.projectKnowledge.size(doc.chars)}</span>
            </button>
          </li>
        ))}
      </ul>
      <DocPreviewDialog projectId={projectId} doc={previewing} onOpenChange={(next) => (next ? undefined : setPreviewing(null))} />
    </section>
  );
}
