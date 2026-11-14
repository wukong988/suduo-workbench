import { KNOWLEDGE_SCAFFOLD_OPTIONAL, type KnowledgeScaffoldOptional, type KnowledgeScaffoldResult } from "@suduo/client-contracts";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { FormDialog, InlineError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { currentLocale } from "../../i18n/locale.js";
import { useT } from "../../i18n/provider.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Spinner } from "@/components/ui/spinner";

/**
 * 生成文档结构（需求「项目记忆、知识库与工作方式」4.3.3）：人点了才生成。先列出要建的目录与文件——已经有的标出来、不会动——
 * 确认后才写。核心目录固定（项目总览、需求设计、开发计划、决策记录、归档），其余勾选；模板按现在的界面语言。
 * 只新建、不覆盖；一项没建成不影响其余，结果里逐项说明。
 */
export function ScaffoldDialog({ projectId, open, onOpenChange, onDone }: { projectId: string; open: boolean; onOpenChange(open: boolean): void; onDone(): unknown }) {
  const t = useT();
  const text = t.projectKnowledge.scaffold;
  const locale = currentLocale();
  const [optional, setOptional] = useState<KnowledgeScaffoldOptional[]>([]);
  const [applying, setApplying] = useState(false);
  const [result, setResult] = useState<KnowledgeScaffoldResult | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  useEffect(() => {
    if (!open) return;
    setOptional([]);
    setResult(null);
    setFailure(null);
  }, [open]);
  // 勾选按固定的顺序传（目录的先后由服务端定，这里只为让同一组勾选共用一份预览）。
  const chosen = KNOWLEDGE_SCAFFOLD_OPTIONAL.filter((section) => optional.includes(section));
  const plan = useQuery({
    queryKey: ["project-knowledge-scaffold", projectId, locale, chosen.join(",")],
    queryFn: () => api.planKnowledgeScaffold(projectId, { locale, optional: chosen }),
    enabled: open && result === null,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  // 照现在的样子建不了的（位置被文件占着、实际指到了项目目录之外）单独数：不算进「会新建」，也不算「已有」。
  const blocked = plan.data?.items.filter((item) => item.blocked !== undefined) ?? [];
  const fresh = plan.data?.items.filter((item) => !item.exists && item.blocked === undefined) ?? [];
  const existing = plan.data?.items.filter((item) => item.exists && item.blocked === undefined) ?? [];
  const apply = async () => {
    setApplying(true);
    setFailure(null);
    try {
      setResult(await api.applyKnowledgeScaffold(projectId, { locale, optional: chosen }));
      await onDone();
    } catch (cause) {
      setFailure(classifyFailure(cause));
    } finally {
      setApplying(false);
    }
  };
  return (
    <FormDialog open={open} onOpenChange={(next) => (applying ? undefined : onOpenChange(next))} title={text.title} description={result === null ? text.description : undefined} size="lg">
      <div className="flex flex-col gap-3" data-testid="knowledge-scaffold-dialog">
        {result !== null ? (
          <div className="flex flex-col gap-2 text-small" data-testid="knowledge-scaffold-result">
            <p className="m-0 text-foreground">{result.state === "unmapped" ? text.unmapped : text.done(result.created.length, result.skipped.length)}</p>
            {result.failed.length === 0 ? null : (
              <div className="flex flex-col gap-1" data-testid="knowledge-scaffold-failed">
                <p className="m-0 text-warning">{text.failedTitle(result.failed.length)}</p>
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-caption text-muted-foreground">
                  {result.failed.map((item) => (
                    <li key={item.path}>
                      <code>{item.path}</code>
                      {text.reasonSeparator}
                      {item.reason === "outside_project" ? text.reasons.outsideProject : item.reason === "not_directory" ? text.reasons.notDirectory : text.reasons.writeFailed}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="flex justify-end">
              <Button variant="secondary" onClick={() => onOpenChange(false)} data-testid="knowledge-scaffold-close">
                {text.close}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
              <legend className="mb-1 p-0 text-small font-medium">{text.optionalTitle}</legend>
              {KNOWLEDGE_SCAFFOLD_OPTIONAL.map((section) => (
                <label key={section} className="flex cursor-pointer items-start gap-2 text-small">
                  <Checkbox
                    className="mt-0.5"
                    checked={optional.includes(section)}
                    disabled={applying}
                    onCheckedChange={(checked) => setOptional((current) => (checked === true ? [...current.filter((item) => item !== section), section] : current.filter((item) => item !== section)))}
                    data-testid="knowledge-scaffold-optional"
                    data-section={section}
                  />
                  <span className="flex min-w-0 flex-col">
                    <span>{text.sections[section].label}</span>
                    <span className="text-caption text-subtle-foreground">{text.sections[section].hint}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            {plan.data === undefined ? (
              plan.isError ? (
                <InlineError kind={classifyFailure(plan.error).kind}>{text.planFailed(classifyFailure(plan.error).message)}</InlineError>
              ) : (
                <p className="m-0 flex items-center gap-2 text-small text-subtle-foreground">
                  <Spinner size="sm" />
                  {text.planning}
                </p>
              )
            ) : plan.data.state === "unmapped" ? (
              <p className="m-0 rounded-md border border-dashed border-border px-3 py-6 text-center text-small text-muted-foreground" data-testid="knowledge-scaffold-unmapped">
                {text.unmapped}
              </p>
            ) : (
              <div className="flex flex-col gap-1.5" data-testid="knowledge-scaffold-plan">
                <p className="m-0 text-small text-muted-foreground" data-testid="knowledge-scaffold-summary">
                  {fresh.length === 0 ? text.nothingNew : text.summary(fresh.length, existing.length)}
                </p>
                {blocked.length === 0 ? null : (
                  <p className="m-0 text-small text-warning" data-testid="knowledge-scaffold-blocked">
                    {text.blockedSummary(blocked.length)}
                  </p>
                )}
                <ul className="m-0 flex max-h-[38vh] list-none flex-col gap-0.5 overflow-y-auto rounded-md border border-border p-2">
                  {plan.data.items.map((item) => (
                    <li
                      key={item.path}
                      className="flex items-center gap-2 text-caption"
                      data-testid="knowledge-scaffold-item"
                      data-exists={item.exists ? "true" : "false"}
                      data-blocked={item.blocked ?? ""}
                      title={item.blocked === undefined ? undefined : item.blocked === "outside_project" ? text.reasons.outsideProject : text.reasons.notDirectory}
                    >
                      <code className={item.exists ? "min-w-0 flex-1 truncate text-subtle-foreground" : "min-w-0 flex-1 truncate text-foreground"}>
                        {item.path}
                        {item.kind === "directory" ? "/" : ""}
                      </code>
                      {item.blocked !== undefined ? (
                        <Badge variant="warning">{item.blocked === "outside_project" ? text.blockedOutside : text.blockedNotDirectory}</Badge>
                      ) : (
                        <Badge variant={item.exists ? "neutral" : "outline"}>{item.exists ? text.exists : text.willCreate}</Badge>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {failure === null ? null : <InlineError kind={failure.kind}>{text.applyFailed(failure.message)}</InlineError>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" disabled={applying} onClick={() => onOpenChange(false)}>
                {text.cancel}
              </Button>
              <Button loading={applying} disabled={plan.data === undefined || plan.data.state !== "ready" || fresh.length === 0} onClick={() => void apply()} data-testid="knowledge-scaffold-apply">
                {text.apply(fresh.length)}
              </Button>
            </div>
          </>
        )}
      </div>
    </FormDialog>
  );
}
