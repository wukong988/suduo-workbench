import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useRouterState } from "@tanstack/react-router";
import { SUDUO_KEY_AGENT_IDS, type AgentDto } from "@suduo/client-contracts";
import { ChevronLeftIcon, CopyIcon, ExternalLinkIcon, FileCogIcon, RotateCwIcon, StethoscopeIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { api } from "../../../../api/client.js";
import { isRemote } from "../../../../app/remote.js";
import { RegionError } from "../../../../feedback/components/index.js";
import { reportFailure } from "../../../../feedback/report.js";
import { useT } from "../../../../i18n/provider.js";
import { useLayoutTier } from "../../../../ui/layout-tier.js";
import { showMessage } from "../../../../ui/message.js";
import { knownAgentName } from "../../../agents/known-agents.js";
import { localAgentsKey } from "../../../agents/queries.js";
import { permissionProfileOf } from "../../agent-permissions.js";
import { SaveBar, useUnsavedChanges } from "../../components/frame.js";
import {
  ItemList,
  ItemRow,
  rowDescId,
  rowLabelId,
  SectionSkeleton,
  SettingsBlock,
  SettingsRow,
  SettingsSection,
  StatusPill,
} from "../../components/kit.js";
import { agentHealthItems, doctorHealth, type HealthItem } from "../../health.js";
import { agentSettingsQuery, doctorQuery, useToggleAgentEnabled } from "../../queries.js";
import { useQueryFailure } from "../../use-query-failure.js";
import { agentStatusDetail, copyInstallCommand, STATUS_TONE, useAgentControls } from "../AgentsSection.js";
import { probe, STATUS_ICON, useCodexModelHealth } from "../DiagnosticsSection.js";
import { AccessPanel, AgentLoginRow } from "./AccessPanel.js";
import { AgentModelBlock } from "./AgentModelBlock.js";
import { AgentPermissionTable } from "./AgentPermissionTable.js";
import { AgentProfileBlock } from "./AgentProfileBlock.js";

const CODE_CLASS = "min-w-0 flex-1 truncate rounded-sm bg-code-bg px-2.5 py-1.5 font-mono text-small text-foreground";

type AgentDetailTabId = "state" | "access" | "model" | "permissions" | "profile" | "diagnostics" | "advanced";

/** 搜索或修复链接带锚点进来时，手机档自动切到包含该锚点的子页签。 */
function tabForAnchor(hash: string): AgentDetailTabId | null {
  const anchor = hash.replace(/^#/, "");
  if (anchor === "") return null;
  if (
    anchor === "codex-access" ||
    anchor === "agent-access" ||
    anchor === "access-mode" ||
    anchor === "api-key" ||
    anchor === "model-url" ||
    anchor === "model-name" ||
    anchor === "context-window" ||
    anchor === "model-chatgpt" ||
    anchor === "agent-login" ||
    anchor === "model-test" ||
    anchor === "access-source"
  ) {
    return "access";
  }
  if (anchor === "agent-model" || anchor === "agent-default-model" || anchor === "agent-default-effort") return "model";
  if (anchor === "agent-permissions") return "permissions";
  if (anchor === "agent-profile") return "profile";
  if (anchor === "agent-diagnostics") return "diagnostics";
  if (anchor === "agent-advanced" || anchor === "config-file") return "advanced";
  if (
    anchor === "agent-state" ||
    anchor === "agent-status" ||
    anchor === "agent-install" ||
    anchor === "agent-enabled" ||
    anchor === "agent-path" ||
    anchor === "agent-version"
  ) {
    return "state";
  }
  return null;
}

/**
 * 设置 › AI Agent › 某家 Agent（需求 4.3，Agent 接入整合 A1）：一家 Agent 的事都在这一页——
 * 状态与安装（状态与原因、安装命令、启用、可执行文件路径、版本）、接入、权限、诊断。
 * Codex 与 Claude Code 的「接入」是两种方式二选一（AccessPanel，A2）；Codex 另有「高级」里的直接编辑配置文件。
 * 列表还没读到时标题先用认识的名字，各块各自加载、各自失败。
 */
export function AgentDetail({ agentId }: { agentId: string }) {
  const t = useT();
  const text = t.agents.detail;
  const section = t.agents.section;
  const phone = useLayoutTier() === "phone";
  const hash = useRouterState({ select: (state) => state.location.hash });
  const [activeTab, setActiveTab] = useState<AgentDetailTabId>(() => tabForAnchor(hash) ?? "state");
  const { agents, rechecking, recheck } = useAgentControls();
  const failure = useQueryFailure(agents);
  const agent = agents.data?.agents.find((item) => item.id === agentId);

  const isCodex = agentId === "codex";
  const showAdvanced = isCodex && !isRemote();
  const tabs: readonly AgentDetailTabId[] = showAdvanced
    ? ["state", "access", "model", "permissions", "profile", "diagnostics", "advanced"]
    : ["state", "access", "model", "permissions", "profile", "diagnostics"];

  useEffect(() => {
    const matched = tabForAnchor(hash);
    if (matched !== null && (matched !== "advanced" || showAdvanced)) {
      setActiveTab(matched);
    }
  }, [hash, showAdvanced]);

  // 不认识的 Agent（地址写错、或这一版没有它）：回到总览。
  if (agents.data !== undefined && agent === undefined) {
    return <Navigate to="/settings/$section" params={{ section: "agents" }} replace />;
  }

  const name = agent?.displayName ?? knownAgentName(agentId) ?? agentId;
  const isDefault = agents.data?.defaultAgentId === agentId;
  const currentTab: AgentDetailTabId = tabs.includes(activeTab) ? activeTab : "state";
  const tabPanelClass = (tab: AgentDetailTabId) => (phone && currentTab !== tab ? "hidden" : undefined);

  return (
    <SettingsSection
      id="agents"
      title={name}
      breadcrumb={
        phone ? undefined : (
          <Link
            to="/settings/$section"
            params={{ section: "agents" }}
            // 只在总览本身算「当前页」：详情页地址在它下面，默认的前缀匹配会把返回链接标成当前页（aria-current）。
            activeOptions={{ exact: true }}
            aria-label={text.backLabel}
            className="-ml-1 inline-flex w-fit items-center gap-0.5 rounded-xs text-small text-muted-foreground no-underline outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="agent-detail-back"
          >
            <ChevronLeftIcon aria-hidden="true" className="size-4" />
            {text.breadcrumb}
          </Link>
        )
      }
      description={agent === undefined ? undefined : text.description(agent.vendor, section.channel[agent.channel])}
      badge={
        agent === undefined ? undefined : (
          <>
            <StatusPill tone={STATUS_TONE[agent.status]}>{section.status[agent.status]}</StatusPill>
            {isDefault ? <StatusPill tone="neutral">{section.defaultBadge}</StatusPill> : null}
          </>
        )
      }
      actions={
        <Button variant="secondary" size="sm" loading={rechecking.has(agentId)} onClick={() => void recheck([agentId])} data-testid="agent-recheck">
          <RotateCwIcon />
          {section.actions.recheck}
        </Button>
      }
    >
      {phone ? (
        <div
          role="tablist"
          aria-label={text.tabsLabel}
          data-testid="agent-detail-tabs"
          className="-mx-4 mb-2 flex items-center gap-1 overflow-x-auto border-b border-border bg-card px-3"
        >
          {tabs.map((tab) => {
            const selected = currentTab === tab;
            return (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={selected}
                data-testid="agent-detail-tab"
                data-tab={tab}
                onClick={() => setActiveTab(tab)}
                className={cn(
                  "relative inline-flex min-h-11 shrink-0 items-center px-2.5 text-small whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected ? "font-semibold text-primary-text" : "font-medium text-muted-foreground",
                )}
              >
                {text.tabs[tab]}
                {selected ? <span aria-hidden="true" className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-primary" /> : null}
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="flex flex-col" data-testid="settings-agent-detail" data-agent-id={agentId}>
        <div className={tabPanelClass("state")} data-tab-panel="state">
          <SettingsBlock id="agent-state" title={text.status.title}>
            {agent !== undefined ? (
              <StatusRows agent={agent} isDefault={isDefault} />
            ) : agents.isError ? (
              <div className="py-[18px]">
                <RegionError kind={failure?.kind ?? "unknown"} message={failure?.message ?? ""} busy={agents.isFetching} onRetry={() => void agents.refetch()} />
              </div>
            ) : (
              <SectionSkeleton rows={3} label={text.loading} />
            )}
          </SettingsBlock>
        </div>

        <div className={tabPanelClass("access")} data-tab-panel="access">
          {SUDUO_KEY_AGENT_IDS.includes(agentId) ? (
            <AccessPanel
              agentId={agentId}
              agent={agent}
              name={name}
              vendor={agent?.vendor ?? name}
              rechecking={rechecking.has(agentId)}
              onRecheck={() => void recheck([agentId])}
            />
          ) : (
            <AccessBlock agentId={agentId} agent={agent} name={name} rechecking={rechecking.has(agentId)} onRecheck={() => void recheck([agentId])} />
          )}
        </div>

        {/* 「模型」块（A4，需求 4.3）：各家的默认模型与推理强度，Codex 也在这里（A2 起不再写 ~/.codex）。 */}
        <div className={tabPanelClass("model")} data-tab-panel="model">
          <AgentModelBlock agentId={agentId} name={name} />
        </div>

        <div className={tabPanelClass("permissions")} data-tab-panel="permissions">
          <SettingsBlock
            id="agent-permissions"
            title={text.permissions.title}
            description={text.permissions.description}
            actions={
              <Button variant="ghost" size="sm" asChild>
                <Link to="/settings/$section" params={{ section: "execution" }} data-testid="agent-open-execution">
                  {text.permissions.openExecution}
                </Link>
              </Button>
            }
          >
            <div className="py-[18px] max-md:py-2">
              <AgentPermissionTable profile={permissionProfileOf({ id: agentId, channel: agent?.channel ?? null })} agentName={name} />
            </div>
          </SettingsBlock>
        </div>

        {/* 画像（主理与执行 4.7）：对这家 Agent 各个模型的认识与委派记录，只存本机。 */}
        <div className={tabPanelClass("profile")} data-tab-panel="profile">
          <AgentProfileBlock agentId={agentId} />
        </div>

        <div className={tabPanelClass("diagnostics")} data-tab-panel="diagnostics">
          <DiagnosticsBlock agentId={agentId} />
        </div>

        {showAdvanced ? (
          <div className={tabPanelClass("advanced")} data-tab-panel="advanced">
            <SettingsBlock id="agent-advanced" title={text.advanced.title}>
              <CodexConfigFileRow />
            </SettingsBlock>
          </div>
        ) : null}
      </div>
    </SettingsSection>
  );
}

/** 状态与安装：状态与原因、安装命令（没装或版本过低时）、启用、可执行文件路径、版本。 */
function StatusRows({ agent, isDefault }: { agent: AgentDto; isDefault: boolean }) {
  const t = useT();
  const text = t.agents.detail;
  const section = t.agents.section;
  const settings = useQuery(agentSettingsQuery);
  const toggle = useToggleAgentEnabled();
  const override = settings.data?.agents.find((item) => item.id === agent.id)?.binOverride ?? null;
  // 填了路径却找不到：说清是「按你填的路径」没找到，而不是笼统的「没有找到它」。
  const detail =
    agent.status === "not_installed" && agent.reasonCode === "binary_not_found" && override !== null
      ? text.status.pathNotFound
      : agentStatusDetail(agent, section);
  const install = agent.actions.find((action) => action.kind === "copy_install_command")?.command ?? null;
  const homepage = agent.actions.find((action) => action.kind === "open_homepage")?.url ?? agent.homepageUrl;

  return (
    <>
      <SettingsRow anchor="agent-status" title={text.status.state} description={text.status.stateDescription}>
        <div className="flex flex-wrap items-center gap-2" data-testid="agent-detail-status" data-status={agent.status}>
          <StatusPill tone={STATUS_TONE[agent.status]}>{section.status[agent.status]}</StatusPill>
          {detail === null ? null : <span className="text-small text-muted-foreground">{detail}</span>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button variant="ghost" size="sm" asChild>
            <a href={homepage} target="_blank" rel="noreferrer">
              {section.actions.open_homepage}
              <ExternalLinkIcon />
            </a>
          </Button>
          {agent.termsUrl === null ? null : (
            <Button variant="ghost" size="sm" asChild>
              <a href={agent.termsUrl} target="_blank" rel="noreferrer">
                {section.actions.open_terms}
                <ExternalLinkIcon />
              </a>
            </Button>
          )}
        </div>
      </SettingsRow>

      {install === null ? null : (
        <SettingsRow
          anchor="agent-install"
          title={text.status.install}
          description={agent.status === "version_unsupported" ? text.status.upgradeDescription : text.status.installDescription}
        >
          <div className="flex min-w-0 items-center gap-2">
            <code className={CODE_CLASS} title={install} data-testid="agent-install-command">
              {install}
            </code>
            <Button type="button" variant="secondary" size="sm" onClick={() => copyInstallCommand(install, section)}>
              <CopyIcon />
              {section.actions.copy_install_command}
            </Button>
          </div>
        </SettingsRow>
      )}

      <SettingsRow anchor="agent-enabled" title={text.enabled.title} description={text.enabled.description}>
        <div>
          <Switch
            aria-labelledby={rowLabelId("agent-enabled")}
            aria-describedby={rowDescId("agent-enabled")}
            checked={agent.enabled}
            data-testid="agent-enabled"
            onCheckedChange={(enabled) => toggle.mutate({ agentId: agent.id, enabled })}
          />
        </div>
        {isDefault && !agent.enabled ? <p className="m-0 text-caption text-warning">{text.enabled.defaultNote}</p> : null}
      </SettingsRow>

      {agent.bundled ? (
        <SettingsRow anchor="agent-path" title={text.path.title} description={text.path.bundled}>
          {agent.executablePath === null ? null : (
            <code className={CODE_CLASS} title={agent.executablePath}>
              {agent.executablePath}
            </code>
          )}
        </SettingsRow>
      ) : (
        <AgentPathRow agent={agent} override={override} loading={settings.isPending} />
      )}

      <SettingsRow anchor="agent-version" title={text.version.title}>
        <div className="flex flex-col gap-0.5" data-testid="agent-version">
          <span className="font-mono text-small text-foreground">{agent.version ?? <span className="font-sans text-subtle-foreground">{text.version.unknown}</span>}</span>
          {agent.minVersion === null ? null : <span className="text-caption text-subtle-foreground">{section.minVersion(agent.minVersion)}</span>}
          {agent.versionVerified === true ? <span className="text-caption text-success">{text.version.verified}</span> : null}
          {agent.versionVerified === false ? (
            <span className="text-caption text-warning" data-testid="agent-unverified">
              {section.unverified(agent.verifiedVersions.join(", "))}
            </span>
          ) : null}
        </div>
      </SettingsRow>
    </>
  );
}

/**
 * 路径输入框里的字 → 要保存的值：去掉首尾空白与一对首尾引号（Windows「复制为路径」会带双引号），空了表示自动查找。
 * `~` 不展开（服务端照字面找），说明文字里提示填完整路径；不做拦截，找不到时状态里会说。
 */
export function normalizeBinPath(raw: string): string | null {
  const trimmed = raw.trim();
  const quoted = /^(["'])(.*)\1$/.exec(trimmed);
  const value = quoted === null ? trimmed : (quoted[2] ?? "").trim();
  return value === "" ? null : value;
}

/**
 * 可执行文件路径（后端早已支持 binOverride，A1 补界面）：填了只认它，留空自动查找。
 * 草稿型输入，走底部保存条；保存后服务端丢掉这一家的检测缓存，列表重新检测。
 */
function AgentPathRow({ agent, override, loading }: { agent: AgentDto; override: string | null; loading: boolean }) {
  const t = useT();
  const text = t.agents.detail.path;
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(override ?? "");
  const [baseline, setBaseline] = useState(override);
  const [saving, setSaving] = useState(false);
  // 没在编辑时跟随服务端的新值；正在编辑时不打断。
  if (baseline !== override) {
    const untouched = normalizeBinPath(draft) === baseline;
    setBaseline(override);
    if (untouched) setDraft(override ?? "");
  }
  const dirty = normalizeBinPath(draft) !== override;
  useUnsavedChanges(`agent-path-${agent.id}`, dirty, text.title);

  const save = async (value: string | null) => {
    setSaving(true);
    try {
      const next = await api.updateAgentSettings({ agents: [{ id: agent.id, binOverride: value }] });
      queryClient.setQueryData(agentSettingsQuery.queryKey, next);
      setDraft(value ?? "");
      showMessage(text.saved, "success");
      await queryClient.invalidateQueries({ queryKey: localAgentsKey });
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: t.settings.saveFailed });
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsRow anchor="agent-path" title={text.title} description={text.description} htmlFor="agent-path-input">
      <div className="flex min-w-0 items-center gap-2">
        <Input
          id="agent-path-input"
          data-testid="agent-path-input"
          className="font-mono"
          spellCheck={false}
          autoComplete="off"
          disabled={loading || saving}
          placeholder={agent.executablePath ?? text.autoPlaceholder}
          value={draft}
          aria-describedby={rowDescId("agent-path")}
          onChange={(event) => setDraft(event.target.value)}
        />
        {override === null ? null : (
          <Button type="button" variant="ghost" disabled={saving} onClick={() => void save(null)} data-testid="agent-path-reset">
            {text.reset}
          </Button>
        )}
      </div>
      {override === null && agent.executablePath !== null ? (
        <p className="m-0 truncate text-caption text-subtle-foreground" title={agent.executablePath}>
          {text.found(agent.executablePath)}
        </p>
      ) : null}
      <SaveBar
        dirty={dirty}
        saving={saving}
        onSave={() => void save(normalizeBinPath(draft))}
        onDiscard={() => setDraft(override ?? "")}
      />
    </SettingsRow>
  );
}

/**
 * 接入（ACP 各家）：用这家 Agent 自己的登录或配置——在终端里跑官方登录命令、登录完重新检测（ADR-0016）。
 * 「SuDuo 保管的 Key」一期只有 Codex 与 Claude Code（AccessPanel）。
 */
function AccessBlock({
  agentId,
  agent,
  name,
  rechecking,
  onRecheck,
}: {
  agentId: string;
  agent: AgentDto | undefined;
  name: string;
  rechecking: boolean;
  onRecheck(): void;
}) {
  const t = useT();
  const text = t.agents.detail.access;
  return (
    <SettingsBlock id="agent-access" title={text.title} description={text.description(name)}>
      <AgentLoginRow agentId={agentId} agent={agent} rechecking={rechecking} onRecheck={onRecheck} />
      {/* Gemini 只在它信任的目录里连 SuDuo 的工具（A3，需求 4.5）：这里不针对某个项目，只给静态说明；开工处按项目目录查。 */}
      {agentId === "gemini" ? (
        <p className="m-0 py-3 text-caption text-muted-foreground" data-testid="agent-trust-note">
          {t.agents.readiness.geminiTrust.unknown}
        </p>
      ) : null}
    </SettingsBlock>
  );
}

/** 诊断：诊断里这家 Agent 的检查项（Codex 是「Codex 命令行」与「模型服务」两项），以及去「诊断」的入口。 */
function DiagnosticsBlock({ agentId }: { agentId: string }) {
  const t = useT();
  const text = t.agents.detail.diagnostics;
  return (
    <SettingsBlock
      id="agent-diagnostics"
      title={text.title}
      description={text.description}
      actions={
        <Button variant="ghost" size="sm" asChild>
          <Link to="/settings/$section" params={{ section: "diagnostics" }} data-testid="agent-open-diagnostics">
            <StethoscopeIcon />
            {text.open}
          </Link>
        </Button>
      }
    >
      <div className="py-[18px]">{agentId === "codex" ? <CodexHealth /> : <AgentHealth agentId={agentId} />}</div>
    </SettingsBlock>
  );
}

function CodexHealth() {
  const t = useT();
  const doctor = useQuery(doctorQuery);
  const model = useCodexModelHealth();
  return <HealthList items={[doctorHealth(probe(doctor), "codex", t), model]} />;
}

function AgentHealth({ agentId }: { agentId: string }) {
  const t = useT();
  const doctor = useQuery(doctorQuery);
  if (doctor.isPending) return <HealthList items={[{ key: `agent:${agentId}`, title: knownAgentName(agentId) ?? agentId, status: "checking", detail: t.settings.health.checking }]} />;
  const items = agentHealthItems(probe(doctor), t).filter((item) => item.key === `agent:${agentId}`);
  if (items.length === 0) return <p className="m-0 text-small text-muted-foreground" data-testid="agent-health-none">{t.agents.detail.diagnostics.none}</p>;
  return <HealthList items={items} />;
}

function HealthList({ items }: { items: readonly HealthItem[] }) {
  const t = useT();
  const statusText = t.settings.status;
  return (
    <ItemList label={t.agents.detail.diagnostics.label} data-testid="agent-health-list">
      {items.map((item) => (
        <ItemRow key={item.key} data-testid="agent-health-item" data-key={item.key} data-status={item.status}>
          {STATUS_ICON[item.status]}
          <span className="min-w-0 flex-1 text-small">
            <b className="font-medium text-foreground">{item.title}</b>
            <span className="sr-only">{t.settings.diagnostics.statusNote(statusText[item.status])}</span>
            <span className="text-muted-foreground"> · {item.detail}</span>
          </span>
        </ItemRow>
      ))}
    </ItemList>
  );
}

/** 直接编辑 Codex 配置文件（从「关于」挪来）：用系统编辑器打开 Codex 的 config.toml。 */
function CodexConfigFileRow() {
  const text = useT().agents.detail.configFile;
  const [opening, setOpening] = useState(false);
  return (
    <SettingsRow anchor="config-file" title={text.title} description={text.description}>
      <div>
        <Button
          type="button"
          loading={opening}
          data-testid="settings-open-config-file"
          onClick={() => {
            void (async () => {
              setOpening(true);
              try {
                const result = await api.openCodexConfigFile();
                showMessage(text.opened(result.path), "success");
              } catch (cause) {
                reportFailure(cause, { surface: "action", title: text.openFailed });
              } finally {
                setOpening(false);
              }
            })();
          }}
        >
          <FileCogIcon />
          {text.open}
        </Button>
      </div>
    </SettingsRow>
  );
}
