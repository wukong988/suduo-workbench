// @vitest-environment jsdom

import type { FileContentDto } from "@suduo/client-contracts";
import { QueryClient } from "@tanstack/react-query";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client.js";
import { isRemote, REMOTE_UPLOAD_LIMIT_BYTES } from "../src/app/remote.js";
import { Drawer } from "../src/components/Drawer.js";
import { ImageLightboxDialog } from "../src/components/ImageLightbox.js";
import { OpenMenu } from "../src/components/OpenMenu.js";
import { useCommentFiles } from "../src/features/requirements/sections/CommentFiles.js";
import { enqueueUploads, resetUploadQueues, uploadQueueSnapshot } from "../src/features/requirements/upload-queue.js";
import { addDraftFiles, getDraft, resetDrafts } from "../src/features/rooms/drafts.js";
import { applyLocalePreference } from "../src/i18n/locale.js";
import { FileExistenceStore } from "../src/ui/file-existence.js";
import { Markdown } from "../src/ui/markdown.js";
import { MarkdownLinkContext } from "../src/ui/markdown-link-context.js";
import { resolveMarkdownImage } from "../src/ui/markdown-links.js";

/** P3 远程时的界面：远程判断、隐藏本机打开按钮、Markdown 图片与路径、Drawer 下载与 PDF、远程上传超限。 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const originalLocation = window.location;

function setHostname(hostname: string) {
  Object.defineProperty(window, "location", {
    configurable: true,
    value: {
      ...originalLocation,
      hostname,
      href: `https://${hostname}/`,
      origin: `https://${hostname}`,
      reload: vi.fn(),
    },
  });
}

function restoreHostname() {
  Object.defineProperty(window, "location", {
    configurable: true,
    value: originalLocation,
  });
}

async function render(element: ReactElement): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(element));
  return container;
}

/** 构造指定大小的假 File（不分配大块内存，避免测试 OOM）。 */
function sizedFile(name: string, size: number, type = "application/octet-stream"): File {
  const file = new File(["x"], name, { type });
  Object.defineProperty(file, "size", { value: size, configurable: true });
  return file;
}

beforeEach(() => {
  applyLocalePreference("zh-CN");
  resetUploadQueues();
  resetDrafts();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  restoreHostname();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetUploadQueues();
  resetDrafts();
  applyLocalePreference("zh-CN");
});

describe("isRemote 与远程上传上限常量", () => {
  it("本机回环地址返回 false，远程域名返回 true；REMOTE_UPLOAD_LIMIT_BYTES 为 100 MB", () => {
    expect(REMOTE_UPLOAD_LIMIT_BYTES).toBe(100 * 1024 * 1024);
    for (const host of ["127.0.0.1", "localhost", "[::1]", "::1"]) {
      setHostname(host);
      expect(isRemote()).toBe(false);
    }
    for (const host of ["su.suduo.dev", "demo.example.com", "192.168.1.20"]) {
      setHostname(host);
      expect(isRemote()).toBe(true);
    }
  });
});

describe("远程时隐藏「在 Mac 上打开」类按钮", () => {
  it("OpenMenu 远程时返回 null，本机正常渲染", async () => {
    setHostname("127.0.0.1");
    const localNode = await render(<OpenMenu path="src/a.ts" targets={["open", "reveal"]} onOpen={vi.fn()} />);
    expect(localNode.querySelector('[data-testid="open-menu"]')).not.toBeNull();
    await act(async () => root?.unmount());
    root = null;
    localNode.remove();

    setHostname("su.suduo.dev");
    const remoteNode = await render(<OpenMenu path="src/a.ts" targets={["open", "reveal"]} onOpen={vi.fn()} />);
    expect(remoteNode.querySelector('[data-testid="open-menu"]')).toBeNull();
    expect(remoteNode.innerHTML).toBe("");
  });

  it("ImageLightboxDialog 远程时不显示「在访达中显示」但保留下载；本机显示", async () => {
    setHostname("127.0.0.1");
    await render(
      <ImageLightboxDialog
        open
        onOpenChange={vi.fn()}
        title="shot.png"
        src="/api/v1/projects/p1/files/raw?path=shot.png"
        downloadUrl="/api/v1/projects/p1/files/raw?path=shot.png&download=1"
        onReveal={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-testid="lightbox-reveal"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="lightbox-download"]')).not.toBeNull();
    await act(async () => root?.unmount());
    root = null;

    setHostname("su.suduo.dev");
    await render(
      <ImageLightboxDialog
        open
        onOpenChange={vi.fn()}
        title="shot.png"
        src="/api/v1/projects/p1/files/raw?path=shot.png"
        downloadUrl="/api/v1/projects/p1/files/raw?path=shot.png&download=1"
        onReveal={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-testid="lightbox-reveal"]')).toBeNull();
    expect(document.querySelector('[data-testid="lightbox-download"]')).not.toBeNull();
  });
});

describe("远程时会话回答里的路径点击与目录展示", () => {
  it("远程时 ⌘/Ctrl 点击文件按普通单击走预览（external: false）；目录不渲染为可点链接", async () => {
    const onOpenPath = vi.fn();
    const files = new FileExistenceStore(async (paths) => ({
      files: paths.filter((entry) => entry === "src/a.ts"),
      directories: paths.filter((entry) => entry === "src/views" || entry === "/tmp/out"),
    }));
    const text = "文件 `src/a.ts:12`，目录 [视图](src/views)、`src/views` 与 /tmp/out/。";
    const node = await render(
      <MarkdownLinkContext.Provider value={{ onOpenPath, projectRoot: "/code/shop", files, remote: true }}>
        <Markdown text={text} />
      </MarkdownLinkContext.Provider>,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const pathButtons = [...node.querySelectorAll<HTMLButtonElement>("button[data-path]")];
    // 只有文件是按钮，目录（链接 / 行内代码 / 正文）全部显示为普通文字。
    expect(pathButtons.map((btn) => btn.dataset["path"])).toEqual(["src/a.ts"]);
    expect(node.textContent).toContain("视图");
    expect(node.textContent).toContain("src/views");
    expect(node.textContent).toContain("/tmp/out/");

    await act(async () => {
      pathButtons[0]?.dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true }));
    });
    await act(async () => {
      pathButtons[0]?.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    });
    expect(onOpenPath).toHaveBeenNthCalledWith(1, "src/a.ts", 12, { external: false });
    expect(onOpenPath).toHaveBeenNthCalledWith(2, "src/a.ts", 12, { external: false });
  });
});

describe("Markdown 本机图片地址映射与 Lightbox", () => {
  it("resolveMarkdownImage 正确区分项目内、项目外、file://、http(s) 与禁止协议", () => {
    expect(resolveMarkdownImage("out/1.png", "/code/shop")).toEqual({ kind: "project", path: "out/1.png" });
    expect(resolveMarkdownImage("./out/1.png", "/code/shop")).toEqual({ kind: "project", path: "out/1.png" });
    expect(resolveMarkdownImage("/code/shop/out/1.png", "/code/shop")).toEqual({ kind: "project", path: "out/1.png" });
    expect(resolveMarkdownImage("file:///code/shop/out/1.png", "/code/shop")).toEqual({ kind: "project", path: "out/1.png" });
    expect(resolveMarkdownImage("/tmp/shot.png", "/code/shop")).toEqual({ kind: "local", path: "/tmp/shot.png" });
    expect(resolveMarkdownImage("file:///tmp/shot.png", "/code/shop")).toEqual({ kind: "local", path: "/tmp/shot.png" });
    expect(resolveMarkdownImage("~/Downloads/shot.png", "/code/shop")).toEqual({ kind: "local", path: "~/Downloads/shot.png" });
    expect(resolveMarkdownImage("https://example.com/a.png?w=200", "/code/shop")).toEqual({
      kind: "external",
      src: "https://example.com/a.png?w=200",
    });
    expect(resolveMarkdownImage("http://example.com/a.png", "/code/shop")).toEqual({
      kind: "external",
      src: "http://example.com/a.png",
    });
    for (const bad of ["javascript:alert(1)", "data:image/png;base64,AAA", "mailto:a@b.com", "ftp://x/a.png", "../../etc/passwd"]) {
      expect(resolveMarkdownImage(bad, "/code/shop")).toEqual({ kind: "blocked" });
    }
  });

  it("Markdown 渲染本机图片映射到同源 raw 地址（带 sessionId），http(s) 不变，点击打开 ImageLightbox", async () => {
    const md = [
      "![项目相对](.suduo/out/1.png)",
      "![目录绝对](/code/wt/assets/2.png)",
      "![项目外](/tmp/3.png)",
      "![家目录](~/Downloads/4.png)",
      "![file协议](file:///tmp/5.png)",
      "![远程图](https://cdn.example.com/6.png)",
      "![非法协议](ftp://example.com/7.png)",
    ].join("\n\n");
    const node = await render(
      <Markdown text={md} projectId="proj-1" sessionId="sess-wt" workRoot="/code/wt" />,
    );
    const imgs = [...node.querySelectorAll<HTMLImageElement>("img")];
    expect(imgs.map((img) => [img.alt, img.getAttribute("src")])).toEqual([
      ["项目相对", "/api/v1/projects/proj-1/files/raw?path=.suduo%2Fout%2F1.png&sessionId=sess-wt"],
      ["目录绝对", "/api/v1/projects/proj-1/files/raw?path=assets%2F2.png&sessionId=sess-wt"],
      ["项目外", "/api/v2/local/files/raw?path=%2Ftmp%2F3.png"],
      ["家目录", "/api/v2/local/files/raw?path=~%2FDownloads%2F4.png"],
      ["file协议", "/api/v2/local/files/raw?path=%2Ftmp%2F5.png"],
      ["远程图", "https://cdn.example.com/6.png"],
    ]);
    // 非法协议不渲染进 img src，只保留 alt 文字。
    expect(node.textContent).toContain("非法协议");

    // 点击第一张图打开文件查看器，并带上 download=1 的下载链接。
    await act(async () => imgs[0]?.closest("button")?.click());
    await waitForMediaViewer();
    const lightboxImg = document.querySelector<HTMLImageElement>(".yarl__slide_image");
    expect(lightboxImg?.getAttribute("src")).toBe("/api/v1/projects/proj-1/files/raw?path=.suduo%2Fout%2F1.png&sessionId=sess-wt");
    const download = document.querySelector<HTMLAnchorElement>('[data-testid="media-viewer-download"]');
    expect(download?.getAttribute("href")).toBe(
      "/api/v1/projects/proj-1/files/raw?path=.suduo%2Fout%2F1.png&sessionId=sess-wt&download=1",
    );
  });
});

describe("Markdown 图片：只在本机工作区里映射本机路径", () => {
  it("没有项目上下文（讨论、需求评论）时本机路径原样不换；站内 /api/ 地址在任何地方都原样", async () => {
    const md = [
      "![别人写的](/Users/someone/.ssh/id_rsa)",
      "![网络路径](/net/evil.example/a.png)",
      "![站内图](/api/v2/rooms/r1/files/f1)",
    ].join("\n\n");
    const plain = await render(<Markdown text={md} />);
    expect([...plain.querySelectorAll<HTMLImageElement>("img")].map((img) => img.getAttribute("src"))).toEqual([
      "/Users/someone/.ssh/id_rsa",
      "/net/evil.example/a.png",
      "/api/v2/rooms/r1/files/f1",
    ]);
    expect(plain.innerHTML).not.toContain("/api/v2/local/files/raw");

    const inSession = await render(<Markdown text="![站内图](/api/v2/rooms/r1/files/f1)" projectId="proj-1" workRoot="/code/wt" />);
    expect(inSession.querySelector("img")?.getAttribute("src")).toBe("/api/v2/rooms/r1/files/f1");
  });
});

describe("Drawer 下载按钮、sessionId 与远程 PDF 新标签页链接", () => {
  it("PDF 预览：src 和头部下载链接都带 sessionId；远程显示「在新标签页打开」，本机不显示", async () => {
    const pdf: FileContentDto = {
      path: "docs/report.pdf",
      type: "binary",
      mediaType: "application/pdf",
      size: 1024,
    } as FileContentDto;

    setHostname("127.0.0.1");
    const localNode = await render(
      <Drawer
        state={{ mode: "preview", content: pdf }}
        projectId="p1"
        sessionId="s-wt"
        targets={["open"]}
        onClose={vi.fn()}
        onSystemOpen={vi.fn()}
      />,
    );
    expect(localNode.querySelector<HTMLIFrameElement>("iframe")?.getAttribute("src")).toBe(
      "/api/v1/projects/p1/files/raw?path=docs%2Freport.pdf&sessionId=s-wt",
    );
    const localDownload = localNode.querySelector<HTMLAnchorElement>('[data-testid="drawer-download"]');
    expect(localDownload?.getAttribute("href")).toBe(
      "/api/v1/projects/p1/files/raw?path=docs%2Freport.pdf&sessionId=s-wt&download=1",
    );
    expect(localDownload?.hasAttribute("download")).toBe(true);
    expect(localNode.querySelector('[data-testid="drawer-pdf-open-tab"]')).toBeNull();
    await act(async () => root?.unmount());
    root = null;
    localNode.remove();

    setHostname("su.suduo.dev");
    const remoteNode = await render(
      <Drawer
        state={{ mode: "preview", content: pdf }}
        projectId="p1"
        sessionId="s-wt"
        targets={["open"]}
        onClose={vi.fn()}
        onSystemOpen={vi.fn()}
      />,
    );
    const openTab = remoteNode.querySelector<HTMLAnchorElement>('[data-testid="drawer-pdf-open-tab"]');
    expect(openTab).not.toBeNull();
    expect(openTab?.getAttribute("href")).toBe("/api/v1/projects/p1/files/raw?path=docs%2Freport.pdf&sessionId=s-wt");
    expect(openTab?.getAttribute("target")).toBe("_blank");
    expect(openTab?.getAttribute("rel")).toBe("noopener");
    expect(remoteNode.querySelector('[data-testid="drawer-download"]')).not.toBeNull();
    expect(remoteNode.querySelector('[data-testid="open-menu"]')).toBeNull();
  });

  it("无法预览页与兜底页都有下载按钮（本机和远程都显示，链接带 download=1 与 sessionId）", async () => {
    const docx: FileContentDto = {
      path: "docs/spec.docx",
      type: "binary",
      mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      size: 2048,
    } as FileContentDto;

    setHostname("su.suduo.dev");
    const node = await render(
      <Drawer
        state={{ mode: "preview", content: docx }}
        projectId="p1"
        sessionId="s-wt"
        targets={["open"]}
        onClose={vi.fn()}
        onSystemOpen={vi.fn()}
      />,
    );
    const headDownload = node.querySelector<HTMLAnchorElement>('[data-testid="drawer-download"]');
    const bodyDownload = node.querySelector<HTMLAnchorElement>('[data-testid="drawer-unpreviewable-download"]');
    expect(headDownload?.getAttribute("href")).toBe(
      "/api/v1/projects/p1/files/raw?path=docs%2Fspec.docx&sessionId=s-wt&download=1",
    );
    expect(bodyDownload?.getAttribute("href")).toBe(
      "/api/v1/projects/p1/files/raw?path=docs%2Fspec.docx&sessionId=s-wt&download=1",
    );
    expect(node.querySelector('[data-testid="open-menu"]')).toBeNull();

    await act(async () =>
      root?.render(
        <Drawer
          state={{ mode: "fallback", path: "/tmp/archive.zip", message: "无法预览" }}
          projectId="p1"
          sessionId="s-wt"
          targets={["reveal"]}
          onClose={vi.fn()}
          onSystemOpen={vi.fn()}
        />,
      ),
    );
    const fallbackDownload = node.querySelector<HTMLAnchorElement>('[data-testid="drawer-fallback-download"]');
    expect(fallbackDownload?.getAttribute("href")).toBe("/api/v2/local/files/raw?path=%2Ftmp%2Farchive.zip&download=1");
    expect(fallbackDownload?.hasAttribute("download")).toBe(true);
  });
});

describe("远程上传超限提示（> 100 MB 不发请求；本机不受影响）", () => {
  const OVER_100M = REMOTE_UPLOAD_LIMIT_BYTES + 1;

  it("需求附件：远程超过 100 MB 不发请求并提示；本机超过 100 MB 照常发请求", async () => {
    const uploadSpy = vi
      .spyOn(api, "uploadRequirementAttachment")
      .mockResolvedValue({ attachment: { id: "att-1" } as never, requirementVersion: 1 });

    setHostname("su.suduo.dev");
    enqueueUploads(new QueryClient(), "req-1", [sizedFile("big.zip", OVER_100M)], 0);
    await Promise.resolve();
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(uploadQueueSnapshot("req-1")[0]).toMatchObject({
      state: "failed",
      retryable: false,
      error: "远程最多传 100 MB，更大的文件请在 Mac 上传",
    });

    resetUploadQueues();
    setHostname("127.0.0.1");
    enqueueUploads(new QueryClient(), "req-1", [sizedFile("big.zip", OVER_100M)], 0);
    await Promise.resolve();
    expect(uploadSpy).toHaveBeenCalledTimes(1);
  });

  it("房间文件：远程超过 100 MB 不发请求并提示；本机照常发请求", async () => {
    const uploadSpy = vi.spyOn(api, "uploadRoomFile").mockResolvedValue({ id: "rf-1" } as never);

    setHostname("su.suduo.dev");
    addDraftFiles("room-1:main", "room-1", [sizedFile("video.mp4", OVER_100M, "video/mp4")]);
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(getDraft("room-1:main").files[0]).toMatchObject({
      state: "failed",
      error: "远程最多传 100 MB，更大的文件请在 Mac 上传",
    });

    resetDrafts();
    setHostname("127.0.0.1");
    addDraftFiles("room-1:main", "room-1", [sizedFile("video.mp4", OVER_100M, "video/mp4")]);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
  });

  it("评论文件：远程超过 100 MB 拒绝添加且不发请求并提示；本机允许添加", async () => {
    const uploadSpy = vi.spyOn(api, "uploadCommentFile").mockResolvedValue({ id: "cf-1" } as never);
    let latest!: ReturnType<typeof useCommentFiles>;
    function Probe() {
      latest = useCommentFiles("req-1");
      return null;
    }

    setHostname("su.suduo.dev");
    await render(<Probe />);
    await act(async () => latest.add([sizedFile("dump.tar", OVER_100M)]));
    expect(latest.files).toHaveLength(0);
    expect(latest.rejected).toBe("远程最多传 100 MB，更大的文件请在 Mac 上传");
    expect(uploadSpy).not.toHaveBeenCalled();

    setHostname("127.0.0.1");
    await act(async () => latest.add([sizedFile("dump.tar", OVER_100M)]));
    expect(latest.files).toHaveLength(1);
    expect(latest.rejected).toBeNull();
  });

  it("api 层兜底：远程直接调用上传接口超过 100 MB 不创建 XHR", async () => {
    const xhrSpy = vi.fn();
    vi.stubGlobal("XMLHttpRequest", xhrSpy);
    setHostname("su.suduo.dev");
    const big = sizedFile("huge.bin", OVER_100M);
    await expect(api.uploadRequirementAttachment("req-1", big, "k1", () => undefined)).rejects.toMatchObject({
      status: 413,
      message: "远程最多传 100 MB，更大的文件请在 Mac 上传",
    });
    await expect(api.uploadRoomFile("room-1", big, () => undefined)).rejects.toMatchObject({
      status: 413,
      message: "远程最多传 100 MB，更大的文件请在 Mac 上传",
    });
    await expect(api.uploadCommentFile("req-1", big, () => undefined)).rejects.toMatchObject({
      status: 413,
      message: "远程最多传 100 MB，更大的文件请在 Mac 上传",
    });
    expect(xhrSpy).not.toHaveBeenCalled();
  });
});

/** 文件查看器是按需加载的：等它挂上来。 */
async function waitForMediaViewer(): Promise<void> {
  for (let round = 0; round < 50 && document.body.querySelector(".yarl__root") === null; round += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}
