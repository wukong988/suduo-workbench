import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentActionDto, AgentDto, AgentStatus } from "@suduo/client-contracts";
import { CopyIcon, ExternalLinkIcon, RotateCwIcon, TerminalIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { api } from "../../../api/client.js";
import { isRemote } from "../../../app/remote.js";
import { reportFailure } from "../../../feedback/report.js";
import type { Messages } from "../../../i18n/messages/index.js";
import { useT } from "../../../i18n/provider.js";
import { showMessage } from "../../../ui/message.js";
import { localAgentsKey, localAgentsQuery } from "../../agents/queries.js";
import { ItemRow, StatusPill, useSaveIndicator } from "../components/kit.js";

/**
 * AI Agent 的共用部件：状态胶囊、状态说明、检测与设默认、一行操作按钮。
 * 设置里的总览与详情页在 `agents/`（Agent 接入整合 A1）；首启向导「连接 Agent」用这里的 AgentRow。
 */

export const STATUS_TONE: Record<AgentStatus, "success" | "warning" | "danger" | "neutral"> = {
  checking: "neutral",
  ready: "success",
  installed: "success",
  not_installed: "neutral",
  auth_required: "warning",
  version_unsupported: "warning",
  error: "danger",
};

/** 状态的补充说明（原因、最低版本、「登录状态第一次开工时确认」）；就绪且没有原因时为 null。 */
export function agentStatusDetail(agent: AgentDto, text: Messages["agents"]["section"]): string | null {
  if (agent.status === "installed") {
    return agent.reasonCode === null ? text.installedHint : `${text.reason[agent.reasonCode]} · ${text.installedHint}`;
  }
  if (agent.status === "version_unsupported" && agent.minVersion !== null) return text.minVersion(agent.minVersion);
  if (agent.reasonCode !== null && agent.status !== "ready") return text.reason[agent.reasonCode];
  return null;
}

/** 检测与设默认（设置 › AI Agent 与首启向导「连接 Agent」共用，S12）。 */
export function useAgentControls() {
  const queryClient = useQueryClient();
  const agents = useQuery(localAgentsQuery);
  const [defaultSaved, trackDefault] = useSaveIndicator();
  const [rechecking, setRechecking] = useState<ReadonlySet<string>>(new Set());

  const recheck = async (ids: readonly string[]) => {
    setRechecking(new Set(ids));
    try {
      await Promise.all(ids.map((id) => api.recheckAgent(id)));
    } catch (cause) {
      reportFailure(cause, { surface: "action" });
    } finally {
      setRechecking(new Set());
      await queryClient.invalidateQueries({ queryKey: localAgentsKey });
    }
  };

  const setDefault = (agentId: string) =>
    trackDefault(
      api.updateAgentSettings({ defaultAgentId: agentId }).then(() => queryClient.invalidateQueries({ queryKey: localAgentsKey })),
    );
  return { agents, defaultSaved, rechecking, recheck, setDefault };
}

/** 首启向导里每家一行：状态、说明与操作（复制安装命令、在终端中登录、重新检测、官网、条款、设为默认）。 */
export function AgentRow({
  agent,
  isDefault,
  canBeDefault,
  rechecking,
  onRecheck,
  onSetDefault,
  stacked = false,
}: {
  agent: AgentDto;
  isDefault: boolean;
  canBeDefault: boolean;
  rechecking: boolean;
  onRecheck(): void;
  onSetDefault(): void;
  /** 窄的地方（首启向导）：说明在上、操作另起一行。 */
  stacked?: boolean;
}) {
  const t = useT();
  const text = t.agents.section;
  const detail = agentStatusDetail(agent, text);
  const meta = [text.channel[agent.channel], agent.version === null ? null : text.version(agent.version)].filter((part) => part !== null).join(" · ");
  /** 版本没在 SuDuo 验证过的范围里：只提示（S12，ADR-0004 不拦）。 */
  const unverified = agent.versionVerified === false ? text.unverified(agent.verifiedVersions.join(", ")) : null;
  return (
    <ItemRow data-testid={`agent-row-${agent.id}`} className={stacked ? "flex-col items-stretch" : undefined}>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-body font-medium text-foreground">{agent.displayName}</span>
          <StatusPill tone={STATUS_TONE[agent.status]}>{text.status[agent.status]}</StatusPill>
          {isDefault ? <StatusPill tone="neutral">{text.defaultBadge}</StatusPill> : null}
        </div>
        <span className="text-caption text-subtle-foreground" title={agent.channel === "acp" ? text.channelHint : undefined}>
          {meta}
          {detail === null ? null : ` · ${detail}`}
          {unverified === null ? null : (
            <span className="text-warning" data-testid="agent-unverified">
              {` · ${unverified}`}
            </span>
          )}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {agent.actions.map((action) => (
          <AgentAction key={action.kind} agentId={agent.id} action={action} rechecking={rechecking} onRecheck={onRecheck} />
        ))}
        {agent.termsUrl === null ? null : (
          <Button variant="ghost" size="sm" asChild>
            <a href={agent.termsUrl} target="_blank" rel="noreferrer">
              {text.actions.open_terms}
              <ExternalLinkIcon />
            </a>
          </Button>
        )}
        {!isDefault && canBeDefault ? (
          <Button variant="ghost" size="sm" onClick={onSetDefault} data-testid={`agent-set-default-${agent.id}`}>
            {text.setDefault}
          </Button>
        ) : null}
      </div>
    </ItemRow>
  );
}

/** 复制安装命令：写进剪贴板并提示到终端里粘贴运行。 */
export function copyInstallCommand(command: string, text: Messages["agents"]["section"]): void {
  void navigator.clipboard
    .writeText(command)
    .then(() => showMessage(text.copied, "success"))
    .catch((cause: unknown) => reportFailure(cause, { surface: "action" }));
}

/**
 * 打开系统终端跑官方登录命令（ADR-0016：登录在各家自己的流程里完成）；打不开终端时告诉用户自己运行哪条命令。
 * 发起成功回 true（详情页据此开始登录后的自动检测，A3）。
 */
export function openTerminalLogin(agentId: string, text: Messages["agents"]["section"]): Promise<boolean> {
  return api
    .loginAgent(agentId)
    .then((result) => {
      showMessage(result.opened ? text.loginOpened : text.loginManual(result.command), result.opened ? "success" : "info");
      return true;
    })
    .catch((cause: unknown) => {
      reportFailure(cause, { surface: "action" });
      return false;
    });
}

function AgentAction({ agentId, action, rechecking, onRecheck }: { agentId: string; action: AgentActionDto; rechecking: boolean; onRecheck(): void }) {
  const text = useT().agents.section;
  switch (action.kind) {
    case "copy_install_command":
      return (
        <Button variant="secondary" size="sm" onClick={() => copyInstallCommand(action.command ?? "", text)}>
          <CopyIcon />
          {text.actions.copy_install_command}
        </Button>
      );
    case "open_terminal_login":
      return (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <Button variant="secondary" size="sm" onClick={() => void openTerminalLogin(agentId, text)}>
            <TerminalIcon />
            {text.actions.open_terminal_login}
          </Button>
          {isRemote() ? (
            <span className="text-caption text-muted-foreground" data-testid="agent-action-remote-hint">
              {text.remoteOnly}
            </span>
          ) : null}
        </span>
      );
    case "recheck":
      return (
        <Button variant="ghost" size="sm" loading={rechecking} onClick={onRecheck}>
          <RotateCwIcon />
          {text.actions.recheck}
        </Button>
      );
    case "open_homepage":
      return (
        <Button variant="ghost" size="sm" asChild>
          <a href={action.url} target="_blank" rel="noreferrer">
            {text.actions.open_homepage}
            <ExternalLinkIcon />
          </a>
        </Button>
      );
  }
}
