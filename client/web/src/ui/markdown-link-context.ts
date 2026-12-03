import { createContext } from "react";
import type { FileExistenceStore } from "./file-existence.js";

/**
 * Markdown 里文件链接的处理方（需求 4.6）。会话页提供：点击项目内的文件链接，在右侧文件面板打开并定位到行。
 * 没有提供方的地方（需求页等），文件路径形状的链接只显示文字。
 */
export interface MarkdownLinkHandlers {
  /**
   * path 是项目内相对路径，或项目外的绝对路径 / `~/…`（isLocalPath，会话回答里生成文件与项目外路径可点击）；
   * line 从 1 开始，没有行号时为 null。
   * external = ⌘ / Ctrl 点击：项目内用本机编辑器打开、项目外在文件管理器里显示，而不是右侧面板预览。
   * directory = 确认是目录：在文件管理器里打开。
   */
  onOpenPath?(path: string, line: number | null, options?: { external: boolean; directory?: boolean }): void;
  /** 项目 / 工作目录绝对路径：用来把目录内的绝对路径换成相对路径；不知道时为空串。 */
  projectRoot?: string;
  /** 项目 ID：用来把 Markdown 里的项目内图片映射到 raw 接口。 */
  projectId?: string;
  /** 独立工作目录会话 ID：映射到会话目录里的 raw 接口；主目录会话为 undefined。 */
  sessionId?: string;
  /** 远程访问：目录路径显示为普通文字不可点，⌘ / Ctrl 点击文件按普通单击走右栏预览。 */
  remote?: boolean;
  /**
   * 文件存在确认（会话回答里的文件路径可点击）：有它时，行内代码与正文里的路径、项目外的 Markdown 链接
   * 确认存在后才变成链接；没有时行内代码与正文不做识别，只有项目内的 Markdown 链接可点。
   */
  files?: FileExistenceStore;
}

export const MarkdownLinkContext = createContext<MarkdownLinkHandlers>({});
