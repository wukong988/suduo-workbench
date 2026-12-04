import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import {
  DEFAULT_PUSH_EVENT_PREFERENCES,
  PUSH_EVENT_KEYS,
  type AttentionItemDto,
  type EventEnvelope,
  type JsonValue,
  type Locale,
  type PushEventKey,
  type PushEventPreferences,
  type PushNotificationPayload,
  type PushPreferences,
  type PushSubscriptionResponse,
  type PushTestResponse,
  type UpsertPushSubscriptionRequest,
} from "@suduo/client-contracts";
import { messagesFor } from "../../i18n/messages/index.js";
import type { SessionRepository } from "../../infrastructure/db/repositories/session-repository.js";
import type { ProxyFetch } from "../../infrastructure/http/proxy-fetch.js";
import { ApiError } from "../api-error.js";
import type { AttentionChangeEvent, AttentionService } from "../attention/attention-service.js";
import type { EventBroker } from "../event-broker.js";
import type { RemoteDeviceService } from "../remote-access/remote-devices.js";
import { writeSecretFile } from "../secrets/local-secret-store.js";
import {
  DEFAULT_PUSH_TTL_SECONDS,
  generateVapidKeys,
  isValidAuthSecret,
  isValidUncompressedP256PublicKey,
  sendWebPush,
  type VapidKeyPair,
  type WebPushUrgency,
} from "./web-push.js";

/** 推送密钥与订阅存储文件名（位于数据目录 `secrets/` 下，600 权限）。 */
export const PUSH_STORE_FILE = "push.json";

/** 同会话待批准合并窗口（技术设计 7.2：10 秒）。 */
export const DEFAULT_APPROVAL_COALESCE_MS = 10_000;

interface StoredPushSubscription {
  deviceId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  prefs: PushPreferences;
  createdAt: string;
  lastSuccessAt: string | null;
  failureCount: number;
  lastError: string | null;
}

interface StoredPushFile {
  vapid: VapidKeyPair;
  subscriptions: StoredPushSubscription[];
}

export interface PushServiceOptions {
  filePath: string;
  fetch: ProxyFetch;
  attention: Pick<AttentionService, "subscribe" | "has" | "count" | "get">;
  broker: Pick<EventBroker, "subscribeAll">;
  remoteDevices: Pick<RemoteDeviceService, "subscribeRevoked" | "list">;
  sessions: Pick<SessionRepository, "getById">;
  ownerLocale?: () => Locale;
  now?: () => number;
  /** 同会话待批准合并等待时长（毫秒），默认 10_000；测试可设短。 */
  approvalCoalesceMs?: number;
  /** 非审批事件发送前的微小延迟（毫秒），默认 0；测试可按需设定。 */
  dispatchDelayMs?: number;
  /** 只给测试用：允许 http 的本机推送端点（本机起的假推送服务）。正式环境只认 https 且拒绝 IP 字面量与 localhost。 */
  allowLoopbackHttpEndpoint?: boolean;
  log?: (line: Record<string, unknown>) => void;
}

interface PendingApprovalBatch {
  items: AttentionItemDto[];
  timer: NodeJS.Timeout;
}

/**
 * 网页推送管理与发送服务（手机端适配技术设计 7.2）：
 * - VAPID 密钥首次生成并存 `secrets/push.json`（600 权限）；
 * - 订阅按配对设备存储，跟随 `RemoteDeviceService` 撤销自动删除；
 * - 订阅 `AttentionService` 新增事件与 `EventBroker` 的 `turn.completed` 成功事件：
 *   去重、同会话 10 秒内多个待批准合并、发送前已消失不发、按设备事件开关与 `hideContent` 发送；
 * - 推送服务回 404/410 立即删订阅；网络错误、429、5xx 只累加 failureCount 并记录最近一次错误，不自动删订阅。
 */
export class PushService {
  private vapid: VapidKeyPair | null = null;
  private subscriptions = new Map<string, StoredPushSubscription>();
  /** 已发过推送的事件 ID（去重：同一事件只推一次）。 */
  private readonly pushedIds = new Set<string>();
  /** 同会话待批准合并缓冲：sessionId -> batch。 */
  private readonly approvalBatches = new Map<string, PendingApprovalBatch>();
  /** 非审批事件的待发送定时器（方便 dispose 清理）。 */
  private readonly pendingTimers = new Set<NodeJS.Timeout>();
  private readonly unsubscribes: Array<() => void> = [];
  private readonly approvalCoalesceMs: number;
  private readonly dispatchDelayMs: number;
  private closed = false;

  constructor(private readonly options: PushServiceOptions) {
    this.approvalCoalesceMs = options.approvalCoalesceMs ?? DEFAULT_APPROVAL_COALESCE_MS;
    this.dispatchDelayMs = options.dispatchDelayMs ?? 0;

    const loaded = loadPushFile(options.filePath);
    if (loaded !== null) {
      this.vapid = loaded.vapid;
      const pairedDeviceIds = new Set(options.remoteDevices.list(null).devices.map((device) => device.id));
      let removedOrphan = false;
      for (const sub of loaded.subscriptions) {
        if (pairedDeviceIds.has(sub.deviceId)) {
          this.subscriptions.set(sub.deviceId, sub);
        } else {
          removedOrphan = true;
        }
      }
      if (removedOrphan) {
        this.persist();
      }
    }

    this.unsubscribes.push(options.attention.subscribe((event) => this.onAttentionChanged(event)));
    this.unsubscribes.push(options.broker.subscribeAll((event) => this.onBrokerEvent(event)));
    this.unsubscribes.push(
      options.remoteDevices.subscribeRevoked((deviceId) => {
        if (deviceId === null) {
          this.clearAllSubscriptions();
        } else {
          this.removeSubscription(deviceId);
        }
      }),
    );
  }

  /** 返回 VAPID 公钥（base64url）；首次调用时生成密钥对并落盘 600。 */
  vapidPublicKey(): string {
    return this.ensureVapid().publicKey;
  }

  /** 登记或更新指定远程设备的推送订阅与偏好。 */
  upsertSubscription(deviceId: string, request: UpsertPushSubscriptionRequest): PushSubscriptionResponse {
    validateEndpoint(request.endpoint, this.options.allowLoopbackHttpEndpoint === true);
    if (
      request.keys === null ||
      typeof request.keys !== "object" ||
      !isValidUncompressedP256PublicKey(request.keys.p256dh) ||
      !isValidAuthSecret(request.keys.auth)
    ) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.pushInvalidKeys);
    }

    this.ensureVapid();
    const existing = this.subscriptions.get(deviceId);
    const basePrefs = existing?.prefs ?? defaultPushPreferences();
    const prefs = mergePreferences(basePrefs, request.prefs);
    const nowIso = new Date(this.now()).toISOString();
    const endpointChanged =
      existing === undefined ||
      existing.endpoint !== request.endpoint ||
      existing.p256dh !== request.keys.p256dh ||
      existing.auth !== request.keys.auth;

    const record: StoredPushSubscription = {
      deviceId,
      endpoint: request.endpoint,
      p256dh: request.keys.p256dh,
      auth: request.keys.auth,
      prefs,
      createdAt: existing?.createdAt ?? nowIso,
      lastSuccessAt: endpointChanged ? null : existing.lastSuccessAt,
      failureCount: endpointChanged ? 0 : existing.failureCount,
      lastError: endpointChanged ? null : existing.lastError,
    };
    this.subscriptions.set(deviceId, record);
    this.persist();
    return toSubscriptionResponse(record);
  }

  /** 删除指定设备的推送订阅。 */
  removeSubscription(deviceId: string): boolean {
    if (!this.subscriptions.delete(deviceId)) {
      return false;
    }
    this.persist();
    return true;
  }

  /** 删除全部设备的推送订阅（隧道关闭 / 解绑 / 改域名时）。 */
  clearAllSubscriptions(): void {
    if (this.subscriptions.size === 0) return;
    this.subscriptions.clear();
    this.persist();
  }

  /** 查询指定设备的当前订阅状态（供测试和内部检查）。 */
  getSubscription(deviceId: string): PushSubscriptionResponse | null {
    const record = this.subscriptions.get(deviceId);
    return record === undefined ? null : toSubscriptionResponse(record);
  }

  /** 列出当前订阅数量（供测试检查）。 */
  subscriptionCount(): number {
    return this.subscriptions.size;
  }

  /** 给指定已订阅的远程设备发一条测试推送。 */
  async sendTest(deviceId: string, locale: Locale = "zh-CN"): Promise<PushTestResponse> {
    const sub = this.subscriptions.get(deviceId);
    if (sub === undefined) {
      throw new ApiError(404, "PUSH_NOT_SUBSCRIBED", (t) => t.http.pushNotSubscribed);
    }
    const t = messagesFor(locale);
    const payload: PushNotificationPayload = {
      title: t.attention.testPushTitle,
      body: t.attention.testPushBody,
      url: "/my",
      tag: "suduo-test",
      badge: this.options.attention.count(),
    };
    const outcome = await this.deliverToSubscription(sub, payload, "normal");
    if (!outcome.ok) {
      throw new ApiError(502, "PUSH_SEND_FAILED", (messages) =>
        messages.http.pushSendFailed(outcome.detail),
      );
    }
    return { ok: true, statusCode: outcome.status };
  }

  /** 立刻冲刷当前等待中的审批合并批次（便于测试或关机前测试控制）。 */
  async flushPending(): Promise<void> {
    const sessions = [...this.approvalBatches.keys()];
    await Promise.all(sessions.map((sessionId) => this.flushApprovalBatch(sessionId)));
  }

  dispose(): void {
    this.closed = true;
    for (const unsubscribe of this.unsubscribes.splice(0)) {
      unsubscribe();
    }
    for (const batch of this.approvalBatches.values()) {
      clearTimeout(batch.timer);
    }
    this.approvalBatches.clear();
    for (const timer of this.pendingTimers) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
  }

  private onAttentionChanged(event: AttentionChangeEvent): void {
    if (this.closed) return;
    if (event.type === "removed") {
      // 失败回合被新回合清除后，下次若再次失败属于新事件，允许再次推送。
      if (event.kind === "failed_turn") {
        this.pushedIds.delete(event.id);
      }
      return;
    }

    const item = event.item;
    if (this.pushedIds.has(item.id)) return;

    if (item.kind === "approval" && item.sessionId !== undefined) {
      this.enqueueApproval(item.sessionId, item);
      return;
    }

    const timer = setTimeout(() => {
      this.pendingTimers.delete(timer);
      void this.dispatchSingleItem(item);
    }, this.dispatchDelayMs);
    timer.unref();
    this.pendingTimers.add(timer);
  }

  private enqueueApproval(sessionId: string, item: AttentionItemDto): void {
    const existing = this.approvalBatches.get(sessionId);
    if (existing !== undefined) {
      if (!existing.items.some((entry) => entry.id === item.id)) {
        existing.items.push(item);
      }
      return;
    }
    const timer = setTimeout(() => {
      void this.flushApprovalBatch(sessionId);
    }, this.approvalCoalesceMs);
    timer.unref();
    this.approvalBatches.set(sessionId, { items: [item], timer });
  }

  private async flushApprovalBatch(sessionId: string): Promise<void> {
    const batch = this.approvalBatches.get(sessionId);
    if (batch === undefined) return;
    clearTimeout(batch.timer);
    this.approvalBatches.delete(sessionId);
    if (this.closed) return;

    // 发送前过滤掉已经消失（在其他设备处理了）或已推送过的项。
    const alive: AttentionItemDto[] = [];
    for (const item of batch.items) {
      if (this.pushedIds.has(item.id)) continue;
      if (!this.options.attention.has(item.id)) continue;
      alive.push(this.options.attention.get(item.id, this.ownerLocale()) ?? item);
    }
    if (alive.length === 0) return;

    for (const item of alive) {
      this.pushedIds.add(item.id);
    }

    const badge = this.options.attention.count();
    if (alive.length === 1) {
      const only = alive[0]!;
      await this.broadcast("approval", {
        title: only.title,
        body: only.summary,
        url: only.url,
        tag: only.sessionId ?? only.id,
        badge,
      }, "high");
      return;
    }

    const t = messagesFor(this.ownerLocale());
    const session = this.options.sessions.getById(sessionId);
    const first = alive[0]!;
    await this.broadcast("approval", {
      title: t.attention.mergedApprovalsTitle(alive.length),
      body: session?.title ?? first.summary,
      url: first.url,
      tag: sessionId,
      badge,
    }, "high");
  }

  private async dispatchSingleItem(item: AttentionItemDto): Promise<void> {
    if (this.closed) return;
    if (this.pushedIds.has(item.id)) return;
    // 发送前再次确认仍在「需要我」里（防止在其他设备已处理后仍推送）。
    if (!this.options.attention.has(item.id)) return;
    const latest = this.options.attention.get(item.id, this.ownerLocale()) ?? item;
    this.pushedIds.add(latest.id);
    await this.broadcast(
      latest.kind,
      {
        title: latest.title,
        body: latest.summary,
        url: latest.url,
        tag: latest.sessionId ?? latest.roomId ?? latest.id,
        badge: this.options.attention.count(),
      },
      latest.kind === "approval" ? "high" : "normal",
    );
  }

  private onBrokerEvent(event: EventEnvelope<string, JsonValue>): void {
    if (this.closed || event.type !== "turn.completed") return;
    const payload =
      event.payload !== null && typeof event.payload === "object" && !Array.isArray(event.payload)
        ? (event.payload as Record<string, JsonValue>)
        : null;
    const turn =
      payload !== null &&
      payload["turn"] !== null &&
      typeof payload["turn"] === "object" &&
      !Array.isArray(payload["turn"])
        ? (payload["turn"] as Record<string, JsonValue>)
        : null;
    const status = typeof turn?.["status"] === "string" ? turn["status"] : null;
    // 只有正常结束才触发 session_completed（失败、中断不推）。
    if (status === "failed" || status === "interrupted") return;

    const session = this.options.sessions.getById(event.sessionId);
    if (session !== null && (session.kind === "room_task" || session.state === "archived" || session.state === "deleted")) {
      return;
    }

    const dedupeId = `session_completed:${event.eventId || `${event.sessionId}:${String(event.seq)}`}`;
    if (this.pushedIds.has(dedupeId)) return;
    this.pushedIds.add(dedupeId);

    const t = messagesFor(this.ownerLocale());
    void this.broadcast(
      "session_completed",
      {
        title: t.attention.sessionCompletedTitle,
        body: session?.title ?? t.attention.unnamedSession,
        url: `/sessions/${encodeURIComponent(event.sessionId)}`,
        tag: event.sessionId,
        badge: this.options.attention.count(),
      },
      "normal",
    );
  }

  private async broadcast(
    eventKey: PushEventKey,
    payload: PushNotificationPayload,
    urgency: WebPushUrgency,
  ): Promise<void> {
    const targets = [...this.subscriptions.values()].filter((sub) => sub.prefs.events[eventKey] === true);
    if (targets.length === 0) return;
    const t = messagesFor(this.ownerLocale());
    await Promise.allSettled(
      targets.map(async (sub) => {
        const effectivePayload: PushNotificationPayload = sub.prefs.hideContent
          ? {
              ...payload,
              title: t.attention.hiddenTitle,
              body: t.attention.hiddenBody,
              tag: "suduo",
              url: "/attention",
            }
          : payload;
        await this.deliverToSubscription(sub, effectivePayload, urgency);
      }),
    );
  }

  private async deliverToSubscription(
    sub: StoredPushSubscription,
    payload: PushNotificationPayload,
    urgency: WebPushUrgency,
  ): Promise<{ ok: true; status: number } | { ok: false; status?: number; detail: string }> {
    const vapid = this.ensureVapid();
    try {
      const result = await sendWebPush({
        fetch: this.options.fetch,
        endpoint: sub.endpoint,
        p256dh: sub.p256dh,
        auth: sub.auth,
        payload,
        vapid,
        ttlSeconds: DEFAULT_PUSH_TTL_SECONDS,
        urgency,
        nowMs: this.now(),
      });
      if (result.status >= 200 && result.status < 300) {
        const current = this.subscriptions.get(sub.deviceId);
        if (current !== undefined && current.endpoint === sub.endpoint) {
          current.failureCount = 0;
          current.lastError = null;
          current.lastSuccessAt = new Date(this.now()).toISOString();
          this.persist();
        }
        return { ok: true, status: result.status };
      }
      const detail = `HTTP ${String(result.status)}`;
      if (result.status === 404 || result.status === 410) {
        this.deleteIfSameEndpoint(sub.deviceId, sub.endpoint);
        return { ok: false, status: result.status, detail };
      }
      this.recordFailure(sub.deviceId, sub.endpoint, detail);
      return { ok: false, status: result.status, detail };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.recordFailure(sub.deviceId, sub.endpoint, detail);
      this.log({ event: "suduo.push.send_failed", deviceId: sub.deviceId, message: detail });
      return { ok: false, detail };
    }
  }

  private deleteIfSameEndpoint(deviceId: string, endpoint: string): void {
    const current = this.subscriptions.get(deviceId);
    if (current === undefined || current.endpoint !== endpoint) return;
    this.subscriptions.delete(deviceId);
    this.persist();
  }

  private recordFailure(deviceId: string, endpoint: string, errorMessage: string): void {
    const current = this.subscriptions.get(deviceId);
    if (current === undefined || current.endpoint !== endpoint) return;
    current.failureCount += 1;
    current.lastError = errorMessage;
    this.persist();
  }

  private ensureVapid(): VapidKeyPair {
    if (this.vapid === null) {
      this.vapid = generateVapidKeys();
      this.persist();
    }
    return this.vapid;
  }

  private persist(): void {
    if (this.vapid === null) return;
    const data: StoredPushFile = {
      vapid: this.vapid,
      subscriptions: [...this.subscriptions.values()],
    };
    writeSecretFile(this.options.filePath, data);
  }

  private ownerLocale(): Locale {
    return this.options.ownerLocale?.() ?? "zh-CN";
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private log(line: Record<string, unknown>): void {
    (this.options.log ?? ((value) => console.warn(JSON.stringify(value))))(line);
  }
}

function defaultPushPreferences(): PushPreferences {
  return {
    events: { ...DEFAULT_PUSH_EVENT_PREFERENCES },
    hideContent: false,
  };
}

function mergePreferences(
  base: PushPreferences,
  patch: UpsertPushSubscriptionRequest["prefs"],
): PushPreferences {
  const events: PushEventPreferences = { ...base.events };
  if (patch?.events !== undefined && patch.events !== null && typeof patch.events === "object") {
    for (const key of PUSH_EVENT_KEYS) {
      const value = patch.events[key];
      if (typeof value === "boolean") {
        events[key] = value;
      }
    }
  }
  const hideContent = typeof patch?.hideContent === "boolean" ? patch.hideContent : base.hideContent;
  return { events, hideContent };
}

function validateEndpoint(endpoint: unknown, allowLoopbackHttp: boolean): asserts endpoint is string {
  if (typeof endpoint !== "string" || endpoint.trim() === "") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.pushInvalidEndpoint);
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.pushInvalidEndpoint);
  }
  if (url.username !== "" || url.password !== "") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.pushInvalidEndpoint);
  }
  if (allowLoopbackHttp && url.protocol === "http:" && isLoopbackHostname(url.hostname)) {
    return;
  }
  // 推送端点由配对设备提供：正式环境只认 https，且拒绝 IP 字面量与 localhost，避免借本机发起 SSRF。
  if (url.protocol !== "https:" || isDisallowedPushHostname(url.hostname)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.pushInvalidEndpoint);
  }
}

function isDisallowedPushHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/u, "");
  if (normalized === "" || normalized === "localhost" || normalized.endsWith(".localhost")) {
    return true;
  }
  const unwrapped =
    normalized.startsWith("[") && normalized.endsWith("]")
      ? normalized.slice(1, -1)
      : normalized;
  return isIP(unwrapped) !== 0;
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

function toSubscriptionResponse(record: StoredPushSubscription): PushSubscriptionResponse {
  return {
    deviceId: record.deviceId,
    endpoint: record.endpoint,
    prefs: {
      events: { ...record.prefs.events },
      hideContent: record.prefs.hideContent,
    },
    createdAt: record.createdAt,
    lastSuccessAt: record.lastSuccessAt,
  };
}

function loadPushFile(filePath: string): StoredPushFile | null {
  if (!existsSync(filePath)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const vapidRaw = obj["vapid"];
  if (vapidRaw === null || typeof vapidRaw !== "object" || Array.isArray(vapidRaw)) return null;
  const vapidObj = vapidRaw as Record<string, unknown>;
  if (
    typeof vapidObj["publicKey"] !== "string" ||
    typeof vapidObj["privateKey"] !== "string" ||
    !isValidUncompressedP256PublicKey(vapidObj["publicKey"]) ||
    vapidObj["privateKey"].trim() === ""
  ) {
    return null;
  }
  const subscriptions: StoredPushSubscription[] = [];
  if (Array.isArray(obj["subscriptions"])) {
    for (const item of obj["subscriptions"]) {
      const parsed = normalizeStoredSubscription(item);
      if (parsed !== null) subscriptions.push(parsed);
    }
  }
  return {
    vapid: {
      publicKey: vapidObj["publicKey"],
      privateKey: vapidObj["privateKey"],
    },
    subscriptions,
  };
}

function normalizeStoredSubscription(value: unknown): StoredPushSubscription | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (
    typeof item["deviceId"] !== "string" ||
    item["deviceId"] === "" ||
    typeof item["endpoint"] !== "string" ||
    typeof item["p256dh"] !== "string" ||
    typeof item["auth"] !== "string" ||
    !isValidUncompressedP256PublicKey(item["p256dh"]) ||
    !isValidAuthSecret(item["auth"])
  ) {
    return null;
  }
  const prefsRaw =
    item["prefs"] !== null && typeof item["prefs"] === "object" && !Array.isArray(item["prefs"])
      ? (item["prefs"] as Record<string, unknown>)
      : null;
  const eventsRaw =
    prefsRaw !== null &&
    prefsRaw["events"] !== null &&
    typeof prefsRaw["events"] === "object" &&
    !Array.isArray(prefsRaw["events"])
      ? (prefsRaw["events"] as Record<string, unknown>)
      : null;
  const events: PushEventPreferences = { ...DEFAULT_PUSH_EVENT_PREFERENCES };
  if (eventsRaw !== null) {
    for (const key of PUSH_EVENT_KEYS) {
      if (typeof eventsRaw[key] === "boolean") {
        events[key] = eventsRaw[key];
      }
    }
  }
  return {
    deviceId: item["deviceId"],
    endpoint: item["endpoint"],
    p256dh: item["p256dh"],
    auth: item["auth"],
    prefs: {
      events,
      hideContent: prefsRaw?.["hideContent"] === true,
    },
    createdAt: typeof item["createdAt"] === "string" ? item["createdAt"] : new Date(0).toISOString(),
    lastSuccessAt: typeof item["lastSuccessAt"] === "string" ? item["lastSuccessAt"] : null,
    failureCount:
      typeof item["failureCount"] === "number" && Number.isFinite(item["failureCount"]) && item["failureCount"] >= 0
        ? Math.floor(item["failureCount"])
        : 0,
    lastError: typeof item["lastError"] === "string" ? item["lastError"] : null,
  };
}
