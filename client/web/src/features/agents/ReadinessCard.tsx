import type { AgentDto, AgentFolderTrustDto } from "@suduo/client-contracts";
import { SUDUO_KEY_AGENT_IDS } from "@suduo/client-contracts";
import { AlertTriangleIcon, CopyIcon, ExternalLinkIcon, KeyRoundIcon, LogInIcon, RotateCwIcon, ShieldAlertIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { api } from "../../api/client.js";
import { isRemote } from "../../app/remote.js";
import { reportFailure } from "../../feedback/report.js";
import type { Messages } from "../../i18n/messages/index.js";
import { useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import { agentAccessTarget, settingsHref, type SettingsTarget } from "../settings/sections.js";
import { copyInstallCommand } from "../settings/sections/AgentsSection.js";
import { canStartAnyway, needsAttention } from "./queries.js";
import { terminalLoginWatch, useLoginWatch } from "./use-login-watch.js";

/**
 * 未就绪提示卡（Agent 接入整合 A3，需求 4.5 / D4，技术设计 D-T8）：开工对话框选中、会话输入框所属的 Agent 没就绪时，
 * 说清原因、给唯一的主动作，另给「仍然开工」（没装、版本过低时没有）。服务端不因「需要登录」拒绝开工（ADR-0004）。
 * - 没装：复制安装命令（没有核实过的命令时去详情页填路径）；版本过低：复制升级命令；
 * - 需要登录：登录（Codex 走应用内的 ChatGPT 登录，其他家打开系统终端跑官方登录命令），之后停留期间自动检测；
 *   Codex、Claude Code 另可「使用 SuDuo 保管的 Key」（去详情页的接入块）；
 * - 检测出错：重新检测 / 查看原因。
 * 另外：Gemini CLI 没信任这个项目目录时，SuDuo 的工具连不上——有把握时提示并说明在 Gemini 里信任的方法，没把握时只给静态说明。
 * 不依赖 QueryClient 与路由（会话页的部分外壳没有）：检测结果交给 onAgentChange，去设置交给 onNavigate。
 */
export function ReadinessCard({
  agent,
  onAgentChange,
  onNavigate,
  onProceed,
  proceedDisabled = false,
  projectPath = null,
  className,
}: {
  agent: AgentDto;
  /** 检测有了新结果（自动检测、重新检测）：写回列表缓存或本地状态。 */
  onAgentChange(agent: AgentDto): void;
  /** 去设置里的某个位置（详情页的接入块、可执行文件路径、状态）。 */
  onNavigate(target: SettingsTarget): void;
  /** 「仍然开工」；不给就不显示（没装、版本过低时本来也不显示）。 */
  onProceed?: () => void;
  /** 正在开工（建会话）时「仍然开工」不可点，免得连点建出两个。 */
  proceedDisabled?: boolean;
  /** 项目目录（查 Gemini 的目录信任用）；不知道时为 null。 */
  projectPath?: string | null;
  className?: string;
}) {
  const t = useT();
  const text = t.agents.readiness;
  const watch = useLoginWatch(agent.id, (next) => {
    onAgentChange(next);
    // 只有确认就绪才说「已就绪」（ACP 的「已安装」不算登录成功）。
    if (next.status === "ready") showMessage(text.ready(next.displayName), "success");
  });
  const [busy, setBusy] = useState<"login" | "recheck" | null>(null);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const trust = useFolderTrust(agent, projectPath);
  // 卡上的状态以 Agent 现在的状态为准：经别的途径变就绪了（如列表重取），等待中的检测也一并收起。
  const attention = needsAttention(agent);
  const stopWatch = watch.stop;
  useEffect(() => {
    if (!attention) stopWatch();
  }, [attention, stopWatch]);
  if (!attention && (trust === null || trust === "trusted" || trust === "not_applicable")) return null;

  const install = agent.actions.find((action) => action.kind === "copy_install_command")?.command ?? null;
  const goAccess = () => onNavigate(agentAccessTarget(agent.id));
  const goPath = () => onNavigate({ section: "agents", agentId: agent.id, anchor: "agent-path" });
  const goStatus = () => onNavigate({ section: "agents", agentId: agent.id, anchor: "agent-status" });

  const recheck = async () => {
    setBusy("recheck");
    try {
      const next = await api.recheckAgent(agent.id);
      onAgentChange(next);
      if (!needsAttention(next)) watch.stop();
      if (next.status === "ready") showMessage(text.ready(next.displayName), "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action" });
    } finally {
      setBusy(null);
    }
  };

  const login = async () => {
    setBusy("login");
    try {
      if (agent.id === "codex") {
        // Codex：应用内发起 ChatGPT 登录，在浏览器里走 OpenAI 的官方页面（A2 已有的流程）。
        // 之后轮询这次登录在服务端内存里的状态（不起 app-server），成功后取一次 Codex 的状态。
        const started = await api.startCodexLogin();
        setAuthUrl(started.authUrl);
        window.open(started.authUrl, "_blank", "noopener,noreferrer");
        watch.start({ kind: "codex-login", loginId: started.loginId });
      } else {
        // 其他家：打开系统终端跑官方登录命令（ADR-0016），打不开时告诉用户自己运行哪条。
        // Claude 之后每 5 秒重新检测；ACP 开工前看不出登录状态，登录好后由用户点「重新检测」。
        const result = await api.loginAgent(agent.id);
        const how = terminalLoginWatch(agent);
        showMessage(
          how.kind === "manual" ? text.loginOpenedManual : result.opened ? text.loginOpened : t.agents.section.loginManual(result.command),
          result.opened ? "success" : "info",
        );
        watch.start(how);
      }
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.loginFailed });
    } finally {
      setBusy(null);
    }
  };

  const actions: ReactNode[] = [];
  if (watch.phase === "watching") {
    if (authUrl !== null && agent.id === "codex") {
      actions.push(
        <Button key="auth" size="sm" variant="ghost" asChild>
          <a href={authUrl} target="_blank" rel="noreferrer noopener">
            {text.actions.openAuthAgain}
            <ExternalLinkIcon />
          </a>
        </Button>,
      );
    }
    actions.push(
      <Button key="recheck" size="sm" variant="ghost" loading={busy === "recheck"} onClick={() => void recheck()} data-testid="readiness-recheck">
        <RotateCwIcon />
        {text.actions.recheck}
      </Button>,
    );
  } else if (watch.phase === "timeout" || watch.phase === "manual") {
    actions.push(
      <Button key="recheck" size="sm" variant="primary" loading={busy === "recheck"} onClick={() => void recheck()} data-testid="readiness-recheck">
        <RotateCwIcon />
        {text.actions.recheck}
      </Button>,
    );
  } else if (agent.status === "not_installed") {
    actions.push(
      install === null ? (
        <Button key="path" size="sm" variant="primary" onClick={goPath} data-testid="readiness-fill-path">
          {text.actions.fillPath}
        </Button>
      ) : (
        <Button key="install" size="sm" variant="primary" onClick={() => copyInstallCommand(install, t.agents.section)} data-testid="readiness-copy-install">
          <CopyIcon />
          {text.actions.copyInstall}
        </Button>
      ),
    );
    if (install !== null) {
      actions.push(
        <Button key="path" size="sm" variant="ghost" onClick={goPath} data-testid="readiness-fill-path">
          {text.actions.fillPath}
        </Button>,
      );
    }
  } else if (agent.status === "version_unsupported") {
    actions.push(
      install === null ? (
        <Button key="home" size="sm" variant="primary" asChild>
          <a href={agent.homepageUrl} target="_blank" rel="noreferrer">
            {t.agents.section.actions.open_homepage}
            <ExternalLinkIcon />
          </a>
        </Button>
      ) : (
        <Button key="upgrade" size="sm" variant="primary" onClick={() => copyInstallCommand(install, t.agents.section)} data-testid="readiness-copy-upgrade">
          <CopyIcon />
          {text.actions.copyUpgrade}
        </Button>
      ),
    );
  } else if (agent.status === "auth_required") {
    actions.push(
      <Button key="login" size="sm" variant="primary" loading={busy === "login"} onClick={() => void login()} data-testid="readiness-login">
        <LogInIcon />
        {text.actions.login}
      </Button>,
    );
    if (isRemote()) {
      actions.push(
        <span key="remote-hint" className="text-caption text-muted-foreground" data-testid="readiness-login-remote-hint">
          {t.agents.section.remoteOnly}
        </span>,
      );
    }
    if (SUDUO_KEY_AGENT_IDS.includes(agent.id)) {
      actions.push(
        <Button key="key" size="sm" variant="ghost" onClick={goAccess} data-testid="readiness-use-key">
          <KeyRoundIcon />
          {text.actions.useKey}
        </Button>,
      );
    }
  } else if (agent.status === "error") {
    actions.push(
      <Button key="recheck" size="sm" variant="primary" loading={busy === "recheck"} onClick={() => void recheck()} data-testid="readiness-recheck">
        <RotateCwIcon />
        {text.actions.recheck}
      </Button>,
      <Button key="reason" size="sm" variant="ghost" onClick={goStatus} data-testid="readiness-view-reason">
        {text.actions.viewReason}
      </Button>,
    );
  }
  if (onProceed !== undefined && canStartAnyway(agent)) {
    actions.push(
      <Button key="proceed" size="sm" variant="secondary" className="ml-auto" disabled={proceedDisabled} onClick={onProceed} data-testid="readiness-proceed">
        {text.actions.proceed}
      </Button>,
    );
  }

  return (
    <section
      className={cn("flex flex-col gap-2 rounded-md border border-warning/40 bg-warning-soft px-3.5 py-3 text-small", className)}
      aria-label={text.label(agent.displayName)}
      data-testid="readiness-card"
      data-agent-id={agent.id}
      data-status={agent.status}
    >
      {attention ? (
        <>
          <div className="flex items-start gap-2.5">
            {watch.phase === "watching" ? (
              <Spinner size="sm" className="mt-0.5 shrink-0 text-warning" />
            ) : (
              <AlertTriangleIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
            )}
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <p className="m-0 font-medium text-foreground">{titleOf(agent, text)}</p>
              <p className="m-0 text-muted-foreground" role="status">
                {watch.phase === "watching"
                  ? text.watching
                  : watch.phase === "timeout"
                    ? text.timeout
                    : watch.phase === "manual"
                      ? text.manual(agent.displayName)
                      : bodyOf(agent, install, t)}
              </p>
              {agent.effectiveSource === "unknown" ? null : (
                <p className="m-0 text-caption text-subtle-foreground" data-testid="readiness-source" data-source={agent.effectiveSource}>
                  {text.source(sourceLabel(agent, t))}
                </p>
              )}
            </div>
          </div>
          {actions.length === 0 ? null : <div className="flex flex-wrap items-center gap-1.5 pl-6">{actions}</div>}
        </>
      ) : null}
      {trust === "untrusted" || trust === "unknown" ? (
        <p className={cn("m-0 flex items-start gap-2 text-muted-foreground", attention && "border-t border-warning/30 pt-2")} data-testid="readiness-trust" data-trust={trust}>
          <ShieldAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
          <span>{trust === "untrusted" ? `${text.geminiTrust.untrusted} ${text.geminiTrust.how}` : text.geminiTrust.unknown}</span>
        </p>
      ) : null}
    </section>
  );
}

/** 这个项目目录有没有被这家 Agent 信任（只有 Gemini 查，别家回 not_applicable）；还没拿到、拿不到为 null。 */
function useFolderTrust(agent: AgentDto, projectPath: string | null): AgentFolderTrustDto["state"] | null {
  const key = projectPath === null || agent.status === "not_installed" ? null : `${agent.id}\n${projectPath}`;
  const [result, setResult] = useState<{ key: string; state: AgentFolderTrustDto["state"] } | null>(null);
  useEffect(() => {
    if (key === null || projectPath === null) return;
    let cancelled = false;
    void Promise.resolve()
      .then(() => api.agentFolderTrust(agent.id, projectPath))
      .then((trust) => {
        if (!cancelled) setResult({ key, state: trust.state });
      })
      // 查不到就不提示（只是提醒）。
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [agent.id, key, projectPath]);
  return result !== null && result.key === key ? result.state : null;
}

type ReadinessText = Messages["agents"]["readiness"];

function titleOf(agent: AgentDto, text: ReadinessText): string {
  switch (agent.status) {
    case "not_installed":
      return text.title.notInstalled(agent.displayName);
    case "version_unsupported":
      return text.title.versionUnsupported(agent.displayName);
    case "error":
      return text.title.error(agent.displayName);
    default:
      return text.title.authRequired(agent.displayName);
  }
}

function bodyOf(agent: AgentDto, install: string | null, t: Messages): string {
  const text = t.agents.readiness.body;
  switch (agent.status) {
    case "not_installed":
      return install === null ? text.notInstalledNoCommand : text.notInstalled;
    case "version_unsupported":
      return text.versionUnsupported(agent.minVersion, agent.version);
    case "error":
      return text.error(agent.reasonDetail ?? (agent.reasonCode === null ? t.agents.section.status.error : t.agents.section.reason[agent.reasonCode]));
    default:
      return agent.id === "codex" ? text.authCodex : agent.id === "claude-code" ? text.authClaude : text.authOther(agent.displayName);
  }
}

function sourceLabel(agent: AgentDto, t: Messages): string {
  const text = t.agents.detail.access.source;
  return agent.effectiveSource === "agent_key" ? text.agent_key(agent.displayName) : text[agent.effectiveSource];
}

/** 去设置里的某个位置：不经路由组件（会话页的部分外壳与测试没有路由上下文），用 history + popstate 通知路由。 */
export function openSettings(target: SettingsTarget): void {
  window.history.pushState({}, "", settingsHref(target));
  window.dispatchEvent(new PopStateEvent("popstate"));
}
