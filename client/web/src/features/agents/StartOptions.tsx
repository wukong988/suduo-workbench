import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { AgentDto, ApprovalMode, RuntimeApprovalMode, SessionStartOptions } from "@suduo/client-contracts";
import { ExternalLinkIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { ConfirmDialog } from "../../feedback/components/index.js";
import { useT } from "../../i18n/provider.js";
import { effortName, menuEfforts, offeredEfforts } from "../sessions/SessionModelSwitcher.js";
import { agentSettingsQuery, localSettingsQuery } from "../settings/queries.js";
import { agentModelsQuery, isUsable, localAgentsQuery, needsAttention, preferredAgent, putLocalAgent } from "./queries.js";
import { openSettings, ReadinessCard } from "./ReadinessCard.js";
import { useAgentUpdate } from "./updates.js";

const MODES: readonly ApprovalMode[] = ["ask", "auto", "full"];
const RANK: Record<ApprovalMode, number> = { ask: 0, auto: 1, full: 2 };
/** 选择器里「跟随默认」的值（Select 不收空字符串）。 */
const DEFAULT_VALUE = "__default__";

/**
 * 开工时的选择（需求 4.2）：用哪家 Agent、权限档位、模型与推理强度。默认选设置里的默认 Agent（R10，A3：不再记「上次用的」，
 * 改选只作用于这一次）；档位、模型选项来自所选 Agent（A4：列表来自 Agent 本身，兜底的标「兜底」，还不知道的写「开工后可选」）；
 * Codex 以外按这家在设置里的默认模型与推理强度预选（Codex 跟随默认，开回合时按 SuDuo 里的默认解析）。
 * 选中的 Agent 没就绪时下面出提示卡（A3，需求 4.5）：原因 + 唯一主动作 + 「仍然开工」（没装、版本过低时没有）；
 * 这时不回报选项（对话框的「开工」不可点），由提示卡的「仍然开工」直接开工。停用、还在检测的不能选。
 */
export function StartOptions({
  onChange,
  onNavigate,
  avoidAgentId,
  onStartAnyway,
  initialAgentId = null,
  agentRequest = null,
  starting = false,
}: {
  onChange(options: SessionStartOptions & { agentId: string } | null): void;
  /** 点「管理 Agent」、提示卡去设置离开对话框前（对话框要先关掉，不然会盖在设置页上）。 */
  onNavigate(): void;
  /** 默认尽量不选这一家（交给另一个 Agent 接着做时是原会话的 Agent）；只有它能用时照样选它。 */
  avoidAgentId?: string;
  /** 提示卡的「仍然开工」：带上这时的选项直接开工；不给就不显示这个按钮。 */
  onStartAnyway?: (options: SessionStartOptions & { agentId: string }) => void;
  /** 一开始选哪家（开工被 Agent 自己拒绝后回到这一步时，仍停在刚才选的那家）；不给按 R10 选。 */
  initialAgentId?: string | null;
  /** 外部请求切换 Agent（如选了主理不同的分工组合）：seq 变了且与当前不同时，按手动换 Agent 处理。 */
  agentRequest?: { agentId: string; seq: number } | null;
  /** 正在开工（建会话）：提示卡的「仍然开工」不可点，免得连点建出两个。 */
  starting?: boolean;
}) {
  const t = useT();
  const text = t.agents.picker;
  const agents = useQuery(localAgentsQuery);
  const queryClient = useQueryClient();
  const settings = useQuery(localSettingsQuery);
  const list = agents.data?.agents.filter((agent) => agent.runtimeAvailable) ?? [];
  const [agentId, setAgentId] = useState<string | null>(initialAgentId);
  /** 用户自己选的档；null = 没动过，按设置里的默认档（服务端按部署上限裁剪）。 */
  const [mode, setMode] = useState<RuntimeApprovalMode | null>(null);
  const [confirmFull, setConfirmFull] = useState(false);
  /** 选的模型与推理强度；null = 没动过，按这家的默认预选。 */
  const [model, setModel] = useState<string | null>(null);
  const [effort, setEffort] = useState<string | null>(null);
  const agentSettings = useQuery(agentSettingsQuery);

  // 第一次拿到列表时按 R10 选上：设置里的默认 → 第一家就绪的 → 第一家能开工的；默认的那家还在检测时先等它。
  // 一家都开不了工时仍选上默认的那家（没停用的话），让提示卡说清差哪一步。
  useEffect(() => {
    if (agentId !== null || agents.data === undefined) return;
    const all = agents.data.agents;
    if (all.find((candidate) => candidate.id === agents.data.defaultAgentId)?.status === "checking") return;
    const preferred = preferredAgent(all, agents.data.defaultAgentId);
    const other =
      avoidAgentId !== undefined && preferred?.id === avoidAgentId
        ? all.find((candidate) => candidate.runtimeAvailable && isUsable(candidate) && candidate.id !== avoidAgentId)
        : undefined;
    const fallback = all.find((candidate) => candidate.id === agents.data.defaultAgentId && candidate.runtimeAvailable && candidate.enabled);
    const chosen = other ?? preferred ?? fallback ?? null;
    if (chosen !== null) setAgentId(chosen.id);
  }, [agentId, agents.data, avoidAgentId]);

  const switchAgent = useCallback(
    (nextAgentId: string) => {
      setAgentId(nextAgentId);
      setModel(null);
      setEffort(null);
      // 换成做不到只读的 Agent：放下「只读」，回到默认档（显示与提交一致）。
      const target = agents.data?.agents.find((candidate) => candidate.runtimeAvailable && candidate.id === nextAgentId);
      if (target?.readOnlyCapable !== true) {
        setMode((current) => (current === "readonly" ? null : current));
      }
    },
    [agents.data],
  );

  const lastAgentRequestSeq = useRef<number | null>(agentRequest?.seq ?? null);
  useEffect(() => {
    if (agentRequest == null || agentRequest.seq === lastAgentRequestSeq.current) return;
    lastAgentRequestSeq.current = agentRequest.seq;
    if (agentRequest.agentId !== agentId) switchAgent(agentRequest.agentId);
  }, [agentId, agentRequest, switchAgent]);

  const agent = list.find((candidate) => candidate.id === agentId) ?? null;
  const models = useQuery({ ...agentModelsQuery(agentId ?? ""), enabled: agentId !== null });
  const modelItems = models.data?.items ?? [];
  const modelSource = models.data?.source ?? "agent";
  // Codex 的默认在它自己的「接入」里（config.toml）；其他家按设置里的默认预选（A4）。
  const isCodex = agentId === "codex";
  const defaults = isCodex ? null : (agentSettings.data?.agents.find((item) => item.id === agentId)?.defaults ?? null);
  const modelValue = model ?? defaults?.model ?? DEFAULT_VALUE;
  const effortValue = effort ?? defaults?.effort ?? DEFAULT_VALUE;
  const listedModel = modelItems.find((item) => item.model === modelValue) ?? null;
  // 与会话里的模型切换一致：不给会卡住回合的档位（offeredEfforts）。Codex 跟随默认时不知道 config.toml 里是哪个，
  // 不给推理强度；其他家（A4）只列所选模型支持的档位，跟随默认时用它报的默认模型的，对不上时列它报过的全部（与详情页一致）。
  const efforts = useMemo(() => {
    if (isCodex) return offeredEfforts(listedModel?.supportedReasoningEfforts ?? []);
    const target = modelValue === DEFAULT_VALUE ? modelItems.find((item) => item.isDefault) : (listedModel ?? undefined);
    return menuEfforts(false, target, modelItems);
  }, [isCodex, listedModel, modelValue, modelItems]);
  const showModels = modelItems.length > 0;
  // 部署设了上限时，超过上限的档不能选，默认档也按上限显示（与服务端裁剪一致）。
  const cap = settings.data?.approvalModeLocked === true ? (settings.data.maxApprovalMode ?? null) : null;
  const capped = (candidate: ApprovalMode): ApprovalMode => (cap !== null && RANK[candidate] > RANK[cap] ? cap : candidate);
  const defaultMode: RuntimeApprovalMode = capped(settings.data?.defaultApprovalMode ?? "ask");
  const effectiveMode = mode ?? defaultMode;
  const readOnlyCapable = agent?.readOnlyCapable === true;
  const modes = useMemo<readonly RuntimeApprovalMode[]>(() => (readOnlyCapable ? ["readonly", ...MODES] : MODES), [readOnlyCapable]);
  const blocked = (candidate: RuntimeApprovalMode) => candidate !== "readonly" && cap !== null && RANK[candidate] > RANK[cap];

  // 能开工时的选项（「仍然开工」也用它）；要提示时不回报给对话框（「开工」不可点，由提示卡决定）。
  const chosenOptions = useMemo(() => {
    if (agent === null || !isUsable(agent)) return null;
    return {
      agentId: agent.id,
      // 没动过就不发：服务端用设置里的默认档并按上限裁剪（设置还没加载完也不会被覆盖成「每步确认」）。
      ...(mode === null || !modes.includes(mode) ? {} : { approvalMode: mode }),
      // 没有模型可选（这家不提供、或还不知道）时不带预选值。
      model: !showModels || modelValue === DEFAULT_VALUE ? null : modelValue,
      reasoningEffort: !showModels || effortValue === DEFAULT_VALUE || !efforts.includes(effortValue) ? null : effortValue,
    };
  }, [agent, modes, mode, modelValue, effortValue, efforts, showModels]);
  const options = agent !== null && needsAttention(agent) ? null : chosenOptions;

  // 只在选择的值变了时告诉对话框（父组件存下来会让这里重绘，按引用比较会来回触发）。
  const reported = useRef<string | null>(null);
  useEffect(() => {
    const key = JSON.stringify(options);
    if (key === reported.current) return;
    reported.current = key;
    onChange(options);
  }, [onChange, options]);

  if (agents.isPending) {
    return (
      <div className="flex flex-col gap-2 py-1" aria-busy="true">
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-2/3" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3" data-testid="start-options">
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <Label htmlFor="start-agent">{text.agent}</Label>
          <Link to="/settings/$section" params={{ section: "agents" }} onClick={onNavigate} className="inline-flex items-center gap-1 text-caption text-primary-text hover:underline">
            {text.manage}
            <ExternalLinkIcon className="size-3" aria-hidden="true" />
          </Link>
        </div>
        <Select
          {...(agentId === null ? {} : { value: agentId })}
          onValueChange={switchAgent}
        >
          <SelectTrigger id="start-agent" data-testid="start-agent">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {list.map((candidate) => (
              // 没装、版本过低的也能选：选上后提示卡给安装 / 升级命令（A3）；停用、还在检测的不能选。
              <SelectItem key={candidate.id} value={candidate.id} disabled={!candidate.enabled || candidate.status === "checking"} data-testid={`start-agent-${candidate.id}`}>
                <AgentOption agent={candidate} />
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {agent === null ? null : (
          <ReadinessCard
            agent={agent}
            onAgentChange={(next) => putLocalAgent(queryClient, next)}
            onNavigate={(target) => {
              onNavigate();
              openSettings(target);
            }}
            proceedDisabled={starting}
            {...(onStartAnyway === undefined || chosenOptions === null ? {} : { onProceed: () => onStartAnyway(chosenOptions) })}
          />
        )}
        {agent === null ? null : (
          <UpdateHint
            agent={agent}
            onNavigate={() => {
              onNavigate();
              openSettings({ section: "agents", agentId: agent.id, anchor: "agent-upgrade" });
            }}
          />
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="start-permission">{text.permission}</Label>
        <Select
          value={effectiveMode}
          onValueChange={(value) => {
            // 完全访问不再询问任何操作：与会话里切换一样先确认一次。
            if (value === "full" && effectiveMode !== "full") setConfirmFull(true);
            else setMode(value as RuntimeApprovalMode);
          }}
        >
          <SelectTrigger id="start-permission" data-testid="start-permission">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {modes.map((candidate) => (
              <SelectItem key={candidate} value={candidate} disabled={blocked(candidate)}>
                {t.settingsAgent.execution.modes[candidate].label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="m-0 text-caption text-subtle-foreground">{t.workbench.approvalMode.descriptions[effectiveMode]}</p>
        {agent?.id === "claude-code" && effectiveMode !== "readonly" ? (
          <p className="m-0 text-caption text-subtle-foreground">{text.projectSettingsNote}</p>
        ) : null}
      </div>

      {!showModels ? (
        // ACP 的模型要开过一次会话才知道（A4）：先说明开工后可选。
        modelSource === "none" && agent !== null ? (
          <p className="m-0 text-caption text-subtle-foreground" data-testid="start-model-later" title={text.modelLaterHint(agent.displayName)}>
            {text.modelLater}
          </p>
        ) : null
      ) : (
        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-1.5">
              <Label htmlFor="start-model">{text.model}</Label>
              {modelSource === "fallback" && agent !== null ? (
                <span
                  className="rounded-xs bg-muted px-1.5 text-caption text-muted-foreground"
                  title={text.modelFallbackHint(agent.displayName)}
                  data-testid="start-model-fallback"
                >
                  {text.modelFallback}
                </span>
              ) : null}
            </div>
            <Select
              value={modelValue}
              onValueChange={(value) => {
                setModel(value);
                // 换了模型：推理强度回到这家的默认（新模型不支持就跟随默认）。
                setEffort(null);
              }}
            >
              <SelectTrigger id="start-model" data-testid="start-model">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={DEFAULT_VALUE}>{text.modelDefault}</SelectItem>
                {modelItems.map((item) => (
                  <SelectItem key={item.id} value={item.model}>
                    {item.displayName}
                  </SelectItem>
                ))}
                {/* 设置里的默认模型不在这次的列表里：照样列出（以 Agent 自己认不认为准，不拦）。 */}
                {modelValue !== DEFAULT_VALUE && listedModel === null ? <SelectItem value={modelValue}>{modelValue}</SelectItem> : null}
              </SelectContent>
            </Select>
          </div>
          {efforts.length === 0 ? null : (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="start-effort">{text.effort}</Label>
              <Select value={efforts.includes(effortValue) ? effortValue : DEFAULT_VALUE} onValueChange={setEffort}>
                <SelectTrigger id="start-effort" data-testid="start-effort">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_VALUE}>{text.effortDefault}</SelectItem>
                  {efforts.map((value) => (
                    <SelectItem key={value} value={value}>
                      {effortName(value, t)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
        </div>
      )}
      <ConfirmDialog
        open={confirmFull}
        onOpenChange={setConfirmFull}
        title={t.workbench.approvalMode.fullConfirm.title}
        description={t.workbench.approvalMode.fullConfirm.description}
        confirmLabel={t.workbench.approvalMode.fullConfirm.confirm}
        onConfirm={() => {
          setConfirmFull(false);
          setMode("full");
        }}
      />
    </div>
  );
}

function AgentOption({ agent }: { agent: AgentDto }) {
  const t = useT();
  // 停用的写「已停用」，没就绪的写状态（需要登录、未安装……）；就绪、已安装的不加。
  const note = !agent.enabled ? t.agents.section.reason.disabled : needsAttention(agent) ? t.agents.section.status[agent.status] : null;
  return (
    <span className="inline-flex items-center gap-1.5">
      {agent.displayName}
      {agent.status === "checking" ? <Spinner size="sm" /> : null}
      {note === null ? null : <span className="text-subtle-foreground">{t.agents.picker.unavailable(note)}</span>}
    </span>
  );
}

/**
 * 开工对话框要不要先停在「选 Agent」这一步：能开工（或还在检测）的 Agent 不止一家；或者只有一家却要提示、一家都开不了工
 * （A3：提示卡在这一步说清差哪一步、给「仍然开工」）。只有一家且没什么要提示的，就直接用它开工。
 */
export function needsAgentChoice(agents: readonly AgentDto[]): boolean {
  const candidates = agents.filter((agent) => agent.runtimeAvailable && (isUsable(agent) || agent.status === "checking"));
  return candidates.length !== 1 || needsAttention(candidates[0]!);
}

/** 选中的 Agent 有新版本时的一行提示（需求「Agent 版本检查与一键升级」R3）：只提示，不挡开工；点「去升级」到详情页。 */
function UpdateHint({ agent, onNavigate }: { agent: AgentDto; onNavigate(): void }) {
  const t = useT();
  const update = useAgentUpdate(agent.id);
  if (update?.updateAvailable !== true || update.latestVersion === null) return null;
  return (
    <p className="m-0 flex flex-wrap items-center gap-1.5 text-caption text-muted-foreground" data-testid="start-agent-update-hint">
      <span>{t.agents.upgrade.startHint(agent.displayName, update.latestVersion)}</span>
      <button type="button" className="text-primary-text hover:underline" onClick={onNavigate}>
        {t.agents.upgrade.startHintAction}
      </button>
    </p>
  );
}
