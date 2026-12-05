import { CheckIcon, CircleIcon, GitForkIcon, LogInIcon, MessageSquareIcon, MessageSquarePlusIcon, RotateCwIcon, SettingsIcon } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import type { AgentDto, LarkConnectionKind, SessionDto, SessionStartOptions, TrialTarget, WorkModePresetsDto } from "@suduo/client-contracts";
import { api, ApiClientError, type RequirementsSessionReferenceDto } from "../../../api/client.js";
import { invalidateMappingCaches } from "../../../app/mapping-cache.js";
import { classifyFailure } from "../../../feedback/classify.js";
import { InlineError, RegionError } from "../../../feedback/components/index.js";
import { reportFailure } from "../../../feedback/report.js";
import type { Failure } from "../../../feedback/types.js";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import {
  AdaptiveDialog,
  AdaptiveDialogContent,
  AdaptiveDialogDescription,
  AdaptiveDialogFooter,
  AdaptiveDialogHeader,
  AdaptiveDialogTitle,
} from "@/components/ui/adaptive-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { DirectoryPicker } from "./DirectoryPicker.js";
import { knownAgentName } from "../../agents/known-agents.js";
import { localAgentsKey, localAgentsQuery, preferredAgent } from "../../agents/queries.js";
import { needsAgentChoice, StartOptions } from "../../agents/StartOptions.js";
import { TrialForm } from "../../trials/TrialForm.js";
import { sanitizeWorkMode, SOLO, WorkModeChoice, type WorkModeValue } from "../../collab/WorkModeChoice.js";
import { presetAvailability, presetLabel, workModePresetsQuery } from "../../collab/work-mode-presets.js";
import { formatRelativeTime } from "../../../ui/format.js";
import { larkConnectionQuery } from "../../lark/connection.js";
import { LarkLoginDialog } from "../../lark/LarkLoginDialog.js";
import { useT } from "../../../i18n/provider.js";
import type { Messages } from "../../../i18n/messages/index.js";

/**
 * 分步的「开始会话」（需求 §4.4 / 技术设计 §6.3）：
 * 检查 → （已有会话时）选「继续 / 新开」→ （未关联目录、或目录已不可用时）选代码目录 →（能用的 Agent 不止一家时）
 * 选 Agent、权限、模型 → 准备（显示耗时，失败可重试）→ 就绪即进入。
 * 准备中关掉对话框不会中断：会话建好后用提示告知，并给「进入」。
 */
export type LaunchRequest =
  | { kind: "project"; remoteProjectId: string }
  | { kind: "requirement"; remoteProjectId: string; requirementId: string }
  /**
   * 从 Lark 的一行开工（需求看板接入 Lark X4，需求 4.5）：换表后旧表的行另带 base / table。没登录 Lark 时对话框推荐先登录，
   * 也可以「仍然开工」（R27）。
   */
  | { kind: "external"; remoteProjectId: string; recordId: string; baseToken?: string; tableId?: string; title: string };

type Step =
  | { name: "checking" }
  | { name: "choose"; existing: RequirementsSessionReferenceDto[] }
  | { name: "directory"; initialPath: string; notice: DirectoryNotice | null }
  /** refused：开工时 Agent 自己拒绝了（如 ACP 没登录建不了会话，AGENT_NOT_READY）的说明，回到这一步看提示卡。 */
  | { name: "options"; refused?: string }
  /** 并行试做（多 Agent 协作 S10）：从「选 Agent」那一步切过来。 */
  | { name: "trial" }
  /** 从 Lark 的一行开工、Lark 现在用不了（没设置、没登录、需要重新登录、应用有问题）：推荐先登录，也可以仍然开工（R27）。 */
  | { name: "lark"; kind: Exclude<LarkConnectionKind, "signed_in"> }
  | { name: "preparing"; startedAt: number; rootPath: string | null }
  | { name: "failed"; failure: Failure; retry: "check" | "create" };

const SLOW_AFTER_MS = 15_000;

/** 为什么要重新选目录。文案在本地拼，不直接显示服务端原话。 */
type DirectoryNotice = { reason: "missing" | "unusable" | "unlinked"; path: string | null };

function noticeText({ reason, path }: DirectoryNotice, t: Messages): string {
  const text = t.requirements.startSession.directory;
  switch (reason) {
    case "missing":
      return text.missing(path);
    case "unusable":
      return text.unusable(path);
    case "unlinked":
      return text.unlinked;
  }
}

type Inspection = Awaited<ReturnType<typeof api.inspectLocalDir>>;

/** 目录可用返回 null，否则返回原因；检查本身失败时当作可用，交给后续步骤报错。 */
function directoryProblem(inspection: Inspection | null): DirectoryNotice["reason"] | null {
  if (inspection === null) return null;
  if (!inspection.exists || !inspection.isDirectory) return "missing";
  if (!inspection.readable || !inspection.writable) return "unusable";
  return null;
}

interface DefaultPresetPrefill {
  leadAgentId: string | null;
  workMode: WorkModeValue;
  notice: string | null;
}

const EMPTY_PREFILL: DefaultPresetPrefill = { leadAgentId: null, workMode: SOLO, notice: null };

/** 按设置里的默认分工组合与当前 Agent 状态算出预选主理、分工及不可用提示（分工组合需求 R2.6 / R2.7）。 */
function resolveDefaultPresetPrefill(
  data: WorkModePresetsDto | null,
  agents: readonly AgentDto[],
  t: Messages,
): DefaultPresetPrefill {
  if (data === null || data.defaultPresetId === null) return EMPTY_PREFILL;
  const preset = data.presets.find((item) => item.id === data.defaultPresetId);
  if (preset === undefined) return EMPTY_PREFILL;
  const nameOf = (agentId: string) =>
    agents.find((agent) => agent.id === agentId)?.displayName ?? knownAgentName(agentId) ?? agentId;
  const label = presetLabel(preset, nameOf, t);
  const availability = presetAvailability(preset, agents);
  const presetsText = t.acceptance.workMode.presets;
  if (!availability.leadUsable) {
    return { leadAgentId: null, workMode: SOLO, notice: presetsText.defaultLeadUnavailable(label) };
  }
  if (availability.workerAgentIds.length === 0) {
    return { leadAgentId: null, workMode: SOLO, notice: presetsText.defaultWorkersUnavailable(label) };
  }
  return {
    leadAgentId: preset.leadAgentId,
    workMode: { workMode: "lead", workerAgentIds: availability.workerAgentIds },
    notice: availability.skipped.length > 0 ? presetsText.skippedWorkers(availability.skipped.map(nameOf)) : null,
  };
}

export function StartSessionDialog({
  request,
  subject,
  onClose,
  onReady,
  onBackgroundFailed,
  onTrialStarted,
}: {
  request: LaunchRequest;
  /** 标题下一行的主体说明：需求编号与标题，或项目名。 */
  subject: string;
  /** background=true：准备中被关掉，会话仍在后台准备。 */
  onClose(background: boolean): void;
  /** 转到后台后准备失败（失败提示已由这里给出）。 */
  onBackgroundFailed?(): void;
  /** 会话已就绪。detached=true 表示用户已关掉对话框，由调用方决定如何告知。 */
  onReady(session: SessionDto, detached: boolean): void;
  /** 并行试做已发起（多 Agent 协作 S10）：去比较视图。不传时不给「并行试做」入口。 */
  onTrialStarted?(trialId: string): void;
}) {
  const t = useT();
  const [step, setStep] = useState<Step>({ name: "checking" });
  const [open, setOpen] = useState(true);
  const stepRef = useRef<Step>(step);
  // open：对话框开着；cancelled：用户放弃，后续不再推进；detached：准备中被关掉，建好后由调用方告知。
  const ended = useRef<"open" | "cancelled" | "detached">("open");
  const rootPath = useRef<string | null>(null);
  const queryClient = useQueryClient();
  // 开工选项：选项步里随选随更新；不用选时为 null（按默认开工）。
  const [startOptions, setStartOptions] = useState<(SessionStartOptions & { agentId: string }) | null>(null);
  const chosen = useRef<SessionStartOptions | null>(null);
  // 分工（分工组合需求 R2）：先按设置里的默认分工预选，人改过就按人选的。
  const agentList = useQuery(localAgentsQuery);
  const [defaultPrefill, setDefaultPrefill] = useState<DefaultPresetPrefill>(EMPTY_PREFILL);
  const [pickedWorkMode, setPickedWorkMode] = useState<WorkModeValue | null>(null);
  const [agentRequest, setAgentRequest] = useState<{ agentId: string; seq: number } | null>(null);
  const agentRequestSeq = useRef(0);
  // 人选过的也按当前主理裁剪：把上面的 Agent 换成原来勾着的执行 Agent 时，它从执行里去掉，一个不剩就是单独做（R2.3）。
  const workModeFor = (agentId: string): WorkModeValue =>
    sanitizeWorkMode(pickedWorkMode ?? defaultPrefill.workMode, agentList.data?.agents ?? [], agentId);
  /** 开工选项加上分工。 */
  const withWorkMode = (options: SessionStartOptions & { agentId: string }): SessionStartOptions => {
    const workMode = workModeFor(options.agentId);
    return workMode.workMode === "lead" ? { ...options, workMode: "lead", workerAgentIds: workMode.workerAgentIds } : options;
  };
  /** 从 Lark 的一行开工：看过 Lark 的连接状态（登录了，或选了「仍然开工」）就不再拦这一步。 */
  const larkChecked = useRef(request.kind !== "external");

  const update = useCallback((next: Step) => {
    if (ended.current !== "open") return;
    stepRef.current = next;
    setStep(next);
  }, []);

  const close = useCallback(() => {
    if (ended.current === "open") {
      ended.current = stepRef.current.name === "preparing" ? "detached" : "cancelled";
    }
    setOpen(false);
    onClose(ended.current === "detached");
  }, [onClose]);

  const fail = useCallback(
    (cause: unknown, retry: "check" | "create") => {
      if (ended.current === "cancelled") return;
      if (ended.current === "detached") {
        reportFailure(cause, { surface: "action", title: t.requirements.startSession.backgroundFailed });
        onBackgroundFailed?.();
        return;
      }
      if (cause instanceof ApiClientError && cause.code === "WORKSPACE_MAPPING_REQUIRED") {
        update({ name: "directory", initialPath: "", notice: { reason: "unlinked", path: rootPath.current } });
        return;
      }
      const failure = classifyFailure(cause);
      if (failure.kind === "auth_expired") {
        // 登录过期：放弃这次开始会话（不是转到后台），由根路由带去登录页。
        ended.current = "cancelled";
        reportFailure(cause, { surface: "action" });
        close();
        return;
      }
      // 本机服务校验目录不通过时回的是参数错误：再看一眼目录，确实不可用就回到选目录，而不是停在「重试也没用」的失败页。
      if (cause instanceof ApiClientError && cause.code === "VALIDATION_ERROR" && rootPath.current !== null) {
        const path = rootPath.current;
        void api
          .inspectLocalDir(path)
          .catch(() => null)
          .then((inspection) => {
            const state = readEnded(ended);
            if (state === "cancelled") return;
            if (state === "detached") {
              // 复查期间用户把对话框转到了后台：照常告知失败，让调用方撤掉「后台准备中」。
              reportFailure(cause, { surface: "action", title: t.requirements.startSession.backgroundFailed });
              onBackgroundFailed?.();
              return;
            }
            const problem = directoryProblem(inspection);
            update(
              problem === null
                ? { name: "failed", failure, retry }
                : { name: "directory", initialPath: "", notice: { reason: problem, path } },
            );
          });
        return;
      }
      if (cause instanceof ApiClientError && cause.code === "AGENT_NOT_READY") {
        // 真跑不起来（没装），或 Agent 自己拒绝建会话（ACP 没登录时）：回到选 Agent 这一步，提示卡按最新状态说差哪一步（A3）。
        void queryClient.invalidateQueries({ queryKey: localAgentsKey });
        update({ name: "options", refused: failure.message });
        return;
      }
      update({ name: "failed", failure, retry });
    },
    [close, onBackgroundFailed, queryClient, t, update],
  );

  const create = useCallback(async () => {
    if (ended.current !== "open") return;
    update({ name: "preparing", startedAt: Date.now(), rootPath: rootPath.current });
    try {
      const start = chosen.current ?? {};
      const session =
        request.kind === "project"
          ? await api.createRequirementsProjectSession(request.remoteProjectId, start)
          : request.kind === "external"
            ? await api.createLarkRecordSession(request.remoteProjectId, request.recordId, start, {
                ...(request.baseToken === undefined ? {} : { baseToken: request.baseToken }),
                ...(request.tableId === undefined ? {} : { tableId: request.tableId }),
              })
            : await api.createRequirementsSession(request.requirementId, start);
      // await 期间用户可能已把对话框转到后台；重新读取，不用进入函数时的收窄结果。
      onReady(session, readEnded(ended) === "detached");
    } catch (cause) {
      fail(cause, "create");
    }
  }, [fail, onReady, request, update]);

  /** 能用的 Agent 不止一家时先让人选；只有一家就直接用它开工。 */
  const chooseOrCreate = useCallback(async () => {
    if (!larkChecked.current) {
      // 从 Lark 的一行开工：Lark 用不了时先说明，推荐登录，也可以仍然开工（不阻止，R27）。查不到连接状态就照常往下走。
      const connection = await queryClient.fetchQuery({ ...larkConnectionQuery, staleTime: 0 }).catch(() => null);
      if (readEnded(ended) !== "open") return;
      if (connection !== null && connection.kind !== "signed_in") {
        update({ name: "lark", kind: connection.kind });
        return;
      }
      larkChecked.current = true;
    }
    // 不重试：拿不到列表就按默认 Agent 开工（服务端照样会说清楚这家 Agent 能不能用）。
    let agents = await queryClient.fetchQuery({ ...localAgentsQuery, retry: false }).catch(() => null);
    if (agents !== null && agents.agents.some((agent) => agent.runtimeAvailable && agent.status === "checking")) {
      // 还有没检测完的（刚启动）：等它们检测完再决定问不问，最多等 20 秒，等不到就按现有结果。
      const detected = await Promise.race([
        api.listLocalAgentsDetected().catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000)),
      ]);
      if (detected !== null) {
        agents = detected;
        queryClient.setQueryData(localAgentsQuery.queryKey, detected);
      }
    }
    if (readEnded(ended) !== "open") return;
    if (agents !== null && needsAgentChoice(agents.agents)) {
      const presets = await queryClient.fetchQuery(workModePresetsQuery).catch(() => null);
      if (readEnded(ended) !== "open") return;
      setDefaultPrefill(resolveDefaultPresetPrefill(presets, agents.agents, t));
      update({ name: "options" });
      return;
    }
    const only = agents === null ? null : preferredAgent(agents.agents, agents.defaultAgentId);
    chosen.current = only === null ? null : { agentId: only.id };
    await create();
  }, [create, queryClient, t, update]);

  const check = useCallback(async () => {
    update({ name: "checking" });
    try {
      const mappings = await api.listRequirementsMappings();
      if (ended.current !== "open") return;
      const mapping = mappings.items.find((item) => item.remoteProjectId === request.remoteProjectId);
      if (mapping === undefined) {
        update({ name: "directory", initialPath: "", notice: null });
        return;
      }
      rootPath.current = mapping.rootPath;
      // 关联过的目录可能已被移动、删除或失去权限：先确认，不行就直接请用户重新选。
      const problem = directoryProblem(await api.inspectLocalDir(mapping.rootPath).catch(() => null));
      if (readEnded(ended) !== "open") return;
      if (problem !== null) {
        update({ name: "directory", initialPath: "", notice: { reason: problem, path: mapping.rootPath } });
        return;
      }
      if (request.kind === "requirement" || request.kind === "external") {
        const sessions = await api.listRequirementsSessions(request.remoteProjectId);
        if (ended.current !== "open") return;
        const existing = sessions.items
          .filter((item) =>
            request.kind === "requirement"
              ? item.requirement?.remoteRequirementId === request.requirementId
              : item.externalItem != null &&
                item.externalItem.recordId === request.recordId &&
                (request.tableId === undefined || item.externalItem.tableId === request.tableId),
          )
          .sort((a, b) => sessionActivity(b.session) - sessionActivity(a.session));
        if (existing.length > 0) {
          update({ name: "choose", existing });
          return;
        }
      }
      await chooseOrCreate();
    } catch (cause) {
      fail(cause, "check");
    }
  }, [chooseOrCreate, fail, request, update]);

  const started = useRef(false);
  useEffect(() => {
    // 只在打开时检查一次（StrictMode 下 effect 会跑两遍，不能因此建出两个会话）；之后由各步骤的按钮推进。
    if (started.current) return;
    started.current = true;
    void check();
  }, [check]);

  return (
    <AdaptiveDialog open={open} onOpenChange={(next) => !next && close()}>
      <AdaptiveDialogContent size={step.name === "directory" ? "lg" : "md"} data-testid="start-session-dialog">
        <AdaptiveDialogHeader>
          <AdaptiveDialogTitle>
            {step.name === "directory" ? t.requirements.startSession.directoryTitle : step.name === "trial" ? t.collab.trial.title : t.requirements.startSession.title}
          </AdaptiveDialogTitle>
          <AdaptiveDialogDescription className="truncate">{subject}</AdaptiveDialogDescription>
        </AdaptiveDialogHeader>

        {step.name === "checking" ? <CheckingBody /> : null}
        {step.name === "choose" ? (
          <ChooseBody
            existing={step.existing}
            onResume={(session) => {
              ended.current = "cancelled";
              onReady(session, false);
            }}
            onCreate={() => void chooseOrCreate()}
            onCancel={close}
          />
        ) : null}
        {step.name === "directory" ? (
          <DirectoryBody
            initialPath={step.initialPath}
            notice={step.notice}
            remoteProjectId={request.remoteProjectId}
            onCancel={close}
            onSaved={(path) => {
              rootPath.current = path;
              void check();
            }}
          />
        ) : null}
        {step.name === "options" ? (
          <>
            {step.refused === undefined ? null : (
              <InlineError kind="validation">{t.agents.readiness.startRefused(step.refused)}</InlineError>
            )}
            <StartOptions
              onChange={setStartOptions}
              onNavigate={close}
              projectPath={rootPath.current}
              initialAgentId={chosen.current?.agentId ?? defaultPrefill.leadAgentId ?? null}
              agentRequest={agentRequest}
              onStartAnyway={(options) => {
                chosen.current = withWorkMode(options);
                void create();
              }}
            />
            {startOptions === null ? null : (
              <>
                {pickedWorkMode === null && defaultPrefill.notice !== null ? (
                  <p className="m-0 text-caption text-subtle-foreground" data-testid="work-mode-default-notice">
                    {defaultPrefill.notice}
                  </p>
                ) : null}
                <WorkModeChoice
                  leadAgentId={startOptions.agentId}
                  leadName={agentList.data?.agents.find((agent) => agent.id === startOptions.agentId)?.displayName ?? startOptions.agentId}
                  value={workModeFor(startOptions.agentId)}
                  onChange={setPickedWorkMode}
                  onLeadChange={(agentId) => {
                    agentRequestSeq.current += 1;
                    setAgentRequest({ agentId, seq: agentRequestSeq.current });
                  }}
                  onNavigate={close}
                />
              </>
            )}
            <AdaptiveDialogFooter className="max-md:flex-wrap max-md:[&>button]:h-11 max-md:[&>button]:flex-1">
              {onTrialStarted === undefined ? null : (
                <Button variant="ghost" className="mr-auto" title={t.collab.trial.entryHint} data-testid="start-trial" onClick={() => update({ name: "trial" })}>
                  <GitForkIcon />
                  {t.collab.trial.entry}
                </Button>
              )}
              <Button variant="secondary" onClick={close}>{t.feedback.dialog.close}</Button>
              <Button
                variant="primary"
                disabled={startOptions === null}
                data-testid="start-options-confirm"
                onClick={() => {
                  chosen.current = startOptions === null ? null : withWorkMode(startOptions);
                  void create();
                }}
              >
                {t.agents.picker.start}
              </Button>
            </AdaptiveDialogFooter>
          </>
        ) : null}
        {step.name === "lark" ? (
          <LarkGateBody
            kind={step.kind}
            onClose={close}
            onContinue={() => {
              larkChecked.current = true;
              void chooseOrCreate();
            }}
          />
        ) : null}
        {step.name === "trial" ? (
          <TrialForm
            target={trialTarget(request)}
            onBack={() => update({ name: "options" })}
            onStarted={(trialId) => {
              close();
              onTrialStarted?.(trialId);
            }}
          />
        ) : null}
        {step.name === "preparing" ? (
          <PreparingBody
            startedAt={step.startedAt}
            rootPath={step.rootPath}
            forRequirement={request.kind !== "project"}
            onHide={close}
          />
        ) : null}
        {step.name === "failed" ? (
          <>
            <RegionError
              kind={step.failure.kind}
              message={t.requirements.startSession.failed(step.failure.message)}
            />
            <AdaptiveDialogFooter className="max-md:flex-wrap max-md:[&>button]:h-11 max-md:[&>button]:flex-1">
              <Button variant="secondary" onClick={close}>{t.feedback.dialog.close}</Button>
              <Button variant="primary" onClick={() => void (step.retry === "check" ? check() : create())}>
                <RotateCwIcon />
                {t.feedback.retry}
              </Button>
            </AdaptiveDialogFooter>
          </>
        ) : null}
      </AdaptiveDialogContent>
    </AdaptiveDialog>
  );
}

function readEnded<T>(ref: { current: T }): T {
  return ref.current;
}

function trialTarget(request: LaunchRequest): TrialTarget {
  switch (request.kind) {
    case "requirement":
      return { remoteRequirementId: request.requirementId };
    case "external":
      return {
        remoteProjectId: request.remoteProjectId,
        larkRecordId: request.recordId,
        ...(request.baseToken === undefined ? {} : { baseToken: request.baseToken }),
        ...(request.tableId === undefined ? {} : { tableId: request.tableId }),
      };
    case "project":
      return { remoteProjectId: request.remoteProjectId };
  }
}

/**
 * 从 Lark 的一行开工、Lark 现在用不了（需求 4.5、11.2「开工」列；R27）：顶部说明「需求卡只有标题与链接」，主要动作是就地登录
 * （没设置应用时去设置），旁边「仍然开工」。登录成功后接着开工。
 * 说明跟着连接状态的查询走（X7 复核 M2），不停在打开对话框那一刻：在别的标签页里登录了、或登录弹窗在「已登录为 X」时被关掉，
 * 这里看到已登录就直接接着开工，不会再说「未登录」、再申请一个授权码。只接着开工一次。
 */
function LarkGateBody({ kind: initial, onClose, onContinue }: { kind: Exclude<LarkConnectionKind, "signed_in">; onClose(): void; onContinue(): void }) {
  const t = useT();
  const text = t.larkBoard.session.gate;
  const [loginOpen, setLoginOpen] = useState(false);
  const live = useQuery(larkConnectionQuery).data?.kind;
  const continued = useRef(false);
  const proceed = useCallback(() => {
    if (continued.current) return;
    continued.current = true;
    onContinue();
  }, [onContinue]);
  // 登录弹窗开着时由它回调（先让人看到「已登录为 X」）；没开着时看到已登录就接着开工。
  useEffect(() => {
    if (live === "signed_in" && !loginOpen) proceed();
  }, [live, loginOpen, proceed]);
  const kind: Exclude<LarkConnectionKind, "signed_in"> = live === undefined || live === "signed_in" ? initial : live;
  const title = kind === "no_app" ? text.setup : kind === "needs_relogin" ? text.relogin : kind === "app_error" ? text.appError : text.signedOut;
  const canLogIn = kind === "signed_out" || kind === "needs_relogin";
  return (
    <>
      <Banner tone="warning" title={title} data-testid="start-lark-gate" data-state={kind}>
        {text.description}
      </Banner>
      <AdaptiveDialogFooter className="max-md:flex-wrap max-md:[&>button]:h-11 max-md:[&>button]:flex-1">
        <Button variant="secondary" onClick={proceed} data-testid="start-lark-anyway">
          {text.startAnyway}
        </Button>
        {canLogIn ? (
          <Button variant="primary" onClick={() => setLoginOpen(true)} data-testid="start-lark-login">
            <LogInIcon />
            {kind === "needs_relogin" ? text.relogIn : text.signIn}
          </Button>
        ) : (
          <Button variant="primary" asChild data-testid="start-lark-setup">
            <Link to="/settings/$section" params={{ section: "lark" }} onClick={onClose}>
              <SettingsIcon />
              {text.goSetup}
            </Link>
          </Button>
        )}
      </AdaptiveDialogFooter>
      <LarkLoginDialog open={loginOpen} onOpenChange={setLoginOpen} mode={kind === "needs_relogin" ? "relogin" : "login"} onSignedIn={proceed} />
    </>
  );
}

function sessionActivity(session: SessionDto): number {
  return session.lastActivityAt ?? session.updatedAt;
}

function CheckingBody() {
  const t = useT();
  return (
    <div className="flex flex-col gap-2 py-2" aria-busy="true" aria-label={t.requirements.startSession.checking}>
      <Skeleton className="h-4 w-3/5" />
      <Skeleton className="h-4 w-2/5" />
    </div>
  );
}

function ChooseBody({
  existing,
  onResume,
  onCreate,
  onCancel,
}: {
  existing: RequirementsSessionReferenceDto[];
  onResume(session: SessionDto): void;
  onCreate(): void;
  onCancel(): void;
}) {
  const t = useT();
  const text = t.requirements.startSession.choose;
  const shown = existing.slice(0, 3);
  return (
    <>
      <p className="m-0 text-small text-muted-foreground">{text.intro(existing.length)}</p>
      <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label={text.listLabel}>
        {shown.map(({ session }, index) => (
          <li key={session.id}>
            <button
              type="button"
              autoFocus={index === 0}
              className="flex w-full items-center gap-3 rounded-md border border-border px-3 py-2.5 text-left outline-none hover:border-border-strong hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => onResume(session)}
            >
              <MessageSquareIcon className="size-4 shrink-0 text-subtle-foreground" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-body font-medium">{session.title || text.untitled}</span>
                <span className="text-caption text-subtle-foreground">
                  {text.activity(formatRelativeTime(sessionActivity(session)), index === 0)}
                </span>
              </span>
              <span className="text-small font-medium text-primary-text">{text.resume}</span>
            </button>
          </li>
        ))}
      </ul>
      {existing.length > shown.length ? (
        <p className="m-0 text-caption text-subtle-foreground">{text.more(existing.length - shown.length)}</p>
      ) : null}
      <AdaptiveDialogFooter className="max-md:flex-wrap max-md:[&>button]:h-11 max-md:[&>button]:flex-1">
        <Button variant="ghost" onClick={onCancel}>{t.feedback.dialog.cancel}</Button>
        <Button variant="secondary" onClick={onCreate}>
          <MessageSquarePlusIcon />
          {text.createNew}
        </Button>
      </AdaptiveDialogFooter>
    </>
  );
}

function DirectoryBody({
  initialPath,
  notice,
  remoteProjectId,
  onCancel,
  onSaved,
}: {
  initialPath: string;
  notice: DirectoryNotice | null;
  remoteProjectId: string;
  onCancel(): void;
  onSaved(path: string): void;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const [path, setPath] = useState(initialPath);
  const [valid, setValid] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Failure | null>(null);

  async function save() {
    const target = path.trim();
    if (target === "" || saving) return;
    setSaving(true);
    setError(null);
    try {
      const mapping = await api.saveRequirementsMapping(remoteProjectId, target);
      void invalidateMappingCaches(queryClient);
      onSaved(mapping.rootPath);
    } catch (cause) {
      const failure = classifyFailure(cause);
      if (failure.kind === "auth_expired") {
        reportFailure(cause, { surface: "action" });
        return;
      }
      setError(failure);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <p className="m-0 text-small text-muted-foreground">
        {notice === null ? t.requirements.startSession.directory.intro : noticeText(notice, t)}
      </p>
      <DirectoryPicker value={path} onChange={setPath} onValidityChange={setValid} remoteProjectId={remoteProjectId} />
      {error === null ? null : <InlineError kind={error.kind}>{error.message}</InlineError>}
      <AdaptiveDialogFooter className="max-md:flex-wrap max-md:[&>button]:h-11 max-md:[&>button]:flex-1">
        <Button variant="ghost" onClick={onCancel}>{t.feedback.dialog.cancel}</Button>
        <Button
          variant="primary"
          loading={saving}
          disabled={!valid}
          disabledReason={t.requirements.startSession.directory.useDisabledReason}
          onClick={() => void save()}
        >
          {t.requirements.startSession.directory.use}
        </Button>
      </AdaptiveDialogFooter>
    </>
  );
}

function PreparingBody({
  startedAt,
  rootPath,
  forRequirement,
  onHide,
}: {
  startedAt: number;
  rootPath: string | null;
  forRequirement: boolean;
  onHide(): void;
}) {
  const t = useT();
  const text = t.requirements.startSession.preparing;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  const elapsed = Math.max(0, Math.floor((now - startedAt) / 1_000));
  const slow = now - startedAt > SLOW_AFTER_MS;

  return (
    <>
      <ol className="m-0 flex list-none flex-col gap-3 p-0">
        <Stage state="done" title={text.directoryReady} detail={rootPath} />
        <Stage state="active" title={forRequirement ? text.syncAndStart : text.start} detail={text.elapsed(elapsed)} />
        <Stage state="pending" title={text.enter} detail={null} />
      </ol>
      {slow ? (
        <p className="m-0 text-caption text-subtle-foreground" role="status">
          {text.slow}
        </p>
      ) : null}
      <AdaptiveDialogFooter className="max-md:flex-wrap max-md:[&>button]:h-11 max-md:[&>button]:flex-1">
        <Button variant="ghost" onClick={onHide}>{text.background}</Button>
      </AdaptiveDialogFooter>
    </>
  );
}

function Stage({
  state,
  title,
  detail,
}: {
  state: "done" | "active" | "pending";
  title: string;
  detail: string | null;
}) {
  return (
    <li className="flex items-start gap-3" aria-current={state === "active" ? "step" : undefined}>
      <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center">
        {state === "done" ? (
          <span className="flex size-5 items-center justify-center rounded-full bg-success-soft text-success">
            <CheckIcon className="size-3.5" />
          </span>
        ) : null}
        {state === "active" ? <Spinner className="text-primary-text" /> : null}
        {state === "pending" ? <CircleIcon className="size-4 text-disabled-foreground" /> : null}
      </span>
      <span className="flex min-w-0 flex-col">
        <span className={cn("text-body", state === "pending" ? "text-subtle-foreground" : "font-medium text-foreground")}>
          {title}
        </span>
        {detail === null ? null : (
          <span className={cn("truncate text-caption text-subtle-foreground", state === "done" && "font-mono")}>{detail}</span>
        )}
      </span>
    </li>
  );
}
