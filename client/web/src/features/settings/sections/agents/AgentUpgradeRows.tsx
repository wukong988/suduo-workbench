import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AgentUpdateDto } from "@suduo/client-contracts";
import { ArrowUpCircleIcon, CopyIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { api } from "../../../../api/client.js";
import { reportFailure } from "../../../../feedback/report.js";
import type { Messages } from "../../../../i18n/messages/index.js";
import { useT } from "../../../../i18n/provider.js";
import { formatDateTime } from "../../../../ui/format.js";
import { showMessage } from "../../../../ui/message.js";
import { agentUpdatesKey, useAgentUpdate, useUpgradeAgent, useUpgradeFinished } from "../../../agents/updates.js";
import { rowDescId, rowLabelId, SettingsRow, StatusPill } from "../../components/kit.js";
import { agentSettingsQuery } from "../../queries.js";

const CODE_CLASS = "min-w-0 flex-1 truncate rounded-sm bg-code-bg px-2.5 py-1.5 font-mono text-small text-foreground";

/**
 * 详情页「状态与安装」里的升级（需求「Agent 版本检查与一键升级」，ADR-0035）：有新版本的标记、升级按钮、
 * 升级时的输出与结果、自动升级开关、上次升级。不能升级的（Codex、Kimi）与没装的不显示。
 */
export function AgentUpgradeRows({ agentId, name }: { agentId: string; name: string }) {
  const t = useT();
  const text = t.agents.upgrade;
  const update = useAgentUpdate(agentId, true);
  const upgrade = useUpgradeAgent();
  useUpgradeFinished(update, (finished) => {
    if (finished.job?.state === "succeeded") showMessage(text.done(name, finished.job.toVersion), "success");
  });
  if (update === null) return null;
  const job = update.job;
  const running = job?.state === "running" || upgrade.isPending;
  const label = running ? text.running : update.latestKnownSource ? text.upgrade : text.checkAndUpgrade;
  // 查得到最新版本、且已是最新时不给按钮（还能点「重新检测」）；查不到的总给「检查并升级」。
  const showButton = running || !update.latestKnownSource || update.updateAvailable !== false;

  return (
    <>
      <SettingsRow
        anchor="agent-upgrade"
        title={text.title}
        description={text.description}
        status={update.updateAvailable === true && update.latestVersion !== null ? <UpdateBadge version={update.latestVersion} /> : null}
      >
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-small text-muted-foreground" data-testid="agent-upgrade-latest">
              {!update.latestKnownSource
                ? text.unknownLatest
                : update.latestVersion === null
                  ? null
                  : update.updateAvailable === false
                    ? text.upToDate
                    : text.latest(update.latestVersion)}
            </span>
            {showButton ? (
              <Button
                type="button"
                variant={update.updateAvailable === true ? "default" : "secondary"}
                size="sm"
                loading={running}
                disabled={running}
                data-testid="agent-upgrade-button"
                onClick={() => upgrade.mutate(agentId, { onError: (cause) => reportFailure(cause, { surface: "action" }) })}
              >
                <ArrowUpCircleIcon />
                {label}
              </Button>
            ) : null}
          </div>
          <span className="text-caption text-subtle-foreground">{text.command(update.command)}</span>
          {job === null ? null : <JobResult update={update} text={text} />}
        </div>
      </SettingsRow>
      {update.latestKnownSource ? <AutoUpgradeRow agentId={agentId} enabled={update.autoUpgrade} /> : null}
    </>
  );
}

/** 总览、开工对话框里的「有新版本」标记。 */
export function UpdateBadge({ version }: { version: string }) {
  const t = useT();
  return (
    <span data-testid="agent-update-badge">
      <StatusPill tone="warning">{t.agents.upgrade.badge(version)}</StatusPill>
    </span>
  );
}

function JobResult({ update, text }: { update: AgentUpdateDto; text: Messages["agents"]["upgrade"] }) {
  const job = update.job!;
  if (job.state === "running") {
    return job.output === "" ? null : <Output output={job.output} label={text.outputLabel} />;
  }
  const changed = job.toVersion !== null && job.toVersion !== job.fromVersion;
  const summary =
    job.state === "succeeded"
      ? changed
        ? text.succeeded(job.toVersion!)
        : text.unchanged
      : text.failed[job.reasonCode ?? "exit_nonzero"];
  const finishedAt = job.finishedAt === null ? null : formatDateTime(job.finishedAt);
  const last =
    finishedAt === null
      ? null
      : text.last(
          finishedAt,
          [job.state === "succeeded" ? text.lastSucceeded(job.toVersion) : text.lastFailed, job.origin === "auto" ? text.lastAuto : null]
            .filter((part) => part !== null)
            .join(" · "),
        );
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="agent-upgrade-result" data-state={job.state} data-reason={job.reasonCode ?? ""}>
      <span className={job.state === "succeeded" ? "text-small text-success" : "text-small text-warning"}>{summary}</span>
      {job.state === "succeeded" && job.staleProcesses > 0 ? <span className="text-caption text-muted-foreground">{text.stale(job.staleProcesses)}</span> : null}
      {job.manualCommand === null ? null : (
        <div className="flex min-w-0 items-center gap-2">
          <code className={CODE_CLASS} title={job.manualCommand} data-testid="agent-upgrade-manual-command">
            {job.manualCommand}
          </code>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() =>
              void navigator.clipboard
                .writeText(job.manualCommand!)
                .then(() => showMessage(text.copied, "success"))
                .catch((cause: unknown) => reportFailure(cause, { surface: "action" }))
            }
          >
            <CopyIcon />
            {text.copy}
          </Button>
        </div>
      )}
      {job.output === "" ? null : <Output output={job.output} label={text.outputLabel} />}
      {last === null ? null : <span className="text-caption text-subtle-foreground">{last}</span>}
    </div>
  );
}

function Output({ output, label }: { output: string; label: string }) {
  return (
    <pre
      aria-label={label}
      className="m-0 max-h-[20lh] overflow-auto whitespace-pre-wrap break-all rounded-sm bg-code-bg px-2.5 py-1.5 font-mono text-caption text-foreground"
      data-testid="agent-upgrade-output"
    >
      {output}
    </pre>
  );
}

function AutoUpgradeRow({ agentId, enabled }: { agentId: string; enabled: boolean }) {
  const t = useT();
  const text = t.agents.upgrade;
  const queryClient = useQueryClient();
  const toggle = useMutation({
    mutationFn: (autoUpgrade: boolean) => api.updateAgentSettings({ agents: [{ id: agentId, autoUpgrade }] }),
    onSuccess: (next) => {
      queryClient.setQueryData(agentSettingsQuery.queryKey, next);
      void queryClient.invalidateQueries({ queryKey: agentUpdatesKey });
    },
    onError: (cause) => reportFailure(cause, { surface: "action" }),
  });
  return (
    <SettingsRow anchor="agent-auto-upgrade" title={text.autoTitle} description={text.autoDescription}>
      <div>
        <Switch
          aria-labelledby={rowLabelId("agent-auto-upgrade")}
          aria-describedby={rowDescId("agent-auto-upgrade")}
          checked={toggle.isPending && toggle.variables !== undefined ? toggle.variables : enabled}
          disabled={toggle.isPending}
          data-testid="agent-auto-upgrade-toggle"
          onCheckedChange={(next) => toggle.mutate(next)}
        />
      </div>
    </SettingsRow>
  );
}
