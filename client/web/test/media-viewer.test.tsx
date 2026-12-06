// @vitest-environment jsdom

import { QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../src/app/queries.js";
import { LocaleBoundary } from "../src/i18n/provider.js";
import { MediaGallery } from "../src/components/media-viewer/gallery.js";
import { mediaKindOf } from "../src/components/media-viewer/model.js";
import { FileGallery, type DisplayFile } from "../src/features/rooms/components/RoomFile.js";

/** 文件查看器（需求：文件查看器-弹窗看图与左右切换）：类型判断、同一范围里左右切换、返回键关闭、文本与文件卡片。 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(element: ReactElement): HTMLDivElement {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root?.render(
      <QueryClientProvider client={createQueryClient()}>
        <LocaleBoundary>{element}</LocaleBoundary>
      </QueryClientProvider>,
    ),
  );
  return container;
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

const viewer = () => document.body.querySelector(".yarl__root");

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const file = (id: string, fileName: string, contentType: string, kind: DisplayFile["kind"] = "file"): DisplayFile => ({
  id,
  fileName,
  contentType,
  kind,
  sizeBytes: 2048,
});
const urlFor = (id: string, disposition?: "inline" | "attachment") => `/files/${id}${disposition === "inline" ? "?inline" : ""}`;

describe("mediaKindOf", () => {
  it("按内容类型认图片、视频、音频、PDF、文本；只有文件名时按扩展名；其余是文件卡片", () => {
    expect(mediaKindOf("image/png", "a.png")).toBe("image");
    expect(mediaKindOf("image/svg+xml", "a.svg")).toBe("file");
    expect(mediaKindOf("image/heic", "a.heic")).toBe("file");
    expect(mediaKindOf("video/mp4", "a.mp4")).toBe("video");
    expect(mediaKindOf("audio/mpeg", "a.mp3")).toBe("audio");
    expect(mediaKindOf("application/pdf", "a.pdf")).toBe("pdf");
    expect(mediaKindOf("text/plain; charset=utf-8", "a.txt")).toBe("text");
    expect(mediaKindOf("text/html", "a.html")).toBe("file");
    expect(mediaKindOf("", "notes.md")).toBe("text");
    expect(mediaKindOf("", "shot.JPG")).toBe("image");
    expect(mediaKindOf("", "spec.pdf")).toBe("pdf");
    expect(mediaKindOf("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "a.docx")).toBe("file");
  });
});

describe("同一范围里左右切换", () => {
  it("两条消息的文件在同一个范围里按页面先后排成一列；从第二条的文件打开就停在它", async () => {
    mount(
      <MediaGallery>
        <FileGallery files={[file("f1", "a.png", "image/png", "image"), file("f2", "b.pdf", "application/pdf")]} urlFor={urlFor} />
        <FileGallery files={[file("f3", "c.docx", "application/msword")]} urlFor={urlFor} />
      </MediaGallery>,
    );
    const cards = [...document.querySelectorAll<HTMLButtonElement>("[data-testid='room-file-open']")];
    expect(cards).toHaveLength(2);
    await act(async () => cards[1]?.click());
    await waitFor(() => viewer() !== null);
    expect(document.body.querySelector(".yarl__counter")?.textContent?.replace(/\s/g, "")).toBe("3/3");
    // 不能预览的文件在查看器里是文件卡片，带下载。
    const card = document.body.querySelector("[data-testid='media-viewer-file']");
    expect(card?.textContent).toContain("c.docx");
    expect(card?.querySelector("a")?.getAttribute("href")).toBe("/files/f3");
  });

  it("只有一个文件时不显示计数与左右箭头", async () => {
    mount(<FileGallery files={[file("f1", "a.png", "image/png", "image")]} urlFor={urlFor} />);
    await act(async () => document.querySelector<HTMLButtonElement>("button[aria-label^='查看图片']")?.click());
    await waitFor(() => viewer() !== null);
    expect(document.body.querySelector(".yarl__counter")).toBeNull();
    expect(document.body.querySelector(".yarl__navigation_next")).toBeNull();
  });
});

describe("返回键", () => {
  it("打开时在浏览历史里记一笔；返回键（popstate）关掉查看器，留在原页面", async () => {
    mount(<FileGallery files={[file("f1", "a.png", "image/png", "image")]} urlFor={urlFor} />);
    const before = window.history.length;
    await act(async () => document.querySelector<HTMLButtonElement>("button[aria-label^='查看图片']")?.click());
    await waitFor(() => viewer() !== null);
    expect(window.history.length).toBe(before + 1);
    expect((window.history.state as Record<string, unknown>)["mediaViewer"]).toBe(true);
    await act(async () => {
      window.history.replaceState({}, "");
      window.dispatchEvent(new PopStateEvent("popstate", { state: {} }));
    });
    await waitFor(() => viewer() === null);
  });
});

describe("文本", () => {
  it("取回文本原样显示（同源、带登录 Cookie）", async () => {
    // 慢一点回来：取的过程中查看器会重画，请求不能因此被停掉（gate-c 手机步骤踩过）。
    const fetchSpy = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return new Response("第一行\n第二行");
    });
    vi.stubGlobal("fetch", fetchSpy);
    mount(<FileGallery files={[file("t1", "notes.txt", "text/plain")]} urlFor={urlFor} />);
    await act(async () => document.querySelector<HTMLButtonElement>("[data-testid='room-file-open']")?.click());
    await waitFor(() => document.body.querySelector("[data-testid='media-viewer-text'] pre") !== null);
    expect(document.body.querySelector("[data-testid='media-viewer-text'] pre")?.textContent).toBe("第一行\n第二行");
    expect(fetchSpy).toHaveBeenCalledWith("/files/t1?inline", expect.objectContaining({ credentials: "same-origin" }));
  });
});
