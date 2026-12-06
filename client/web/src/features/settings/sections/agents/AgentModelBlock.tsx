import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentModelDefaultsDto, CodexModelOptionDto, UpdateAgentModelDefaults } from "@suduo/client-contracts";
import { useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api } from "../../../../api/client.js";
import { RegionError } from "../../../../feedback/components/index.js";
import { reportFailure } from "../../../../feedback/report.js";
import { useT } from "../../../../i18n/provider.js";
import { showMessage } from "../../../../ui/message.js";
import { agentModelsQuery } from "../../../agents/queries.js";
import { useAgentUpdate } from "../../../agents/updates.js";
import { effortName, menuEfforts } from "../../../sessions/SessionModelSwitcher.js";
import { SectionSkeleton, SettingsBlock, SettingsRow, StatusPill, rowDescId } from "../../components/kit.js";
import { agentSettingsQuery } from "../../queries.js";
import { useQueryFailure } from "../../use-query-failure.js";

/** 选择器里「跟随默认」的值（Select 不收空字符串）。 */
const FOLLOW = "__follow__";
const NO_DEFAULTS: AgentModelDefaultsDto = { model: null, effort: null };

/**
 * 某个默认模型可选的推理强度：选的是列表里的模型就用它报的档位；跟随默认时用它报的默认模型的；
 * 都对不上（列表里没有、或没标默认）时列出这家所有模型报过的档位。
 */
export function defaultEffortOptions(items: readonly CodexModelOptionDto[], model: string | null): string[] {
  const target = model === null ? items.find((item) => item.isDefault) : items.find((item) => item.model === model);
  return menuEfforts(false, target, items);
}

/**
 * AI Agent 详情页的「模型」块（需求 4.3、4.6，Agent 接入整合 A4；Codex 以外）：默认模型与默认推理强度，
 * 开工对话框按它预选。列表来自这家 Agent 自己报的（缓存），没报过时 Claude 先列兜底别名（标「兜底」）、
 * ACP 写「开工后可选」。选了就存（`PUT /api/v1/settings/agents` 的 defaults），不另设保存按钮。
 */
export function AgentModelBlock({ agentId, name }: { agentId: string; name: string }) {
  const t = useT();
  const text = t.agents.detail.model;
  const queryClient = useQueryClient();
  const models = useQuery(agentModelsQuery(agentId));
  const settings = useQuery(agentSettingsQuery);
  const failure = useQueryFailure(models);
  const [saving, setSaving] = useState(false);
  const defaults = settings.data?.agents.find((item) => item.id === agentId)?.defaults ?? NO_DEFAULTS;
  const items = models.data?.items ?? [];
  const source = models.data?.source ?? "agent";
  const listed = defaults.model === null ? null : (items.find((item) => item.model === defaults.model) ?? null);
  const efforts = defaultEffortOptions(items, defaults.model);
  // 列表早于最近一次升级（ACP 拿模型要真开会话，升级后不探测；Claude 升级后服务端已刷新，需求 R12）。
  const lastUpgradedAt = useAgentUpdate(agentId)?.lastUpgradedAt ?? null;
  const staleAfterUpgrade = lastUpgradedAt !== null && models.data?.updatedAt != null && models.data.updatedAt < lastUpgradedAt;

  const save = async (change: UpdateAgentModelDefaults) => {
    setSaving(true);
    try {
      const next = await api.updateAgentSettings({ agents: [{ id: agentId, defaults: change }] });
      queryClient.setQueryData(agentSettingsQuery.queryKey, next);
      showMessage(text.saved, "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: t.settings.saveFailed });
    } finally {
      setSaving(false);
    }
  };

  const badge =
    source === "fallback" ? (
      <StatusPill tone="neutral">{text.fallbackBadge}</StatusPill>
    ) : source === "none" ? (
      <StatusPill tone="neutral">{text.laterBadge}</StatusPill>
    ) : undefined;

  return (
    <SettingsBlock id="agent-model" title={text.title} description={text.description} badge={badge} data-testid="agent-model-block" data-source={models.data?.source}>
      {models.isPending || settings.isPending ? (
        <SectionSkeleton rows={2} label={t.agents.detail.loading} />
      ) : models.isError ? (
        <div className="py-[18px]">
          <RegionError kind={failure?.kind ?? "unknown"} message={failure?.message ?? ""} busy={models.isFetching} onRetry={() => void models.refetch()} />
        </div>
      ) : items.length === 0 ? (
        <p className="m-0 py-[18px] text-small text-muted-foreground" data-testid="agent-model-empty">
          {source === "none" ? text.source.none(name) : text.source.empty(name)}
        </p>
      ) : (
        <>
          <SettingsRow anchor="agent-default-model" title={text.defaultModel} description={text.defaultModelDescription(name)} htmlFor="agent-default-model">
            <Select
              value={defaults.model ?? FOLLOW}
              disabled={saving}
              onValueChange={(value) => {
                const model = value === FOLLOW ? null : value;
                // 新模型不支持已设的默认推理强度：一起清掉，免得开工时带着它不支持的档位。
                const keepEffort = defaults.effort === null || defaultEffortOptions(items, model).includes(defaults.effort);
                void save(keepEffort ? { model } : { model, effort: null });
              }}
            >
              <SelectTrigger id="agent-default-model" data-testid="agent-default-model" aria-describedby={rowDescId("agent-default-model")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={FOLLOW}>{text.follow(name)}</SelectItem>
                {items.map((item) => (
                  <SelectItem key={item.id} value={item.model}>
                    {item.displayName}
                  </SelectItem>
                ))}
                {defaults.model !== null && listed === null ? <SelectItem value={defaults.model}>{text.notListed(defaults.model)}</SelectItem> : null}
              </SelectContent>
            </Select>
            <p className="m-0 text-caption text-subtle-foreground" data-testid="agent-model-source">
              {source === "fallback" ? text.source.fallback(name) : source === "cached" ? text.source.cached(name) : text.source.agent(name)}
            </p>
            {staleAfterUpgrade ? (
              <p className="m-0 text-caption text-warning" data-testid="agent-model-stale">
                {t.agents.upgrade.modelsStale}
              </p>
            ) : null}
          </SettingsRow>
          <SettingsRow anchor="agent-default-effort" title={text.defaultEffort} description={text.defaultEffortDescription} htmlFor="agent-default-effort">
            {efforts.length === 0 ? (
              <p className="m-0 text-small text-muted-foreground" data-testid="agent-default-effort-none">
                {text.noEfforts}
              </p>
            ) : (
              <Select value={defaults.effort !== null && efforts.includes(defaults.effort) ? defaults.effort : FOLLOW} disabled={saving} onValueChange={(value) => void save({ effort: value === FOLLOW ? null : value })}>
                <SelectTrigger id="agent-default-effort" data-testid="agent-default-effort" aria-describedby={rowDescId("agent-default-effort")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={FOLLOW}>{text.followModel}</SelectItem>
                  {efforts.map((effort) => (
                    <SelectItem key={effort} value={effort}>
                      {effortName(effort, t)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </SettingsRow>
        </>
      )}
    </SettingsBlock>
  );
}
