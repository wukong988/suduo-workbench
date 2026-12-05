import { KNOWLEDGE_LIMITS, type KnowledgeDocDto, type ProjectKnowledgeResponse } from "@suduo/client-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRightIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { api } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { InlineError } from "../../feedback/components/index.js";
import { reportFailure } from "../../feedback/report.js";
import { useT } from "../../i18n/provider.js";
import { formatRelativeTime } from "../../ui/format.js";
import { showMessage } from "../../ui/message.js";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { DocPreviewDialog } from "./DocPreviewDialog.js";
import { KnowledgeHealth } from "./KnowledgeHealth.js";
import { KnowledgeSync } from "./KnowledgeSync.js";
import { ScaffoldDialog } from "./ScaffoldDialog.js";
import { groupDocsByRequirement, groupDocsByType, summarizeKnowledge, type DocTotals } from "./logic.js";
import { projectKnowledgeKeys, projectKnowledgeQuery } from "./queries.js";

type KnowledgeView = "type" | "requirement";

/**
 * 项目设置「知识库」（ADR-0028 修订注记；需求「项目记忆、知识库与工作方式」4.2.2）：这个项目在本机目录里的文档——
 * 在哪、不在版本管理里的提醒、三类各多少、按类型或按需求看、点开只读预览。SuDuo 只读，不改任何文档（KR2）。
 */
export function ProjectKnowledgeSetting({ projectId }: { projectId: string }) {
  const t = useT();
  const text = t.projectKnowledge;
  const queryClient = useQueryClient();
  const knowledge = useQuery(projectKnowledgeQuery(projectId));
  const [view, setView] = useState<KnowledgeView>("type");
  const [previewing, setPreviewing] = useState<KnowledgeDocDto | null>(null);
  const [savingSetting, setSavingSetting] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: projectKnowledgeKeys.project(projectId) });
  const changeEnabled = async (enabled: boolean) => {
    setSavingSetting(true);
    try {
      await api.updateProjectKnowledgeSettings(projectId, { enabled });
      await refresh();
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.settings.saveFailed });
    } finally {
      setSavingSetting(false);
    }
  };
  const data = knowledge.data;
  return (
    <section className="flex max-h-[calc(100dvh-320px)] flex-col gap-3 overflow-y-auto pr-1 max-md:max-h-none max-md:overflow-visible max-md:pr-0" data-testid="project-knowledge" data-state={data?.location.state ?? "loading"}>
      <div className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className="m-0 text-small font-semibold">{text.title}</h3>
          <p className="m-0 text-caption text-muted-foreground">{text.description}</p>
        </div>
        <Button size="icon-sm" variant="ghost" className="max-md:size-11" aria-label={text.refresh} title={text.refresh} loading={knowledge.isFetching} onClick={() => void refresh()} data-testid="project-knowledge-refresh">
          <RefreshCwIcon />
        </Button>
      </div>
      {knowledge.isPending ? (
        <p className="m-0 flex items-center gap-2 text-small text-subtle-foreground">
          <Spinner size="sm" />
          {text.loading}
        </p>
      ) : knowledge.isError || data === undefined ? (
        <InlineError kind={classifyFailure(knowledge.error).kind}>{text.loadFailed(classifyFailure(knowledge.error).message)}</InlineError>
      ) : (
        <>
          <LocationRow projectId={projectId} data={data} onSaved={refresh} />
          {/* 开关不看知识库目录找没找到：目录暂时不在（换了分支、还没建）时也能看到、能改。 */}
          <label className="flex cursor-pointer items-start gap-3 rounded-md border border-border px-3 py-2.5">
            <Switch
              className="mt-0.5"
              checked={data.settings.enabled}
              disabled={savingSetting}
              onCheckedChange={(enabled) => void changeEnabled(enabled)}
              aria-label={text.settings.enabled}
              data-testid="project-knowledge-enabled"
            />
            <span className="flex min-w-0 flex-col">
              <span className="text-small">{text.settings.enabled}</span>
              <span className="text-caption text-subtle-foreground">{text.settings.enabledHint}</span>
            </span>
          </label>
          {data.location.state === "unmapped" ? (
            <p className="m-0 rounded-md border border-dashed border-border px-3 py-6 text-center text-small text-muted-foreground" data-testid="project-knowledge-unmapped">
              {text.location.unmapped}
            </p>
          ) : data.location.state === "missing" ? (
            <p className="m-0 rounded-md border border-dashed border-border px-3 py-6 text-center text-small text-muted-foreground" data-testid="project-knowledge-missing">
              {text.location.missing(data.settings.docsPath)}
            </p>
          ) : (
            <>
              {data.location.versionControlled === false ? (
                <Banner tone="warning" data-testid="project-knowledge-not-versioned">
                  {text.notVersioned}
                </Banner>
              ) : null}
              <KnowledgeSync projectId={projectId} />
              {data.truncated ? <Banner tone="warning">{text.truncated(KNOWLEDGE_LIMITS.docs)}</Banner> : null}
              {data.docs.length === 0 ? (
                <p className="m-0 rounded-md border border-dashed border-border px-3 py-6 text-center text-small text-muted-foreground" data-testid="project-knowledge-empty">
                  {text.location.empty}
                </p>
              ) : (
                <>
                  <Summary docs={data.docs} onPreview={setPreviewing} />
                  <KnowledgeHealth projectId={projectId} docs={data.docs} onPreview={setPreviewing} />
                  <SegmentedControl
                    aria-label={text.view.label}
                    size="sm"
                    value={view}
                    onValueChange={setView}
                    options={[
                      { value: "type", label: text.view.byType },
                      { value: "requirement", label: text.view.byRequirement },
                    ]}
                    className="self-start"
                    data-testid="project-knowledge-view"
                  />
                  <div className="flex shrink-0 flex-col rounded-md border border-border" data-testid="project-knowledge-list" data-view={view}>
                    {view === "type" ? <TypeList docs={data.docs} onPreview={setPreviewing} /> : <RequirementList docs={data.docs} onPreview={setPreviewing} />}
                  </div>
                </>
              )}
            </>
          )}
        </>
      )}
      <DocPreviewDialog projectId={projectId} doc={previewing} onOpenChange={(open) => (open ? undefined : setPreviewing(null))} />
    </section>
  );
}

/** 知识库位置：显示与更改（相对项目本机目录的路径）。没关联本机目录时只显示说明，不给改。 */
function LocationRow({ projectId, data, onSaved }: { projectId: string; data: ProjectKnowledgeResponse; onSaved(): Promise<unknown> }) {
  const t = useT();
  const text = t.projectKnowledge.location;
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [scaffolding, setScaffolding] = useState(false);
  if (data.location.projectRoot === null) return null;
  const save = async () => {
    if (draft === null) return;
    if (draft.trim() === "" || draft.trim() === data.settings.docsPath) {
      setDraft(null);
      return;
    }
    setSaving(true);
    try {
      const saved = await api.updateProjectKnowledgeSettings(projectId, { docsPath: draft });
      await onSaved();
      showMessage(text.saved(saved.docsPath), "success");
      setDraft(null);
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.saveFailed });
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-border px-3 py-2.5" data-testid="project-knowledge-location">
      <div className="flex flex-wrap items-center gap-2">
        <span className="shrink-0 text-small font-medium">{text.label}</span>
        {draft === null ? (
          <>
            <code className="min-w-0 truncate rounded-sm bg-muted px-1.5 py-0.5 text-caption" data-testid="project-knowledge-path">
              {data.settings.docsPath}
            </code>
            <span className="flex-1" />
            <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setDraft(data.settings.docsPath)} data-testid="project-knowledge-change">
              {text.change}
            </Button>
            {/* 生成文档结构（4.3.3）：人点了才生成；先列出要建的，确认后才写，已有的不动。 */}
            <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setScaffolding(true)} title={t.projectKnowledge.scaffold.hint} data-testid="project-knowledge-scaffold">
              {t.projectKnowledge.scaffold.action}
            </Button>
            <ScaffoldDialog projectId={projectId} open={scaffolding} onOpenChange={setScaffolding} onDone={onSaved} />
          </>
        ) : (
          <form
            className="flex min-w-0 flex-1 items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <Input
              className="min-w-0 flex-1"
              value={draft}
              placeholder={text.placeholder}
              aria-label={text.label}
              onChange={(event) => setDraft(event.target.value)}
              data-testid="project-knowledge-path-input"
            />
            <Button type="submit" size="sm" loading={saving} data-testid="project-knowledge-path-save">
              {text.save}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(null)}>
              {text.cancel}
            </Button>
          </form>
        )}
      </div>
      <p className="m-0 break-all text-caption text-subtle-foreground">{draft === null ? text.inRoot(data.location.projectRoot) : text.hint}</p>
    </div>
  );
}

/** 体量概览：三类各多少，下面折叠「需要留意」。 */
function Summary({ docs, onPreview }: { docs: readonly KnowledgeDocDto[]; onPreview(doc: KnowledgeDocDto): void }) {
  const t = useT();
  const text = t.projectKnowledge;
  const summary = summarizeKnowledge(docs);
  const rest: DocTotals = { count: summary.archived.count + summary.other.count, chars: summary.archived.chars + summary.other.chars };
  const tile = (label: string, hint: string, totals: DocTotals, kind: string) => (
    <div className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-md border border-border px-3 py-2" data-testid="project-knowledge-tile" data-kind={kind}>
      <span className="text-caption text-muted-foreground">{label}</span>
      <span className="text-small font-semibold">
        {text.summary.count(totals.count)} · {t.projectKnowledge.size(totals.chars)}
      </span>
      <span className="truncate text-caption text-subtle-foreground" title={hint}>
        {hint}
      </span>
    </div>
  );
  const attention = summary.typeInferred.length + summary.noStatus.length + summary.unlinked.length;
  return (
    <div className="flex flex-col gap-2" data-testid="project-knowledge-summary">
      <div className="flex gap-2 max-md:flex-col">
        {tile(text.summary.evergreen, text.summary.evergreenHint, summary.evergreen, "evergreen")}
        {tile(text.summary.process, text.summary.processHint(summary.process.active, summary.process.ended), summary.process, "process")}
        {tile(text.summary.rest, text.summary.restHint(summary.archived.count, summary.other.count, summary.templates), rest, "rest")}
      </div>
      <Collapsible>
        <CollapsibleTrigger className="group flex items-center gap-1 text-caption text-muted-foreground hover:text-foreground" data-testid="project-knowledge-attention-toggle">
          <ChevronRightIcon className="size-3.5 transition-transform group-data-[state=open]:rotate-90" aria-hidden="true" />
          {text.attention.title(attention)}
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="mt-1.5 flex flex-col gap-1 rounded-md bg-muted px-3 py-2 text-caption text-muted-foreground" data-testid="project-knowledge-attention">
            <AttentionList label={text.attention.typeInferred(summary.typeInferred.length)} docs={summary.typeInferred} kind="type-inferred" onPreview={onPreview} />
            <AttentionList label={text.attention.noStatus(summary.noStatus.length)} docs={summary.noStatus} kind="no-status" onPreview={onPreview} />
            <AttentionList label={text.attention.unlinked(summary.unlinked.length)} docs={summary.unlinked} kind="unlinked" onPreview={onPreview} />
            <AttentionList label={text.attention.largest} docs={summary.largest} kind="largest" sizes onPreview={onPreview} />
            <span className="text-subtle-foreground">{text.attention.hint}</span>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

/** 「需要留意」里的一类：说明 + 是哪几篇（最多列 5 篇，可以点开看），让人找得到要改的文档。没有就不显示。 */
function AttentionList({ label, docs, kind, sizes = false, onPreview }: { label: string; docs: readonly KnowledgeDocDto[]; kind: string; sizes?: boolean; onPreview(doc: KnowledgeDocDto): void }) {
  const t = useT();
  if (docs.length === 0) return null;
  const shown = docs.slice(0, 5);
  return (
    <div className="flex flex-col gap-0.5" data-testid="project-knowledge-attention-list" data-kind={kind}>
      <span className="font-medium text-foreground">{label}</span>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {shown.map((doc) => (
          <li key={doc.path} className="flex items-center gap-2">
            <button
              type="button"
              className="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-caption text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              title={doc.path}
              onClick={() => onPreview(doc)}
            >
              {doc.title}
            </button>
            {sizes ? <span className="shrink-0 text-subtle-foreground">{t.projectKnowledge.size(doc.chars)}</span> : null}
          </li>
        ))}
        {docs.length > shown.length ? <li className="text-subtle-foreground">{t.projectKnowledge.attention.more(docs.length - shown.length)}</li> : null}
      </ul>
    </div>
  );
}

function GroupHeader({ label, totals, badge }: { label: string; totals: DocTotals; badge?: { label: string; ended: boolean } }) {
  const t = useT();
  return (
    <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-border bg-muted px-3 py-1.5 text-caption" data-testid="project-knowledge-group">
      <span className="min-w-0 truncate font-medium text-foreground" title={label}>
        {label}
      </span>
      {badge === undefined ? null : <Badge variant={badge.ended ? "neutral" : "primary"}>{badge.label}</Badge>}
      <span className="flex-1" />
      <span className="shrink-0 text-subtle-foreground">
        {t.projectKnowledge.summary.count(totals.count)} · {t.projectKnowledge.size(totals.chars)}
      </span>
    </div>
  );
}

function DocRow({ doc, showType, onPreview }: { doc: KnowledgeDocDto; showType: boolean; onPreview(doc: KnowledgeDocDto): void }) {
  const t = useT();
  const text = t.projectKnowledge;
  return (
    <button
      type="button"
      className="flex w-full cursor-pointer flex-col gap-0.5 border-0 border-b border-border bg-transparent px-3 py-2 text-left last:border-b-0 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset max-md:min-h-12 max-md:py-2.5"
      aria-label={text.doc.open(doc.title)}
      onClick={() => onPreview(doc)}
      data-testid="project-knowledge-doc"
      data-path={doc.path}
    >
      <span className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-small" title={doc.title}>
          {doc.title}
        </span>
        {showType ? <Badge variant="neutral">{text.types[doc.docType]}</Badge> : null}
        {doc.typeInferred ? <Badge variant="outline">{text.doc.inferred}</Badge> : null}
        {doc.lifecycle === "process" && !showType && doc.requirementKey !== null ? <Badge variant="outline">{doc.requirementKey}</Badge> : null}
        {doc.status !== null ? (
          <Badge variant={doc.ended ? "neutral" : "primary"}>{doc.status}</Badge>
        ) : doc.ended ? (
          <Badge variant="neutral">{text.doc.ended}</Badge>
        ) : doc.lifecycle === "process" ? (
          <Badge variant="warning">{text.doc.noStatus}</Badge>
        ) : null}
      </span>
      <span className="flex items-center gap-2 text-caption text-subtle-foreground">
        <span className="min-w-0 flex-1 truncate" title={doc.path}>
          {doc.path}
        </span>
        <span className="shrink-0">{t.projectKnowledge.size(doc.chars)}</span>
        <span className="shrink-0">{text.doc.modified(formatRelativeTime(doc.modifiedAt))}</span>
      </span>
    </button>
  );
}

function TypeList({ docs, onPreview }: { docs: readonly KnowledgeDocDto[]; onPreview(doc: KnowledgeDocDto): void }) {
  const t = useT();
  return (
    <>
      {groupDocsByType(docs).map((group) => (
        <div key={group.type} data-testid="project-knowledge-type-group" data-type={group.type}>
          <GroupHeader label={t.projectKnowledge.types[group.type]} totals={group.totals} />
          {group.docs.map((doc) => (
            <DocRow key={doc.path} doc={doc} showType={false} onPreview={onPreview} />
          ))}
        </div>
      ))}
    </>
  );
}

function RequirementList({ docs, onPreview }: { docs: readonly KnowledgeDocDto[]; onPreview(doc: KnowledgeDocDto): void }) {
  const t = useT();
  const text = t.projectKnowledge.requirementGroup;
  const { groups, unlinked } = groupDocsByRequirement(docs);
  if (groups.length === 0 && unlinked.length === 0) {
    return <p className="m-0 px-3 py-6 text-center text-small text-muted-foreground">{text.none}</p>;
  }
  return (
    <>
      {groups.map((group) => (
        <div key={group.key} data-testid="project-knowledge-requirement-group" data-key={group.key}>
          <GroupHeader
            label={`${group.key} · ${group.title ?? text.untitled}`}
            totals={group.totals}
            badge={{ label: group.ended ? text.ended : text.active, ended: group.ended }}
          />
          {group.docs.map((doc) => (
            <DocRow key={doc.path} doc={doc} showType onPreview={onPreview} />
          ))}
        </div>
      ))}
      {unlinked.length === 0 ? null : (
        <div data-testid="project-knowledge-unlinked-group">
          <GroupHeader label={text.unlinked} totals={{ count: unlinked.length, chars: unlinked.reduce((sum, doc) => sum + doc.chars, 0) }} />
          {unlinked.map((doc) => (
            <DocRow key={doc.path} doc={doc} showType onPreview={onPreview} />
          ))}
        </div>
      )}
    </>
  );
}
