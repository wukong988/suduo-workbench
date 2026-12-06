import { useEffect, useRef, useState } from "react";
import { formatBytes } from "../../features/requirements/format.js";
import { useT } from "../../i18n/provider.js";
import { Markdown } from "../../ui/markdown.js";
import { FileCardSlide } from "./MediaViewer.js";
import { isMarkdownName, type MediaItem } from "./model.js";

/** 文本最多显示这么多字节，再大只显示开头并写明。 */
export const TEXT_PREVIEW_MAX_BYTES = 512 * 1024;

/** 文本 / Markdown / 代码：取回来照 SuDuo 的方式显示（Markdown 渲染，其余等宽原样）。只在成为当前项时才去取。 */
export function TextView({ item, active }: { item: MediaItem; active: boolean }) {
  const t = useT();
  const text = t.common.mediaViewer;
  const [state, setState] = useState<{ status: "loading" | "failed" } | { status: "ready"; body: string; total: number }>({ status: "loading" });
  // 成为当前项时取一次；取的过程中不能因为自己的状态变化把请求停掉（effect 只跟 active 与地址走）。
  const started = useRef(false);
  useEffect(() => {
    if (!active || started.current) return;
    started.current = true;
    const controller = new AbortController();
    void fetch(item.src, { credentials: "same-origin", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const buffer = await response.arrayBuffer();
        const body = new TextDecoder().decode(buffer.slice(0, TEXT_PREVIEW_MAX_BYTES));
        setState({ status: "ready", body, total: buffer.byteLength });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ status: "failed" });
      });
    return () => {
      controller.abort();
      started.current = false;
    };
  }, [active, item.src]);

  if (state.status === "failed") return <FileCardSlide item={item} message={text.loadFailed} />;
  if (state.status !== "ready") return <p className="m-auto text-small text-white/70">{text.loading}</p>;
  const truncated = state.total > TEXT_PREVIEW_MAX_BYTES;
  return (
    <div className="size-full max-w-3xl overflow-y-auto overscroll-contain px-3 [touch-action:pan-y]">
      <div className="rounded-lg bg-card p-4 text-foreground">
        {truncated ? (
          <p className="m-0 mb-3 text-caption text-subtle-foreground" data-testid="media-viewer-text-truncated">
            {text.textTruncated(formatBytes(TEXT_PREVIEW_MAX_BYTES), formatBytes(state.total))}
          </p>
        ) : null}
        {isMarkdownName(item.name) ? (
          <Markdown text={state.body} />
        ) : (
          <pre className="m-0 font-mono text-caption whitespace-pre-wrap break-words">{state.body}</pre>
        )}
      </div>
    </div>
  );
}
