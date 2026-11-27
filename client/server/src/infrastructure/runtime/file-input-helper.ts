import { readFileSync } from "node:fs";
import type { RuntimeInput } from "@suduo/client-contracts";

export const MAX_INLINE_TEXT_ATTACHMENT_BYTES = 32 * 1024;
export const MAX_CLAUDE_INLINE_PDF_BYTES = 20 * 1024 * 1024;

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export type LocalFileRuntimeInput = Extract<RuntimeInput, { type: "local-file" }>;

const BINARY_MIME_PREFIXES = ["image/", "audio/", "video/"];
const BINARY_MIME_SET = new Set([
  "application/pdf",
  "application/zip",
  "application/vnd.rar",
  "application/x-7z-compressed",
  "application/x-tar",
  "application/gzip",
  "application/x-bzip2",
  "application/x-xz",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

/**
 * 读取可安全内联到提示词中的小体积 UTF-8 文本附件（≤ 32 KiB、无 NUL 字节、合法 UTF-8）。
 * 二进制文件、超大文件或读取失败一律返回 null，退回本地路径指引。
 */
export function tryReadInlineUtf8(input: Pick<LocalFileRuntimeInput, "path" | "mediaType" | "size">): string | null {
  if (input.size <= 0 || input.size > MAX_INLINE_TEXT_ATTACHMENT_BYTES) {
    return null;
  }
  const normalizedMime = input.mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    BINARY_MIME_SET.has(normalizedMime) ||
    BINARY_MIME_PREFIXES.some((prefix) => normalizedMime.startsWith(prefix))
  ) {
    return null;
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(input.path);
  } catch {
    return null;
  }
  if (bytes.length === 0 || bytes.length > MAX_INLINE_TEXT_ATTACHMENT_BYTES || bytes.includes(0)) {
    return null;
  }
  try {
    return STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    return null;
  }
}

export function formatAttachedTextBlock(input: LocalFileRuntimeInput, content: string): string {
  return `<attached_file name=${JSON.stringify(input.fileName)} path=${JSON.stringify(input.path)} mime=${JSON.stringify(input.mediaType)} size="${String(input.size)}">\n${content}\n</attached_file>`;
}

export function formatAttachedPathHint(input: LocalFileRuntimeInput): string {
  return `[Attached file: ${input.fileName} (${input.mediaType}, ${String(input.size)} bytes) saved at ${input.path}]`;
}
