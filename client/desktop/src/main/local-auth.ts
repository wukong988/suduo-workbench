import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  LOCAL_API_KEY_FILE,
  LOCAL_AUTH_LAUNCH_CODES_PATH,
  localAuthLaunchPath,
  type LocalAuthLaunchCodeResponse,
} from "@suduo/client-contracts";

/**
 * 本机接口凭口令（ADR-0026，技术设计 4.9 H2）：本机服务每次启动把口令写进数据目录 `secrets/local-api.key`。
 * 外壳读它：调接口（活动、关闭、自检）带 `Authorization: Bearer`；打开窗口、在浏览器里打开时先换一次性启动码，
 * 打开 `/auth/launch?code=…`，本机服务发会话 Cookie 后跳回页面。
 */

/** 数据目录里的口令；没有（服务还没起来、旧版本的服务）为 null。 */
export function readLocalApiKey(dataDir: string): string | null {
  try {
    const key = readFileSync(join(dataDir, "secrets", LOCAL_API_KEY_FILE), "utf8").trim();
    return key === "" ? null : key;
  } catch {
    return null;
  }
}

/** 调本机接口的口令请求头；读不到口令时为空（旧版本的服务不要口令）。 */
export function localAuthHeaders(dataDir: string): Record<string, string> {
  const key = readLocalApiKey(dataDir);
  return key === null ? {} : { Authorization: `Bearer ${key}` };
}

/**
 * 换一次性启动码，返回带着它的完整地址（打开后跳到 next，默认首页）。读不到口令或换不到（旧版本的服务）时返回 null，
 * 调用方退回直接打开（旧服务本来就不要口令；新服务会显示「请从启动入口打开」）。
 */
export async function launchUrl(baseUrl: string, dataDir: string, next?: string): Promise<string | null> {
  const key = readLocalApiKey(dataDir);
  if (key === null) return null;
  try {
    const response = await fetch(new URL(LOCAL_AUTH_LAUNCH_CODES_PATH, baseUrl), {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, Origin: new URL(baseUrl).origin },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as Partial<LocalAuthLaunchCodeResponse>;
    if (typeof body.code !== "string" || body.code === "") return null;
    return new URL(localAuthLaunchPath(body.code, next), baseUrl).toString();
  } catch {
    return null;
  }
}

/** 本机地址里的页面部分（路径、查询、锚点），作为启动链接跳回去的 next。 */
export function appPathOf(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return "/";
  }
}
