import { useQuery } from "@tanstack/react-query";
import type { AgentProfileEntryDto, ProfileEntryHistoryDto, ProfileSuggestionDto } from "@suduo/client-contracts";
import { HistoryIcon } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AdaptiveDialog, AdaptiveDialogContent, AdaptiveDialogHeader, AdaptiveDialogTitle } from "@/components/ui/adaptive-dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { api } from "../../../../api/client.js";
import { useT } from "../../../../i18n/provider.js";
import { formatDateTime } from "../../../../ui/format.js";
import { useLayoutTier } from "../../../../ui/layout-tier.js";

/**
 * 画像条目上第三步加的几样（主理与执行 4.9–4.11，技术设计 8b）：状态标记、依据、主理 Agent 留的修改建议、
 * 历史与恢复、让它试一次。都不弹东西：只在条目自己那一行显示，人想处理时才点。
 */

/** 条目的状态标记与依据：未验证 / 可能已不成立（有效的不标）、依据几次委派、等着试。 */
export function EntryMarks({ entry }: { entry: AgentProfileEntryDto }) {
  const text = useT().acceptance.profile;
  return (
    <>
      {entry.status === "unverified" || entry.status === "stale" ? (
        <Badge variant={entry.status === "stale" ? "warning" : "neutral"} title={text.statusHint[entry.status]} data-testid="profile-entry-status" data-status={entry.status}>
          {text.status[entry.status]}
        </Badge>
      ) : null}
      {entry.evidence.length === 0 ? null : <span className="text-caption text-subtle-foreground">{text.evidence(entry.evidence.length)}</span>}
      {entry.trialAt === null ? null : (
        <Badge variant="primary" data-testid="profile-entry-trial-pending">
          {text.tryPending}
        </Badge>
      )}
    </>
  );
}

/** 让它试一次 / 取消（需求 4.11）：只在「不派」的档位、未验证的条目上出现。 */
export function TrialButton({ entry, onTrial }: { entry: AgentProfileEntryDto; onTrial(id: string, on: boolean): Promise<boolean> }) {
  const text = useT().acceptance.profile;
  const applicable = entry.status !== "retired" && ((entry.kind === "tier" && entry.tier === "none") || entry.status === "unverified");
  if (!applicable && entry.trialAt === null) return null;
  return entry.trialAt === null ? (
    <Button size="sm" variant="ghost" title={text.tryOnceHint} data-testid="profile-entry-trial" onClick={() => void onTrial(entry.id, true)}>
      {text.tryOnce}
    </Button>
  ) : (
    <Button size="sm" variant="ghost" data-testid="profile-entry-trial-cancel" onClick={() => void onTrial(entry.id, false)}>
      {text.tryCancel}
    </Button>
  );
}

/** 主理 Agent 对这条留的修改建议：人点「接受」才生效，点「忽略」就不再显示。 */
export function Suggestions({ entry, onDecide }: { entry: AgentProfileEntryDto; onDecide(suggestion: ProfileSuggestionDto, accept: boolean): Promise<boolean> }) {
  const t = useT();
  const text = t.acceptance.profile;
  if (entry.suggestions.length === 0) return null;
  return (
    <ul className="m-0 flex w-full list-none flex-col gap-1.5 p-0">
      {entry.suggestions.map((suggestion) => (
        <li key={suggestion.id} className="flex flex-wrap items-start gap-x-2 gap-y-1 rounded-md bg-primary-soft px-2.5 py-1.5" data-testid="profile-suggestion">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="break-words text-small text-foreground">
              {suggestion.action === "retire"
                ? text.suggestion.retire
                : suggestion.tier !== null
                  ? text.suggestion.tier(t.acceptance.tier[suggestion.tier])
                  : text.suggestion.update(suggestion.content ?? "")}
            </span>
            <span className="break-words text-caption text-muted-foreground">
              {[suggestion.reason === "" ? null : text.suggestion.reason(suggestion.reason), suggestion.evidence.length === 0 ? null : text.evidence(suggestion.evidence.length)]
                .filter((part): part is string => part !== null)
                .join(" · ")}
            </span>
          </div>
          <Button size="sm" variant="secondary" data-testid="profile-suggestion-accept" onClick={() => void onDecide(suggestion, true)}>
            {text.suggestion.accept}
          </Button>
          <Button size="sm" variant="ghost" data-testid="profile-suggestion-ignore" onClick={() => void onDecide(suggestion, false)}>
            {text.suggestion.ignore}
          </Button>
        </li>
      ))}
    </ul>
  );
}

/** 条目的历史：谁在什么时候把它改成了什么样；可以恢复到某一版。点开才去读。 */
export function HistoryButton({ entry, onRestore }: { entry: AgentProfileEntryDto; onRestore(entryId: string, historyId: string): Promise<boolean> }) {
  const t = useT();
  const text = t.acceptance.profile;
  const phone = useLayoutTier() === "phone";
  const [open, setOpen] = useState(false);
  const history = useQuery({ queryKey: ["agent-profile-entry-history", entry.id, entry.updatedAt], queryFn: () => api.profileEntryHistory(entry.id), enabled: open });
  const describe = (row: ProfileEntryHistoryDto): string =>
    entry.kind === "tier" ? text.historyTier(row.after.tier === null ? "" : t.acceptance.tier[row.after.tier]) : row.after.content;
  const list = (
    <div className="max-h-80 overflow-y-auto p-2" data-testid="profile-entry-history-list">
      {history.isError ? (
        <p className="m-0 px-1 py-2 text-small text-destructive">{text.historyLoadFailed}</p>
      ) : history.data === undefined ? null : history.data.items.length === 0 ? (
        <p className="m-0 px-1 py-2 text-small text-subtle-foreground">{text.historyEmpty}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col p-0">
          {history.data.items.map((row, index) => (
            <li key={row.id} className="flex items-start gap-2 border-b border-border px-1 py-1.5 last:border-b-0" data-testid="profile-entry-history-row">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-caption text-subtle-foreground">
                  {formatDateTime(row.createdAt)} · {text.historyActor[row.actor]} · {text.historyAction[row.action]}
                  {row.action === "status" || row.after.status !== "active" ? ` · ${text.historyStatus[row.after.status]}` : ""}
                </span>
                <span className="break-words text-small text-foreground">{describe(row)}</span>
                {row.note === null || row.action === "status" || row.action === "inherit" ? null : <span className="break-words text-caption text-muted-foreground">{row.note}</span>}
              </div>
              {index === 0 ? (
                <span className="shrink-0 text-caption text-subtle-foreground">{text.current}</span>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  className="shrink-0 max-md:min-h-11"
                  data-testid="profile-entry-restore"
                  onClick={() => void onRestore(entry.id, row.id).then((done) => done && setOpen(false))}
                >
                  {text.restoreVersion}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
  const trigger = (
    <Button size="icon-sm" variant="ghost" className="max-md:size-11" aria-label={text.history} title={text.history} data-testid="profile-entry-history" onClick={phone ? () => setOpen(true) : undefined}>
      <HistoryIcon />
    </Button>
  );
  // 手机没有悬停浮层的位置：历史从底部面板弹出（手机端对等修复 F6）。
  if (phone) {
    return (
      <>
        {trigger}
        <AdaptiveDialog open={open} onOpenChange={setOpen}>
          <AdaptiveDialogContent size="sm">
            <AdaptiveDialogHeader>
              <AdaptiveDialogTitle>{text.history}</AdaptiveDialogTitle>
            </AdaptiveDialogHeader>
            {list}
          </AdaptiveDialogContent>
        </AdaptiveDialog>
      </>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="end" className="w-96 max-w-[90vw] p-0">
        {list}
      </PopoverContent>
    </Popover>
  );
}
