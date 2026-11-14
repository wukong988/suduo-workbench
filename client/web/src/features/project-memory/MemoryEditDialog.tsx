import { PROJECT_MEMORY_LIMITS, PROJECT_MEMORY_TYPES, type ProjectMemoryDto, type SaveProjectMemoryResponse } from "@suduo/client-contracts";
import { useQuery } from "@tanstack/react-query";
import { HistoryIcon } from "lucide-react";
import { useState } from "react";
import { api } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { FormDialog, InlineError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { useT } from "../../i18n/provider.js";
import { formatDateTime } from "../../ui/format.js";
import { showMessage } from "../../ui/message.js";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { EMPTY_MEMORY_DRAFT, memoryDraftErrors, memoryLength, memoryRequestOf, memorySourceLabel, sameMemoryDraft, type MemoryDraft } from "./logic.js";
import { projectMemoryKeys } from "./queries.js";

/** 正在编辑的对象：新建，或已有的一条。 */
export type MemoryEditTarget = { mode: "create" } | { mode: "edit"; item: ProjectMemoryDto };

function draftOf(target: MemoryEditTarget | null): MemoryDraft {
  if (target === null || target.mode === "create") return EMPTY_MEMORY_DRAFT;
  const { name, description, type, content, requirementKey } = target.item;
  return { name, description, type, content, requirementKey: requirementKey ?? "" };
}

/**
 * 新建 / 编辑一条记忆（需求 4.1.4）。保存不比对版本：打开之后 Agent 又改过这条时照常保存，对方那一版留在历史里（ADR-0004）。
 * 编辑时可以看历史版本、把某一版取回编辑框。名字被别的记忆占用时本机服务自动加序号，保存后告知。
 */
export function MemoryEditDialog({
  projectId,
  target,
  onOpenChange,
  onSaved,
}: {
  projectId: string;
  target: MemoryEditTarget | null;
  onOpenChange(open: boolean): void;
  onSaved(response: SaveProjectMemoryResponse): void | Promise<void>;
}) {
  const t = useT();
  const text = t.projectMemory.dialog;
  const [openedFor, setOpenedFor] = useState(target);
  const [draft, setDraft] = useState<MemoryDraft>(() => draftOf(target));
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  if (openedFor !== target) {
    setOpenedFor(target);
    setDraft(draftOf(target));
    setTouched(false);
    setFailure(null);
    setShowHistory(false);
  }
  const editing = target !== null && target.mode === "edit" ? target.item : null;
  const revisions = useQuery({
    queryKey: projectMemoryKeys.revisions(projectId, editing?.id ?? ""),
    queryFn: () => api.listProjectMemoryRevisions(projectId, editing!.id),
    enabled: editing !== null && showHistory,
    staleTime: 0,
  });
  const errors = memoryDraftErrors(draft, text);
  const invalid = errors.name !== null || errors.description !== null || errors.content !== null || errors.requirementKey !== null;
  const dirty = !sameMemoryDraft(draft, draftOf(target));
  const set = (patch: Partial<MemoryDraft>) => setDraft((current) => ({ ...current, ...patch }));

  const save = async () => {
    if (target === null) return;
    setTouched(true);
    if (invalid) return;
    if (editing !== null && !dirty) {
      onOpenChange(false);
      return;
    }
    setSaving(true);
    setFailure(null);
    try {
      // 编辑时带上打开时看到的更新时间：只用来检测期间有没有被别人改过，本机服务不会因此拒绝。
      const response =
        editing === null
          ? await api.createProjectMemory(projectId, memoryRequestOf(draft))
          : await api.updateProjectMemory(projectId, editing.id, { ...memoryRequestOf(draft), baseUpdatedAt: editing.updatedAt });
      if (response.renamedFrom !== null) showMessage(t.projectMemory.renamed(response.renamedFrom, response.item.name), "warning");
      // 期间被删除 / 被别人改过：照常保存了，告诉人发生了什么、对方那一版在哪。
      if (response.restored) showMessage(text.savedRestored(response.item.name), "warning");
      else if (response.overwritten !== null) {
        showMessage(text.savedOverwritten(memorySourceLabel(response.overwritten.source, t.projectMemory.source), formatDateTime(response.overwritten.updatedAt)), "warning");
      } else if (response.renamedFrom === null) showMessage(text.saved(response.item.name), "success");
      await onSaved(response);
      onOpenChange(false);
    } catch (cause) {
      setFailure(classifyFailure(cause));
    } finally {
      setSaving(false);
    }
  };

  const contentLength = memoryLength(draft.content.trim());
  return (
    <FormDialog
      open={target !== null}
      onOpenChange={onOpenChange}
      title={editing === null ? text.createTitle : text.editTitle}
      description={text.description}
      hasUnsavedChanges={dirty}
      size="lg"
    >
      <form
        className="flex flex-col gap-4"
        data-testid="project-memory-dialog"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <Field label={text.name} required error={touched ? errors.name : null}>
          <Input
            value={draft.name}
            placeholder={text.namePlaceholder}
            onChange={(event) => set({ name: event.target.value })}
            data-testid="project-memory-name"
          />
        </Field>
        <Field label={text.memoryDescription} required error={touched ? errors.description : null}>
          <Input
            value={draft.description}
            placeholder={text.descriptionPlaceholder}
            onChange={(event) => set({ description: event.target.value })}
            data-testid="project-memory-description"
          />
        </Field>
        <div className="flex flex-col gap-1.5">
          <span className="text-small font-medium text-foreground" id="project-memory-type-label">
            {text.type}
          </span>
          <SegmentedControl
            aria-labelledby="project-memory-type-label"
            value={draft.type}
            onValueChange={(type) => set({ type })}
            options={PROJECT_MEMORY_TYPES.map((type) => ({ value: type, label: t.projectMemory.types[type] }))}
            className="self-start"
            data-testid="project-memory-type"
          />
          <p className="m-0 text-caption text-subtle-foreground">{t.projectMemory.typeHints[draft.type]}</p>
        </div>
        <Field
          label={text.content}
          required
          error={touched || contentLength > PROJECT_MEMORY_LIMITS.content ? errors.content : null}
          hint={text.count(contentLength, PROJECT_MEMORY_LIMITS.content)}
        >
          <Textarea
            rows={9}
            value={draft.content}
            placeholder={text.contentPlaceholder}
            onChange={(event) => set({ content: event.target.value })}
            className="font-mono text-caption"
            data-testid="project-memory-content"
          />
        </Field>
        <Field label={text.requirement} error={touched ? errors.requirementKey : null} hint={text.requirementHint}>
          <Input
            value={draft.requirementKey}
            placeholder={text.requirementPlaceholder}
            onChange={(event) => set({ requirementKey: event.target.value })}
            className="max-w-[200px]"
            data-testid="project-memory-requirement"
          />
        </Field>
        {failure === null ? null : <InlineError kind={failure.kind}>{failure.message}</InlineError>}
        {editing !== null && showHistory ? (
          <section className="flex flex-col gap-1" data-testid="project-memory-revisions">
            {revisions.isError ? (
              <p className="m-0 text-caption text-danger">{text.historyLoadFailed}</p>
            ) : revisions.data === undefined ? null : revisions.data.items.length === 0 ? (
              <p className="m-0 text-caption text-subtle-foreground">{text.historyEmpty}</p>
            ) : (
              <ul className="m-0 flex max-h-40 list-none flex-col gap-1 overflow-y-auto p-0">
                {revisions.data.items.map((revision) => (
                  <li key={revision.id} className="flex items-center gap-2 text-caption text-muted-foreground" data-testid="project-memory-revision">
                    <span className="min-w-0 flex-1 truncate" title={revision.description}>
                      {text.historyItem(formatDateTime(revision.writtenAt), memorySourceLabel(revision.source, t.projectMemory.source))}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        set({ name: revision.name, description: revision.description, type: revision.type, content: revision.content });
                        showMessage(text.revisionLoaded, "info");
                      }}
                    >
                      {text.useRevision}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : null}
        <div className="flex items-center gap-2">
          {editing !== null ? (
            <Button type="button" size="sm" variant="ghost" onClick={() => setShowHistory((open) => !open)} data-testid="project-memory-history">
              <HistoryIcon />
              {text.history}
            </Button>
          ) : null}
          <span className="flex-1" />
          <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
            {text.cancel}
          </Button>
          <Button type="submit" loading={saving} data-testid="project-memory-save">
            {text.save}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}
