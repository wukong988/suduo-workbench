import { useQuery } from "@tanstack/react-query";
import type { DelegationDto } from "@suduo/client-contracts";
import { useState } from "react";
import { api } from "../../api/client.js";
import { reportFailure } from "../../feedback/report.js";
import { useT } from "../../i18n/provider.js";
import { isUsable, localAgentsQuery } from "../agents/queries.js";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  AdaptiveDialog as Dialog,
  AdaptiveDialogContent as DialogContent,
  AdaptiveDialogDescription as DialogDescription,
  AdaptiveDialogFooter as DialogFooter,
  AdaptiveDialogHeader as DialogHeader,
  AdaptiveDialogTitle as DialogTitle,
} from "@/components/ui/adaptive-dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

/**
 * 重新派（主理与执行 4.17，R23）：丢弃、失败、取消、中断之后，派给同一家或另一家再做一次。
 * 默认沿用原派工单、附上上次的问题；新的委派从项目目录现在的样子开始，两次各记一行。
 */
export function RedoDialog({ delegation, onClose }: { delegation: DelegationDto; onClose(): void }) {
  const t = useT();
  const text = t.acceptance.redo;
  const agents = useQuery(localAgentsQuery);
  const usable = (agents.data?.agents ?? []).filter((agent) => isUsable(agent) || agent.id === delegation.agentId);
  const issues = (delegation.issues ?? []).filter((issue) => issue.category !== "brief_unclear");
  const [agentId, setAgentId] = useState(delegation.agentId);
  const [reuseBrief, setReuseBrief] = useState(true);
  const [attachIssues, setAttachIssues] = useState(true);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const last = delegation.verdict == null ? t.collab.delegation.status[delegation.status] : t.acceptance.verdict[delegation.verdict];

  const submit = async () => {
    setSaving(true);
    try {
      await api.redoDelegation(delegation.id, { agentId, reuseBrief, attachIssues, note: note.trim() === "" ? null : note.trim() });
      onClose();
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: t.acceptance.card.failures.redo });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="md" data-testid="redo-dialog">
        <DialogHeader>
          <DialogTitle className="truncate">
            {text.title} · {delegation.task}
          </DialogTitle>
          <DialogDescription>{text.last(delegation.agentName, last)}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1">
          <Label htmlFor="redo-agent">{text.agent}</Label>
          <Select value={agentId} onValueChange={setAgentId}>
            <SelectTrigger id="redo-agent" data-testid="redo-agent">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {usable.length === 0 ? <SelectItem value={delegation.agentId}>{delegation.agentName}</SelectItem> : null}
              {usable.map((agent) => (
                <SelectItem key={agent.id} value={agent.id}>
                  {agent.displayName}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {delegation.brief == null ? null : (
          <div className="flex items-center gap-2">
            <Checkbox id="redo-brief" checked={reuseBrief} onCheckedChange={(checked) => setReuseBrief(checked === true)} />
            <Label htmlFor="redo-brief">{text.reuseBrief}</Label>
          </div>
        )}
        {issues.length === 0 ? null : (
          <div className="flex items-start gap-2">
            <Checkbox id="redo-issues" className="mt-0.5" checked={attachIssues} onCheckedChange={(checked) => setAttachIssues(checked === true)} />
            <div className="flex min-w-0 flex-col">
              <Label htmlFor="redo-issues">{text.attachIssues(issues.length)}</Label>
              <span className="text-caption break-words text-subtle-foreground">
                {issues
                  .slice(0, 3)
                  .map((issue) => `${t.acceptance.category[issue.category]} · ${issue.problem}`)
                  .join("  /  ")}
              </span>
            </div>
          </div>
        )}
        <div className="flex flex-col gap-1">
          <Label htmlFor="redo-note">{text.note}</Label>
          <Textarea id="redo-note" rows={2} className="min-h-0" placeholder={text.notePlaceholder} value={note} onChange={(event) => setNote(event.target.value)} />
        </div>
        <p className="m-0 text-caption text-subtle-foreground">{text.hint}</p>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>
            {t.feedback.dialog.close}
          </Button>
          <Button variant="primary" loading={saving} data-testid="redo-confirm" onClick={() => void submit()}>
            {text.confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
