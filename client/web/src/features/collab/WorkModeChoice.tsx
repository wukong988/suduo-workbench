import { useQuery } from "@tanstack/react-query";
import type { AgentDto, SessionDto } from "@suduo/client-contracts";
import { UsersIcon } from "lucide-react";
import { useState } from "react";
import { api } from "../../api/client.js";
import { reportFailure } from "../../feedback/report.js";
import { useT } from "../../i18n/provider.js";
import { knownAgentName } from "../agents/known-agents.js";
import { isUsable, localAgentsQuery } from "../agents/queries.js";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { RadioCard, RadioGroup } from "@/components/ui/radio-group";

/** 分工（主理与执行 4.12）：单独做，或主理 + 执行（至少选一个执行 Agent 才算）。 */
export interface WorkModeValue {
  workMode: "solo" | "lead";
  workerAgentIds: string[];
}

export const SOLO: WorkModeValue = { workMode: "solo", workerAgentIds: [] };

/**
 * 能当执行 Agent 的：这个版本能驱动、没停用、不是主理自己、这台电脑上装了。装了但没就绪的（没登录、版本过低、检测出错）
 * 也列出来，旁边写明（需求 4.12）；压根没装的不列，免得一排「没就绪」。
 */
function workerCandidates(agents: readonly AgentDto[], leadAgentId: string): AgentDto[] {
  return agents.filter((agent) => agent.runtimeAvailable && agent.enabled && agent.id !== leadAgentId && agent.status !== "not_installed");
}

/** 存下来的分工里还认得的执行 Agent；一个都不剩就是单独做。 */
export function sanitizeWorkMode(value: WorkModeValue, agents: readonly AgentDto[], leadAgentId: string): WorkModeValue {
  if (value.workMode !== "lead") return SOLO;
  const known = new Set(workerCandidates(agents, leadAgentId).map((agent) => agent.id));
  const workers = value.workerAgentIds.filter((id) => known.has(id));
  return workers.length === 0 ? SOLO : { workMode: "lead", workerAgentIds: workers };
}

/**
 * 开工对话框里的「分工」：两张单选卡；选了主理 + 执行就在下面勾执行 Agent。
 * 没有别的可用 Agent 时只说明一句（等同单独做）。
 */
export function WorkModeChoice({
  leadAgentId,
  leadName,
  value,
  onChange,
  asDefault,
  onAsDefault,
}: {
  leadAgentId: string;
  leadName: string;
  value: WorkModeValue;
  onChange(next: WorkModeValue): void;
  /** 「设为这个项目的默认分工」；不给就不显示这一项。 */
  asDefault?: boolean;
  onAsDefault?(next: boolean): void;
}) {
  const t = useT();
  const text = t.acceptance.workMode;
  const agents = useQuery(localAgentsQuery);
  const candidates = workerCandidates(agents.data?.agents ?? [], leadAgentId);
  const lead = value.workMode === "lead";
  if (candidates.length === 0) {
    return (
      <div className="flex flex-col gap-1" data-testid="work-mode">
        <span className="text-small font-medium text-foreground">{text.label}</span>
        <p className="m-0 text-small text-muted-foreground">{text.noWorkers}</p>
      </div>
    );
  }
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
          if (next === "solo") onChange(SOLO);
          else {
            // 第一次选上：默认勾本机其他就绪的 Agent（需求 4.12）。
            const ready = candidates.filter(isUsable).map((agent) => agent.id);
            onChange({ workMode: "lead", workerAgentIds: value.workerAgentIds.length > 0 ? value.workerAgentIds : ready.length > 0 ? ready : [candidates[0]!.id] });
          }
        }}
      >
        <RadioCard value="solo" title={text.solo} description={text.soloHint} data-testid="work-mode-solo" />
        <RadioCard value="lead" title={text.lead} description={text.leadHint(leadName)} data-testid="work-mode-lead" />
      </RadioGroup>
      {lead ? <Workers candidates={candidates} selected={value.workerAgentIds} onChange={(workerAgentIds) => onChange(workerAgentIds.length === 0 ? SOLO : { workMode: "lead", workerAgentIds })} /> : null}
      {onAsDefault === undefined ? null : (
        <div className="flex items-center gap-2">
          <Checkbox id="work-mode-default" checked={asDefault === true} onCheckedChange={(checked) => onAsDefault(checked === true)} data-testid="work-mode-default" />
          <Label htmlFor="work-mode-default" className="font-normal text-muted-foreground">
            {text.setDefault}
          </Label>
        </div>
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
        <WorkModeChoice leadAgentId={session.agentId} leadName={leadName} value={draft} onChange={setDraft} />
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
