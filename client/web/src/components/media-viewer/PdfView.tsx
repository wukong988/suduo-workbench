import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n/provider.js";
import { FileCardSlide } from "./MediaViewer.js";
import type { MediaItem } from "./model.js";

/**
 * PDF：用 pdf.js 逐页画成图（pdf.js 与它的 worker 只在第一次看 PDF 时才加载）。
 * iPhone 自带的内嵌 PDF 常常只显示第一页，所以不用 iframe。页面按容器宽度与屏幕像素比画，上下滚动看。
 */
export function PdfView({ item, active }: { item: MediaItem; active: boolean }) {
  const t = useT();
  const text = t.common.mediaViewer;
  const container = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [pages, setPages] = useState(0);
  // 成为当前项时画一次；画的过程中不能因为自己的状态变化而中止（effect 只跟 active 与地址走）。
  const started = useRef(false);

  useEffect(() => {
    if (!active || started.current) return;
    started.current = true;
    let cancelled = false;
    void (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        const worker = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
        const response = await fetch(item.src, { credentials: "same-origin" });
        if (!response.ok) throw new Error(String(response.status));
        const data = new Uint8Array(await response.arrayBuffer());
        const document = await pdfjs.getDocument({ data }).promise;
        if (cancelled) return;
        setPages(document.numPages);
        setStatus("ready");
        const root = container.current;
        if (root === null) return;
        const width = Math.min(root.clientWidth, 900);
        const ratio = window.devicePixelRatio || 1;
        for (let number = 1; number <= document.numPages && !cancelled; number += 1) {
          const page = await document.getPage(number);
          const base = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: (width / base.width) * ratio });
          const canvas = window.document.createElement("canvas");
          canvas.width = Math.floor(viewport.width);
          canvas.height = Math.floor(viewport.height);
          canvas.style.width = `${String(width)}px`;
          canvas.className = "block bg-white";
          canvas.setAttribute("aria-label", text.pdfPage(number, document.numPages));
          canvas.dataset["page"] = String(number);
          root.append(canvas);
          await page.render({ canvas, viewport }).promise;
        }
      } catch {
        if (!cancelled) setStatus("failed");
      }
    })();
    return () => {
      cancelled = true;
      started.current = false;
      container.current?.replaceChildren();
    };
    // text 只用在页面的读屏名称里，换语言不重画。
  }, [active, item.src]);

  if (status === "failed") return <FileCardSlide item={item} message={text.loadFailed} />;
  return (
    <div className="size-full overflow-y-auto overscroll-contain [touch-action:pan-y]" data-pages={pages}>
      {status === "ready" ? null : <p className="m-0 pt-10 text-center text-small text-white/70">{text.loading}</p>}
      <div ref={container} className="mx-auto flex w-full max-w-[900px] flex-col items-center gap-3 px-2" />
    </div>
  );
}
