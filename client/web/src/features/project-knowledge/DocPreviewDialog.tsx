import type { KnowledgeDocDto } from "@suduo/client-contracts";
import { useQuery } from "@tanstack/react-query";
import { classifyFailure } from "../../feedback/classify.js";
import { InlineError } from "../../feedback/components/index.js";
import { useT } from "../../i18n/provider.js";
import { Markdown } from "../../ui/markdown.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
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
    <Dialog open={doc !== null} onOpenChange={onOpenChange}>
      <DialogContent size="lg" data-testid="knowledge-doc-preview">
        <DialogHeader>
          <DialogTitle>{doc?.title ?? ""}</DialogTitle>
          <DialogDescription className="break-all">{doc?.path ?? ""}</DialogDescription>
        </DialogHeader>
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
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            {text.preview.close}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
