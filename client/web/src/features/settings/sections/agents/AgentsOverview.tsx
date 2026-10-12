import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CONCURRENCY_MAX, CONCURRENCY_MIN, type AgentDto } from "@suduo/client-contracts";
import { ChevronRightIcon, RotateCwIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { api } from "../../../../api/client.js";
import { RegionError } from "../../../../feedback/components/index.js";
import { useT } from "../../../../i18n/provider.js";
import { isUsable } from "../../../agents/queries.js";
import { ItemList, ItemRow, rowLabelId, SaveStatus, SectionSkeleton, SettingsRow, SettingsSection, StatusPill, useSaveIndicator } from "../../components/kit.js";
import { agentSettingsQuery, useToggleAgentEnabled } from "../../queries.js";
import { MODEL_SERVICE_TARGET } from "../../sections.js";
import { useQueryFailure } from "../../use-query-failure.js";
import { agentStatusDetail, STATUS_TONE, useAgentControls } from "../AgentsSection.js";
import { useCodexAccessAlert } from "../DiagnosticsSection.js";

/**
 * 设置 › AI Agent 总览（需求 4.2，Agent 接入整合 A1）：顶部是新会话默认用哪家、同时运行上限；
 * 「本机的 Agent」每家一行——名称、版本、状态与原因、启用开关、默认标记，点一行进入这家的详情页。
 */
export function AgentsOverview() {
  const t = useT();
  const text = t.agents.section;
  const { agents, defaultSaved, rechecking, recheck, setDefault } = useAgentControls();
  const failure = useQueryFailure(agents);

  if (agents.isPending) {
    return (
      <SettingsSection id="agents" description={text.description}>
        <SectionSkeleton rows={4} label={text.listLabel} />
      </SettingsSection>
    );
  }
  if (agents.isError) {
    return (
      <SettingsSection id="agents" description={text.description}>
        <RegionError kind={failure?.kind ?? "unknown"} message={failure?.message ?? ""} busy={agents.isFetching} onRetry={() => void agents.refetch()} />
      </SettingsSection>
    );
  }

  const list = agents.data.agents;
  const usable = list.filter(isUsable);
  return (
    <SettingsSection
      id="agents"
      description={text.description}
      actions={
        <Button variant="secondary" size="sm" loading={rechecking.size > 1} onClick={() => void recheck(list.map((agent) => agent.id))} data-testid="agents-recheck-all">
          <RotateCwIcon />
          {text.recheckAll}
        </Button>
      }
    >
      <SettingsRow anchor="agents-default" title={text.defaultTitle} description={text.defaultDescription} status={<SaveStatus state={defaultSaved} />}>
        <Select value={agents.data.defaultAgentId} onValueChange={setDefault}>
          <SelectTrigger className="w-64" aria-labelledby={rowLabelId("agents-default")} data-testid="agents-default">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {list.map((agent) => (
              <SelectItem key={agent.id} value={agent.id} disabled={!isUsable(agent) && agent.id !== agents.data.defaultAgentId}>
                {agent.displayName}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>

      <SettingsRow anchor="agents-list" title={text.listTitle} description={text.listDescription} stacked>
        <ItemList label={text.listLabel} data-testid="agents-list">
          {list.map((agent) => (
            <AgentOverviewRow key={agent.id} agent={agent} isDefault={agent.id === agents.data.defaultAgentId} />
          ))}
        </ItemList>
        <p className="m-0 text-caption text-subtle-foreground">{text.termsNote}</p>
      </SettingsRow>

      <ConcurrencyRow agents={usable} />
    </SettingsSection>
  );
}

/**
 * 总览里的一行：整行点进详情（链接铺满整行），启用开关单独可点、不触发跳转。
 * 停用的照常显示检测状态，另注「已停用」。Codex 一行另有「接入」的提示（与「AI Agent」导航上的提示点同一判定）。
 */
function AgentOverviewRow({ agent, isDefault }: { agent: AgentDto; isDefault: boolean }) {
  const t = useT();
  const text = t.agents.section;
  const toggle = useToggleAgentEnabled();
  const detail = agentStatusDetail(agent, text);
  const meta = [
    agent.version === null ? null : text.version(agent.version),
    detail,
    agent.enabled ? null : text.reason.disabled,
  ].filter((part) => part !== null);
  return (
    <ItemRow className="relative hover:bg-muted/60" data-testid="agent-overview-row" data-agent-id={agent.id}>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/settings/agents/$agentId"
            params={{ agentId: agent.id }}
            aria-label={text.openDetail(agent.displayName)}
            className="rounded-xs text-body font-medium text-foreground no-underline outline-none after:absolute after:inset-0 after:content-[''] focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="agent-overview-link"
          >
            {agent.displayName}
          </Link>
          <StatusPill tone={STATUS_TONE[agent.status]}>{text.status[agent.status]}</StatusPill>
          {isDefault ? <StatusPill tone="neutral">{text.defaultBadge}</StatusPill> : null}
          {agent.id === MODEL_SERVICE_TARGET.agentId ? <CodexAccessAlertPill /> : null}
        </div>
        {meta.length === 0 ? null : <span className="text-caption text-subtle-foreground">{meta.join(" · ")}</span>}
      </div>
      <Switch
        className="relative z-10"
        aria-label={text.enable(agent.displayName)}
        checked={agent.enabled}
        data-testid="agent-enabled-switch"
        onCheckedChange={(enabled) => toggle.mutate({ agentId: agent.id, enabled })}
      />
      <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-subtle-foreground" />
    </ItemRow>
  );
}

/**
 * Codex 的「接入」（原模型服务）要处理时的提示胶囊：判定与「AI Agent」导航上的提示点共用（codexAccessAlert），
 * 点它直接到 Codex 详情页的「接入」一块；浮在整行链接之上单独可点。没问题时不显示。
 */
function CodexAccessAlertPill() {
  const text = useT().agents.section.accessAlert;
  const alert = useCodexAccessAlert();
  if (alert === null) return null;
  const label = text[alert.reason];
  return (
    <Link
      to="/settings/agents/$agentId"
      params={{ agentId: MODEL_SERVICE_TARGET.agentId }}
      hash={MODEL_SERVICE_TARGET.anchor}
      aria-label={text.open(label)}
      className="relative z-10 rounded-full no-underline outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid="agent-access-alert"
      data-reason={alert.reason}
    >
      <StatusPill tone={alert.tone}>{label}</StatusPill>
    </Link>
  );
}

const CONCURRENCY_CHOICES = Array.from({ length: CONCURRENCY_MAX - CONCURRENCY_MIN + 1 }, (_, index) => CONCURRENCY_MIN + index);

/** 同时运行的回合上限（多 Agent 协作 S8，需求 4.11）：每家一个、全部合计一个；超出的排队，不拒绝。 */
function ConcurrencyRow({ agents }: { agents: readonly AgentDto[] }) {
  const t = useT();
  const text = t.collab.settings;
  const queryClient = useQueryClient();
  const settings = useQuery(agentSettingsQuery);
  const [saved, track] = useSaveIndicator();
  if (settings.data === undefined) return null;
  const data = settings.data;
  const save = (body: Parameters<typeof api.updateAgentSettings>[0]) =>
    track(api.updateAgentSettings(body).then((next) => queryClient.setQueryData(agentSettingsQuery.queryKey, next)));
  const concurrencyOf = (agentId: string) => data.agents.find((agent) => agent.id === agentId)?.concurrency ?? 2;
  return (
    <SettingsRow anchor="agents-concurrency" title={text.title} description={text.description} status={<SaveStatus state={saved} />} stacked>
      <div className="flex flex-col gap-2" data-testid="agents-concurrency">
        <NumberChoice label={text.global} value={data.globalConcurrency} onChange={(value) => save({ globalConcurrency: value })} testId="agents-concurrency-global" />
        {agents.map((agent) => (
          <NumberChoice
            key={agent.id}
            label={text.perAgent(agent.displayName)}
            value={concurrencyOf(agent.id)}
            onChange={(value) => save({ agents: [{ id: agent.id, concurrency: value }] })}
            testId={`agents-concurrency-${agent.id}`}
          />
        ))}
      </div>
    </SettingsRow>
  );
}

function NumberChoice({ label, value, onChange, testId }: { label: string; value: number; onChange(value: number): void; testId: string }) {
  return (
    <label className="flex items-center justify-between gap-3 text-small">
      <span className="text-foreground">{label}</span>
      <Select value={String(value)} onValueChange={(next) => onChange(Number(next))}>
        <SelectTrigger className="w-20" data-testid={testId} aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {CONCURRENCY_CHOICES.map((choice) => (
            <SelectItem key={choice} value={String(choice)}>
              {choice}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  );
}
