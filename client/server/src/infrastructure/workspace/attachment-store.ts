import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { AttachmentDto } from "@suduo/client-contracts";
import { ApiError } from "../../application/api-error.js";
import { guardWritableDirectory } from "./path-guard.js";
import { ensureSuDuoDir } from "./suduo-dir.js";

export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
/** HTTP 路由请求体上限（略大于 50 MiB，兼顾二进制流与较小文件的 JSON Base64 回退）。 */
export const ATTACHMENT_BODY_LIMIT = 52 * 1024 * 1024;

const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

const BLOCKED_EXTENSIONS = new Set([
  ".exe",
  ".dll",
  ".msi",
  ".scr",
  ".com",
  ".bat",
  ".cmd",
  ".pif",
  ".dmg",
  ".pkg",
  ".app",
]);

export const ATTACHMENT_EXTENSION_MEDIA_TYPES: Readonly<Record<string, string>> = {
  // 图片
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  // 文档与表格
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".rtf": "application/rtf",
  // 纯文本、数据与配置
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".ndjson": "application/x-ndjson",
  ".har": "application/json",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".toml": "text/plain",
  ".ini": "text/plain",
  ".cfg": "text/plain",
  ".conf": "text/plain",
  ".properties": "text/plain",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  // 代码、脚本与补丁
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".mts": "text/typescript",
  ".cts": "text/typescript",
  ".js": "text/javascript",
  ".jsx": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".py": "text/plain",
  ".go": "text/plain",
  ".rs": "text/plain",
  ".java": "text/plain",
  ".kt": "text/plain",
  ".kts": "text/plain",
  ".swift": "text/plain",
  ".c": "text/plain",
  ".cpp": "text/plain",
  ".cc": "text/plain",
  ".cxx": "text/plain",
  ".h": "text/plain",
  ".hpp": "text/plain",
  ".cs": "text/plain",
  ".php": "text/plain",
  ".rb": "text/plain",
  ".lua": "text/plain",
  ".r": "text/plain",
  ".scala": "text/plain",
  ".dart": "text/plain",
  ".vue": "text/plain",
  ".svelte": "text/plain",
  ".astro": "text/plain",
  ".css": "text/css",
  ".scss": "text/plain",
  ".less": "text/plain",
  ".sql": "text/plain",
  ".sh": "text/plain",
  ".bash": "text/plain",
  ".zsh": "text/plain",
  ".ps1": "text/plain",
  ".dockerfile": "text/plain",
  ".cmake": "text/plain",
  ".gradle": "text/plain",
  ".patch": "text/plain",
  ".diff": "text/plain",
  ".proto": "text/plain",
  ".graphql": "text/plain",
  ".gql": "text/plain",
  // 压缩包与音视频
  ".zip": "application/zip",
  ".rar": "application/vnd.rar",
  ".7z": "application/x-7z-compressed",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".bz2": "application/x-bzip2",
  ".xz": "application/x-xz",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".m4v": "video/x-m4v",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

const MEDIA_TYPE_FALLBACK_EXTENSION: Readonly<Record<string, string>> = {
  ...IMAGE_EXTENSIONS,
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "application/json": ".json",
  "application/zip": ".zip",
};

export async function saveImageAttachment(input: {
  projectId: string;
  projectRoot: string;
  mediaType: string;
  dataBase64: string;
}): Promise<AttachmentDto> {
  if (!IMAGE_EXTENSIONS[input.mediaType]) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.workspace.attachment.typeUnsupported);
  }
  return saveAttachment(input);
}

export async function saveAttachment(input: {
  projectId: string;
  projectRoot: string;
  mediaType: string;
  dataBase64?: string;
  bytes?: Buffer;
  fileName?: string;
}): Promise<AttachmentDto> {
  const bytes = input.bytes ?? decodeBase64(input.dataBase64 ?? "");
  if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_BYTES) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.workspace.attachment.sizeInvalid);
  }

  const rawType = normalizeMediaType(input.mediaType);
  const hasFileName = typeof input.fileName === "string" && input.fileName.trim() !== "";

  if (!hasFileName) {
    const extension = MEDIA_TYPE_FALLBACK_EXTENSION[rawType];
    if (!extension) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.workspace.attachment.typeUnsupported);
    }
    if (IMAGE_EXTENSIONS[rawType]) {
      assertImageMagic(rawType, bytes);
    }
    const directory = await guardWritableDirectory(input.projectRoot, ".suduo/attachments");
    await ensureSuDuoDir(directory.root);
    await mkdir(directory.absolutePath, { recursive: true, mode: 0o700 });
    const id = randomUUID() + extension;
    await writeFile(directory.absolutePath + "/" + id, bytes, { flag: "wx", mode: 0o600 });
    return {
      id,
      projectId: input.projectId,
      relativePath: ".suduo/attachments/" + id,
      mediaType: rawType,
      size: bytes.length,
      fileName: id,
      kind: rawType.startsWith("image/") ? "image" : "file",
    };
  }

  const safeName = sanitizeAttachmentFileName(input.fileName!);
  const extension = extname(safeName).toLowerCase();
  if (BLOCKED_EXTENSIONS.has(extension)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.workspace.attachment.typeUnsupported);
  }
  const mappedMediaType = ATTACHMENT_EXTENSION_MEDIA_TYPES[extension];
  const effectiveMediaType =
    mappedMediaType ??
    (IMAGE_EXTENSIONS[rawType] !== undefined
      ? rawType
      : !looksBinarySample(bytes)
        ? "text/plain"
        : null);
  if (effectiveMediaType === null) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.workspace.attachment.typeUnsupported);
  }
  const finalName =
    extension === "" && IMAGE_EXTENSIONS[effectiveMediaType] !== undefined
      ? safeName + IMAGE_EXTENSIONS[effectiveMediaType]!
      : safeName;
  if (IMAGE_EXTENSIONS[effectiveMediaType]) {
    assertImageMagic(effectiveMediaType, bytes);
  }

  const directory = await guardWritableDirectory(input.projectRoot, ".suduo/attachments");
  await ensureSuDuoDir(directory.root);
  const bucket = randomUUID();
  const bucketDir = directory.absolutePath + "/" + bucket;
  await mkdir(bucketDir, { recursive: true, mode: 0o700 });
  const id = `${bucket}/${finalName}`;
  await writeFile(bucketDir + "/" + finalName, bytes, { flag: "wx", mode: 0o600 });
  return {
    id,
    projectId: input.projectId,
    relativePath: ".suduo/attachments/" + id,
    mediaType: effectiveMediaType,
    size: bytes.length,
    fileName: finalName,
    kind: effectiveMediaType.startsWith("image/") && effectiveMediaType !== "image/svg+xml" && effectiveMediaType !== "image/heic"
      ? "image"
      : "file",
  };
}

export function attachmentMediaTypeForPath(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return ATTACHMENT_EXTENSION_MEDIA_TYPES[ext] ?? "application/octet-stream";
}

export function sanitizeAttachmentFileName(raw: string): string {
  const leaf = basename(raw.replaceAll("\\", "/")).normalize("NFC");
  const cleaned = Array.from(leaf)
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code > 31 && code !== 127;
    })
    .join("")
    .replace(/[/:*?"<>|\\]/gu, "_")
    .trim();
  const truncated = Array.from(cleaned).slice(0, 160).join("");
  if (!truncated || truncated === "." || truncated === "..") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.workspace.attachment.fieldsInvalid);
  }
  return truncated;
}

function normalizeMediaType(raw: string): string {
  return (raw.split(";")[0] ?? "").trim().toLowerCase();
}

function decodeBase64(dataBase64: string): Buffer {
  if (dataBase64.length === 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(dataBase64)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.workspace.attachment.base64Invalid);
  }
  try {
    return Buffer.from(dataBase64, "base64");
  } catch (error) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.workspace.attachment.base64Invalid, undefined, {
      cause: error,
    });
  }
}

function looksBinarySample(bytes: Uint8Array): boolean {
  return bytes.subarray(0, 8192).includes(0);
}

function assertImageMagic(mediaType: string, bytes: Buffer): void {
  const valid =
    (mediaType === "image/png" &&
      bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) ||
    (mediaType === "image/jpeg" && bytes[0] === 0xff && bytes[1] === 0xd8) ||
    (mediaType === "image/gif" &&
      ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) ||
    (mediaType === "image/webp" &&
      bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
      bytes.subarray(8, 12).toString("ascii") === "WEBP");
  if (!valid) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.workspace.attachment.contentMismatch);
  }
}
