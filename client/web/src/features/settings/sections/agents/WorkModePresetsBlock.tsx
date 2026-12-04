import { useQuery } from "@tanstack/react-query";
import type { AgentDto, WorkModePresetDto } from "@suduo/client-contracts";
import { MoreHorizontalIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { AdaptiveMenu, AdaptiveMenuContent, AdaptiveMenuItem, AdaptiveMenuSeparator, AdaptiveMenuTrigger } from "@/components/ui/adaptive-menu";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ConfirmDialog, FormDialog, RegionError } from "../../../../feedback/components/index.js";
import { useT } from "../../../../i18n/provider.js";
import { useLayoutTier } from "../../../../ui/layout-tier.js";
import { knownAgentName } from "../../../agents/known-agents.js";
import { isUsable } from "../../../agents/queries.js";
import {
  isSelectable,
  presetAvailability,
  presetLabel,
  unavailableLabel,
  useWorkModePresetMutations,
  workerCandidates,
  workModePresetsQuery,
} from "../../../collab/work-mode-presets.js";
import { ItemList, ItemRow, rowLabelId, SaveStatus, SettingsRow, StatusPill, useSaveIndicator } from "../../components/kit.js";
import { useQueryFailure } from "../../use-query-failure.js";

/** Select 控件里代表「单独做」（defaultPresetId = null）的哨兵值。 */
const SOLO_VALUE = "__solo__";


/**
 * 设置 › AI Agent 总览里的「默认分工」与「分工组合」（分工组合需求 R1）：
 * 常用的「主理 + 执行」搭配放这里，开工时一键选；删除默认组合时默认自动回到「单独做」。
 */
export function WorkModePresetsBlock({ agents, defaultAgentId }: { agents: readonly AgentDto[]; defaultAgentId: string }) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const workModeText = t.acceptance.workMode;
  const text = workModeText.presets;
  const presetsQuery = useQuery(workModePresetsQuery);
  const failure = useQueryFailure(presetsQuery);
  const mutations = useWorkModePresetMutations();
  const [defaultSaved, trackDefault] = useSaveIndicator();
  const [editing, setEditing] = useState<WorkModePresetDto | "new" | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<WorkModePresetDto | null>(null);

  const nameOf = (agentId: string) => agents.find((agent) => agent.id === agentId)?.displayName ?? knownAgentName(agentId) ?? agentId;
  const presets = presetsQuery.data?.presets ?? [];
  const defaultPresetId = presetsQuery.data?.defaultPresetId ?? null;
  const defaultValue = defaultPresetId !== null && presets.some((preset) => preset.id === defaultPresetId) ? defaultPresetId : SOLO_VALUE;

  return (
    <>
      <SettingsRow
        anchor="work-mode-default"
        title={text.defaultTitle}
        description={text.defaultDescription}
        status={<SaveStatus state={defaultSaved} />}
      >
        <Select
          value={defaultValue}
          disabled={presetsQuery.isPending || presetsQuery.isError}
          onValueChange={(next) => {
            const presetId = next === SOLO_VALUE ? null : next;
            trackDefault(mutations.setDefault.mutateAsync(presetId));
          }}
        >
          <SelectTrigger className="w-64 max-md:w-full" aria-labelledby={rowLabelId("work-mode-default")} data-testid="work-mode-default-select">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={SOLO_VALUE}>{workModeText.solo}</SelectItem>
            {presets.map((preset) => (
              <SelectItem key={preset.id} value={preset.id}>
                {presetLabel(preset, nameOf, t)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>

      <SettingsRow anchor="work-mode-presets" title={text.title} description={text.description} stacked>
        {presetsQuery.isError ? (
          <RegionError
            kind={failure?.kind ?? "unknown"}
            message={failure?.message ?? text.loadFailed}
            busy={presetsQuery.isFetching}
            onRetry={() => void presetsQuery.refetch()}
          />
        ) : (
          <>
            {presets.length === 0 ? (
              <p className="m-0 text-small text-muted-foreground" data-testid="work-mode-preset-empty">
                {text.empty}
              </p>
            ) : (
              <ItemList label={text.listLabel}>
                {presets.map((preset) => {
                  const label = presetLabel(preset, nameOf, t);
                  const isDefault = preset.id === defaultPresetId;
                  const availability = presetAvailability(preset, agents);
                  const problemIds: string[] = [];
                  if (!availability.leadUsable) problemIds.push(preset.leadAgentId);
                  for (const id of availability.skipped) {
                    if (!problemIds.includes(id)) problemIds.push(id);
                  }
                  const warningText =
                    problemIds.length === 0
                      ? null
                      : problemIds.map((id) => unavailableLabel(id, agents, nameOf, text.unavailable)).join(" · ");

                  return (
                    <ItemRow key={preset.id} data-testid="work-mode-preset-row" data-preset-id={preset.id}>
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-body font-medium text-foreground">{label}</span>
                          {isDefault ? <StatusPill tone="neutral">{text.defaultBadge}</StatusPill> : null}
                          {warningText === null ? null : <StatusPill tone="warning">{warningText}</StatusPill>}
                        </div>
                        <span className="text-caption text-subtle-foreground">
                          {text.summary(nameOf(preset.leadAgentId), preset.workerAgentIds.map(nameOf))}
                        </span>
                      </div>
                      {phone ? (
                        <AdaptiveMenu modal={false}>
                          <AdaptiveMenuTrigger asChild>
                            <Button
                              type="button"
                              size="icon-sm"
                              variant="ghost"
                              className="size-11"
                              aria-label={t.shell.mobile.moreActions}
                              data-testid="work-mode-preset-more"
                              data-preset-id={preset.id}
                            >
                              <MoreHorizontalIcon />
                            </Button>
                          </AdaptiveMenuTrigger>
                          <AdaptiveMenuContent align="end" title={label}>
                            <AdaptiveMenuItem
                              data-testid="work-mode-preset-edit"
                              data-preset-id={preset.id}
                              onSelect={() => setEditing(preset)}
                            >
                              <PencilIcon />
                              {text.edit}
                            </AdaptiveMenuItem>
                            <AdaptiveMenuSeparator />
                            <AdaptiveMenuItem
                              variant="danger"
                              data-testid="work-mode-preset-delete"
                              data-preset-id={preset.id}
                              onSelect={() => setPendingRemoval(preset)}
                            >
                              <Trash2Icon />
                              {text.remove}
                            </AdaptiveMenuItem>
                          </AdaptiveMenuContent>
                        </AdaptiveMenu>
                      ) : (
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="ghost"
                            aria-label={text.editLabel(label)}
                            title={text.edit}
                            data-testid="work-mode-preset-edit"
                            data-preset-id={preset.id}
                            onClick={() => setEditing(preset)}
                          >
                            <PencilIcon />
                          </Button>
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="ghost"
                            aria-label={text.removeLabel(label)}
                            title={text.remove}
                            data-testid="work-mode-preset-delete"
                            data-preset-id={preset.id}
                            onClick={() => setPendingRemoval(preset)}
                          >
                            <Trash2Icon />
                          </Button>
                        </div>
                      )}
                    </ItemRow>
                  );
                })}
              </ItemList>
            )}
            <div>
              <Button type="button" variant="secondary" size="sm" className="max-md:min-h-11 max-md:w-full" data-testid="work-mode-preset-new" onClick={() => setEditing("new")}>
                <PlusIcon />
                {text.create}
              </Button>
            </div>
          </>
        )}
      </SettingsRow>

      <WorkModePresetDialog
        target={editing}
        agents={agents}
        defaultAgentId={defaultAgentId}
        nameOf={nameOf}
        saving={mutations.create.isPending || mutations.update.isPending}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
        onSave={async (body) => {
          try {
            if (editing === "new" || editing === null) {
              await mutations.create.mutateAsync(body);
            } else {
              await mutations.update.mutateAsync({ presetId: editing.id, body });
            }
            setEditing(null);
          } catch {
            // 失败提示由 useWorkModePresetMutations 的 onError 统一处理。
          }
        }}
      />

      <ConfirmDialog
        open={pendingRemoval !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemoval(null);
        }}
        title={text.deleteConfirm.title(pendingRemoval === null ? "" : presetLabel(pendingRemoval, nameOf, t))}
        description={text.deleteConfirm.description}
        confirmLabel={text.deleteConfirm.confirm}
        onConfirm={() => {
          if (pendingRemoval === null) return;
          const id = pendingRemoval.id;
          setPendingRemoval(null);
          mutations.remove.mutate(id);
        }}
      />
    </>
  );
}

interface PresetDraft {
  name: string;
  leadAgentId: string;
  workerAgentIds: string[];
}

function initialDraft(
  target: WorkModePresetDto | "new" | null,
  agents: readonly AgentDto[],
  defaultAgentId: string,
): PresetDraft {
  const selectable = agents.filter(isSelectable);
  if (target === null || target === "new") {
    const leadAgentId = selectable.some((agent) => agent.id === defaultAgentId)
      ? defaultAgentId
      : (selectable[0]?.id ?? "");
    return { name: "", leadAgentId, workerAgentIds: [] };
  }
  // 暂时用不了（停用、没装）的执行 Agent 也留在勾选里：只改个名字保存时不能把它从组合里丢掉。
  const known = new Set(agents.map((agent) => agent.id));
  return {
    name: target.name,
    leadAgentId: target.leadAgentId,
    workerAgentIds: target.workerAgentIds.filter((id) => id !== target.leadAgentId && known.has(id)),
  };
}

function WorkModePresetDialog({
  target,
  agents,
  defaultAgentId,
  nameOf,
  saving,
  onOpenChange,
  onSave,
}: {
  target: WorkModePresetDto | "new" | null;
  agents: readonly AgentDto[];
  defaultAgentId: string;
  nameOf: (agentId: string) => string;
  saving: boolean;
  onOpenChange(open: boolean): void;
  onSave(body: { name: string; leadAgentId: string; workerAgentIds: string[] }): Promise<void>;
}) {
  const t = useT();
  const workModeText = t.acceptance.workMode;
  const dialogText = workModeText.presets.dialog;
  const [openedFor, setOpenedFor] = useState(target);
  const [draft, setDraft] = useState<PresetDraft>(() => initialDraft(target, agents, defaultAgentId));
  if (openedFor !== target) {
    setOpenedFor(target);
    setDraft(initialDraft(target, agents, defaultAgentId));
  }

  const creating = target === "new";
  const initial = initialDraft(target, agents, defaultAgentId);
  const leadOptions = agents.filter(isSelectable);
  const showUnavailableLead = draft.leadAgentId !== "" && !leadOptions.some((agent) => agent.id === draft.leadAgentId);
  const candidates = workerCandidates(agents, draft.leadAgentId);
  const candidateIds = new Set(candidates.map((agent) => agent.id));
  const knownIds = new Set(agents.map((agent) => agent.id));
  const selectedWorkers = draft.workerAgentIds.filter((id) => id !== draft.leadAgentId && knownIds.has(id));
  // 组合里原有、现在用不了的执行 Agent：照样列出（勾着），写明原因；取消勾选后不再列出。
  const keptUnavailable = selectedWorkers.filter((id) => !candidateIds.has(id));
  const canSave = !saving && draft.leadAgentId !== "" && selectedWorkers.length > 0;
  const dirty =
    draft.name !== initial.name ||
    draft.leadAgentId !== initial.leadAgentId ||
    JSON.stringify(selectedWorkers) !== JSON.stringify(initial.workerAgentIds);
  const autoPlaceholder =
    draft.leadAgentId === ""
      ? ""
      : presetLabel({ name: "", leadAgentId: draft.leadAgentId, workerAgentIds: selectedWorkers }, nameOf, t);

  return (
    <FormDialog
      open={target !== null}
      onOpenChange={onOpenChange}
      title={creating ? dialogText.createTitle : dialogText.editTitle}
      hasUnsavedChanges={dirty}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canSave) return;
          void onSave({ name: draft.name.trim(), leadAgentId: draft.leadAgentId, workerAgentIds: selectedWorkers });
        }}
      >
        <Field label={dialogText.name} hint={dialogText.nameHint}>
          <Input
            data-testid="work-mode-preset-name"
            maxLength={60}
            placeholder={autoPlaceholder}
            value={draft.name}
            onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}
          />
        </Field>

        <div className="flex flex-col gap-1.5">
          <span id="work-mode-preset-lead-label" className="text-small font-medium text-foreground">
            {dialogText.lead}
          </span>
          {leadOptions.length === 0 && !showUnavailableLead ? (
            <p className="m-0 text-small text-muted-foreground">{dialogText.noLead}</p>
          ) : (
            <Select
              value={draft.leadAgentId}
              onValueChange={(nextLead) =>
                setDraft((current) => ({
                  ...current,
                  leadAgentId: nextLead,
                  workerAgentIds: current.workerAgentIds.filter((id) => id !== nextLead),
                }))
              }
            >
              <SelectTrigger aria-labelledby="work-mode-preset-lead-label" data-testid="work-mode-preset-lead">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {showUnavailableLead ? <SelectItem value={draft.leadAgentId}>{nameOf(draft.leadAgentId)}</SelectItem> : null}
                {leadOptions.map((agent) => (
                  <SelectItem key={agent.id} value={agent.id}>
                    {agent.displayName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>

        <fieldset className="m-0 flex flex-col gap-1.5 rounded-md border border-border p-2.5">
          <legend className="px-1 text-caption text-subtle-foreground">{dialogText.workers}</legend>
          {candidates.length === 0 && keptUnavailable.length === 0 ? (
            <p className="m-0 text-small text-muted-foreground">{dialogText.noWorkers}</p>
          ) : (
            [
              ...keptUnavailable.map((agentId) => {
                const id = `preset-worker-${agentId}`;
                return (
                  <div key={agentId} className="flex items-center gap-2">
                    <Checkbox
                      id={id}
                      checked
                      data-testid="work-mode-preset-worker"
                      data-agent-id={agentId}
                      onCheckedChange={(next) => {
                        if (next !== true) setDraft((current) => ({ ...current, workerAgentIds: current.workerAgentIds.filter((item) => item !== agentId) }));
                      }}
                    />
                    <Label htmlFor={id} className="font-normal">
                      {nameOf(agentId)}
                    </Label>
                    <span className="text-caption text-warning">{unavailableLabel(agentId, agents, nameOf, workModeText.presets.unavailable)}</span>
                  </div>
                );
              }),
              ...candidates.map((agent) => {
                const id = `preset-worker-${agent.id}`;
                const checked = selectedWorkers.includes(agent.id);
                return (
                  <div key={agent.id} className="flex items-center gap-2">
                    <Checkbox
                      id={id}
                      checked={checked}
                      data-testid="work-mode-preset-worker"
                      data-agent-id={agent.id}
                      onCheckedChange={(next) =>
                        setDraft((current) => ({
                          ...current,
                          workerAgentIds:
                            next === true
                              ? [...current.workerAgentIds.filter((item) => item !== agent.id), agent.id]
                              : current.workerAgentIds.filter((item) => item !== agent.id),
                        }))
                      }
                    />
                    <Label htmlFor={id} className="font-normal">
                      {agent.displayName}
                    </Label>
                    {isUsable(agent) ? null : <span className="text-caption text-warning">{workModeText.notReady}</span>}
                  </div>
                );
              }),
            ]
          )}
        </fieldset>

        {candidates.length + keptUnavailable.length > 0 && selectedWorkers.length === 0 ? (
          <p className="m-0 text-caption text-subtle-foreground">{dialogText.workersRequired}</p>
        ) : null}

        <div className="flex justify-end gap-2">
          <Button type="button" disabled={saving} onClick={() => onOpenChange(false)}>
            {dialogText.cancel}
          </Button>
          <Button type="submit" variant="primary" disabled={!canSave} loading={saving} data-testid="work-mode-preset-save">
            {dialogText.save}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}
