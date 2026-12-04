import type { KnowledgeDocDto } from "@suduo/client-contracts";
import { useQuery } from "@tanstack/react-query";
import { classifyFailure } from "../../feedback/classify.js";
import { InlineError } from "../../feedback/components/index.js";
import { useT } from "../../i18n/provider.js";
import { Markdown } from "../../ui/markdown.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  AdaptiveDialog,
  AdaptiveDialogContent,
  AdaptiveDialogDescription,
  AdaptiveDialogFooter,
  AdaptiveDialogHeader,
  AdaptiveDialogTitle,
} from "@/components/ui/adaptive-dialog";
import { Spinner } from "@/components/ui/spinner";
import { stripFrontmatter } from "./logic.js";
import { knowledgeDocQuery } from "./queries.js";

/**
 * 知识库里一篇文档的只读预览（需求「项目记忆、知识库与工作方式」4.2.2）：渲染 Markdown，文档头部不显示在正文里
 * （类型、状态、关联需求在标题下面用标签带出）。只读——改文档去编辑器里改。
 */
export function DocPreviewDialog({ projectId, doc, onOpenChange }: { projectId: string; doc: KnowledgeDocDto | null; onOpenChange(open: boolean): void }) {
  const t = useT();
  const text = t.projectKnowledge;
  const content = useQuery({ ...knowledgeDocQuery(projectId, doc?.path ?? ""), enabled: doc !== null });
  const body = content.data === undefined ? "" : stripFrontmatter(content.data.content);
  return (
    <AdaptiveDialog open={doc !== null} onOpenChange={onOpenChange}>
      <AdaptiveDialogContent size="lg" mobileSize="full" data-testid="knowledge-doc-preview">
        <AdaptiveDialogHeader>
          <AdaptiveDialogTitle>{doc?.title ?? ""}</AdaptiveDialogTitle>
          <AdaptiveDialogDescription className="break-all">{doc?.path ?? ""}</AdaptiveDialogDescription>
        </AdaptiveDialogHeader>
        {doc === null ? null : (
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="neutral">{text.types[doc.docType]}</Badge>
            {doc.requirementKey === null ? null : <Badge variant="outline">{doc.requirementKey}</Badge>}
            {doc.status === null ? null : <Badge variant={doc.ended ? "neutral" : "primary"}>{doc.status}</Badge>}
            <span className="text-caption text-subtle-foreground">{t.projectKnowledge.size(doc.chars)}</span>
          </div>
        )}
        <div className="max-h-[56vh] min-h-[160px] overflow-y-auto rounded-md border border-border px-4 py-3" data-testid="knowledge-doc-content">
          {content.isPending ? (
            <p className="m-0 flex items-center gap-2 text-small text-subtle-foreground">
              <Spinner size="sm" />
              {text.preview.loading}
            </p>
          ) : content.isError ? (
            <InlineError kind={classifyFailure(content.error).kind}>{text.preview.loadFailed(classifyFailure(content.error).message)}</InlineError>
          ) : body.trim() === "" ? (
            <p className="m-0 text-small text-muted-foreground">{text.preview.empty}</p>
          ) : (
            <Markdown text={body} />
          )}
        </div>
        {content.data?.truncated === true ? <p className="m-0 text-caption text-warning">{text.preview.truncated}</p> : null}
        <AdaptiveDialogFooter>
          <Button variant="secondary" className="max-md:min-h-11 max-md:w-full" onClick={() => onOpenChange(false)}>
            {text.preview.close}
          </Button>
        </AdaptiveDialogFooter>
      </AdaptiveDialogContent>
    </AdaptiveDialog>
  );
}
