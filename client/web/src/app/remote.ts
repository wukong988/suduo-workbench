const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** 远程访问（经 Cloudflare 隧道）时的单文件上传上限：100 MB。 */
export const REMOTE_UPLOAD_LIMIT_BYTES = 100 * 1024 * 1024;

/**
 * 当前页面是不是远程访问（例如经 Cloudflare 隧道打开 https://su.suduo.dev）：
 * location.hostname 不是 127.0.0.1 / localhost / [::1] / ::1 即为远程。
 * 不做全局 context，用到的地方直接调。
 */
export function isRemote(): boolean {
  if (typeof window === "undefined" || typeof window.location === "undefined") return false;
  const host = window.location.hostname.toLowerCase();
  if (host === "") return false;
  return !LOCAL_HOSTS.has(host);
}

/** 从浏览器 User-Agent 推导默认设备名（如 `iPhone · Safari`），供远程登录表单预填。 */
export function guessBrowserDeviceName(
  userAgent: string = typeof navigator === "undefined" ? "" : navigator.userAgent,
  maxTouchPoints: number = typeof navigator === "undefined" ? 0 : navigator.maxTouchPoints ?? 0,
): string {
  const ua = userAgent.trim();
  if (ua === "") return "";
  const platform = detectClientPlatform(ua, maxTouchPoints);
  const browser = detectClientBrowser(ua);
  if (platform !== null && browser !== null) return `${platform} · ${browser}`;
  return platform ?? browser ?? "";
}

function detectClientPlatform(ua: string, maxTouchPoints: number): string | null {
  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && (maxTouchPoints > 1 || /Mobile\//i.test(ua) || /Touch/i.test(ua)))) {
    return "iPad";
  }
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/Android/i.test(ua)) return "Android";
  if (/Windows/i.test(ua)) return "Windows";
  if (/Macintosh|Mac OS X|MacIntel/i.test(ua)) return "Mac";
  if (/Linux|X11/i.test(ua)) return "Linux";
  return null;
}

function detectClientBrowser(ua: string): string | null {
  if (/Edg\/|EdgA\/|EdgiOS\/|Edge\//i.test(ua)) return "Edge";
  if (/Firefox\/|FxiOS\//i.test(ua)) return "Firefox";
  if (/Chrome\/|CriOS\/|Chromium\//i.test(ua)) return "Chrome";
  if (/Safari\//i.test(ua)) return "Safari";
  return null;
}
