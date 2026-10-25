import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext } from "playwright";
import {
  LOCAL_API_KEY_FILE,
  LOCAL_AUTH_LAUNCH_CODES_PATH,
  localAuthCookieName,
  localAuthLaunchPath,
  type LocalAuthLaunchCodeResponse,
} from "@suduo/client-contracts";

/**
 * gate 与开发脚本调本机接口（ADR-0026）：本机服务每次启动把口令写进数据目录 `secrets/local-api.key`；
 * 脚本直接带 `Authorization: Bearer <口令>`，浏览器先走一次性启动链接拿会话 Cookie。
 */

export function localApiKeyFile(dataDir: string): string {
  return join(dataDir, "secrets", LOCAL_API_KEY_FILE);
}

/** 读口令；读不到时抛错（服务还没写、数据目录不对）。 */
export function readLocalApiKey(dataDir: string): string {
  const key = readFileSync(localApiKeyFile(dataDir), "utf8").trim();
  if (key === "") throw new Error("empty local API key: " + localApiKeyFile(dataDir));
  return key;
}

/** 读得到就给口令请求头，读不到给空（服务还在启动）。 */
export function localAuthHeaders(dataDir: string): Record<string, string> {
  try {
    return { Authorization: `Bearer ${readLocalApiKey(dataDir)}` };
  } catch {
    return {};
  }
}

/** 换一次性启动码，返回完整的启动链接（打开后跳到 next）。 */
export async function launchUrl(baseUrl: string, dataDir: string, next?: string): Promise<string> {
  const origin = new URL(baseUrl).origin;
  const response = await fetch(origin + LOCAL_AUTH_LAUNCH_CODES_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${readLocalApiKey(dataDir)}`, Origin: origin },
  });
  if (!response.ok) throw new Error(`launch code request failed: HTTP ${String(response.status)} ${await response.text()}`);
  const body = (await response.json()) as LocalAuthLaunchCodeResponse;
  return origin + localAuthLaunchPath(body.code, next);
}

/**
 * 让浏览器上下文拿到会话 Cookie：开一个临时页面走一遍启动链接（同一上下文里的页面共用 Cookie，之后各步骤的 page.goto 与
 * page.evaluate 里的 fetch 都自动带上）。
 */
export async function authenticateBrowserContext(context: BrowserContext, baseUrl: string, dataDir: string): Promise<void> {
  const page = await context.newPage();
  try {
    await page.goto(await launchUrl(baseUrl, dataDir), { waitUntil: "domcontentloaded" });
  } finally {
    await page.close();
  }
  const port = new URL(baseUrl).port;
  const cookies = await context.cookies(baseUrl);
  if (!cookies.some((cookie) => cookie.name === localAuthCookieName(port) && cookie.httpOnly)) {
    throw new Error("the launch link did not set the local session cookie");
  }
}
