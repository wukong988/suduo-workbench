/**
 * 本机接口凭口令访问（ADR-0026 第 2 条，技术设计 4.9 H2）。
 *
 * - 本机服务每次启动生成口令，写在数据目录 `secrets/local-api.key`（600）；脚本带 `Authorization: Bearer <口令>`。
 * - 启动器（桌面外壳、`pnpm start`、gate、开发脚本）用口令换一次性启动码（60 秒、用一次），打开 `/auth/launch?code=…`，
 *   本机服务发会话 Cookie（HttpOnly、SameSite=Strict、不设过期）并跳回原页面；之后页面的请求、实时事件、图片、下载都自动带上。
 * - 没口令时 `/api/*` 与 `/doctor` 回 401 `LOCAL_AUTH_REQUIRED`；`/healthz`、静态页面、`/auth/launch`、口令状态不要口令；`/mcp` 仍用会话令牌。
 */

/** 口令文件名（在数据目录的 `secrets/` 下）。 */
export const LOCAL_API_KEY_FILE = "local-api.key";

/** 用口令换一次性启动码：`POST`，只认 `Authorization: Bearer <口令>`，回 `LocalAuthLaunchCodeResponse`。 */
export const LOCAL_AUTH_LAUNCH_CODES_PATH = "/api/v1/local-auth/launch-codes";

/** 当前请求是否已通过口令（不要口令）：实时事件连不上时页面用它判断是不是口令的问题。 */
export const LOCAL_AUTH_STATUS_PATH = "/api/v1/local-auth/status";

/** 启动链接：`GET /auth/launch?code=<启动码>&next=<本站相对路径>`，换成会话 Cookie 后跳到 next（默认 `/`）。 */
export const LOCAL_AUTH_LAUNCH_PATH = "/auth/launch";

/** 会话 Cookie 名的前缀：后面接端口（浏览器的 Cookie 不分端口，同一台电脑上几个本机服务各用各的）。 */
export const LOCAL_AUTH_COOKIE_PREFIX = "suduo_session_";

/** 启动码的有效期。 */
export const LOCAL_AUTH_LAUNCH_CODE_TTL_MS = 60_000;

export interface LocalAuthLaunchCodeResponse {
  code: string;
  expiresInMs: number;
}

export interface LocalAuthStatusResponse {
  authenticated: boolean;
}

/** 端口对应的会话 Cookie 名。 */
export function localAuthCookieName(port: number | string): string {
  return LOCAL_AUTH_COOKIE_PREFIX + String(port);
}

/** 启动链接（相对路径）。next 只能是本站相对路径，不合规时不带（本机服务也会再核一遍）。 */
export function localAuthLaunchPath(code: string, next?: string): string {
  const query = new URLSearchParams({ code });
  if (next !== undefined && isLocalAuthNextPath(next) && next !== "/") query.set("next", next);
  return `${LOCAL_AUTH_LAUNCH_PATH}?${query.toString()}`;
}

/**
 * 启动链接跳回去的地址只认本站相对路径：以单个 `/` 开头，不是 `//`（协议相对地址）也不是 `/\`（部分浏览器当成 `//`），
 * 不含控制字符。
 */
export function isLocalAuthNextPath(next: string): boolean {
  if (!next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return false;
  // 控制字符（含换行、制表）：浏览器解析时会被去掉，可能拼出别的地址。
  for (let index = 0; index < next.length; index += 1) {
    const code = next.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return !next.includes("\\");
}

/**
 * 启动链接实际跳回的地址：先按规则校验，再规范化（非 ASCII、空格等转成百分号编码，响应头里放得下），规范化后仍须是本站相对路径；
 * 不合规、处理不了的一律跳回 `/`。
 */
export function normalizeLocalAuthNextPath(next: string | undefined): string {
  if (next === undefined || !isLocalAuthNextPath(next)) return "/";
  const base = "http://suduo.invalid";
  let url: URL;
  try {
    url = new URL(next, base);
  } catch {
    return "/";
  }
  if (url.origin !== base) return "/";
  const normalized = url.pathname + url.search + url.hash;
  return isLocalAuthNextPath(normalized) && /^[\x21-\x7e]+$/.test(normalized) ? normalized : "/";
}
