import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type {
  AgentAccess,
  AgentAccessCheckDto,
  AgentDto,
  AgentEffectiveSource,
  AgentListDto,
  AgentSettingDto,
  AgentSettingsDto,
  CodexAccountDto,
  CodexLegacyProviderDto,
  JsonValue,
} from "@suduo/client-contracts";
import { AlertTriangleIcon, KeyRoundIcon, RotateCwIcon, TerminalIcon, Trash2Icon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { RadioCard, RadioGroup } from "@/components/ui/radio-group";
import { api } from "../../../../api/client.js";
import { isRemote } from "../../../../app/remote.js";
import { ConfirmDialog, RegionError } from "../../../../feedback/components/index.js";
import { reportFailure } from "../../../../feedback/report.js";
import { currentLocale } from "../../../../i18n/locale.js";
import { messagesFor, type Messages } from "../../../../i18n/messages/index.js";
import { useT } from "../../../../i18n/provider.js";
import { showMessage } from "../../../../ui/message.js";
import { usesSuDuoKey } from "../../../agents/access.js";
import { localAgentsKey, needsAttention, putLocalAgent } from "../../../agents/queries.js";
import { terminalLoginWatch, useLoginWatch } from "../../../agents/use-login-watch.js";
import { configWarningOf, useCodexStatus } from "../../codex-status.js";
import { SaveBar, useUnsavedChanges } from "../../components/frame.js";
import { SecretInput } from "../../components/SecretInput.js";
import { rowDescId, rowLabelId, SectionSkeleton, SettingsBlock, SettingsRow, StatusPill } from "../../components/kit.js";
import { TestConnection, type TestOutcome } from "../../components/TestConnection.js";
import { codexAccessState, codexSetting } from "../../health.js";
import { agentAccessCheckQuery, agentSettingsQuery, codexAccountQuery, codexModelsQuery, modelProviderQuery, settingsKeys } from "../../queries.js";
import { MODEL_SERVICE_TARGET } from "../../sections.js";
import { useQueryFailure } from "../../use-query-failure.js";
import { openTerminalLogin, STATUS_TONE } from "../AgentsSection.js";
import { ChatGptAccountRow } from "../ChatGptAccount.js";
import { networkReason } from "../ProxySection.js";

const CODE_CLASS = "min-w-0 flex-1 truncate rounded-sm bg-code-bg px-2.5 py-1.5 font-mono text-small text-foreground";

/** 只用 SuDuo 保管的 Key 时才显示的几行：没选这种方式时，搜到它们落到「接入方式」一行。 */
const SUDUO_KEY_ROWS = ["api-key", "model-url", "model-name", "context-window"] as const;
/** 只用 Agent 自己的登录时才显示的几行。 */
const OWN_LOGIN_ROWS = ["model-chatgpt", "agent-login"] as const;

/** 「不处理」0.11.0 遗留提示：只是这台电脑上的便利记忆，读写失败就当没记。 */
const LEGACY_DISMISSED_KEY = "suduo.codexLegacyNotice.dismissed";

function legacyDismissed(): boolean {
  try {
    return window.localStorage.getItem(LEGACY_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function rememberLegacyDismissed(): void {
  try {
    window.localStorage.setItem(LEGACY_DISMISSED_KEY, "1");
  } catch {
    // 存不了只是下次还会提示。
  }
}

/** Key 的输入整理：去掉首尾空白；8～512 个字符、不含空白（与服务端同一规则，服务端再校验一次）。 */
export function normalizeKey(raw: string): string | null {
  const key = raw.trim();
  return key.length >= 8 && key.length <= 512 && !/\s/.test(key) ? key : null;
}

/** 自定义 API 地址：留空 = 用官方地址；否则必须是 http(s) 地址。 */
export function parseBaseUrl(raw: string): { ok: true; value: string | null } | { ok: false } {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, value: null };
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? { ok: true, value: trimmed } : { ok: false };
  } catch {
    return { ok: false };
  }
}

/** 上下文上限：留空表示不声明；否则必须是 4000 ~ 1 亿之间的整数（非数字不提交成 NaN）。 */
export function parseContextWindow(
  raw: string,
  t: Messages = messagesFor(currentLocale()),
): { ok: true; value: number | null } | { ok: false; message: string } {
  const text = t.settingsConnection.model.validation;
  const trimmed = raw.trim().replace(/[,_，\s]/g, "");
  if (trimmed === "") return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false, message: text.contextWindowInteger };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 4_000 || value > 100_000_000) {
    return { ok: false, message: text.contextWindowRange };
  }
  return { ok: true, value };
}

/** 检测结果 → 统一「测试连接」的样式。 */
export function checkOutcome(
  result: AgentAccessCheckDto,
  t: Messages,
  onOpenProxy: () => void,
): TestOutcome {
  const text = t.agents.detail.access.check;
  const status = t.agents.section.status[result.agent.status];
  if (result.access === "agent") {
    const usable = result.agent.status === "ready" || result.agent.status === "installed";
    return usable ? { ok: true, text: text.agentReady(status) } : { ok: false, reason: text.agentNotReady(status), suggestion: text.agentNotReadySuggestion };
  }
  switch (result.result) {
    case "ok":
      return { ok: true, text: text.ok(result.targetOrigin ?? "") };
    case "unauthorized":
      return { ok: false, reason: text.unauthorized(result.statusCode ?? 0), suggestion: text.unauthorizedSuggestion };
    case "error":
      return { ok: false, reason: text.error(result.statusCode ?? 0), suggestion: text.errorSuggestion };
    case "unreachable":
      return {
        ok: false,
        reason: text.unreachable(
          networkReason(
            { reachable: false, targetOrigin: result.targetOrigin ?? "", usingProxy: result.usingProxy, message: "", failure: { reason: "unreachable", networkCode: result.networkCode } },
            t,
          ),
        ),
        suggestion: text.unreachableSuggestion,
        action: { label: text.openProxy, onClick: onOpenProxy },
      };
    case "no_key":
    case null:
      return { ok: false, reason: text.noKey, suggestion: text.noKeySuggestion };
  }
}

interface Draft {
  baseUrl: string;
  model: string;
  contextWindow: string;
}

function draftOf(setting: AgentSettingDto): Draft {
  return {
    baseUrl: setting.baseUrl ?? "",
    model: setting.model ?? "",
    contextWindow: setting.contextWindow === null ? "" : String(setting.contextWindow),
  };
}

function sameDraft(left: Draft, right: Draft): boolean {
  return left.baseUrl.trim() === right.baseUrl && left.model.trim() === right.model && left.contextWindow.trim() === right.contextWindow;
}

/** 某家 Agent 的设置更新进缓存：各家设置与 Agent 列表（生效来源跟着变，服务端已丢掉这一家的检测缓存）。 */
function useAccessCache() {
  const queryClient = useQueryClient();
  return (next: AgentSettingsDto) => {
    queryClient.setQueryData(agentSettingsQuery.queryKey, next);
    void queryClient.invalidateQueries({ queryKey: localAgentsKey });
  };
}

/**
 * 设置 › AI Agent › Codex / Claude Code 的「接入」（需求 4.4 / 4.11，Agent 接入整合 A2，ADR-0018）：
 * 二选一——用这家 Agent 自己的登录或配置（SuDuo 不注入），或使用 SuDuo 保管的 Key（可带自定义 API 地址；Codex 另有模型名与上下文上限）。
 * 接入方式与 Key 即点即存；地址、模型名、上下文上限走底部保存条。都只影响之后启动或续接的会话。
 * Codex 另有：配置提醒、0.11.0 写进 ~/.codex 的遗留提示（重新填到 SuDuo / 还原 / 不处理）、「自己的登录」下的 ChatGPT 账号。
 */
export function AccessPanel({
  agentId,
  agent,
  name,
  vendor,
  rechecking,
  onRecheck,
}: {
  agentId: string;
  agent: AgentDto | undefined;
  name: string;
  vendor: string;
  rechecking: boolean;
  onRecheck(): void;
}) {
  const t = useT();
  const text = t.agents.detail.access;
  const isCodex = agentId === "codex";
  const blockId = isCodex ? MODEL_SERVICE_TARGET.anchor : "agent-access";
  const settings = useQuery(agentSettingsQuery);
  const failure = useQueryFailure(settings);
  const setting = settings.data?.agents.find((item) => item.id === agentId);

  const block = (body: ReactNode, badge?: ReactNode) => {
    const props = { id: blockId, title: text.title, description: text.choiceDescription(name), ...(badge === undefined ? {} : { badge }), "data-agent-id": agentId };
    // 两种写法各写一遍：data-testid 保持字面值（gate-c 的 testid 基线只收静态值）。
    return isCodex ? (
      <SettingsBlock {...props} data-testid="codex-access">
        <CodexConfigWarning />
        {body}
      </SettingsBlock>
    ) : (
      <SettingsBlock {...props} data-testid="agent-access-panel">
        {body}
      </SettingsBlock>
    );
  };

  if (setting === undefined) {
    return block(
      settings.isError ? (
        <div className="py-[18px]">
          <RegionError
            kind={failure?.kind ?? "unknown"}
            message={t.settings.health.model.unreadable(failure?.message ?? "")}
            busy={settings.isFetching}
            onRetry={() => void settings.refetch()}
          />
        </div>
      ) : (
        <SectionSkeleton rows={4} label={text.title} />
      ),
    );
  }
  return block(
    <AccessForm key={agentId} agentId={agentId} agent={agent} name={name} vendor={vendor} setting={setting} rechecking={rechecking} onRecheck={onRecheck} />,
    isCodex ? <CodexAccessPill setting={setting} /> : undefined,
  );
}

/**
 * Codex「接入」块标题旁的状态（与导航提示点、诊断同一判定 codexAccessState）。用 SuDuo 保管的 Key 时按「检测」的结果显示
 * （Codex 自己的模型清单走的是它配置里的服务商，与这把 Key 无关）；用 Codex 自己的时按 Codex 的模型清单。
 */
function CodexAccessPill({ setting }: { setting: AgentSettingDto }) {
  const text = useT().agents.detail.access.status;
  const settings = useQuery(agentSettingsQuery);
  const models = useQuery(codexModelsQuery);
  const suDuoKey = usesSuDuoKey(setting);
  const check = useQuery({ ...agentAccessCheckQuery(setting), enabled: suDuoKey });
  const account = useQuery({ ...codexAccountQuery, enabled: !suDuoKey });
  const warning = configWarningOf(useCodexStatus());
  if (suDuoKey) {
    const result = check.data?.result;
    if (check.isPending) return <StatusPill tone="neutral">{text.checking}</StatusPill>;
    if (result === "ok") return <StatusPill tone="success">{text.connected}</StatusPill>;
    if (result === "unauthorized") return <StatusPill tone="danger">{text.rejected}</StatusPill>;
    if (result === "unreachable") return <StatusPill tone="danger">{text.unreachable}</StatusPill>;
    return <StatusPill tone="danger">{text.failed}</StatusPill>;
  }
  const access = codexAccessState(
    codexSetting(settings.data),
    { data: account.data, error: account.error, pending: account.isPending },
    (settings.data?.defaultAgentId ?? "codex") === "codex",
  );
  if (access === "checking") return <StatusPill tone="neutral">{text.checking}</StatusPill>;
  if (access === "missing") return <StatusPill tone="danger">{text.notConfigured}</StatusPill>;
  if (access === "notNeeded") return <StatusPill tone="neutral">{text.notConfigured}</StatusPill>;
  if (warning !== null) return <StatusPill tone="warning">{text.warning}</StatusPill>;
  if (models.isError) return <StatusPill tone="danger">{text.unreachable}</StatusPill>;
  if (models.isSuccess) return <StatusPill tone="success">{text.connected}</StatusPill>;
  return <StatusPill tone="neutral">{text.checking}</StatusPill>;
}

function AccessForm({
  agentId,
  agent,
  name,
  vendor,
  setting,
  rechecking,
  onRecheck,
}: {
  agentId: string;
  agent: AgentDto | undefined;
  name: string;
  vendor: string;
  setting: AgentSettingDto;
  rechecking: boolean;
  onRecheck(): void;
}) {
  const t = useT();
  const text = t.agents.detail.access;
  const isCodex = agentId === "codex";
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const updateCache = useAccessCache();
  const saved = draftOf(setting);
  const [draft, setDraft] = useState<Draft>(saved);
  const [baseline, setBaseline] = useState(setting);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [editingKey, setEditingKey] = useState(false);
  const fieldRefs = useRef<Partial<Record<keyof Draft, HTMLInputElement | null>>>({});

  // 没在编辑时跟随服务端的新值；正在编辑时不打断（以变化前的值判断有没有改过）。
  if (baseline !== setting) {
    const untouched = sameDraft(draft, draftOf(baseline));
    setBaseline(setting);
    if (untouched) setDraft(draftOf(setting));
  }

  const suDuoKey = setting.access === "suduo_key";
  const dirty = suDuoKey && !sameDraft(draft, saved);
  // 当前生效：Codex 用自己的登录时，按刚读到的登录方式（与服务端同一映射），不等 Agent 列表的检测缓存。
  const account = useQuery({ ...codexAccountQuery, enabled: isCodex && !usesSuDuoKey(setting) });
  const source: AgentEffectiveSource =
    isCodex && !usesSuDuoKey(setting) && account.data !== undefined ? codexSourceOf(account.data.mode) : (agent?.effectiveSource ?? "unknown");
  useUnsavedChanges(`agent-access-${agentId}`, dirty, text.saveTitle);

  const baseUrl = parseBaseUrl(draft.baseUrl);
  const context = parseContextWindow(draft.contextWindow, t);
  const modelValid = draft.model.trim() === "" || /^[A-Za-z0-9._:/-]{1,128}$/.test(draft.model.trim());
  const errors: Partial<Record<keyof Draft, string>> = {
    ...(baseUrl.ok ? {} : { baseUrl: text.baseUrl.invalid }),
    ...(isCodex && !modelValid ? { model: text.model.invalid } : {}),
    ...(isCodex && !context.ok ? { contextWindow: context.message } : {}),
  };
  // 没点保存前只提示改过的字段。
  const visible = (field: keyof Draft): string | undefined =>
    attempted || draft[field].trim() !== saved[field] ? errors[field] : undefined;

  const switchAccess = async (access: AgentAccess) => {
    if (access === setting.access) return;
    setSwitching(true);
    try {
      updateCache(await api.updateAgentSettings({ agents: [{ id: agentId, access }] }));
      showMessage(text.mode.saved, "success");
      // 选了 SuDuo 保管的 Key 还没有 Key：直接展开填写。
      if (access === "suduo_key" && setting.keyMasked === null) setEditingKey(true);
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: t.settings.saveFailed });
    } finally {
      setSwitching(false);
    }
  };

  const save = async () => {
    setAttempted(true);
    const first = (Object.keys(errors) as (keyof Draft)[])[0];
    if (first !== undefined) {
      fieldRefs.current[first]?.focus();
      return;
    }
    if (!baseUrl.ok || !context.ok) return;
    setSaving(true);
    try {
      const next = await api.updateAgentSettings({
        agents: [
          {
            id: agentId,
            baseUrl: baseUrl.value,
            ...(isCodex ? { model: draft.model.trim() === "" ? null : draft.model.trim(), contextWindow: context.value } : {}),
          },
        ],
      });
      updateCache(next);
      // 输入框换成整理后的值（去掉空白、千分位），保存条随之消失。
      const stored = next.agents.find((item) => item.id === agentId);
      if (stored !== undefined) setDraft(draftOf(stored));
      setAttempted(false);
      showMessage(text.saved, "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: t.settings.saveFailed });
    } finally {
      setSaving(false);
    }
  };

  /** 0.11.0 遗留：「重新填到 SuDuo」——切到 SuDuo 保管的 Key，带入地址、模型名、上下文上限（还没保存），Key 需重填。 */
  const refill = async (legacy: CodexLegacyProviderDto) => {
    await switchAccess("suduo_key");
    // 带入 0.11.0 写进用户 config.toml 的值（用户层没有时用当前生效值）。
    const model = legacy.userLayer.model ?? legacy.model;
    const contextWindow = legacy.userLayer.contextWindow ?? legacy.contextWindow;
    setDraft({
      baseUrl: legacy.baseUrl ?? "",
      model: model ?? "",
      contextWindow: contextWindow === null ? "" : String(contextWindow),
    });
    setEditingKey(true);
    showMessage(text.legacy.refilled, "info");
  };

  const runCheck = async (): Promise<TestOutcome> => {
    const result = await api.checkAgentAccess(agentId);
    // 状态胶囊（用 SuDuo 保管的 Key 时）按检测结果显示：手动检测的结果也写进同一份缓存。
    queryClient.setQueryData(agentAccessCheckQuery(setting).queryKey, result);
    // 检测顺带拿到的最新状态写回列表（详情页顶部的状态跟着变）。
    queryClient.setQueryData<AgentListDto>(localAgentsKey, (list) =>
      list === undefined ? list : { ...list, agents: list.agents.map((item) => (item.id === agentId ? result.agent : item)) },
    );
    return checkOutcome(result, t, () => void navigate({ to: "/settings/$section", params: { section: "proxy" } }));
  };

  return (
    <>
      {isCodex ? <LegacyNotice onRefill={(legacy) => void refill(legacy)} /> : null}

      <SettingsRow
        anchor="access-mode"
        title={text.mode.title}
        description={text.mode.description}
        aliases={suDuoKey ? OWN_LOGIN_ROWS : SUDUO_KEY_ROWS}
        stacked
      >
        <RadioGroup
          aria-labelledby={rowLabelId("access-mode")}
          aria-describedby={rowDescId("access-mode")}
          value={setting.access}
          disabled={switching}
          onValueChange={(value) => void switchAccess(value as AgentAccess)}
          className="gap-2"
          data-testid="access-mode"
          data-access={setting.access}
        >
          <RadioCard value="agent" title={text.mode.agent(name)} description={text.mode.agentHint(name)} data-testid="access-mode-agent" />
          <RadioCard value="suduo_key" title={text.mode.suDuoKey} description={text.mode.suDuoKeyHint} data-testid="access-mode-suduo-key" />
        </RadioGroup>
      </SettingsRow>

      {suDuoKey ? (
        <>
          <KeyRow agentId={agentId} name={name} setting={setting} editing={editingKey} onEditingChange={setEditingKey} />
          <SettingsRow
            anchor="model-url"
            title={text.baseUrl.title}
            htmlFor="access-base-url"
            description={isCodex ? text.baseUrl.codexDescription : text.baseUrl.claudeDescription}
          >
            <Input
              ref={(node) => {
                fieldRefs.current.baseUrl = node;
              }}
              id="access-base-url"
              data-testid="access-base-url"
              className="font-mono"
              spellCheck={false}
              autoComplete="off"
              placeholder={isCodex ? "https://api.openai.com/v1" : "https://api.anthropic.com"}
              value={draft.baseUrl}
              aria-invalid={visible("baseUrl") === undefined ? undefined : true}
              aria-describedby={describedBy("model-url", visible("baseUrl"), "access-base-url")}
              onChange={(event) => setDraft((current) => ({ ...current, baseUrl: event.target.value }))}
            />
            <FieldError id="access-base-url" message={visible("baseUrl")} />
          </SettingsRow>
          {isCodex ? (
            <>
              <SettingsRow anchor="model-name" title={text.model.title} htmlFor="access-model" description={text.model.description}>
                <Input
                  ref={(node) => {
                    fieldRefs.current.model = node;
                  }}
                  id="access-model"
                  data-testid="access-model"
                  className="max-w-80 font-mono max-md:max-w-none"
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={text.model.placeholder}
                  value={draft.model}
                  aria-invalid={visible("model") === undefined ? undefined : true}
                  aria-describedby={describedBy("model-name", visible("model"), "access-model")}
                  onChange={(event) => setDraft((current) => ({ ...current, model: event.target.value }))}
                />
                <FieldError id="access-model" message={visible("model")} />
              </SettingsRow>
              <SettingsRow
                anchor="context-window"
                title={t.settingsConnection.model.contextWindow.label}
                htmlFor="access-context"
                description={t.settingsConnection.model.contextWindow.description}
              >
                <Input
                  ref={(node) => {
                    fieldRefs.current.contextWindow = node;
                  }}
                  id="access-context"
                  data-testid="access-context"
                  inputMode="numeric"
                  className="max-w-60 font-mono max-md:max-w-none"
                  placeholder={t.settingsConnection.model.contextWindow.placeholder}
                  value={draft.contextWindow}
                  aria-invalid={visible("contextWindow") === undefined ? undefined : true}
                  aria-describedby={describedBy("context-window", visible("contextWindow"), "access-context")}
                  onChange={(event) => setDraft((current) => ({ ...current, contextWindow: event.target.value }))}
                />
                <FieldError id="access-context" message={visible("contextWindow")} />
              </SettingsRow>
            </>
          ) : null}
          <SaveBar
            dirty={dirty}
            saving={saving}
            problems={attempted ? Object.keys(errors).length : 0}
            onSave={() => void save()}
            onDiscard={() => {
              setDraft(saved);
              setAttempted(false);
            }}
          />
        </>
      ) : isCodex ? (
        <ChatGptAccountRow />
      ) : (
        <AgentLoginRow agentId={agentId} agent={agent} rechecking={rechecking} onRecheck={onRecheck} />
      )}

      <SettingsRow anchor="model-test" title={text.check.title} description={text.check.description}>
        <div data-testid="access-check">
          <TestConnection run={runCheck} label={text.check.run} resetKey={`${setting.access}:${setting.keyMasked ?? ""}:${setting.baseUrl ?? ""}`} {...(dirty ? { disabledReason: text.check.dirty } : {})} />
        </div>
      </SettingsRow>

      <SettingsRow anchor="access-source" title={text.source.title} description={text.source.description}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-small text-foreground" data-testid="access-source" data-source={source}>
            {sourceLabel(source, name, text.source)}
          </span>
          {agent === undefined ? null : <StatusPill tone={STATUS_TONE[agent.status]}>{t.agents.section.status[agent.status]}</StatusPill>}
        </div>
      </SettingsRow>

      <div className="flex flex-col gap-1 py-3 text-caption text-muted-foreground" data-testid="access-notes">
        <p className="m-0">{text.scopeNote}</p>
        <p className="m-0">{text.termsNote(vendor)}</p>
      </div>
    </>
  );
}

/** Codex 的登录方式 → 生效来源（与服务端 agent-catalog-service.ts 的 codexSource 同一映射）。 */
export function codexSourceOf(mode: CodexAccountDto["mode"]): AgentEffectiveSource {
  return mode === "chatgpt" ? "subscription" : mode === "apiKey" || mode === "other" ? "agent_key" : "unknown";
}

function sourceLabel(source: AgentEffectiveSource, name: string, text: Messages["agents"]["detail"]["access"]["source"]): string {
  return source === "agent_key" ? text.agent_key(name) : text[source];
}

/** Key：只写；显示掩码（后 4 位），更换 / 删除即点即存。 */
function KeyRow({
  agentId,
  name,
  setting,
  editing,
  onEditingChange,
}: {
  agentId: string;
  name: string;
  setting: AgentSettingDto;
  editing: boolean;
  onEditingChange(editing: boolean): void;
}) {
  const t = useT();
  const text = t.agents.detail.access.key;
  const updateCache = useAccessCache();
  const [value, setValue] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const key = normalizeKey(value);
  const error = attempted && key === null ? text.invalid : undefined;

  const close = () => {
    onEditingChange(false);
    setValue("");
    setAttempted(false);
  };
  const save = async () => {
    setAttempted(true);
    if (key === null) return;
    setBusy("save");
    try {
      updateCache(await api.setAgentKey(agentId, key));
      close();
      showMessage(text.saved, "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.saveFailed });
    } finally {
      setBusy(null);
    }
  };
  const remove = async () => {
    setBusy("remove");
    try {
      updateCache(await api.deleteAgentKey(agentId));
      showMessage(text.removed, "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.removeFailed });
    } finally {
      setBusy(null);
    }
  };

  return (
    <SettingsRow anchor="api-key" title={text.title} description={text.description} {...(editing ? { htmlFor: "access-key-input" } : {})}>
      {editing ? (
        <form
          className="flex flex-wrap gap-2 max-md:flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <SecretInput
            id="access-key-input"
            autoFocus
            data-testid="access-key-input"
            className="min-w-0 flex-1 font-mono"
            placeholder={text.placeholder}
            value={value}
            aria-invalid={error === undefined ? undefined : true}
            aria-describedby={describedBy("api-key", error, "access-key-input")}
            onChange={(event) => setValue(event.target.value)}
          />
          <Button type="submit" variant="primary" className="max-md:min-h-11" loading={busy === "save"} data-testid="access-key-save">
            {text.save}
          </Button>
          <Button type="button" variant="ghost" className="max-md:min-h-11" onClick={close}>
            {text.cancel}
          </Button>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <span
            className="flex h-(--ctl-h) min-w-0 flex-1 items-center gap-1.5 truncate rounded-sm bg-muted px-2.5 font-mono text-small text-muted-foreground"
            data-testid="access-key-masked"
            aria-labelledby={rowLabelId("api-key")}
          >
            <KeyRoundIcon aria-hidden="true" className="size-3.5 shrink-0" />
            {setting.keyMasked ?? text.none}
          </span>
          <Button type="button" onClick={() => onEditingChange(true)} data-testid="access-key-edit">
            {setting.keyMasked === null ? text.add : text.replace}
          </Button>
          {setting.keyMasked === null ? null : (
            <Button type="button" variant="ghost" loading={busy === "remove"} onClick={() => void remove()} data-testid="access-key-remove">
              <Trash2Icon />
              {text.remove}
            </Button>
          )}
        </div>
      )}
      <FieldError id="access-key-input" message={error} />
      {setting.keyMasked === null && !editing ? (
        <p className="m-0 text-caption text-warning" data-testid="access-key-missing">
          {text.missing(name)}
        </p>
      ) : null}
    </SettingsRow>
  );
}

/**
 * 用这家 Agent 自己的登录（Codex 以外）：在终端里跑官方登录命令、登录完重新检测（ADR-0016）。
 * 发起登录后停留在这一页期间自动检测（A3，需求 R7，与提示卡共用 useLoginWatch）。
 * 详情页「接入」里 ACP 各家用的也是这一行（AgentDetail 的 AccessBlock）。
 */
export function AgentLoginRow({
  agentId,
  agent,
  rechecking,
  onRecheck,
}: {
  agentId: string;
  agent: AgentDto | undefined;
  rechecking: boolean;
  onRecheck(): void;
}) {
  const t = useT();
  const text = t.agents.detail.access;
  const section = t.agents.section;
  const command = agent?.actions.find((action) => action.kind === "open_terminal_login")?.command ?? null;
  const queryClient = useQueryClient();
  const watch = useLoginWatch(agentId, (next) => putLocalAgent(queryClient, next));
  // 状态以这家现在的为准：从要提示变成不用提示（别处重新检测了、自动检测到了）时收起等待的说明（A3 复核）。
  const attention = agent !== undefined && needsAttention(agent);
  const wasAttention = useRef(attention);
  const stopWatch = watch.stop;
  useEffect(() => {
    if (wasAttention.current && !attention) stopWatch();
    wasAttention.current = attention;
  }, [attention, stopWatch]);
  return (
    <SettingsRow anchor="agent-login" title={text.loginTitle} description={text.loginDescription}>
      {agent === undefined ? null : agent.status === "not_installed" ? (
        <p className="m-0 text-small text-muted-foreground">{text.notInstalled}</p>
      ) : (
        <>
          {agent.status === "ready" ? <p className="m-0 text-small text-success">{text.signedIn}</p> : null}
          {command === null ? null : (
            <div className="flex min-w-0 flex-col gap-1">
              <span className="text-caption text-subtle-foreground">{text.loginCommand}</span>
              <code className={CODE_CLASS} title={command} data-testid="agent-login-command">
                {command}
              </code>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void openTerminalLogin(agentId, section).then((opened) => opened && watch.start(terminalLoginWatch(agent)))}
              data-testid="agent-login"
            >
              <TerminalIcon />
              {section.actions.open_terminal_login}
            </Button>
            {isRemote() ? (
              <span className="text-caption text-muted-foreground" data-testid="agent-login-remote-hint">
                {section.remoteOnly}
              </span>
            ) : null}
            <Button type="button" variant="ghost" size="sm" loading={rechecking} onClick={onRecheck}>
              <RotateCwIcon />
              {section.actions.recheck}
            </Button>
          </div>
          {watch.phase === "idle" ? null : (
            <p className="m-0 text-caption text-muted-foreground" role="status" data-testid="agent-login-watch" data-phase={watch.phase}>
              {watch.phase === "watching"
                ? t.agents.readiness.watching
                : watch.phase === "timeout"
                  ? t.agents.readiness.timeout
                  : t.agents.readiness.manual(agent?.displayName ?? agentId)}
            </p>
          )}
        </>
      )}
    </SettingsRow>
  );
}

/** Codex 对当前配置的提醒（经 /api/v1/codex/status 推送；gate-c 用它端到端验收全局状态投影）。 */
function CodexConfigWarning() {
  const text = useT().settingsConnection.model.banner;
  const warning = configWarningOf(useCodexStatus());
  if (warning === null) return null;
  return (
    <Banner tone="warning" title={text.warningTitle} className="mt-3 items-start" data-testid="model-config-warning">
      {warning.summary ?? text.warningFallback}
      {warning.details === null ? null : (
        <Collapsible>
          <CollapsibleTrigger className="mt-1 text-caption text-muted-foreground underline-offset-2 hover:underline">{text.details}</CollapsibleTrigger>
          <CollapsibleContent>
            <pre className="m-0 mt-1 max-h-40 overflow-auto rounded-sm bg-code-bg p-2 font-mono text-caption whitespace-pre-wrap text-muted-foreground">
              {warning.details}
            </pre>
          </CollapsibleContent>
        </Collapsible>
      )}
    </Banner>
  );
}

/** 一个配置值照 TOML 的样子写（字符串带引号，表与数组写成 JSON）。 */
function tomlValue(value: JsonValue): string {
  return typeof value === "string" ? `"${value}"` : typeof value === "number" || typeof value === "boolean" ? String(value) : JSON.stringify(value);
}

/** 还原一定会删的项：用户层的 `model_provider = "suduo"`，以及 `[model_providers.suduo]` 整张表（逐行列出表里的内容）。 */
export function legacyProviderLines(legacy: CodexLegacyProviderDto): string[] {
  return [
    ...(legacy.userLayer.modelProvider === "suduo" ? ['model_provider = "suduo"'] : []),
    ...(legacy.legacyProviderTable === null
      ? []
      : ["[model_providers.suduo]", ...Object.entries(legacy.legacyProviderTable).map(([key, value]) => `${key} = ${tomlValue(value)}`)]),
  ];
}

/** 0.11.0 同期写入、还原时可选一并删除的模型项（只列用户层里有的，键名照 config.toml 写）。 */
export function legacyModelKeys(legacy: CodexLegacyProviderDto): string[] {
  const user = legacy.userLayer;
  return [
    ...(user.model === null ? [] : [`model = "${user.model}"`]),
    ...(user.reasoningEffort === null ? [] : [`model_reasoning_effort = "${user.reasoningEffort}"`]),
    ...(user.contextWindow === null ? [] : [`model_context_window = ${String(user.contextWindow)}`]),
  ];
}

/**
 * 0.11.0 的「模型服务」写进了 ~/.codex（需求 4.11，ADR-0018 第 7 条）：说明 + 三个选择，都不选也行，SuDuo 不自动改用户文件。
 * 还原只删 SuDuo 当年写的两项；同期写入的模型项列给成员、由成员决定；还原不了的 API Key 登录引导重新做 ChatGPT 登录。
 */
function LegacyNotice({ onRefill }: { onRefill(legacy: CodexLegacyProviderDto): void }) {
  const t = useT();
  const text = t.agents.detail.access.legacy;
  const queryClient = useQueryClient();
  const legacy = useQuery(modelProviderQuery);
  const [dismissed, setDismissed] = useState(legacyDismissed);
  const [confirming, setConfirming] = useState(false);
  const [removeModelKeys, setRemoveModelKeys] = useState(false);
  const [restoring, setRestoring] = useState(false);
  if (legacy.data === undefined || !legacy.data.legacyProviderPresent || dismissed) return null;
  const data = legacy.data;
  const modelKeys = legacyModelKeys(data);

  const restore = async () => {
    setRestoring(true);
    try {
      const result = await api.restoreCodexLegacyProvider({ removeModelKeys: removeModelKeys && modelKeys.length > 0 });
      queryClient.setQueryData(settingsKeys.model, result.settings);
      // Codex 的配置变了：模型清单、登录状态（是否需要 OpenAI 登录）、生效来源都要重读。
      void queryClient.invalidateQueries({ queryKey: settingsKeys.codexModels });
      void queryClient.invalidateQueries({ queryKey: settingsKeys.codexAccount });
      void queryClient.invalidateQueries({ queryKey: localAgentsKey });
      showMessage(result.removed.length === 0 ? text.restoredNothing : text.restored(result.removed), "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.restoreFailed });
    } finally {
      setRestoring(false);
    }
  };

  return (
    <>
      <Banner
        tone="warning"
        title={text.title}
        className="mt-3 items-start"
        data-testid="codex-legacy-notice"
        actions={
          <div className="flex flex-wrap gap-1.5">
            <Button size="sm" type="button" onClick={() => onRefill(data)} data-testid="codex-legacy-refill">
              {text.refill}
            </Button>
            <Button size="sm" type="button" loading={restoring} onClick={() => setConfirming(true)} data-testid="codex-legacy-restore">
              {text.restore}
            </Button>
            <Button
              size="sm"
              type="button"
              variant="ghost"
              onClick={() => {
                rememberLegacyDismissed();
                setDismissed(true);
              }}
              data-testid="codex-legacy-dismiss"
            >
              {text.dismiss}
            </Button>
          </div>
        }
      >
        {text.body(data.baseUrl)}
      </Banner>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={text.dialogTitle}
        confirmLabel={text.confirm}
        onConfirm={() => void restore()}
        description={
          <div className="flex flex-col gap-2">
            <span>{text.dialogBody}</span>
            <code className="block rounded-sm bg-code-bg px-2 py-1 font-mono text-caption" data-testid="codex-legacy-lines">
              {legacyProviderLines(data).map((line) => (
                <span key={line} className="block">
                  {line}
                </span>
              ))}
            </code>
          </div>
        }
      >
        <div className="flex flex-col gap-2 text-small" data-testid="codex-legacy-dialog">
          {modelKeys.length === 0 ? (
            <p className="m-0 text-muted-foreground">{text.modelKeysNone}</p>
          ) : (
            <label className="flex items-start gap-2">
              <Checkbox
                checked={removeModelKeys}
                onCheckedChange={(checked) => setRemoveModelKeys(checked === true)}
                className="mt-0.5"
                data-testid="codex-legacy-model-keys"
              />
              <span className="flex flex-col gap-1">
                <span>{text.modelKeys}</span>
                <code className="block rounded-sm bg-code-bg px-2 py-1 font-mono text-caption">
                  {modelKeys.map((line) => (
                    <span key={line} className="block">
                      {line}
                    </span>
                  ))}
                </code>
              </span>
            </label>
          )}
          <p className="m-0 flex items-start gap-1.5 text-muted-foreground">
            <AlertTriangleIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-warning" />
            {text.loginNote}
          </p>
        </div>
      </ConfirmDialog>
    </>
  );
}

function describedBy(anchor: string, error: string | undefined, inputId: string): string {
  return error === undefined ? rowDescId(anchor) : `${rowDescId(anchor)} ${inputId}-error`;
}

function FieldError({ id, message }: { id: string; message: string | undefined }) {
  if (message === undefined) return null;
  return (
    <p id={`${id}-error`} role="alert" className="m-0 flex items-center gap-1 text-caption text-danger">
      <AlertTriangleIcon aria-hidden="true" className="size-3.5" />
      {message}
    </p>
  );
}
