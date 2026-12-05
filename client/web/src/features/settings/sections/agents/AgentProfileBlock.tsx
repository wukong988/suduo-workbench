import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DELEGATION_ISSUE_CATEGORIES,
  DELEGATION_TASK_TYPES,
  SUPERVISION_TIERS,
  type AgentProfileDto,
  type AgentProfileEntryDto,
  type DelegationIssueCategory,
  type DelegationRecordDto,
  type DelegationTaskType,
  type ProfileSuggestionDto,
  type SupervisionTier,
} from "@suduo/client-contracts";
import { DownloadIcon, MoreHorizontalIcon, PinIcon, PinOffIcon, PlusIcon } from "lucide-react";
import { useState } from "react";
import {
  AdaptiveDialog,
  AdaptiveDialogContent,
  AdaptiveDialogFooter,
  AdaptiveDialogHeader,
  AdaptiveDialogTitle,
} from "@/components/ui/adaptive-dialog";
import { AdaptiveMenu, AdaptiveMenuContent, AdaptiveMenuItem, AdaptiveMenuTrigger } from "@/components/ui/adaptive-menu";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { api } from "../../../../api/client.js";
import { RegionError } from "../../../../feedback/components/index.js";
import { reportFailure } from "../../../../feedback/report.js";
import { useT } from "../../../../i18n/provider.js";
import type { Messages } from "../../../../i18n/messages/index.js";
import { formatDateTime } from "../../../../ui/format.js";
import { useLayoutTier } from "../../../../ui/layout-tier.js";
import { showMessage } from "../../../../ui/message.js";
import { SectionSkeleton, SettingsBlock } from "../../components/kit.js";
import { useQueryFailure } from "../../use-query-failure.js";
import { EntryMarks, HistoryButton, Suggestions, TrialButton } from "./ProfileEntryExtras.js";

const profileKey = (agentId: string, modelKey: string) => ["agent-profile", agentId, modelKey] as const;
const recordsKey = (agentId: string, modelKey: string) => ["delegation-records", agentId, modelKey] as const;

function modelLabel(modelKey: string, t: Messages): string {
  const text = t.acceptance.profile;
  if (modelKey === "unknown") return text.unknownModel;
  return modelKey.startsWith("cli:") ? text.cliModel(modelKey.slice(4)) : modelKey;
}

/**
 * AI Agent 详情页的「画像」块（主理与执行 4.7–4.9，ADR-0029）：对「这家 Agent 的这个模型」的认识。
 * 数字从委派记录算；每类任务的监督档位、派工须知、观察可以由人写，主理 Agent 也会从委派里总结（第三步）——
 * 它对人写的、钉住的条目只能留建议，在那一条下面显示，点了才生效。下面是委派记录，可以标「不计入画像」、补记问题。
 * 只存本机；改了就存，不另设保存按钮；后写生效。
 */
export function AgentProfileBlock({ agentId }: { agentId: string }) {
  const t = useT();
  const text = t.acceptance.profile;
  const queryClient = useQueryClient();
  // "" = 这家 Agent 现在派工会用的模型。
  const [picked, setPicked] = useState("");
  const profile = useQuery({ queryKey: profileKey(agentId, picked), queryFn: () => api.agentProfile(agentId, picked === "" ? undefined : picked) });
  const failure = useQueryFailure(profile);
  const data = profile.data;
  const modelKey = data?.modelKey ?? "";
  const records = useQuery({
    queryKey: recordsKey(agentId, modelKey),
    queryFn: () => api.listDelegationRecords({ agentId, model: modelKey }),
    enabled: modelKey !== "",
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["agent-profile", agentId] });
    void queryClient.invalidateQueries({ queryKey: ["delegation-records", agentId] });
  };
  /** 存一下并刷新；没存上回 false（调用方据此留着草稿、不关编辑框）。 */
  const act = async (work: () => Promise<unknown>): Promise<boolean> => {
    try {
      await work();
      refresh();
      return true;
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.failed });
      return false;
    }
  };
  /** 第三步的几个动作：处理主理 Agent 的建议、恢复到历史里的一版、让它试一次。 */
  const extras: EntryActions = {
    onDecide: (suggestion, accept) => act(() => api.decideProfileSuggestion(suggestion.id, accept)),
    onRestore: (entryId, historyId) => act(() => api.restoreProfileEntry(entryId, historyId)),
    onTrial: (entryId, on) => act(() => api.setProfileEntryTrial(entryId, on)),
  };
  const exportMarkdown = async () => {
    try {
      const { markdown } = await api.exportAgentProfile(agentId, modelKey);
      await navigator.clipboard.writeText(markdown);
      showMessage(text.exported, "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.failed });
    }
  };

  return (
    <SettingsBlock
      id="agent-profile"
      title={text.tab}
      description={text.intro}
      data-testid="agent-profile"
      actions={
        data === undefined ? undefined : (
          <Button variant="ghost" size="sm" onClick={() => void exportMarkdown()} data-testid="profile-export">
            <DownloadIcon />
            {text.export}
          </Button>
        )
      }
    >
      {data === undefined ? (
        profile.isError ? (
          <div className="py-[18px]">
            <RegionError kind={failure?.kind ?? "unknown"} message={failure?.message ?? text.loadFailed} busy={profile.isFetching} onRetry={() => void profile.refetch()} />
          </div>
        ) : (
          <SectionSkeleton rows={4} label={text.tab} />
        )
      ) : (
        <div className="flex flex-col gap-6 py-[18px]">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-small text-muted-foreground" id="profile-model-label">
              {text.model}
            </span>
            {data.models.length <= 1 ? (
              <span className="font-mono text-small text-foreground">{modelLabel(data.modelKey, t)}</span>
            ) : (
              <Select value={data.modelKey} onValueChange={(value) => setPicked(value === data.currentModelKey ? "" : value)}>
                <SelectTrigger className="w-64 max-md:w-full" aria-labelledby="profile-model-label" data-testid="profile-model">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {data.models.map((model) => (
                    <SelectItem key={model.modelKey} value={model.modelKey}>
                      {modelLabel(model.modelKey, t)}
                      {model.current ? ` · ${text.current}` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <span className="text-small text-muted-foreground" data-testid="profile-stats">
              {data.stats.total === 0
                ? text.noRecords
                : text.stats(data.stats.total, data.stats.verdicts.adopt, data.stats.verdicts.takeover, data.stats.verdicts.discard, data.stats.averageRework.toFixed(1))}
            </span>
          </div>

          {data.inheritedFrom === null ? null : (
            <p className="m-0 text-small text-subtle-foreground" data-testid="profile-inherited">
              {text.inheritedFrom(modelLabel(data.inheritedFrom, t))}
            </p>
          )}

          <Tiers data={data} extras={extras} onChange={(taskType, tier) => void act(() => api.setProfileTier(agentId, { modelKey: data.modelKey, taskType, tier }))} />

          {data.entries.length === 0 && data.models.length > 1 ? <p className="m-0 text-small text-subtle-foreground">{text.elsewhere}</p> : null}

          <Entries
            kind="notice"
            heading={text.noticesHeading}
            hint={text.noticesHint}
            entries={data.entries}
            onAdd={(content) => act(() => api.createProfileEntry(agentId, { modelKey: data.modelKey, kind: "notice", content }))}
            onUpdate={(id, change) => act(() => api.updateProfileEntry(id, change))}
            extras={extras}
          />
          <Entries
            kind="observation"
            heading={text.observationsHeading}
            hint={text.observationsHint}
            entries={data.entries}
            onAdd={(content) => act(() => api.createProfileEntry(agentId, { modelKey: data.modelKey, kind: "observation", content }))}
            onUpdate={(id, change) => act(() => api.updateProfileEntry(id, change))}
            extras={extras}
          />

          <IssueSummary data={data} />

          <Records
            records={records.data?.items ?? []}
            loading={records.isPending && modelKey !== ""}
            onExclude={(record) => act(() => api.updateDelegationRecord(record.id, { excluded: !record.excluded }))}
            onAddIssue={(record, category, problem) => act(() => api.updateDelegationRecord(record.id, { addIssue: { category, problem } }))}
          />
        </div>
      )}
    </SettingsBlock>
  );
}

interface EntryActions {
  onDecide(suggestion: ProfileSuggestionDto, accept: boolean): Promise<boolean>;
  onRestore(entryId: string, historyId: string): Promise<boolean>;
  onTrial(entryId: string, on: boolean): Promise<boolean>;
}

function Heading({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <h4 className="m-0 text-small font-semibold text-foreground">{title}</h4>
      {hint === undefined ? null : <p className="m-0 text-caption text-subtle-foreground">{hint}</p>}
    </div>
  );
}

/** 每类任务怎么派（需求 4.8）：七类任务各一行，四档单选；没设的是常规。选了就存。 */
function Tiers({ data, extras, onChange }: { data: AgentProfileDto; extras: EntryActions; onChange(taskType: DelegationTaskType, tier: SupervisionTier): void }) {
  const t = useT();
  const text = t.acceptance;
  return (
    <div className="flex flex-col gap-2" data-testid="profile-tiers">
      <Heading title={text.profile.tiersHeading} />
      <ul className="m-0 flex list-none flex-col overflow-hidden rounded-md border border-border p-0 max-md:rounded-lg max-md:bg-card">
        {DELEGATION_TASK_TYPES.map((taskType) => {
          const tier = data.tiers[taskType];
          const count = data.stats.byTaskType[taskType];
          // 档位背后的条目（设过才有）：来源、状态、待试、主理 Agent 的建议都在它上面。
          const entry = data.tierEntries.find((item) => item.taskType === taskType);
          return (
            <li
              key={taskType}
              className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border px-3 py-2 last:border-b-0 max-md:flex-col max-md:items-stretch max-md:gap-2 max-md:px-3.5 max-md:py-3"
              data-testid="profile-tier-row"
              data-task-type={taskType}
            >
              <span className="w-20 shrink-0 text-small font-medium text-foreground max-md:w-auto" id={`tier-${taskType}`}>
                {text.taskType[taskType]}
              </span>
              <SegmentedControl
                size="sm"
                className="max-md:w-full"
                aria-labelledby={`tier-${taskType}`}
                data-testid="profile-tier"
                data-task-type={taskType}
                value={tier}
                onValueChange={(next) => onChange(taskType, next)}
                options={SUPERVISION_TIERS.map((value) => ({ value, label: text.tier[value] }))}
              />
              <span className="min-w-0 flex-1 text-caption text-subtle-foreground">{text.tierHint[tier]}</span>
              {count === undefined ? null : <span className="shrink-0 text-caption text-muted-foreground">{text.profile.tiersCount(count.total, count.adopted)}</span>}
              {entry === undefined ? null : (
                <>
                  {entry.source === "user" ? null : <span className="shrink-0 text-caption text-subtle-foreground">{text.profile.tierSource[entry.source]}</span>}
                  <EntryMarks entry={entry} />
                  <TrialButton entry={entry} onTrial={extras.onTrial} />
                  <HistoryButton entry={entry} onRestore={extras.onRestore} />
                  <Suggestions entry={entry} onDecide={extras.onDecide} />
                </>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Entries({
  kind,
  heading,
  hint,
  entries,
  onAdd,
  onUpdate,
  extras,
}: {
  kind: "notice" | "observation";
  heading: string;
  hint: string;
  entries: readonly AgentProfileEntryDto[];
  onAdd(content: string): Promise<boolean>;
  onUpdate(id: string, change: { content?: string; pinned?: boolean; status?: "active" | "retired" }): Promise<boolean>;
  extras: EntryActions;
}) {
  const t = useT();
  const text = t.acceptance.profile;
  // 手机：钉住 / 编辑 / 停用收进行尾「⋯」，免得一行五个小按钮（手机端对等修复 F6）。
  const phone = useLayoutTier() === "phone";
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<{ id: string; content: string } | null>(null);
  const mine = entries.filter((entry) => entry.kind === kind);
  const live = mine.filter((entry) => entry.status !== "retired");
  const retired = mine.filter((entry) => entry.status === "retired");
  const add = async () => {
    const content = draft.trim();
    if (content === "") return;
    if (await onAdd(content)) setDraft("");
  };
  return (
    <div className="flex flex-col gap-2" data-testid="profile-entries" data-kind={kind}>
      <Heading title={heading} hint={hint} />
      {live.length === 0 ? (
        <p className="m-0 text-small text-subtle-foreground">{text.empty}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col overflow-hidden rounded-md border border-border p-0">
          {live.map((entry) => (
            <li key={entry.id} className="flex flex-wrap items-start gap-x-2 gap-y-1 border-b border-border px-3 py-2 last:border-b-0" data-testid="profile-entry">
              {editing?.id === entry.id ? (
                <>
                  <Input
                    className="min-w-0 flex-1"
                    aria-label={heading}
                    value={editing.content}
                    autoFocus
                    onChange={(event) => setEditing({ id: entry.id, content: event.target.value })}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        void onUpdate(entry.id, { content: editing.content }).then((saved) => saved && setEditing(null));
                      }
                      if (event.key === "Escape") setEditing(null);
                    }}
                  />
                  <Button size="sm" variant="primary" disabled={editing.content.trim() === ""} onClick={() => void onUpdate(entry.id, { content: editing.content }).then((saved) => saved && setEditing(null))}>
                    {text.save}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                    {text.cancel}
                  </Button>
                </>
              ) : (
                <>
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="break-words text-small text-foreground">{entry.content}</span>
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-subtle-foreground">
                      <span>
                        {text.source[entry.source]}
                        {entry.projectName === null ? "" : ` · ${entry.projectName}`}
                      </span>
                      <EntryMarks entry={entry} />
                    </span>
                  </div>
                  <TrialButton entry={entry} onTrial={extras.onTrial} />
                  <HistoryButton entry={entry} onRestore={extras.onRestore} />
                  {phone ? (
                    <AdaptiveMenu>
                      <AdaptiveMenuTrigger asChild>
                        <Button size="icon" variant="ghost" className="size-11 shrink-0" aria-label={t.shell.mobile.moreActions} data-testid="profile-entry-more">
                          <MoreHorizontalIcon />
                        </Button>
                      </AdaptiveMenuTrigger>
                      <AdaptiveMenuContent align="end" title={entry.content}>
                        <AdaptiveMenuItem onSelect={() => void onUpdate(entry.id, { pinned: !entry.pinned })}>
                          {entry.pinned ? <PinOffIcon /> : <PinIcon />}
                          {entry.pinned ? text.unpin : text.pin}
                        </AdaptiveMenuItem>
                        <AdaptiveMenuItem onSelect={() => setEditing({ id: entry.id, content: entry.content })}>{text.edit}</AdaptiveMenuItem>
                        <AdaptiveMenuItem data-testid="profile-entry-retire" onSelect={() => void onUpdate(entry.id, { status: "retired" })}>
                          {text.retire}
                        </AdaptiveMenuItem>
                      </AdaptiveMenuContent>
                    </AdaptiveMenu>
                  ) : (
                    <>
                      <Button size="icon-sm" variant="ghost" aria-label={entry.pinned ? text.unpin : text.pin} title={entry.pinned ? text.unpin : text.pin} aria-pressed={entry.pinned} onClick={() => void onUpdate(entry.id, { pinned: !entry.pinned })}>
                        {entry.pinned ? <PinOffIcon /> : <PinIcon />}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setEditing({ id: entry.id, content: entry.content })}>
                        {text.edit}
                      </Button>
                      <Button size="sm" variant="ghost" data-testid="profile-entry-retire" onClick={() => void onUpdate(entry.id, { status: "retired" })}>
                        {text.retire}
                      </Button>
                    </>
                  )}
                  <Suggestions entry={entry} onDecide={extras.onDecide} />
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center gap-2">
        <Input
          className="min-w-0 flex-1"
          aria-label={heading}
          placeholder={text.addPlaceholder}
          value={draft}
          maxLength={600}
          data-testid="profile-entry-input"
          data-kind={kind}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void add();
            }
          }}
        />
        <Button size="sm" variant="secondary" disabled={draft.trim() === ""} data-testid="profile-entry-add" data-kind={kind} onClick={() => void add()}>
          <PlusIcon />
          {text.add}
        </Button>
      </div>
      {retired.length === 0 ? null : (
        <details className="text-small">
          <summary className="cursor-pointer text-caption text-subtle-foreground">{text.showRetired(retired.length)}</summary>
          <ul className="m-0 mt-1 flex list-none flex-col gap-1 p-0">
            {retired.map((entry) => (
              <li key={entry.id} className="flex items-center gap-2 text-muted-foreground">
                <span className="min-w-0 flex-1 break-words line-through">{entry.content}</span>
                <Button size="sm" variant="ghost" onClick={() => void onUpdate(entry.id, { status: "active" })}>
                  {text.restore}
                </Button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/** 问题按类别的条数（从委派记录算）。「派工单没写清」不算执行方的，单列一句。 */
function IssueSummary({ data }: { data: AgentProfileDto }) {
  const t = useT();
  const text = t.acceptance;
  const categories = DELEGATION_ISSUE_CATEGORIES.filter((category) => category !== "brief_unclear" && (data.stats.issues[category] ?? 0) > 0);
  const unclear = data.stats.issues.brief_unclear ?? 0;
  if (categories.length === 0 && unclear === 0) return null;
  return (
    <div className="flex flex-col gap-2" data-testid="profile-issues">
      <Heading title={text.profile.issuesHeading} />
      {categories.length === 0 ? null : (
        <div className="flex flex-wrap gap-1.5">
          {[...categories]
            .sort((left, right) => (data.stats.issues[right] ?? 0) - (data.stats.issues[left] ?? 0))
            .map((category) => (
              <Badge key={category} variant="warning">
                {text.category[category]} {data.stats.issues[category]}
              </Badge>
            ))}
        </div>
      )}
      {unclear === 0 ? null : <p className="m-0 text-caption text-subtle-foreground">{text.profile.briefUnclear(unclear)}</p>}
    </div>
  );
}

function Records({
  records,
  loading,
  onExclude,
  onAddIssue,
}: {
  records: readonly DelegationRecordDto[];
  loading: boolean;
  onExclude(record: DelegationRecordDto): Promise<boolean>;
  onAddIssue(record: DelegationRecordDto, category: DelegationIssueCategory, problem: string): Promise<boolean>;
}) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const text = t.acceptance.profile;
  return (
    <div className="flex flex-col gap-2" data-testid="profile-records">
      <Heading title={text.recordsHeading} />
      {loading ? (
        <SectionSkeleton rows={2} label={text.recordsHeading} />
      ) : records.length === 0 ? (
        <p className="m-0 text-small text-subtle-foreground">{text.recordsEmpty}</p>
      ) : phone ? (
        <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
          {records.map((record) => (
            <RecordCard key={record.id} record={record} onExclude={onExclude} onAddIssue={onAddIssue} />
          ))}
        </ul>
      ) : (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full min-w-[720px] border-collapse text-small">
            <thead>
              <tr className="border-b border-border text-left text-caption text-subtle-foreground">
                <th className="px-3 py-1.5 font-medium">{text.column.time}</th>
                <th className="px-3 py-1.5 font-medium">{text.column.task}</th>
                <th className="px-3 py-1.5 font-medium">{text.column.taskType}</th>
                <th className="px-3 py-1.5 font-medium">{text.column.verdict}</th>
                <th className="px-3 py-1.5 font-medium">{text.column.rework}</th>
                <th className="px-3 py-1.5 font-medium">{text.column.issues}</th>
                <th className="px-3 py-1.5 font-medium">{text.column.facts}</th>
                <th className="px-3 py-1.5" />
              </tr>
            </thead>
            <tbody>
              {records.map((record) => (
                <RecordRow key={record.id} record={record} onExclude={onExclude} onAddIssue={onAddIssue} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** 手机档的委派记录卡片：单列展示，行操作收进「…」（AdaptiveMenu）。 */
function RecordCard({
  record,
  onExclude,
  onAddIssue,
}: {
  record: DelegationRecordDto;
  onExclude(record: DelegationRecordDto): Promise<boolean>;
  onAddIssue(record: DelegationRecordDto, category: DelegationIssueCategory, problem: string): Promise<boolean>;
}) {
  const t = useT();
  const text = t.acceptance.profile;
  const [issueOpen, setIssueOpen] = useState(false);
  const [category, setCategory] = useState<DelegationIssueCategory>("defect");
  const [problem, setProblem] = useState("");
  const facts = record.facts;
  const flags =
    facts === null
      ? []
      : [
          ...(facts.outOfScope > 0 ? [text.factsFlags.outOfScope(facts.outOfScope)] : []),
          ...(facts.dependencyChanged ? [text.factsFlags.dependency] : []),
          ...(facts.commands === "failed" ? [text.factsFlags.commandFailed] : []),
          ...(facts.mismatch ? [text.factsFlags.mismatch] : []),
          ...(facts.structuredSubmission ? [] : [text.factsFlags.noSubmission]),
        ];
  const context = [record.requirementLabel, record.projectName].filter((part) => part !== null && part !== "").join(" · ");
  return (
    <li
      className={cn(
        "flex flex-col gap-2 rounded-lg border border-border bg-card px-3.5 py-3 text-small",
        record.excluded && "text-subtle-foreground",
      )}
      data-testid="profile-record"
      data-excluded={record.excluded}
    >
      <div className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="font-medium text-foreground">{record.task}</span>
          {context === "" ? null : <span className="truncate text-caption text-subtle-foreground">{context}</span>}
        </div>
        <AdaptiveMenu modal={false}>
          <AdaptiveMenuTrigger asChild>
            <Button
              size="icon-sm"
              variant="ghost"
              type="button"
              className="size-11 shrink-0"
              aria-label={t.shell.mobile.moreActions}
            >
              <MoreHorizontalIcon />
            </Button>
          </AdaptiveMenuTrigger>
          <AdaptiveMenuContent align="end" title={record.task}>
            <AdaptiveMenuItem data-testid="profile-record-add-issue" onSelect={() => setIssueOpen(true)}>
              {text.addIssue}
            </AdaptiveMenuItem>
            <AdaptiveMenuItem data-testid="profile-record-exclude" onSelect={() => void onExclude(record)}>
              {record.excluded ? text.include : text.exclude}
            </AdaptiveMenuItem>
          </AdaptiveMenuContent>
        </AdaptiveMenu>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 text-caption">
        <Badge variant="outline">{t.acceptance.taskType[record.taskType]}</Badge>
        <Badge variant="neutral">
          {t.acceptance.verdictDone[record.verdict]} · {text.by[record.verdictBy]}
        </Badge>
        {record.excluded ? <Badge>{text.excluded}</Badge> : null}
        <span className="ml-auto text-subtle-foreground">{formatDateTime(record.decidedAt)}</span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted-foreground">
        <span>
          {text.column.rework}: {record.reworkRounds}
        </span>
        <span>
          {text.column.issues}:{" "}
          {record.issues.length === 0
            ? "0"
            : [...new Set(record.issues.map((issue) => t.acceptance.category[issue.category]))].join(" / ")}
        </span>
        <span className={flags.length > 0 && !record.excluded ? "text-warning" : "text-subtle-foreground"}>
          {flags.length === 0 ? text.factsClean : flags.join(" / ")}
        </span>
      </div>
      {/* 电脑上悬停「问题」列能看到每条问题的具体描述，手机没有悬停，直接列出来（手机端对等修复 F6）。 */}
      {record.issues.length === 0 ? null : (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-caption text-muted-foreground" data-testid="profile-record-issues">
          {record.issues.map((issue, index) => (
            <li key={index} className="break-words">
              <span className="text-foreground">{t.acceptance.category[issue.category]}</span> · {issue.problem}
            </li>
          ))}
        </ul>
      )}
      <AdaptiveDialog open={issueOpen} onOpenChange={setIssueOpen}>
        <AdaptiveDialogContent size="sm">
          <AdaptiveDialogHeader>
            <AdaptiveDialogTitle>{text.addIssue}</AdaptiveDialogTitle>
          </AdaptiveDialogHeader>
          <div className="flex flex-col gap-3">
            <Select value={category} onValueChange={(value) => setCategory(value as DelegationIssueCategory)}>
              <SelectTrigger aria-label={t.acceptance.sheet.categoryLabel} className="min-h-11 w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DELEGATION_ISSUE_CATEGORIES.map((item) => (
                  <SelectItem key={item} value={item}>
                    {t.acceptance.category[item]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              aria-label={t.acceptance.sheet.problemLabel}
              placeholder={t.acceptance.sheet.problemPlaceholder}
              className="min-h-11 text-[16px]"
              value={problem}
              onChange={(event) => setProblem(event.target.value)}
            />
          </div>
          <AdaptiveDialogFooter className="flex-col-reverse items-stretch">
            <Button type="button" variant="ghost" className="min-h-11" onClick={() => setIssueOpen(false)}>
              {t.settingsAgent.mcp.form.cancel}
            </Button>
            <Button
              type="button"
              variant="primary"
              className="min-h-11"
              disabled={problem.trim() === ""}
              onClick={() =>
                void onAddIssue(record, category, problem.trim()).then((saved) => {
                  if (!saved) return;
                  setProblem("");
                  setIssueOpen(false);
                })
              }
            >
              {text.add}
            </Button>
          </AdaptiveDialogFooter>
        </AdaptiveDialogContent>
      </AdaptiveDialog>
    </li>
  );
}

function RecordRow({
  record,
  onExclude,
  onAddIssue,
}: {
  record: DelegationRecordDto;
  onExclude(record: DelegationRecordDto): Promise<boolean>;
  onAddIssue(record: DelegationRecordDto, category: DelegationIssueCategory, problem: string): Promise<boolean>;
}) {
  const t = useT();
  const text = t.acceptance.profile;
  const facts = record.facts;
  const flags =
    facts === null
      ? []
      : [
          ...(facts.outOfScope > 0 ? [text.factsFlags.outOfScope(facts.outOfScope)] : []),
          ...(facts.dependencyChanged ? [text.factsFlags.dependency] : []),
          ...(facts.commands === "failed" ? [text.factsFlags.commandFailed] : []),
          ...(facts.mismatch ? [text.factsFlags.mismatch] : []),
          ...(facts.structuredSubmission ? [] : [text.factsFlags.noSubmission]),
        ];
  const context = [record.requirementLabel, record.projectName].filter((part) => part !== null && part !== "").join(" · ");
  return (
    <tr className={cn("border-b border-border align-top last:border-b-0", record.excluded && "text-subtle-foreground")} data-testid="profile-record" data-excluded={record.excluded}>
      <td className="px-3 py-2 whitespace-nowrap text-caption text-muted-foreground">{formatDateTime(record.decidedAt)}</td>
      <td className="px-3 py-2">
        <div className="flex max-w-80 flex-col">
          <span className="truncate" title={record.task}>
            {record.task}
          </span>
          {context === "" ? null : <span className="truncate text-caption text-subtle-foreground">{context}</span>}
        </div>
      </td>
      <td className="px-3 py-2 whitespace-nowrap">{t.acceptance.taskType[record.taskType]}</td>
      <td className="px-3 py-2 whitespace-nowrap">
        {t.acceptance.verdictDone[record.verdict]}
        <span className="text-caption text-subtle-foreground"> · {text.by[record.verdictBy]}</span>
        {record.excluded ? <Badge className="ml-1.5">{text.excluded}</Badge> : null}
      </td>
      <td className="px-3 py-2 tabular-nums">{record.reworkRounds}</td>
      <td className="px-3 py-2">
        {record.issues.length === 0 ? (
          <span className="text-subtle-foreground">0</span>
        ) : (
          <span title={record.issues.map((issue) => `${t.acceptance.category[issue.category]} · ${issue.problem}`).join("\n")}>
            {[...new Set(record.issues.map((issue) => t.acceptance.category[issue.category]))].join(" / ")}
          </span>
        )}
      </td>
      <td className={cn("px-3 py-2", flags.length > 0 && !record.excluded ? "text-warning" : "text-subtle-foreground")}>{flags.length === 0 ? text.factsClean : flags.join(" / ")}</td>
      <td className="px-3 py-2 whitespace-nowrap">
        <AddIssue onAdd={(category, problem) => onAddIssue(record, category, problem)} />
        <Button size="sm" variant="ghost" data-testid="profile-record-exclude" onClick={() => void onExclude(record)}>
          {record.excluded ? text.include : text.exclude}
        </Button>
      </td>
    </tr>
  );
}

/** 补记问题（R24）：采用之后才发现的，记为「采用后发现」，照常计入画像。 */
function AddIssue({ onAdd }: { onAdd(category: DelegationIssueCategory, problem: string): Promise<boolean> }) {
  const t = useT();
  const text = t.acceptance;
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState<DelegationIssueCategory>("defect");
  const [problem, setProblem] = useState("");
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button size="sm" variant="ghost" data-testid="profile-record-add-issue">
          {text.profile.addIssue}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="flex w-80 flex-col gap-2">
        <Select value={category} onValueChange={(value) => setCategory(value as DelegationIssueCategory)}>
          <SelectTrigger aria-label={text.sheet.categoryLabel}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {DELEGATION_ISSUE_CATEGORIES.map((item) => (
              <SelectItem key={item} value={item}>
                {text.category[item]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input aria-label={text.sheet.problemLabel} placeholder={text.sheet.problemPlaceholder} value={problem} onChange={(event) => setProblem(event.target.value)} />
        <div className="flex justify-end">
          <Button
            size="sm"
            variant="primary"
            disabled={problem.trim() === ""}
            onClick={() =>
              void onAdd(category, problem.trim()).then((saved) => {
                if (!saved) return;
                setProblem("");
                setOpen(false);
              })
            }
          >
            {text.profile.add}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
