import { DownloadIcon, FileIcon, FolderOpenIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import Lightbox, { type GenericSlide, type Slide } from "yet-another-react-lightbox";
import Counter from "yet-another-react-lightbox/plugins/counter";
import Zoom from "yet-another-react-lightbox/plugins/zoom";
import "yet-another-react-lightbox/styles.css";
import "yet-another-react-lightbox/plugins/counter.css";
import { isRemote } from "../../app/remote.js";
import { formatBytes } from "../../features/requirements/format.js";
import { useT } from "../../i18n/provider.js";
import type { MediaItem } from "./model.js";

declare module "yet-another-react-lightbox" {
  /** 不是图片的一项（视频、音频、PDF、文本、文件卡片）：由查看器自己画。 */
  interface SlideMedia extends GenericSlide {
    type: "media";
    item: MediaItem;
  }
  interface SlideTypes {
    media: SlideMedia;
  }
}

const PdfView = lazy(() => import("./PdfView.js").then((module) => ({ default: module.PdfView })));
const TextView = lazy(() => import("./TextView.js").then((module) => ({ default: module.TextView })));

/** 打开查看器时往浏览历史里记的一笔：系统返回 / 右滑返回先关查看器，不离开页面。 */
const HISTORY_MARK = "mediaViewer";

type ImageSlide = Slide & { item: MediaItem };

function toSlide(item: MediaItem): Slide {
  return item.kind === "image"
    ? ({ type: "image", src: item.src, alt: item.name, item } as ImageSlide)
    : { type: "media", item };
}

function itemOf(slide: Slide): MediaItem {
  return (slide as ImageSlide).item;
}

/**
 * 全屏文件查看器（yet-another-react-lightbox）：图片可缩放；视频、音频用浏览器自带播放器，只有当前这一项才挂上（切走即停）；
 * PDF 用 pdf.js 逐页画、文本按 SuDuo 的方式渲染（都在用到时才加载）；其他文件给卡片与下载。
 * 手机左右滑切换、下滑关闭（PDF 与文本要上下滚，不下滑关闭）；电脑两侧箭头、← → 与 Esc。
 */
export function MediaViewer({
  items,
  index: initialIndex,
  onClose,
}: {
  items: readonly MediaItem[];
  index: number;
  onClose(): void;
}) {
  const t = useT();
  const text = t.common.mediaViewer;
  const [index, setIndex] = useState(initialIndex);
  const slides = useRef(items.map(toSlide)).current;
  const current = items[index] ?? items[0];
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // 进浏览历史记一笔（同一地址，路由序号加一，见 SessionRuntime 的同类写法）；返回键弹出它时关闭查看器。
  useEffect(() => {
    const state =
      window.history.state !== null && typeof window.history.state === "object"
        ? (window.history.state as Record<string, unknown>)
        : {};
    const next: Record<string, unknown> = { ...state, [HISTORY_MARK]: true };
    delete next["key"];
    delete next["__TSR_key"];
    const routeIndex = state["__TSR_index"];
    next["__TSR_index"] = typeof routeIndex === "number" ? routeIndex + 1 : 1;
    window.history.pushState(next, "", window.location.href);
    const onPop = () => {
      const top = window.history.state as Record<string, unknown> | null;
      if (top?.[HISTORY_MARK] !== true) onCloseRef.current();
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const close = () => {
    const top = window.history.state as Record<string, unknown> | null;
    if (top?.[HISTORY_MARK] === true) window.history.back();
    else onCloseRef.current();
  };

  const scrollable = current?.kind === "pdf" || current?.kind === "text";
  const download = current === undefined ? null : (
    <a
      key="download"
      href={current.downloadUrl ?? current.src}
      download={current.name}
      className="yarl__button"
      aria-label={text.download}
      title={text.download}
      data-testid="media-viewer-download"
    >
      <DownloadIcon className="yarl__icon" aria-hidden="true" />
    </a>
  );
  const reveal =
    current?.onReveal === undefined || isRemote() ? null : (
      <button
        key="reveal"
        type="button"
        className="yarl__button"
        aria-label={text.reveal}
        title={text.reveal}
        onClick={current.onReveal}
        data-testid="media-viewer-reveal"
      >
        <FolderOpenIcon className="yarl__icon" aria-hidden="true" />
      </button>
    );

  return (
    <Lightbox
      open
      close={close}
      index={index}
      slides={slides}
      plugins={items.length > 1 ? [Zoom, Counter] : [Zoom]}
      on={{ view: ({ index: next }) => setIndex(next) }}
      carousel={{ finite: true, preload: 1, padding: 0 }}
      controller={{ closeOnPullDown: !scrollable, closeOnBackdropClick: true }}
      zoom={{ maxZoomPixelRatio: 4, scrollToZoom: true }}
      toolbar={{ buttons: [reveal, download, "close"] }}
      labels={{
        Previous: text.previous,
        Next: text.next,
        Close: text.close,
        Lightbox: text.dialogLabel,
        "Zoom in": text.zoomIn,
        "Zoom out": text.zoomOut,
      }}
      className="suduo-media-viewer"
      styles={{ root: { "--yarl__portal_zindex": 200 } as Record<string, number> }}
      render={{
        // 一项时不显示左右箭头。
        ...(items.length > 1 ? {} : { buttonPrev: () => null, buttonNext: () => null }),
        // 只有图片能缩放：其他类型不显示放大 / 缩小。
        ...(current?.kind === "image" ? {} : { buttonZoom: () => null }),
        slide: ({ slide, offset }) => (slide.type === "media" ? <MediaSlide item={slide.item} current={offset === 0} /> : undefined),
        slideFooter: ({ slide }) => <SlideCaption item={itemOf(slide)} />,
      }}
    />
  );
}

function SlideCaption({ item }: { item: MediaItem }) {
  return (
    <div
      className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col items-center gap-0.5 bg-gradient-to-t from-black/70 to-transparent px-4 pt-6 pb-[max(12px,env(safe-area-inset-bottom))] text-center text-white"
      data-testid="media-viewer-caption"
    >
      <span className="max-w-full truncate text-small font-medium">{item.name}</span>
      {item.sizeBytes === undefined ? null : <span className="text-caption text-white/70">{formatBytes(item.sizeBytes)}</span>}
    </div>
  );
}

/** 非图片的一项。`current` 为假时（左右预加载的邻居）视频 / 音频不挂播放器，切走就停。 */
function MediaSlide({ item, current }: { item: MediaItem; current: boolean }) {
  const t = useT();
  const text = t.common.mediaViewer;
  const frame = "flex size-full items-center justify-center px-3 pt-16 pb-20";
  if (item.kind === "video") {
    return (
      <div className={frame} data-testid="media-viewer-video">
        {current ? <video controls autoPlay playsInline src={item.src} className="max-h-full max-w-full" aria-label={item.name} /> : null}
      </div>
    );
  }
  if (item.kind === "audio") {
    return (
      <div className={frame} data-testid="media-viewer-audio">
        {current ? <audio controls src={item.src} className="w-full max-w-md" aria-label={item.name} /> : null}
      </div>
    );
  }
  const loading = <p className="m-auto text-small text-white/70">{text.loading}</p>;
  if (item.kind === "pdf") {
    return (
      <div className="flex size-full justify-center pt-14 pb-16" data-testid="media-viewer-pdf">
        <Suspense fallback={loading}>
          <PdfView item={item} active={current} />
        </Suspense>
      </div>
    );
  }
  if (item.kind === "text") {
    return (
      <div className="flex size-full justify-center pt-14 pb-16" data-testid="media-viewer-text">
        <Suspense fallback={loading}>
          <TextView item={item} active={current} />
        </Suspense>
      </div>
    );
  }
  return <FileCardSlide item={item} />;
}

export function FileCardSlide({ item, message }: { item: MediaItem; message?: string }) {
  const t = useT();
  const text = t.common.mediaViewer;
  return (
    <div className="flex size-full items-center justify-center px-6" data-testid="media-viewer-file">
      <div className="flex w-full max-w-sm flex-col items-center gap-3 rounded-lg bg-white/10 px-6 py-8 text-center text-white">
        <FileIcon className="size-10 text-white/70" aria-hidden="true" />
        <span className="max-w-full text-body font-medium break-all">{item.name}</span>
        {item.sizeBytes === undefined ? null : <span className="text-caption text-white/70">{formatBytes(item.sizeBytes)}</span>}
        <p className="m-0 text-small text-white/80">{message ?? text.noPreview}</p>
        <a
          href={item.downloadUrl ?? item.src}
          download={item.name}
          className="inline-flex min-h-11 items-center gap-2 rounded-md bg-white px-4 text-small font-medium text-black no-underline"
        >
          <DownloadIcon className="size-4" aria-hidden="true" />
          {text.download}
        </a>
      </div>
    </div>
  );
}
