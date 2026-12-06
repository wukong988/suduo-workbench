import {
  DEFAULT_PUSH_EVENT_PREFERENCES,
  PUSH_EVENT_KEYS,
  type PushEventKey,
  type PushPreferences,
} from "@suduo/client-contracts";
import {
  BellOffIcon,
  ChevronRightIcon,
  InfoIcon,
  PlusIcon,
  SendIcon,
  ShareIcon,
  SmartphoneIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { api } from "../../../api/client.js";
import {
  detectPushCapability,
  extractPushSubscriptionPayload,
  isStandaloneDisplayMode,
  resolveServiceWorkerRegistration,
  urlBase64ToUint8Array,
} from "../../../app/push.js";
import { guessBrowserDeviceName } from "../../../app/remote.js";
import { desktopBridge } from "../../../desktop/bridge.js";
import { reportFailure } from "../../../feedback/report.js";
import { useT } from "../../../i18n/provider.js";
import { showMessage } from "../../../ui/message.js";
import {
  rowDescId,
  rowLabelId,
  SaveStatus,
  SettingsBlock,
  SettingsRow,
  SettingsSection,
  useSaveIndicator,
} from "../components/kit.js";
import {
  NOTIFY_BADGE_KEY,
  NOTIFY_IN_APP_KEY,
  refreshNotifyState,
  useNotifyState,
  useNotifySwitch,
  writeNotifyPreference,
  writeNotifySwitch,
  type NotifySwitchKey,
} from "../notify-preference.js";

function defaultPushPrefs(): PushPreferences {
  return {
    events: { ...DEFAULT_PUSH_EVENT_PREFERENCES },
    hideContent: false,
  };
}

/**
 * 通知：
 * 1. 本机 / 浏览器系统通知：会话在后台完成、失败或等你确认时，标签页标题总会加提醒前缀；这里决定要不要再发一条系统通知。
 * 2. 推送到这台设备（手机端适配 §7.3，原型 23）：仅对经远程访问登录的手机 / 平板开放，支持按设备独立开关与锁屏隐私。
 */
export function NotificationsSection() {
  const text = useT().settingsAgent.notifications;
  const notify = useNotifyState();
  const [saved, track] = useSaveIndicator();
  const [requesting, setRequesting] = useState(false);
  const blocked = notify.permission === "denied";
  const unsupported = notify.permission === "unsupported";
  const working = notify.enabled && notify.permission === "granted";

  // 开关就是偏好。还没问过浏览器：先申请，你在弹窗里点了允许才记为开启，点了拒绝就不记、只说明怎么改；
  // 浏览器早已阻止：记下「想要」并说明怎么允许（导航上会有提示点），随时可以关掉。
  const [justDenied, setJustDenied] = useState(false);
  const enable = async () => {
    setJustDenied(false);
    if (notify.permission !== "default") {
      track(() => writeNotifyPreference(true));
      return;
    }
    setRequesting(true);
    try {
      const result = await window.Notification.requestPermission();
      if (result === "granted") track(() => writeNotifyPreference(true));
      else setJustDenied(true);
    } catch {
      setJustDenied(true);
    } finally {
      setRequesting(false);
      refreshNotifyState();
    }
  };

  const statusText = requesting
    ? text.status.requesting
    : !notify.enabled
      ? text.status.off
      : working
        ? text.status.on
        : blocked
          ? text.status.blocked
          : text.status.notGranted;

  return (
    <SettingsSection id="notifications" description={desktopBridge() === null ? text.description : text.descriptionDesktop}>
      <SettingsRow
        anchor="system-notify"
        title={text.system.title}
        description={text.system.description}
        status={<SaveStatus state={saved} />}
      >
        <div className="flex items-center gap-3">
          <Switch
            aria-labelledby={rowLabelId("system-notify")}
            aria-describedby={rowDescId("system-notify")}
            checked={notify.enabled && !unsupported}
            disabled={unsupported || requesting}
            onCheckedChange={(checked) => {
              if (checked) void enable();
              else track(() => writeNotifyPreference(false));
            }}
            data-testid="settings-system-notify"
          />
          <span className="text-small text-muted-foreground" aria-live="polite">
            {statusText}
          </span>
          {working ? (
            <Button
              size="sm"
              variant="ghost"
              type="button"
              className="ml-auto"
              onClick={() => {
                try {
                  new window.Notification(text.sample.title, { body: text.sample.body, tag: "suduo-test" });
                } catch {
                  showMessage(text.sample.failed, "warning");
                }
              }}
            >
              {text.sample.button}
            </Button>
          ) : null}
        </div>
        {unsupported ? (
          <p className="m-0 flex items-start gap-1.5 text-small text-muted-foreground">
            <InfoIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            {text.unsupported}
          </p>
        ) : null}
        {blocked && (notify.enabled || justDenied) ? (
          <Banner tone="warning" icon={<BellOffIcon />} title={text.blocked.title} data-testid="settings-notify-blocked">
            {text.blocked.body}
          </Banner>
        ) : null}
        {notify.enabled && notify.permission === "default" && !requesting ? (
          <Button size="sm" type="button" className="self-start" onClick={() => void enable()}>
            {text.requestPermission}
          </Button>
        ) : null}
      </SettingsRow>

      <NotifySwitchRow anchor="in-app-notify" switchKey={NOTIFY_IN_APP_KEY} kind="inApp" />
      <NotifySwitchRow anchor="app-badge" switchKey={NOTIFY_BADGE_KEY} kind="badge" />

      <DevicePushBlock />
    </SettingsSection>
  );
}

/** 应用内提示、应用图标上的数字（进行中看板与会话完成提醒 §4.2）：本机浏览器偏好，默认开。 */
function NotifySwitchRow({ anchor, switchKey, kind }: { anchor: string; switchKey: NotifySwitchKey; kind: "inApp" | "badge" }) {
  const text = useT().desk.settings[kind];
  const on = useNotifySwitch(switchKey);
  const [saved, track] = useSaveIndicator();
  return (
    <SettingsRow anchor={anchor} title={text.title} description={text.description} status={<SaveStatus state={saved} />}>
      <Switch
        aria-labelledby={rowLabelId(anchor)}
        aria-describedby={rowDescId(anchor)}
        checked={on}
        onCheckedChange={(checked) => track(() => writeNotifySwitch(switchKey, checked))}
        data-testid="settings-notify-switch"
      />
    </SettingsRow>
  );
}

/** 设置 › 通知 › 推送到这台设备（手机端适配 §7.3，原型 23）。 */
function DevicePushBlock() {
  const pushText = useT().settings.push;
  const capability = detectPushCapability();
  const [saved, track] = useSaveIndicator();
  const [checking, setChecking] = useState(capability === "supported");
  const [subscription, setSubscription] = useState<PushSubscription | null>(null);
  const [prefs, setPrefs] = useState<PushPreferences>(defaultPushPrefs);
  const [permissionDenied, setPermissionDenied] = useState(
    () => capability === "supported" && typeof window !== "undefined" && "Notification" in window && window.Notification.permission === "denied",
  );
  const [enabling, setEnabling] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const [testing, setTesting] = useState(false);
  const [savingPrefs, setSavingPrefs] = useState(false);

  // 打开页面时用 pushManager.getSubscription() 判断订阅态；已有订阅时 PUT 一次（不带 prefs）取回服务端保存的偏好。
  useEffect(() => {
    if (capability !== "supported") return;
    let cancelled = false;
    setChecking(true);
    void (async () => {
      try {
        const reg = await resolveServiceWorkerRegistration(false);
        const existing = reg === null ? null : await reg.pushManager.getSubscription();
        if (cancelled) return;
        if (existing !== null) {
          setSubscription(existing);
          try {
            const payload = extractPushSubscriptionPayload(existing);
            const response = await api.putPushSubscription(payload);
            if (!cancelled) {
              setPrefs(response.prefs);
            }
          } catch {
            // 同步偏好失败时仍保留订阅态，用户改动开关时会再次同步。
          }
        } else {
          setSubscription(null);
        }
      } catch {
        if (!cancelled) setSubscription(null);
      } finally {
        if (!cancelled) setChecking(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [capability]);

  const handleEnable = async () => {
    setEnabling(true);
    setPermissionDenied(false);
    try {
      const permission = await window.Notification.requestPermission();
      if (permission !== "granted") {
        setPermissionDenied(true);
        return;
      }
      const { publicKey } = await api.pushVapidPublicKey();
      const registration = await resolveServiceWorkerRegistration(true);
      if (registration === null) {
        throw new Error("Service Worker registration unavailable");
      }
      const created = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
      const payload = extractPushSubscriptionPayload(created);
      const response = await api.putPushSubscription(payload);
      setSubscription(created);
      setPrefs(response.prefs);
      showMessage(pushText.enabledToast, "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: pushText.enableFailed });
    } finally {
      setEnabling(false);
    }
  };

  const handleDisable = async () => {
    if (subscription === null) return;
    setDisabling(true);
    try {
      await subscription.unsubscribe();
      await api.deletePushSubscription();
      setSubscription(null);
      setPrefs(defaultPushPrefs());
      showMessage(pushText.disabledToast, "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: pushText.disableFailed });
    } finally {
      setDisabling(false);
    }
  };

  const handleUpdatePrefs = async (next: PushPreferences) => {
    if (subscription === null) return;
    const previous = prefs;
    setPrefs(next);
    setSavingPrefs(true);
    try {
      const payload = extractPushSubscriptionPayload(subscription);
      const request = api.putPushSubscription({ ...payload, prefs: next });
      track(request);
      const response = await request;
      setPrefs(response.prefs);
    } catch (cause) {
      setPrefs(previous);
      reportFailure(cause, { surface: "action", title: pushText.saveFailed });
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleEventToggle = (key: PushEventKey, checked: boolean) => {
    const next: PushPreferences = {
      ...prefs,
      events: {
        ...prefs.events,
        [key]: checked,
      },
    };
    void handleUpdatePrefs(next);
  };

  const handleHideContentToggle = (checked: boolean) => {
    const next: PushPreferences = {
      ...prefs,
      hideContent: checked,
    };
    void handleUpdatePrefs(next);
  };

  const handleTestPush = async () => {
    setTesting(true);
    try {
      await api.sendTestPush();
      showMessage(pushText.testSent, "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: pushText.testFailed });
    } finally {
      setTesting(false);
    }
  };

  const deviceLabel = (() => {
    const base = guessBrowserDeviceName() || pushText.deviceFallback;
    return isStandaloneDisplayMode() ? `${base} · ${pushText.standaloneSuffix}` : base;
  })();

  return (
    <SettingsBlock
      id="push-device"
      title={pushText.title}
      actions={subscription !== null ? <SaveStatus state={saved} /> : undefined}
      data-testid="settings-push-block"
    >
      <div className="mt-4 flex flex-col gap-4">
        {capability === "local" ? (
          <p className="m-0 flex items-start gap-2 text-small text-muted-foreground" data-testid="settings-push-local-only">
            <InfoIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <span>{pushText.localOnly}</span>
          </p>
        ) : capability === "ios_need_install" ? (
          <div
            className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
            data-testid="settings-push-ios-install"
          >
            <div className="flex items-start gap-3">
              <span
                aria-hidden="true"
                className="flex size-10 shrink-0 items-center justify-center rounded-md bg-primary-soft text-primary-text"
              >
                <SmartphoneIcon className="size-5" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="m-0 text-body font-semibold text-foreground">{pushText.iosInstall.title}</p>
                <p className="m-0 mt-0.5 text-small text-muted-foreground">{pushText.iosInstall.body}</p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 rounded-md bg-muted px-3 py-2 text-small font-medium text-foreground">
              <ShareIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>{pushText.iosInstall.stepShare}</span>
              <ChevronRightIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
              <PlusIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>{pushText.iosInstall.stepAdd}</span>
            </div>
            <p className="m-0 text-caption text-muted-foreground">{pushText.iosInstall.stepReopen}</p>
          </div>
        ) : capability === "unsupported" ? (
          <p className="m-0 flex items-start gap-2 text-small text-muted-foreground" data-testid="settings-push-unsupported">
            <InfoIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <span>{pushText.unsupported}</span>
          </p>
        ) : checking ? (
          <div className="flex items-center gap-2 py-2 text-small text-muted-foreground" role="status">
            <Spinner size="sm" />
            <span>{pushText.checking}</span>
          </div>
        ) : subscription === null ? (
          <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4" data-testid="settings-push-off-card">
            <div className="flex flex-col gap-1">
              <p className="m-0 text-body font-semibold text-foreground">{pushText.disabledTitle}</p>
              <p className="m-0 text-small text-muted-foreground">{pushText.disabledDescription}</p>
            </div>
            {permissionDenied ? (
              <Banner tone="warning" icon={<BellOffIcon />} title={pushText.denied.title} data-testid="settings-push-denied">
                {pushText.denied.body}
              </Banner>
            ) : null}
            <div>
              <Button
                type="button"
                variant="primary"
                className="min-h-11 px-4"
                loading={enabling}
                onClick={() => void handleEnable()}
                data-testid="settings-push-enable"
              >
                {enabling ? pushText.enabling : pushText.enableButton}
              </Button>
            </div>
            <p className="m-0 text-caption text-muted-foreground">{pushText.macSleepNote}</p>
          </div>
        ) : (
          <div className="flex flex-col gap-4" data-testid="settings-push-enabled">
            {/* 状态卡片：开启状态、主开关、测试推送按钮、Mac 休眠说明（原型 23） */}
            <div className="overflow-hidden rounded-lg border border-border bg-card">
              <div className="flex min-h-14 items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-success" />
                    <span className="text-body font-semibold text-foreground">{pushText.enabledTitle}</span>
                  </div>
                  <p className="m-0 mt-0.5 truncate text-caption text-muted-foreground">{deviceLabel}</p>
                </div>
                <Switch
                  aria-label={pushText.toggleAriaLabel}
                  checked
                  disabled={disabling}
                  onCheckedChange={(checked) => {
                    if (!checked) void handleDisable();
                  }}
                  data-testid="settings-push-toggle"
                />
              </div>
              <div className="flex flex-col gap-2.5 border-t border-border px-4 py-3">
                <Button
                  type="button"
                  variant="secondary"
                  className="min-h-11 w-full justify-center"
                  loading={testing}
                  disabled={disabling}
                  onClick={() => void handleTestPush()}
                  data-testid="settings-push-test"
                >
                  <SendIcon aria-hidden="true" className="size-4" />
                  {testing ? pushText.testing : pushText.testButton}
                </Button>
                <p className="m-0 text-caption text-muted-foreground">{pushText.macSleepNote}</p>
              </div>
            </div>

            {/* 推送事件（7 项独立开关） */}
            <div className="flex flex-col gap-2">
              <h4 className="m-0 text-caption font-medium text-muted-foreground">{pushText.eventsHeading}</h4>
              <div className="overflow-hidden rounded-lg border border-border bg-card" data-testid="settings-push-events">
                {PUSH_EVENT_KEYS.map((eventKey) => {
                  const controlId = `settings-push-event-${eventKey}`;
                  return (
                    <label
                      key={eventKey}
                      htmlFor={controlId}
                      className="flex min-h-11 cursor-pointer items-center justify-between gap-3 border-b border-border px-4 py-2.5 last:border-b-0"
                    >
                      <span className="text-body text-foreground">{pushText.events[eventKey]}</span>
                      <Switch
                        id={controlId}
                        checked={prefs.events[eventKey]}
                        disabled={savingPrefs || disabling}
                        onCheckedChange={(checked) => handleEventToggle(eventKey, checked)}
                        data-testid="settings-push-event"
                        data-event={eventKey}
                      />
                    </label>
                  );
                })}
              </div>
            </div>

            {/* 锁屏隐私 */}
            <div className="flex flex-col gap-2">
              <h4 className="m-0 text-caption font-medium text-muted-foreground">{pushText.privacyHeading}</h4>
              <div className="overflow-hidden rounded-lg border border-border bg-card">
                <label
                  htmlFor="settings-push-hide-content"
                  className="flex min-h-14 cursor-pointer items-center justify-between gap-3 px-4 py-2.5"
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-body text-foreground">{pushText.hideContentTitle}</span>
                    <span className="text-caption text-muted-foreground">{pushText.hideContentDescription}</span>
                  </span>
                  <Switch
                    id="settings-push-hide-content"
                    checked={prefs.hideContent}
                    disabled={savingPrefs || disabling}
                    onCheckedChange={handleHideContentToggle}
                    data-testid="settings-push-hide-content"
                  />
                </label>
              </div>
            </div>

            {/* 关闭推送 */}
            <div className="flex justify-start">
              <Button
                type="button"
                variant="danger-ghost"
                className="min-h-11 px-3"
                loading={disabling}
                onClick={() => void handleDisable()}
                data-testid="settings-push-disable"
              >
                {disabling ? pushText.disabling : pushText.disableButton}
              </Button>
            </div>
          </div>
        )}
      </div>
    </SettingsBlock>
  );
}
