/**
 * 文件查看器（需求：文件查看器-弹窗看图与左右切换）：讨论、需求、会话里的图片与文件点开都进同一个全屏查看器，
 * 同一处的文件之间左右切换。这里是查看器认的一项文件与类型判断。
 */

export type MediaKind = "image" | "video" | "audio" | "pdf" | "text" | "file";

export interface MediaItem {
  /** 在同一处里唯一（文件 ID、图片地址都行）。 */
  key: string;
  name: string;
  kind: MediaKind;
  /** 在浏览器里直接看的地址（inline）。 */
  src: string;
  /** 下载地址；不给就用 src。 */
  downloadUrl?: string;
  sizeBytes?: number;
  /** 只在 Mac 本机有效的「在访达中显示」（远程时不显示）。 */
  onReveal?: () => void;
}

/** 浏览器能直接显示、远程也按原类型内联给出的图片（svg 可能带脚本、heic 浏览器显示不了，按文件看）。 */
const VIEWABLE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/avif"]);
/** 只知道文件名时（需求附件）按扩展名认。 */
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif"]);
const VIDEO_EXTENSIONS = new Set(["mp4", "m4v", "mov", "webm"]);
const AUDIO_EXTENSIONS = new Set(["mp3", "m4a", "wav", "aac", "ogg"]);
const TEXT_TYPES = new Set(["application/json", "application/x-ndjson", "application/xml", "application/x-yaml", "application/yaml"]);
const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "log", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "xml", "ini", "env", "sql",
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs", "java", "kt", "swift", "rb", "php", "c", "h", "cpp", "hpp",
  "cs", "sh", "zsh", "bash", "css", "scss", "vue", "svelte", "diff", "patch",
]);

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** 按内容类型（含参数也行）与文件名判断查看器里怎么显示。 */
export function mediaKindOf(contentType: string, name: string): MediaKind {
  const type = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const ext = extensionOf(name);
  if (VIEWABLE_IMAGE_TYPES.has(type) || (type === "" && IMAGE_EXTENSIONS.has(ext))) return "image";
  if (type.startsWith("video/") || (type === "" && VIDEO_EXTENSIONS.has(ext))) return "video";
  if (type.startsWith("audio/") || (type === "" && AUDIO_EXTENSIONS.has(ext))) return "audio";
  if (type === "application/pdf" || ext === "pdf") return "pdf";
  if ((type.startsWith("text/") && type !== "text/html") || TEXT_TYPES.has(type) || TEXT_EXTENSIONS.has(ext)) return "text";
  return "file";
}

/** Markdown 渲染的文本类型。 */
export function isMarkdownName(name: string): boolean {
  const ext = extensionOf(name);
  return ext === "md" || ext === "markdown";
}
