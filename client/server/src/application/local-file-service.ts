import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { ExistingFilesResponse, FileContentDto } from "@suduo/client-contracts";
import { openWithSystemApp, safeOpenMode } from "../infrastructure/platform/system-open.js";
import { ApiError, errorTextOf } from "./api-error.js";
import { rawMediaTypeFor, readFileContent, sortExisting } from "./workspace-service.js";

/**
 * 项目外的路径（会话回答里生成文件与项目外路径可点击）：确认存在、只读预览、在文件管理器里显示。
 * 不提供用默认应用 / 编辑器 / 终端打开（R3）：防止点到程序、脚本就直接运行。
 * 路径是绝对路径或 `~/` 开头；不限目录（用户确认「所有目录都能点，但只读」）。
 */
export class LocalFileService {
  constructor(
    /** 仅供测试替换；默认为当前用户主目录。 */
    private readonly homeDirectory: () => string = homedir,
    /** 仅供测试替换；默认交给系统文件管理器。 */
    private readonly openInSystem: typeof openWithSystemApp = openWithSystemApp,
  ) {}

  /**
   * 批量确认存在：普通文件进 files，目录进 directories，原样返回请求里的写法；其余（含写法不对）算不存在。
   * 网络挂载（`/net/…`、`/Network/…`、Windows 的 `\\服务器\…`）直接算不存在：渲染回答就会触发确认，
   * 不该因此连外部主机或被挂死的网络卷拖住。
   */
  async existing(paths: readonly string[]): Promise<ExistingFilesResponse> {
    return sortExisting(paths, async (path) => {
      if (isNetworkPath(path)) throw new Error("network path");
      const absolutePath = this.absolute(path);
      if (isNetworkPath(absolutePath)) throw new Error("network path");
      return stat(absolutePath);
    });
  }

  /** 预览面板用；回给界面的 path 是展开后的绝对路径（`~/a` → `/Users/x/a`）。 */
  async readContent(path: string): Promise<FileContentDto> {
    const absolutePath = await this.requireFile(path);
    return readFileContent(absolutePath, absolutePath, localRawFileUrl(absolutePath));
  }

  /** 供 raw 流端点使用（图片、PDF、表格预览）。 */
  async resolveRawFile(path: string): Promise<{ absolutePath: string; mediaType: string; size: number }> {
    const absolutePath = await this.requireFile(path);
    const info = await stat(absolutePath);
    return { absolutePath, mediaType: rawMediaTypeFor(absolutePath), size: info.size };
  }

  /** 在文件管理器里显示：普通目录直接打开，文件与程序包只定位（R4）；按真实路径判断，符号链接绕不过。 */
  async reveal(path: string): Promise<void> {
    const realPath = await realpath(this.absolute(path)).catch((cause: unknown) => {
      throw new ApiError(404, "NOT_FOUND", (t) => t.workspace.path.notFound, { path }, { cause });
    });
    const info = await stat(realPath);
    const mode = await safeOpenMode(realPath, info.isDirectory() ? "open" : "reveal");
    try {
      await this.openInSystem(realPath, mode);
    } catch (cause) {
      throw new ApiError(
        400,
        "VALIDATION_ERROR",
        cause instanceof Error ? errorTextOf(cause) : (t) => t.workspace.files.openFailed,
      );
    }
  }

  private async requireFile(path: string): Promise<string> {
    const absolutePath = this.absolute(path);
    // 与 existing() 一致：拒绝网络挂载路径（/net、/Network、UNC），避免触发外部连接或被挂死网络卷拖住。
    if (isNetworkPath(path) || isNetworkPath(absolutePath)) {
      throw new ApiError(
        403,
        "LOCAL_PATH_PERMISSION_DENIED",
        (t) => t.workspace.localDirectory.permissionDenied,
        { path },
      );
    }
    const info = await stat(absolutePath).catch((cause: unknown) => {
      throw new ApiError(404, "NOT_FOUND", (t) => t.workspace.path.notFound, { path }, { cause });
    });
    if (!info.isFile()) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.workspace.path.notFile);
    }
    // 项目外常有读不了的文件（别的用户的、系统受保护的）：说清楚是权限，而不是读的时候报 500。
    await access(absolutePath, constants.R_OK).catch((cause: unknown) => {
      throw new ApiError(
        403,
        "LOCAL_PATH_PERMISSION_DENIED",
        (t) => t.workspace.localDirectory.permissionDenied,
        { path },
        { cause },
      );
    });
    return absolutePath;
  }

  /** `~/` 展开成主目录，其余必须是绝对路径；`resolve` 折叠 `.` 与 `..`。 */
  private absolute(path: string): string {
    if (typeof path !== "string" || path.includes("\0")) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.workspace.path.localAbsoluteRequired);
    }
    if (path.startsWith("~/") || path.startsWith("~\\")) {
      return resolve(this.homeDirectory(), path.slice(2));
    }
    if (!isAbsolute(path)) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.workspace.path.localAbsoluteRequired);
    }
    return resolve(path);
  }
}

function isNetworkPath(absolutePath: string): boolean {
  return /^(?:\/net|\/Network)(?:\/|$)/.test(absolutePath) || /^[\\/]{2}/.test(absolutePath);
}

function localRawFileUrl(absolutePath: string): string {
  return `/api/v2/local/files/raw?path=${encodeURIComponent(absolutePath)}`;
}
