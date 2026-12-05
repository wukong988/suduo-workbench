import { useQuery } from "@tanstack/react-query";
import { DELEGATION_ISSUE_CATEGORIES, type DelegationDto, type DelegationIssueCategory, type DelegationIssueInput, type DelegationVerdict } from "@suduo/client-contracts";
import { PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { api } from "../../api/client.js";
import { InlineError } from "../../feedback/components/index.js";
import { reportFailure } from "../../feedback/report.js";
import { useT } from "../../i18n/provider.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { MobileDiffView } from "../../components/MobileDiffView.js";
import { useLayoutTier } from "../../ui/layout-tier.js";

interface IssueDraft {
  key: number;
  category: DelegationIssueCategory;
  file: string;
  line: string;
  problem: string;
}

const VERDICTS: readonly DelegationVerdict[] = ["adopt", "rework", "discard", "takeover"];
const DIFF_LINE_LIMIT = 2000;

/**
 * 验收面板（主理与执行 4.15）：人看改动、下结论。左边是文件（标出新文件、超出范围、依赖、有问题），右边是 diff，
 * 底部四选一并可列问题。人的结论盖过发起 Agent 的（R6）。只在人点「看改动」「我来验收」时打开。
 */
export function VerdictSheet({ delegation, onClose }: { delegation: DelegationDto; onClose(): void }) {
  const t = useT();
  const text = t.acceptance.sheet;
  const changes = useQuery({
    queryKey: ["delegation-changes", delegation.id, delegation.updatedAt],
    queryFn: () => api.delegationChanges(delegation.id),
  });
  const files = changes.data?.files ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  const current = files.find((file) => file.path === picked) ?? files[0] ?? null;
  // 没做完的（失败、取消、中断）默认停在丢弃；做完的默认采用。
  const [verdict, setVerdict] = useState<DelegationVerdict>(delegation.status === "completed" ? "adopt" : "discard");
  const [issues, setIssues] = useState<IssueDraft[]>([]);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const childGone = delegation.childSessionId === null;
  // 手机：全屏单栏，顶部「文件 / 差异 / 结论」三个标签一次看一个（手机端对等修复 F3）。
  const phone = useLayoutTier() === "phone";
  const [phoneTab, setPhoneTab] = useState<"files" | "diff" | "verdict">("files");

  const submit = async () => {
    const list: DelegationIssueInput[] = issues
      .filter((issue) => issue.problem.trim() !== "")
      .map((issue) => ({
        category: issue.category,
        problem: issue.problem.trim(),
        ...(issue.file.trim() === "" ? {} : { file: issue.file.trim() }),
        ...(issue.line.trim() === "" ? {} : { line: issue.line.trim() }),
      }));
    if (verdict === "rework" && list.length === 0 && note.trim() === "") {
      setInvalid(true);
      return;
    }
    setSaving(true);
    try {
      await api.verdictDelegation(delegation.id, { verdict, issues: list, note: note.trim() === "" ? null : note.trim() });
      onClose();
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.failed });
    } finally {
      setSaving(false);
    }
  };

  const patch = (key: number, change: Partial<IssueDraft>) => setIssues((list) => list.map((issue) => (issue.key === key ? { ...issue, ...change } : issue)));

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className={phone ? "w-screen max-w-none" : "w-[min(980px,96vw)]"} data-testid="verdict-sheet">
        <div className="flex flex-col gap-0.5 border-b border-border px-5 py-3 pr-12">
          <SheetTitle className="m-0 truncate text-h3 font-semibold">
            {text.title} · {delegation.task}
          </SheetTitle>
          <SheetDescription className="m-0 text-small text-muted-foreground">{text.description(delegation.agentName)}</SheetDescription>
        </div>

        {phone ? (
          <div className="flex shrink-0 border-b border-border" role="tablist" data-testid="verdict-phone-tabs">
            <button type="button" role="tab" aria-selected={phoneTab === "files"} data-testid="verdict-tab-files" onClick={() => setPhoneTab("files")} className={phoneTabClass(phoneTab === "files")}>
              {text.files}
            </button>
            <button type="button" role="tab" aria-selected={phoneTab === "diff"} data-testid="verdict-tab-diff" onClick={() => setPhoneTab("diff")} className={phoneTabClass(phoneTab === "diff")}>
              {text.diffTab}
            </button>
            <button type="button" role="tab" aria-selected={phoneTab === "verdict"} data-testid="verdict-tab-verdict" onClick={() => setPhoneTab("verdict")} className={phoneTabClass(phoneTab === "verdict")}>
              {text.verdictTab}
            </button>
          </div>
        ) : null}

        <div
          className={cn(
            "grid min-h-0 flex-1",
            phone ? (phoneTab === "verdict" ? "hidden" : "grid-cols-1") : "grid-cols-[minmax(200px,260px)_minmax(0,1fr)]",
          )}
        >
          <div className={cn("min-h-0 overflow-y-auto py-2", phone ? (phoneTab === "files" ? "" : "hidden") : "border-r border-border")} aria-label={text.files}>
            {changes.isPending ? (
              <div className="flex flex-col gap-2 px-3">
                <Skeleton className="h-6" />
                <Skeleton className="h-6" />
              </div>
            ) : changes.isError ? (
              <p className="m-0 px-3 text-small text-danger">{text.loadFailed}</p>
            ) : files.length === 0 ? (
              <p className="m-0 px-3 text-small text-subtle-foreground">{text.noFiles}</p>
            ) : (
              <ul className="m-0 flex list-none flex-col p-0">
                {files.map((file) => {
                  const name = file.path.split("/").at(-1) ?? file.path;
                  const folder = file.path.slice(0, file.path.length - name.length);
                  return (
                    <li key={file.path}>
                      <button
                        type="button"
                        className={cn(
                          "flex w-full flex-col gap-1 px-3 py-1.5 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset max-md:min-h-11 max-md:py-2.5",
                          current?.path === file.path && "bg-muted",
                        )}
                        aria-current={current?.path === file.path}
                        data-testid="verdict-file"
                        onClick={() => {
                          setPicked(file.path);
                          if (phone) setPhoneTab("diff");
                        }}
                      >
                        <span className="flex min-w-0 items-baseline gap-2">
                          <span className="min-w-0 truncate font-mono text-caption text-foreground" title={file.path}>
                            {name}
                          </span>
                          <span className="shrink-0 font-mono text-caption">
                            <span className="text-diff-add-fg">+{file.additions}</span> <span className="text-diff-del-fg">−{file.deletions}</span>
                          </span>
                        </span>
                        {folder === "" ? null : <span className="truncate font-mono text-caption text-subtle-foreground">{folder}</span>}
                        {file.kind === "update" && !file.outOfScope && !file.dependency && file.issues.length === 0 ? null : (
                          <span className="flex flex-wrap gap-1">
                            {file.kind === "add" ? <Badge>{text.flag.added}</Badge> : file.kind === "delete" ? <Badge>{text.flag.deleted}</Badge> : null}
                            {file.outOfScope ? <Badge variant="warning">{text.flag.outOfScope}</Badge> : null}
                            {file.dependency ? <Badge variant="warning">{text.flag.dependency}</Badge> : null}
                            {file.issues.length > 0 ? <Badge variant="danger">{text.flag.issues(file.issues.length)}</Badge> : null}
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <div className={cn("min-h-0 overflow-auto bg-card", phone && phoneTab !== "diff" && "hidden")} data-testid="verdict-diff">
            {current === null ? null : (
              <>
                {current.issues.map((issue) => (
                  <p key={issue.id} className="m-0 flex flex-wrap items-baseline gap-2 border-b border-border bg-warning-soft px-3 py-1.5 text-small text-foreground">
                    <Badge variant="warning">{t.acceptance.category[issue.category]}</Badge>
                    {issue.line === null ? null : <span className="font-mono text-caption text-muted-foreground">{issue.line}</span>}
                    <span className="min-w-0 break-words">{issue.problem}</span>
                  </p>
                ))}
                {current.diff.trim() === "" ? (
                  <p className="m-0 p-4 text-small text-subtle-foreground">{text.noDiff}</p>
                ) : phone ? (
                  <MobileDiffView mode="patch" patch={current.diff} path={current.path} />
                ) : (
                  <DiffLines diff={current.diff} />
                )}
              </>
            )}
          </div>
        </div>

        <div
          className={cn(
            "flex flex-col gap-3 overflow-y-auto border-t border-border px-5 py-3",
            phone ? (phoneTab === "verdict" ? "min-h-0 flex-1 px-4" : "hidden") : "max-h-[46%]",
          )}
        >
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-small font-medium text-foreground" id="verdict-label">
              {text.yours}
            </span>
            <SegmentedControl
              size="sm"
              aria-labelledby="verdict-label"
              data-testid="verdict-choice"
              value={verdict}
              onValueChange={(next) => {
                setVerdict(next);
                setInvalid(false);
              }}
              options={VERDICTS.map((value) => ({ value, label: t.acceptance.verdict[value], disabled: value === "rework" && childGone }))}
            />
            {delegation.verdict == null ? null : (
              <span className="text-caption text-subtle-foreground">
                {delegation.verdictBy === "user" ? t.acceptance.card.by.user : t.acceptance.card.by.agent} · {t.acceptance.verdict[delegation.verdict]}
              </span>
            )}
          </div>
          <p className="m-0 text-small text-muted-foreground">{delegation.workspace?.mode === "isolated" ? text.hintIsolated[verdict] : text.hint[verdict]}</p>

          <div className="flex flex-col gap-2">
            {issues.length === 0 ? null : <span className="text-caption font-medium text-muted-foreground">{text.issuesLabel}</span>}
            {issues.map((issue) => (
              <div key={issue.key} className="flex flex-col gap-1.5 rounded-sm border border-border p-2" data-testid="verdict-issue">
                <div className="flex flex-wrap items-center gap-2">
                  <Select value={issue.category} onValueChange={(value) => patch(issue.key, { category: value as DelegationIssueCategory })}>
                    <SelectTrigger className="h-(--ctl-h-sm) w-44" aria-label={text.categoryLabel}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {DELEGATION_ISSUE_CATEGORIES.map((category) => (
                        <SelectItem key={category} value={category}>
                          {t.acceptance.category[category]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Input
                    className="h-(--ctl-h-sm) min-w-0 flex-1 font-mono text-caption"
                    aria-label={text.fileLabel}
                    placeholder={text.fileLabel}
                    value={issue.file}
                    onChange={(event) => patch(issue.key, { file: event.target.value })}
                  />
                  <Input
                    className="h-(--ctl-h-sm) w-24 font-mono text-caption"
                    aria-label={text.lineLabel}
                    placeholder={text.lineLabel}
                    value={issue.line}
                    onChange={(event) => patch(issue.key, { line: event.target.value })}
                  />
                  <Button size="icon-sm" variant="ghost" aria-label={text.removeIssue} title={text.removeIssue} onClick={() => setIssues((list) => list.filter((item) => item.key !== issue.key))}>
                    <XIcon />
                  </Button>
                </div>
                <Input
                  aria-label={text.problemLabel}
                  placeholder={text.problemPlaceholder}
                  value={issue.problem}
                  data-testid="verdict-issue-problem"
                  onChange={(event) => {
                    patch(issue.key, { problem: event.target.value });
                    setInvalid(false);
                  }}
                />
              </div>
            ))}
            <div>
              <Button
                size="sm"
                variant="ghost"
                data-testid="verdict-add-issue"
                onClick={() =>
                  setIssues((list) => [
                    ...list,
                    { key: (list.at(-1)?.key ?? 0) + 1, category: current?.outOfScope === true ? "out_of_scope" : "defect", file: current?.path ?? "", line: "", problem: "" },
                  ])
                }
              >
                <PlusIcon />
                {text.addIssue}
              </Button>
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="verdict-note">{text.noteLabel}</Label>
            <Textarea
              id="verdict-note"
              rows={2}
              className="min-h-0"
              placeholder={text.notePlaceholder}
              value={note}
              onChange={(event) => {
                setNote(event.target.value);
                setInvalid(false);
              }}
            />
          </div>
          {invalid ? <InlineError kind="validation">{text.reworkNeeds}</InlineError> : null}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>
              {t.feedback.dialog.close}
            </Button>
            <Button variant="primary" loading={saving} data-testid="verdict-confirm" onClick={() => void submit()}>
              {text.confirm(t.acceptance.verdict[verdict])}
            </Button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** 统一 diff 逐行上色（同检查面板的改动视图）；新建文件给的是全文，按新增显示。 */
function DiffLines({ diff }: { diff: string }) {
  const text = useT().acceptance.sheet;
  const all = diff.split("\n");
  if (all.at(-1) === "") all.pop();
  // 锁文件之类的 diff 可以有几万行：只画前面一段，免得面板卡住。
  const lines = all.length > DIFF_LINE_LIMIT ? all.slice(0, DIFF_LINE_LIMIT) : all;
  const unified = lines.some((line) => line.startsWith("@@"));
  return (
    <pre className="m-0 py-2 font-mono text-caption leading-[18px]">
      {all.length > lines.length ? <div className="px-3 pb-1 font-sans text-subtle-foreground">{text.diffTruncated(lines.length, all.length)}</div> : null}
      {lines.map((line, index) => (
        <div
          key={index}
          className={cn(
            "px-3 break-all whitespace-pre-wrap",
            !unified
              ? "text-foreground"
              : line.startsWith("+") && !line.startsWith("+++")
                ? "bg-diff-add-bg text-diff-add-fg"
                : line.startsWith("-") && !line.startsWith("---")
                  ? "bg-diff-del-bg text-diff-del-fg"
                  : line.startsWith("@@")
                    ? "text-subtle-foreground"
                    : "text-foreground",
          )}
        >
          {line === "" ? " " : line}
        </div>
      ))}
    </pre>
  );
}

/** 手机验收面板顶部标签的样式（选中时主色下划线）。 */
function phoneTabClass(selected: boolean): string {
  return cn(
    "min-h-11 flex-1 border-b-2 text-small font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
    selected ? "border-primary text-primary-text" : "border-transparent text-muted-foreground",
  );
}
