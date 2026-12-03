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
