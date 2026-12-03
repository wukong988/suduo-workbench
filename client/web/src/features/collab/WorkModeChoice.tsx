import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { AgentDto, SessionDto } from "@suduo/client-contracts";
import { ExternalLinkIcon, UsersIcon } from "lucide-react";
import { useState } from "react";
import { api } from "../../api/client.js";
import { reportFailure } from "../../feedback/report.js";
import { useT } from "../../i18n/provider.js";
import { knownAgentName } from "../agents/known-agents.js";
import { isUsable, localAgentsQuery } from "../agents/queries.js";
import {
  matchPreset,
  presetAvailability,
  presetLabel,
  unavailableLabel,
  useWorkModePresetMutations,
  workerCandidates,
  workModePresetsQuery,
} from "./work-mode-presets.js";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { RadioCard, RadioGroup } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

/** 下拉里「自定义」项的哨兵值（Select 不收空字符串）。 */
const CUSTOM_VALUE = "__custom__";


/** 分工（主理与执行 4.12）：单独做，或主理 + 执行（至少选一个执行 Agent 才算）。 */
export interface WorkModeValue {
  workMode: "solo" | "lead";
  workerAgentIds: string[];
}

export const SOLO: WorkModeValue = { workMode: "solo", workerAgentIds: [] };

/** 存下来的分工里还认得的执行 Agent；一个都不剩就是单独做。 */
export function sanitizeWorkMode(value: WorkModeValue, agents: readonly AgentDto[], leadAgentId: string): WorkModeValue {
  if (value.workMode !== "lead") return SOLO;
  const known = new Set(workerCandidates(agents, leadAgentId).map((agent) => agent.id));
  const workers = value.workerAgentIds.filter((id) => known.has(id));
  return workers.length === 0 ? SOLO : { workMode: "lead", workerAgentIds: workers };
}

/**
 * 开工对话框与会话头部里的「分工」（分工组合需求 R2 / R3）：两张单选卡；选了主理 + 执行后从组合下拉选或自定义。
 * 没有别的可用 Agent 时只说明一句（等同单独做）。
 */
export function WorkModeChoice({
  leadAgentId,
  leadName,
  value,
  onChange,
  onLeadChange,
  onNavigate,
}: {
  leadAgentId: string;
  leadName: string;
  value: WorkModeValue;
  onChange(next: WorkModeValue): void;
  /** 选了主理不同的组合时切换主理（开工对话框传；会话头部不传，只列当前主理的组合）。 */
  onLeadChange?(agentId: string): void;
  /** 点「管理组合」离开前调（用来关对话框 / 弹层）。 */
  onNavigate?(): void;
}) {
  const t = useT();
  const text = t.acceptance.workMode;
  const presetsText = text.presets;
  const agents = useQuery(localAgentsQuery);
  const presetsQuery = useQuery(workModePresetsQuery);
  const mutations = useWorkModePresetMutations();
  const [custom, setCustom] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [savingOpen, setSavingOpen] = useState(false);
  const [presetName, setPresetName] = useState("");

  const allAgents = agents.data?.agents ?? [];
  const candidates = workerCandidates(allAgents, leadAgentId);
  const lead = value.workMode === "lead";
  if (candidates.length === 0) {
    return (
      <div className="flex flex-col gap-1" data-testid="work-mode">
        <span className="text-small font-medium text-foreground">{text.label}</span>
        <p className="m-0 text-small text-muted-foreground">{text.noWorkers}</p>
      </div>
    );
  }

  const nameOf = (agentId: string) =>
    allAgents.find((agent) => agent.id === agentId)?.displayName ?? knownAgentName(agentId) ?? agentId;
  const presets = presetsQuery.data?.presets ?? [];
  const defaultPresetId = presetsQuery.data?.defaultPresetId ?? null;
  const visiblePresets = onLeadChange === undefined ? presets.filter((preset) => preset.leadAgentId === leadAgentId) : presets;
  const candidateIds = new Set(candidates.map((agent) => agent.id));
  const effectiveWorkers = value.workerAgentIds.filter((id) => candidateIds.has(id));
  const matched = matchPreset(visiblePresets, leadAgentId, effectiveWorkers);
  const selectValue = custom ? CUSTOM_VALUE : (matched?.id ?? CUSTOM_VALUE);
  const showCustom = selectValue === CUSTOM_VALUE;
  const canSaveCurrent = showCustom && effectiveWorkers.length > 0 && matched === null;
  const autoName =
    effectiveWorkers.length === 0 ? "" : presetLabel({ name: "", leadAgentId, workerAgentIds: effectiveWorkers }, nameOf, t);

  const saveCurrent = async () => {
    if (effectiveWorkers.length === 0 || mutations.create.isPending) return;
    try {
      await mutations.create.mutateAsync({
        name: presetName.trim(),
        leadAgentId,
        workerAgentIds: effectiveWorkers,
      });
      setSavingOpen(false);
      setPresetName("");
      setCustom(false);
      setNotice(null);
    } catch {
      // 失败提示由 useWorkModePresetMutations 的 onError 统一处理。
    }
  };

  return (
    <div className="flex flex-col gap-2" data-testid="work-mode">
      <span className="text-small font-medium text-foreground" id="work-mode-label">
        {text.label}
      </span>
      <RadioGroup
        aria-labelledby="work-mode-label"
        className="grid-cols-2"
        value={value.workMode}
        onValueChange={(next) => {
          setNotice(null);
          setSavingOpen(false);
          setPresetName("");
          setCustom(false);
          if (next === "solo") {
            onChange(SOLO);
            return;
          }
          if (value.workerAgentIds.length > 0) {
            onChange({ workMode: "lead", workerAgentIds: value.workerAgentIds });
            return;
          }
          // 优先挑主理一致且能用的组合（默认组合优先，其次列表顺序第一组）；都没有再走本机其他就绪的 Agent。
          const sameLead = presets.filter((preset) => preset.leadAgentId === leadAgentId);
          const ordered =
            defaultPresetId === null
              ? sameLead
              : [
                  ...sameLead.filter((preset) => preset.id === defaultPresetId),
                  ...sameLead.filter((preset) => preset.id !== defaultPresetId),
                ];
          for (const preset of ordered) {
            const availability = presetAvailability(preset, allAgents);
            if (availability.leadUsable && availability.workerAgentIds.length > 0) {
              if (availability.skipped.length > 0) {
                setNotice(presetsText.skippedWorkers(availability.skipped.map(nameOf)));
              }
              onChange({ workMode: "lead", workerAgentIds: availability.workerAgentIds });
              return;
            }
          }
          const ready = candidates.filter(isUsable).map((agent) => agent.id);
          onChange({ workMode: "lead", workerAgentIds: ready.length > 0 ? ready : [candidates[0]!.id] });
        }}
      >
        <RadioCard value="solo" title={text.solo} description={text.soloHint} data-testid="work-mode-solo" />
        <RadioCard value="lead" title={text.lead} description={text.leadHint(leadName)} data-testid="work-mode-lead" />
      </RadioGroup>
      {lead ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="work-mode-preset-select">{presetsText.pickerLabel}</Label>
              <Link
                to="/settings/$section"
                params={{ section: "agents" }}
                hash="work-mode-presets"
                {...(onNavigate === undefined ? {} : { onClick: onNavigate })}
                data-testid="work-mode-preset-manage"
                className="inline-flex items-center gap-1 text-caption text-primary-text hover:underline"
              >
                {presetsText.manage}
                <ExternalLinkIcon className="size-3" aria-hidden="true" />
              </Link>
            </div>
            <Select
              value={selectValue}
              onValueChange={(next) => {
                setSavingOpen(false);
                setPresetName("");
                if (next === CUSTOM_VALUE) {
                  setCustom(true);
                  setNotice(null);
                  return;
                }
                const preset = visiblePresets.find((item) => item.id === next);
                if (preset === undefined) return;
                setCustom(false);
                const availability = presetAvailability(preset, allAgents);
                const label = presetLabel(preset, nameOf, t);
                if (availability.workerAgentIds.length === 0) {
                  setNotice(presetsText.noUsableWorkers(label));
                  onChange(SOLO);
                  return;
                }
                setNotice(availability.skipped.length > 0 ? presetsText.skippedWorkers(availability.skipped.map(nameOf)) : null);
                if (preset.leadAgentId !== leadAgentId) {
                  onLeadChange?.(preset.leadAgentId);
                }
                onChange({ workMode: "lead", workerAgentIds: availability.workerAgentIds });
              }}
            >
              <SelectTrigger id="work-mode-preset-select" data-testid="work-mode-preset-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {visiblePresets.map((preset) => {
                  const availability = presetAvailability(preset, allAgents);
                  const label = presetLabel(preset, nameOf, t);
                  const otherLead = preset.leadAgentId !== leadAgentId;
                  const reason = availability.leadUsable
                    ? null
                    : unavailableLabel(preset.leadAgentId, allAgents, nameOf, presetsText.unavailable);
                  return (
                    <SelectItem key={preset.id} value={preset.id} disabled={!availability.leadUsable} data-preset-id={preset.id}>
                      <span className="inline-flex items-center gap-1.5">
                        <span>{label}</span>
                        {otherLead ? <span className="text-caption text-subtle-foreground">{presetsText.leadTag(nameOf(preset.leadAgentId))}</span> : null}
                        {reason === null ? null : <span className="text-caption text-subtle-foreground">{reason}</span>}
                      </span>
                    </SelectItem>
                  );
                })}
                <SelectItem value={CUSTOM_VALUE} data-testid="work-mode-preset-custom">
                  {presetsText.custom}
                </SelectItem>
              </SelectContent>
            </Select>
            {notice === null ? null : <p className="m-0 text-caption text-subtle-foreground">{notice}</p>}
          </div>
          {showCustom ? (
            <>
              <Workers
                candidates={candidates}
                selected={effectiveWorkers}
                onChange={(workerAgentIds) => {
                  setNotice(null);
                  onChange(workerAgentIds.length === 0 ? SOLO : { workMode: "lead", workerAgentIds });
                }}
              />
              {canSaveCurrent ? (
                savingOpen ? (
                  <div className="flex items-center gap-2">
                    <Input
                      className="h-(--ctl-h-sm) flex-1"
                      maxLength={60}
                      placeholder={autoName}
                      aria-label={presetsText.dialog.name}
                      value={presetName}
                      onChange={(event) => setPresetName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void saveCurrent();
                        } else if (event.key === "Escape") {
                          event.stopPropagation();
                          setSavingOpen(false);
                          setPresetName("");
                        }
                      }}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={mutations.create.isPending}
                      onClick={() => {
                        setSavingOpen(false);
                        setPresetName("");
                      }}
                    >
                      {presetsText.dialog.cancel}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      loading={mutations.create.isPending}
                      onClick={() => void saveCurrent()}
                    >
                      {presetsText.dialog.save}
                    </Button>
                  </div>
                ) : (
                  <div>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      data-testid="work-mode-preset-save-current"
                      onClick={() => {
                        setPresetName("");
                        setSavingOpen(true);
                      }}
                    >
                      {presetsText.saveCurrent}
                    </Button>
                  </div>
                )
              ) : null}
            </>
          ) : null}
        </div>
      ) : notice === null ? null : (
        <p className="m-0 text-caption text-subtle-foreground">{notice}</p>
      )}
    </div>
  );
}

function Workers({ candidates, selected, onChange }: { candidates: readonly AgentDto[]; selected: readonly string[]; onChange(next: string[]): void }) {
  const text = useT().acceptance.workMode;
  return (
    <fieldset className="m-0 flex flex-col gap-1.5 rounded-md border border-border p-2.5">
      <legend className="px-1 text-caption text-subtle-foreground">{text.workers}</legend>
      {candidates.map((agent) => {
        const id = `worker-${agent.id}`;
        return (
          <div key={agent.id} className="flex items-center gap-2">
            <Checkbox
              id={id}
              checked={selected.includes(agent.id)}
              data-testid="work-mode-worker"
              data-agent-id={agent.id}
              onCheckedChange={(checked) => onChange(checked === true ? [...selected.filter((item) => item !== agent.id), agent.id] : selected.filter((item) => item !== agent.id))}
            />
            <Label htmlFor={id} className="font-normal">
              {agent.displayName}
            </Label>
            {isUsable(agent) ? null : <span className="text-caption text-warning">{text.notReady}</span>}
          </div>
        );
      })}
    </fieldset>
  );
}

/**
 * 会话头部的分工（主理与执行 4.12）：主理 + 执行时是一枚写着执行 Agent 的标记，单独做时是一个小按钮；
 * 点开改执行 Agent 或改回单独做。从下一轮生效，进行中的委派照常跑完（R26）。
 * 本机有哪些 Agent 点开才去查（头部自己不查，名字用认识的那份）。
 */
export function WorkModeButton({ session, onChanged }: { session: SessionDto; onChanged(session: SessionDto): void }) {
  const t = useT();
  const text = t.acceptance.workMode;
  const current: WorkModeValue = session.workMode === "lead" ? { workMode: "lead", workerAgentIds: session.workerAgentIds ?? [] } : SOLO;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<WorkModeValue>(current);
  const [saving, setSaving] = useState(false);
  const lead = current.workMode === "lead";
  const names = current.workerAgentIds.map((id) => knownAgentName(id) ?? id);
  const leadName = session.agent?.displayName ?? knownAgentName(session.agentId) ?? session.agentId;

  const apply = async () => {
    setSaving(true);
    try {
      onChanged(await api.setSessionWorkMode(session.id, draft));
      setOpen(false);
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.failed });
    } finally {
      setSaving(false);
    }
  };
  const same = draft.workMode === current.workMode && draft.workerAgentIds.length === current.workerAgentIds.length && draft.workerAgentIds.every((id) => current.workerAgentIds.includes(id));

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setDraft(current);
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        {lead ? (
          <button
            type="button"
            className="inline-flex h-6 min-w-0 max-w-64 shrink-0 items-center gap-1 rounded-sm bg-primary-soft px-2 text-caption text-primary-text outline-none hover:brightness-95 focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="work-mode-chip"
            title={text.chip(names)}
          >
            <UsersIcon className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{text.chip(names)}</span>
          </button>
        ) : (
          <Button size="icon-sm" variant="ghost" aria-label={text.button} title={text.button} data-testid="work-mode-button">
            <UsersIcon />
          </Button>
        )}
      </PopoverTrigger>
      <PopoverContent align="end" className="flex w-[420px] flex-col gap-3">
        <WorkModeChoice
          leadAgentId={session.agentId}
          leadName={leadName}
          value={draft}
          onChange={setDraft}
          onNavigate={() => setOpen(false)}
        />
        <p className="m-0 text-caption text-subtle-foreground">{text.nextTurn}</p>
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="secondary" onClick={() => setOpen(false)}>
            {t.feedback.dialog.close}
          </Button>
          <Button size="sm" variant="primary" disabled={same} loading={saving} data-testid="work-mode-apply" onClick={() => void apply()}>
            {text.apply}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
