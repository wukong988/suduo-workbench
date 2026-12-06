import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RemoteAccessInstallFailure } from "@suduo/client-contracts";
import type { ProxyFetch } from "../../infrastructure/http/proxy-fetch.js";

/** Cloudflare 官方发布页（GitHub Releases）的「最新版本」接口。 */
export const CLOUDFLARED_LATEST_RELEASE_URL = "https://api.github.com/repos/cloudflare/cloudflared/releases/latest";
/** SuDuo 装的 cloudflared 在数据目录里的文件名。 */
export const MANAGED_CLOUDFLARED_NAME = "cloudflared";

const EXTRACT_TIMEOUT_MS = 60_000;

/** 一键安装失败：带上原因，界面按原因写说明。 */
export class CloudflaredInstallError extends Error {
  constructor(
    readonly reason: RemoteAccessInstallFailure,
    detail: string,
  ) {
    super(detail);
    this.name = "CloudflaredInstallError";
  }
}

/** 这台机器该下哪个发布文件；没有对应的官方单文件发布时为 null。 */
export function cloudflaredAssetName(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === "darwin") {
    if (arch === "arm64") return "cloudflared-darwin-arm64.tgz";
    if (arch === "x64") return "cloudflared-darwin-amd64.tgz";
    return null;
  }
  if (platform === "linux") {
    if (arch === "x64") return "cloudflared-linux-amd64";
    if (arch === "arm64") return "cloudflared-linux-arm64";
    return null;
  }
  return null;
}

interface ReleaseAsset {
  name: string;
  url: string;
  sha256: string;
}

/**
 * 从发布信息里取这个文件的下载地址与 SHA256。
 * 只认 GitHub 给每个附件算的 digest：发布说明正文里贴的校验值实测和附件对不上（2026-12-05 的 2026.12.0），不用它。
 */
export function pickReleaseAsset(release: unknown, assetName: string): ReleaseAsset | "missing" | "no_checksum" {
  const assets = (release as { assets?: unknown }).assets;
  if (!Array.isArray(assets)) return "missing";
  const asset = assets.find((item): item is Record<string, unknown> => {
    return item !== null && typeof item === "object" && (item as Record<string, unknown>)["name"] === assetName;
  });
  if (asset === undefined || typeof asset["browser_download_url"] !== "string") return "missing";
  const digest = asset["digest"];
  const match = typeof digest === "string" ? /^sha256:([0-9a-f]{64})$/i.exec(digest) : null;
  if (match?.[1] === undefined) return "no_checksum";
  return { name: assetName, url: asset["browser_download_url"], sha256: match[1].toLowerCase() };
}

export interface InstallCloudflaredInput {
  /** 装到这个目录（SuDuo 数据目录下的 tools/cloudflared）。 */
  installDir: string;
  /** 走「网络代理」设置的出网 fetch。 */
  fetch: ProxyFetch;
  platform?: NodeJS.Platform;
  arch?: string;
  /** 解压 .tgz（测试可替换）。 */
  extract?: (archivePath: string, targetDir: string) => Promise<void>;
}

/**
 * 下载官方 cloudflared 最新版：取发布信息 → 下载对应文件 → 按附件 SHA256 核对 → 解出可执行文件 →
 * 先写临时目录再整体换上，返回装好的路径与发布版本号。核对不上就不装（下载的东西不能确认是官方原样，不往本机放可执行文件）。
 */
export async function installCloudflared(input: InstallCloudflaredInput): Promise<{ path: string; tag: string | null }> {
  const assetName = cloudflaredAssetName(input.platform ?? process.platform, input.arch ?? process.arch);
  if (assetName === null) {
    throw new CloudflaredInstallError("unsupported_platform", `${input.platform ?? process.platform}/${input.arch ?? process.arch}`);
  }

  let release: unknown;
  try {
    const response = await input.fetch(CLOUDFLARED_LATEST_RELEASE_URL, {
      headers: { accept: "application/vnd.github+json", "user-agent": "SuDuo" },
      redirect: "follow",
    });
    if (response.status !== 200) throw new Error(`GitHub ${String(response.status)}`);
    release = JSON.parse(await response.text()) as unknown;
  } catch (cause) {
    throw new CloudflaredInstallError("network", errorText(cause));
  }
  const asset = pickReleaseAsset(release, assetName);
  if (asset === "missing") throw new CloudflaredInstallError("unsupported_platform", assetName);
  if (asset === "no_checksum") throw new CloudflaredInstallError("no_checksum", assetName);
  const tagValue = (release as { tag_name?: unknown }).tag_name;
  const tag = typeof tagValue === "string" ? tagValue : null;

  let bytes: Buffer;
  try {
    const response = await input.fetch(asset.url, { headers: { "user-agent": "SuDuo" }, redirect: "follow" });
    if (response.status !== 200) throw new Error(`${asset.name} ${String(response.status)}`);
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (cause) {
    throw new CloudflaredInstallError("network", errorText(cause));
  }
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== asset.sha256) {
    throw new CloudflaredInstallError("checksum_mismatch", `${asset.name}: ${actual} ≠ ${asset.sha256}`);
  }

  await mkdir(input.installDir, { recursive: true });
  const staging = join(input.installDir, `.staging-${randomBytes(4).toString("hex")}`);
  await mkdir(staging, { recursive: true });
  try {
    const staged = join(staging, MANAGED_CLOUDFLARED_NAME);
    if (asset.name.endsWith(".tgz")) {
      const archive = join(staging, asset.name);
      await writeFile(archive, bytes);
      try {
        await (input.extract ?? extractTgz)(archive, staging);
      } catch (cause) {
        throw new CloudflaredInstallError("extract_failed", errorText(cause));
      }
    } else {
      await writeFile(staged, bytes);
    }
    try {
      await chmod(staged, 0o755);
    } catch (cause) {
      throw new CloudflaredInstallError("extract_failed", errorText(cause));
    }
    const target = join(input.installDir, MANAGED_CLOUDFLARED_NAME);
    await rename(staged, target);
    return { path: target, tag };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** 用系统 tar 解出包里的 cloudflared（macOS 与 Linux 都自带 tar）。 */
function extractTgz(archivePath: string, targetDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      "tar",
      ["-xzf", archivePath, "-C", targetDir, MANAGED_CLOUDFLARED_NAME],
      { timeout: EXTRACT_TIMEOUT_MS },
      (error, _stdout, stderr) => {
        if (error === null) resolve();
        else reject(new Error(stderr.trim() || error.message));
      },
    );
  });
}

function errorText(cause: unknown): string {
  if (cause instanceof Error) {
    const inner = (cause as { cause?: unknown }).cause;
    return inner instanceof Error ? `${cause.message}: ${inner.message}` : cause.message;
  }
  return String(cause);
}
