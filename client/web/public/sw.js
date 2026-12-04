/* global self */
// SuDuo Service Worker（手机端适配技术设计 §7.3）：
// 只处理网页推送与通知点击直达，不做任何缓存、不拦截 fetch。

const PUSH_ICON = "/icons/icon-192.png";
const FALLBACK_TITLE = "SuDuo";
const FALLBACK_BODY = "有新的消息需要你处理";
const FALLBACK_URL = "/attention";
const NAVIGATE_MESSAGE_TYPE = "suduo:navigate";

function hasUnsafeUrlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) {
      return true;
    }
  }
  return false;
}

function safeUrlPath(raw) {
  if (typeof raw !== "string") return FALLBACK_URL;
  const trimmed = raw.trim();
  if (trimmed === "" || hasUnsafeUrlChar(trimmed)) return FALLBACK_URL;
  const origin = self.location?.origin;
  if (typeof origin !== "string" || origin === "" || origin === "null") {
    return FALLBACK_URL;
  }
  try {
    const parsed = new URL(trimmed, origin);
    if (parsed.origin !== origin) return FALLBACK_URL;
    const normalized = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    if (!normalized.startsWith("/") || normalized.startsWith("//")) {
      return FALLBACK_URL;
    }
    return normalized;
  } catch {
    return FALLBACK_URL;
  }
}

function parsePushPayload(data) {
  if (!data || typeof data.json !== "function") {
    return {
      title: FALLBACK_TITLE,
      body: FALLBACK_BODY,
      url: FALLBACK_URL,
      tag: undefined,
      badge: undefined,
    };
  }
  try {
    const parsed = data.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        title: FALLBACK_TITLE,
        body: FALLBACK_BODY,
        url: FALLBACK_URL,
        tag: undefined,
        badge: undefined,
      };
    }
    const title =
      typeof parsed.title === "string" && parsed.title.trim() !== ""
        ? parsed.title
        : FALLBACK_TITLE;
    const body = typeof parsed.body === "string" ? parsed.body : "";
    const url = safeUrlPath(parsed.url);
    const tag = typeof parsed.tag === "string" && parsed.tag !== "" ? parsed.tag : undefined;
    const badge =
      typeof parsed.badge === "number" && Number.isFinite(parsed.badge) ? parsed.badge : undefined;
    return { title, body, url, tag, badge };
  } catch {
    // iOS 要求收到 push 事件必须显示一条通知，否则系统会撤销推送权限。
    return {
      title: FALLBACK_TITLE,
      body: FALLBACK_BODY,
      url: FALLBACK_URL,
      tag: undefined,
      badge: undefined,
    };
  }
}

function applyBadge(badge) {
  if (typeof badge !== "number" || !Number.isFinite(badge)) return Promise.resolve();
  const nav = typeof self.navigator === "object" && self.navigator !== null ? self.navigator : null;
  if (!nav) return Promise.resolve();
  try {
    if (badge > 0 && typeof nav.setAppBadge === "function") {
      return Promise.resolve(nav.setAppBadge(badge)).catch(() => undefined);
    }
    if (badge <= 0) {
      if (typeof nav.clearAppBadge === "function") {
        return Promise.resolve(nav.clearAppBadge()).catch(() => undefined);
      }
      if (typeof nav.setAppBadge === "function") {
        return Promise.resolve(nav.setAppBadge(0)).catch(() => undefined);
      }
    }
  } catch {
    // 部分平台不支持或拒绝设置角标，静默跳过。
  }
  return Promise.resolve();
}

function handlePush(event) {
  const payload = parsePushPayload(event.data);
  const options = {
    body: payload.body,
    data: { url: payload.url },
    icon: PUSH_ICON,
    badge: PUSH_ICON,
  };
  if (payload.tag !== undefined) {
    options.tag = payload.tag;
  }
  const tasks = [
    self.registration.showNotification(payload.title, options),
    applyBadge(payload.badge),
  ];
  event.waitUntil(Promise.all(tasks));
}

function isSameOrigin(clientUrl) {
  try {
    return new URL(clientUrl).origin === self.location.origin;
  } catch {
    return false;
  }
}

async function openOrFocusTarget(url) {
  const clientsList = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  const sameOriginClients = clientsList.filter((client) => isSameOrigin(client.url));
  const preferred =
    sameOriginClients.find((client) => client.focused || client.visibilityState === "visible") ??
    sameOriginClients[0] ??
    null;

  if (preferred) {
    if (typeof preferred.focus === "function") {
      try {
        await preferred.focus();
      } catch {
        // 某些浏览器在后台聚焦受限时仍继续尝试跳转。
      }
    }
    if (typeof preferred.postMessage === "function") {
      preferred.postMessage({ type: NAVIGATE_MESSAGE_TYPE, url });
      return;
    }
    if (typeof preferred.navigate === "function") {
      await preferred.navigate(url);
      return;
    }
  }

  if (typeof self.clients.openWindow === "function") {
    await self.clients.openWindow(url);
  }
}

function handleNotificationClick(event) {
  if (event.notification && typeof event.notification.close === "function") {
    event.notification.close();
  }
  const url = safeUrlPath(event.notification?.data?.url);
  event.waitUntil(openOrFocusTarget(url));
}

self.addEventListener("install", () => {
  if (typeof self.skipWaiting === "function") {
    void self.skipWaiting();
  }
});

self.addEventListener("activate", (event) => {
  if (self.clients && typeof self.clients.claim === "function") {
    event.waitUntil(self.clients.claim());
  }
});

self.addEventListener("push", handlePush);
self.addEventListener("notificationclick", handleNotificationClick);
