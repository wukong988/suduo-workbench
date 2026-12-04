import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import type { CapabilityAgentColumnDto, CapabilityDto, CapabilityKind, CapabilityListDto, McpCapabilityTestDto } from "@suduo/client-contracts";
import {
  CircleCheckIcon,
  FileTextIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlugIcon,
  PlusIcon,
  PuzzleIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  XCircleIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AdaptiveMenu, AdaptiveMenuContent, AdaptiveMenuItem, AdaptiveMenuSeparator, AdaptiveMenuTrigger } from "@/components/ui/adaptive-menu";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { api } from "../../../../api/client.js";
import { classifyFailure } from "../../../../feedback/classify.js";
import { ConfirmDialog, EmptyState, InlineError, RegionError } from "../../../../feedback/components/index.js";
import { needsConfirm } from "../../../../feedback/confirm-policy.js";
import { reportFailure } from "../../../../feedback/report.js";
import type { Failure } from "../../../../feedback/types.js";
import { useT } from "../../../../i18n/provider.js";
import { useLayoutTier } from "../../../../ui/layout-tier.js";
import { showMessage } from "../../../../ui/message.js";
import { usePersistentState } from "../../../../ui/use-persistent-state.js";
import { ItemList, ItemRow, SettingsSection } from "../../components/kit.js";
import { capabilitiesQuery, settingsKeys } from "../../queries.js";
import { settingAnchorId } from "../../sections.js";
import { useQueryFailure } from "../../use-query-failure.js";
import { connectionText, credentialItems, projectsText, toolStatsText, withCapability } from "./capability-logic.js";
import { CapabilityProjectsDialog } from "./CapabilityProjectsDialog.js";
import { McpCapabilityDialog } from "./McpCapabilityDialog.js";
import { SkillInstallDialog, SkillPreview } from "./SkillInstallDialog.js";

/** 搜索结果落到某个视图的锚点（sections.ts 的索引）：带着它进来时切到那个视图。 */
const VIEW_ANCHOR: Readonly<Record<CapabilityKind, string>> = { mcp: "capability-mcp", skill: "capability-skills" };

type TestState = { status: "running" } | { status: "done"; result: McpCapabilityTestDto } | { status: "failed"; failure: Failure };

let testSeed = 0;

/**
 * 设置 › 能力 › 我的能力（能力层一期 C1-4，需求 4.1 与第十一节布局）：SuDuo 托管的 MCP 与 Skills，两个视图 +「添加」。
 * 每项显示名称、类型、来源、启用的项目、对每家 Agent 的支持（原生 ✓ / 降级 ◐）；MCP 另显示工具数与只读 / 写统计、凭据（只有掩码）。
 * 不加拒绝式守卫（ADR-0004）：删除只做一次确认；删 Skill 时留下的目录如实告知。
 */
export function CapabilitiesSection() {
  const t = useT();
  const text = t.settingsCapabilities;
  const queryClient = useQueryClient();
  const capabilities = useQuery(capabilitiesQuery);
  const failure = useQueryFailure(capabilities);
  const [storedView, setView] = usePersistentState<CapabilityKind>("suduo.settings.capabilities.view", "mcp");
  const view: CapabilityKind = storedView === "skill" ? "skill" : "mcp";
  const hash = useRouterState({ select: (state) => state.location.hash });
  useEffect(() => {
    if (hash === VIEW_ANCHOR.skill) setView("skill");
    else if (hash === VIEW_ANCHOR.mcp) setView("mcp");
  }, [hash, setView]);

  const [editing, setEditing] = useState<CapabilityDto | "new" | null>(null);
  const [addingSkill, setAddingSkill] = useState(false);
  const [projectsFor, setProjectsFor] = useState<string | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<CapabilityDto | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [tests, setTests] = useState<Readonly<Record<string, TestState>>>({});
  /** 每项能力当前这次测试的令牌：回来时已不是这次（收起了、改了连接方式、删了、又测了一次）就丢掉结果。 */
  const testTokens = useRef(new Map<string, number>());
  const [previewing, setPreviewing] = useState<string | null>(null);

  const items = capabilities.data?.items ?? [];
  const agents = capabilities.data?.agents ?? [];
  const shown = items.filter((item) => item.kind === view);
  const count = (kind: CapabilityKind) => items.filter((item) => item.kind === kind).length;

  const replace = (next: CapabilityDto) =>
    queryClient.setQueryData<CapabilityListDto>(settingsKeys.capabilities, (list) => withCapability(list, next));
  const reload = () => queryClient.invalidateQueries({ queryKey: settingsKeys.capabilities });
  const setTest = (id: string, state: TestState | null) =>
    setTests((current) => {
      const next = { ...current };
      if (state === null) delete next[id];
      else next[id] = state;
      return next;
    });
  /** 收起 / 作废这一项的测试结果（还在路上的那次回来也不再显示）。 */
  const clearTest = (id: string) => {
    testTokens.current.delete(id);
    setTest(id, null);
  };

  const runTest = async (capability: CapabilityDto) => {
    const token = ++testSeed;
    testTokens.current.set(capability.id, token);
    setTest(capability.id, { status: "running" });
    const current = () => testTokens.current.get(capability.id) === token;
    try {
      const result = await api.testMcpCapability(capability.id);
      if (!current()) return;
      replace(result.capability);
      setTest(capability.id, { status: "done", result });
    } catch (cause) {
      if (current()) setTest(capability.id, { status: "failed", failure: classifyFailure(cause) });
    }
  };

  const remove = async (capability: CapabilityDto) => {
    setRemoving(capability.id);
    try {
      if (capability.kind === "mcp") {
        await api.removeMcpCapability(capability.id);
      } else {
        const result = await api.removeSkillCapability(capability.id);
        // 记录删了、安装目录留下了（不在能力库里 / 删不掉）：不是错误，如实告诉是哪个目录。
        if (result?.keptInstallDir != null) showMessage(text.remove.keptDir(result.keptInstallDir), "warning");
      }
      clearTest(capability.id);
      await reload();
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.remove.failed });
    } finally {
      setRemoving(null);
    }
  };

  const add = () => {
    if (view === "mcp") setEditing("new");
    else setAddingSkill(true);
  };

  return (
    <SettingsSection
      id="capabilities"
      description={text.description}
      actions={
        <Button size="sm" variant="primary" type="button" data-testid="capability-add" onClick={add}>
          <PlusIcon />
          {view === "mcp" ? text.add.mcp : text.add.skill}
        </Button>
      }
    >
      <div id={settingAnchorId("my-capabilities")} className="mt-3 flex scroll-mt-6 flex-col gap-3" data-testid="capabilities-page">
        <SegmentedControl
          aria-label={text.views.label}
          data-testid="capability-view"
          className="self-start max-md:w-full max-md:self-stretch"
          value={view}
          options={[
            { value: "mcp", label: text.views.count(text.views.mcp, count("mcp")) },
            { value: "skill", label: text.views.count(text.views.skill, count("skill")) },
          ]}
          onValueChange={setView}
        />

        <div id={settingAnchorId(VIEW_ANCHOR[view])} className="flex scroll-mt-6 flex-col gap-2" aria-busy={removing !== null}>
          {capabilities.isPending ? (
            <div className="flex flex-col gap-2" aria-busy="true" aria-label={text.loading}>
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
            </div>
          ) : capabilities.isError ? (
            <RegionError
              kind={failure?.kind ?? "unknown"}
              message={text.loadFailed(failure?.message ?? "")}
              busy={capabilities.isFetching}
              onRetry={() => void capabilities.refetch()}
            />
          ) : shown.length === 0 ? (
            <EmptyState
              title={view === "mcp" ? text.empty.mcpTitle : text.empty.skillTitle}
              description={text.empty.description}
              action={{ label: view === "mcp" ? text.add.mcp : text.add.skill, onClick: add }}
            />
          ) : (
            <ItemList label={view === "mcp" ? text.list.mcpLabel : text.list.skillLabel} data-testid="capability-list" data-kind={view}>
              {shown.map((capability) => (
                <CapabilityRow
                  key={capability.id}
                  capability={capability}
                  agents={agents}
                  test={tests[capability.id]}
                  previewing={previewing === capability.id}
                  busy={removing === capability.id}
                  onTest={() => void runTest(capability)}
                  onCloseTest={() => clearTest(capability.id)}
                  onEdit={() => setEditing(capability)}
                  onProjects={() => setProjectsFor(capability.id)}
                  onTogglePreview={() => setPreviewing((current) => (current === capability.id ? null : capability.id))}
                  onRemove={() => {
                    if (needsConfirm("delete-capability")) setPendingRemoval(capability);
                    else void remove(capability);
                  }}
                />
              ))}
            </ItemList>
          )}
        </div>
        {/* 只有 Skill 有降级（MCP 经 SuDuo 工具服务转发，各家都是原生），说明只放在 Skills 下。 */}
        {view === "skill" && shown.length > 0 ? (
          <p className="m-0 text-caption text-subtle-foreground" data-testid="capability-support-legend">
            {text.list.supportLegend}
          </p>
        ) : null}
      </div>

      <McpCapabilityDialog
        target={editing}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
        onSaved={(capability, configChanged) => {
          setEditing(null);
          replace(capability);
          // 连接方式改了：上次的测试结果不再算数。
          if (configChanged) clearTest(capability.id);
          setView("mcp");
          void reload();
        }}
      />
      <SkillInstallDialog
        open={addingSkill}
        onOpenChange={setAddingSkill}
        onInstalled={(capability) => {
          replace(capability);
          setView("skill");
          void reload();
        }}
      />
      <CapabilityProjectsDialog
        capability={items.find((item) => item.id === projectsFor) ?? null}
        onOpenChange={(open) => {
          if (!open) setProjectsFor(null);
        }}
      />
      <ConfirmDialog
        open={pendingRemoval !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemoval(null);
        }}
        title={text.remove.title(pendingRemoval?.name ?? "")}
        description={pendingRemoval?.kind === "skill" ? text.remove.skillDescription : text.remove.mcpDescription}
        confirmLabel={text.remove.confirm}
        onConfirm={() => {
          if (pendingRemoval === null) return;
          const capability = pendingRemoval;
          setPendingRemoval(null);
          void remove(capability);
        }}
      />
    </SettingsSection>
  );
}

/** 一项能力：名称、类型、启用的项目、来源、各家 Agent 的支持；MCP 另有工具统计、凭据与「测试」，Skill 另有说明与正文预览。 */
function CapabilityRow({
  capability,
  agents,
  test,
  previewing,
  busy,
  onTest,
  onCloseTest,
  onEdit,
  onProjects,
  onTogglePreview,
  onRemove,
}: {
  capability: CapabilityDto;
  agents: readonly CapabilityAgentColumnDto[];
  test: TestState | undefined;
  previewing: boolean;
  busy: boolean;
  onTest(): void;
  onCloseTest(): void;
  onEdit(): void;
  onProjects(): void;
  onTogglePreview(): void;
  onRemove(): void;
}) {
  const text = useT().settingsCapabilities.list;
  const phone = useLayoutTier() === "phone";
  const mcp = capability.mcp;
  const skill = capability.skill;
  const Icon = capability.kind === "mcp" ? PlugIcon : PuzzleIcon;
  const kindLabel = mcp === null ? text.kind.skill : `${text.kind.mcp} · ${text.transport[mcp.transport]}`;
  const source = capability.source;
  const sourceDetail = [
    mcp === null ? source.location : connectionText(mcp),
    source.ref === null ? null : text.gitRef(source.ref),
    source.subdir === null ? null : text.gitSubdir(source.subdir),
  ].filter((part): part is string => part !== null && part !== "");
  const credentials = mcp === null ? [] : credentialItems(mcp);
  return (
    <ItemRow
      className="items-start gap-y-2 py-3"
      data-testid="capability-row"
      data-capability-id={capability.id}
      data-kind={capability.kind}
      data-name={capability.name}
      aria-busy={busy || undefined}
    >
      <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-subtle-foreground" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-body font-medium text-foreground" data-testid="capability-name">
            {capability.name}
          </span>
          <Badge variant="outline">{kindLabel}</Badge>
          <button
            type="button"
            className="rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={text.projectsOpen(capability.name)}
            data-testid="capability-projects"
            onClick={onProjects}
          >
            <Badge variant={capability.projects.overrides.some((item) => !item.enabled) ? "warning" : "neutral"}>{projectsText(capability.projects, text)}</Badge>
          </button>
        </div>
        <span className="flex min-w-0 gap-x-1.5 text-caption text-subtle-foreground" data-testid="capability-source">
          <span className="shrink-0">{text.source[source.type]}</span>
          {sourceDetail.map((part) => (
            <span key={part} className="min-w-0 truncate font-mono" title={part}>
              · {part}
            </span>
          ))}
        </span>
        {skill === null ? null : (
          <span className="text-small text-muted-foreground" data-testid="capability-description">
            {skill.description === "" ? text.noDescription : skill.description}
          </span>
        )}
        {/* 嵌套的 SKILL.md 不生效（C1-3：各家只认根上的，Codex 上也按线程关掉）：装上时如实告诉。 */}
        {skill === null || (skill.nestedSkillFiles ?? []).length === 0 ? null : (
          <span className="text-caption text-warning" data-testid="capability-nested-skills" title={(skill.nestedSkillFiles ?? []).join("\n")}>
            {text.nestedSkills(skill.nestedSkillFiles ?? [])}
          </span>
        )}
        <SupportList capability={capability} agents={agents} />
        {mcp === null ? null : (
          <span className="flex flex-wrap gap-x-1.5 text-caption text-muted-foreground">
            <span data-testid="capability-tools" data-tested={mcp.tools === null ? "false" : "true"}>
              {toolStatsText(mcp.tools, text)}
            </span>
            {credentials.length === 0 ? null : (
              <span data-testid="capability-credentials">
                · {text.credentialsLabel}
                {credentials.map((item, index) => (
                  <span key={item.name}>
                    {index === 0 ? "" : text.separator}
                    <span className="font-mono">{item.name}</span> {item.filled ? <span className="font-mono">{item.masked ?? ""}</span> : text.credentialEmpty}
                  </span>
                ))}
              </span>
            )}
          </span>
        )}
      </div>
      {phone ? null : mcp === null ? (
        <Button size="sm" type="button" variant="ghost" aria-expanded={previewing} data-testid="capability-preview-toggle" onClick={onTogglePreview}>
          <FileTextIcon />
          {previewing ? text.hidePreview : text.showPreview}
        </Button>
      ) : (
        <Button size="sm" type="button" data-testid="capability-test" loading={test?.status === "running"} onClick={onTest}>
          {text.test}
        </Button>
      )}
      <AdaptiveMenu modal={false}>
        <AdaptiveMenuTrigger asChild>
          <Button
            size="icon-sm"
            variant="ghost"
            type="button"
            className="max-md:size-11"
            aria-label={text.moreActions(capability.name)}
            data-testid="capability-more"
          >
            <MoreHorizontalIcon />
          </Button>
        </AdaptiveMenuTrigger>
        <AdaptiveMenuContent align="end" className="w-44" title={capability.name}>
          {phone && mcp === null ? (
            <AdaptiveMenuItem onSelect={onTogglePreview} data-testid="capability-preview-toggle">
              <FileTextIcon />
              {previewing ? text.hidePreview : text.showPreview}
            </AdaptiveMenuItem>
          ) : null}
          {phone && mcp !== null ? (
            <AdaptiveMenuItem onSelect={onTest} disabled={test?.status === "running"} data-testid="capability-test">
              <PlugIcon />
              {text.test}
            </AdaptiveMenuItem>
          ) : null}
          {mcp === null ? null : (
            <AdaptiveMenuItem onSelect={onEdit} data-testid="capability-edit">
              <PencilIcon />
              {text.edit}
            </AdaptiveMenuItem>
          )}
          <AdaptiveMenuItem onSelect={onProjects}>
            <SlidersHorizontalIcon />
            {text.projects}
          </AdaptiveMenuItem>
          <AdaptiveMenuSeparator />
          <AdaptiveMenuItem variant="danger" onSelect={onRemove} data-testid="capability-remove">
            <Trash2Icon />
            {text.remove}
          </AdaptiveMenuItem>
        </AdaptiveMenuContent>
      </AdaptiveMenu>
      {test === undefined ? null : <McpTestPanel state={test} onClose={onCloseTest} />}
      {skill !== null && previewing ? (
        <div className="basis-full pl-7 max-md:pl-0">
          <SkillPreview text={skill.preview} label={text.previewLabel(capability.name)} />
        </div>
      ) : null}
    </ItemRow>
  );
}

/** 对每家 Agent 的支持：原生 ✓ / 降级 ◐（顺序同接口的列）。 */
function SupportList({ capability, agents }: { capability: CapabilityDto; agents: readonly CapabilityAgentColumnDto[] }) {
  const text = useT().settingsCapabilities.list;
  return (
    <ul aria-label={text.supportLabel} className="m-0 flex list-none flex-wrap gap-x-3 gap-y-0.5 p-0 text-caption">
      {agents.map((agent) => {
        const level = capability.support.find((item) => item.agentId === agent.id)?.level;
        if (level === undefined) return null;
        return (
          <li
            key={agent.id}
            className={cn("inline-flex items-center gap-1", level === "native" ? "text-foreground" : "text-warning")}
            title={`${agent.displayName} · ${text.support[level]}`}
            data-testid="capability-support"
            data-agent-id={agent.id}
            data-level={level}
          >
            <span>{agent.displayName}</span>
            <span aria-hidden="true">{level === "native" ? "✓" : "◐"}</span>
            <span className={level === "native" ? "sr-only" : undefined}>{text.support[level]}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** 「测试」的结果：工具清单与只读 / 写判定；连不上时如实说明原因（接口 200 + ok = false）。 */
function McpTestPanel({ state, onClose }: { state: TestState; onClose(): void }) {
  const text = useT().settingsCapabilities.test;
  return (
    <div
      className="flex basis-full flex-col gap-2 rounded-md bg-muted px-3 py-2.5 text-small"
      data-testid="capability-test-result"
      data-status={state.status === "done" ? (state.result.ok ? "ok" : "failed") : state.status}
      aria-live="polite"
    >
      {state.status === "running" ? (
        <span className="inline-flex items-center gap-2 text-muted-foreground">
          <Spinner size="sm" />
          {text.running}
        </span>
      ) : state.status === "failed" ? (
        <InlineError kind={state.failure.kind}>{text.requestFailed(state.failure.message)}</InlineError>
      ) : state.result.ok ? (
        <TestSuccess result={state.result} />
      ) : (
        <div className="flex flex-col gap-1">
          <span className="inline-flex items-center gap-1.5 font-medium text-danger">
            <XCircleIcon aria-hidden="true" className="size-4" />
            {text.failed}
          </span>
          <span className="break-words text-foreground" data-testid="capability-test-error" data-code={state.result.error?.code}>
            {state.result.error?.message ?? ""}
          </span>
        </div>
      )}
      {state.status === "running" ? null : (
        <div>
          <Button size="sm" variant="ghost" type="button" onClick={onClose}>
            {text.close}
          </Button>
        </div>
      )}
    </div>
  );
}

function TestSuccess({ result }: { result: McpCapabilityTestDto }) {
  const text = useT().settingsCapabilities.test;
  const read = result.tools.filter((tool) => tool.risk === "read").length;
  const summary = [
    result.server === null ? null : text.server(result.server.name, result.server.version),
    text.duration((result.durationMs / 1000).toFixed(1)),
    result.tools.length === 0 ? null : text.toolCount(result.tools.length, read, result.tools.length - read),
  ].filter((part): part is string => part !== null);
  return (
    <div className="flex flex-col gap-2">
      <span className="flex flex-wrap items-center gap-x-1.5 text-foreground">
        <CircleCheckIcon aria-hidden="true" className="size-4 text-success" />
        <span className="font-medium text-success">{text.ok}</span>
        <span className="text-muted-foreground">· {summary.join(" · ")}</span>
      </span>
      {result.tools.length === 0 ? (
        <span className="text-muted-foreground">{text.noTools}</span>
      ) : (
        <ul aria-label={text.toolsLabel} className="m-0 flex list-none flex-col gap-1.5 p-0" data-testid="capability-tool-list">
          {result.tools.map((tool) => (
            <li key={tool.name} className="flex flex-col gap-0.5 rounded-sm bg-card px-2.5 py-1.5" data-testid="capability-tool" data-tool={tool.name} data-risk={tool.risk}>
              <span className="flex flex-wrap items-center gap-2">
                <code className="font-mono text-caption text-foreground" title={tool.exposedName}>
                  {tool.name}
                </code>
                <Badge variant={tool.risk === "read" ? "success" : "warning"}>{text.risk[tool.risk]}</Badge>
                {tool.title === null ? null : <span className="text-caption text-muted-foreground">{tool.title}</span>}
              </span>
              {tool.description === "" ? null : <span className="text-caption text-muted-foreground">{tool.description}</span>}
              {tool.params.length === 0 ? null : (
                <span className="font-mono text-caption text-subtle-foreground">
                  {text.params(tool.params.map((param) => (param.required ? text.required(param.name) : param.name)))}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      <span className="text-caption text-subtle-foreground">{text.riskNote}</span>
    </div>
  );
}
