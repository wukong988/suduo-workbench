// @vitest-environment jsdom

import type { FileContentDto } from "@suduo/client-contracts";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DESKTOP_QUERY, PHONE_QUERY } from "../src/ui/layout-tier.js";

const monacoProbe = vi.hoisted(() => ({
  loaded: vi.fn(),
  rendered: vi.fn(),
}));

vi.mock("../src/components/MonacoImpl.js", async () => {
  monacoProbe.loaded();
  const { createElement } = await import("react");
  return {
    default: (props: { mode: string; path: string }) => {
      monacoProbe.rendered(props);
      return createElement("div", { "data-testid": "monaco-impl-stub", "data-mode": props.mode, "data-path": props.path });
    },
  };
});

import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { Drawer } from "../src/components/Drawer.js";
import { MobileDiffView } from "../src/components/MobileDiffView.js";
import { MobileCodeView } from "../src/components/MobileCodeView.js";
import { truncateMiddlePath } from "../src/components/ChangesPanel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function stubViewportWidth(width: number): void {
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    matches: query === PHONE_QUERY ? width <= 767 : query === DESKTOP_QUERY ? width >= 1280 : false,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => true,
  }));
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function render(element: ReactElement): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<TooltipProvider>{element}</TooltipProvider>));
  return container;
}

async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  window.localStorage.clear();
  monacoProbe.loaded.mockClear();
  monacoProbe.rendered.mockClear();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("MobileDiffView", () => {
  it("行内显示旧 / 新行号、默认自动换行可切换不换行、支持上一处 / 下一处改动跳转", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    const original = [
      "line 1",
      "old alpha",
      "line 3",
      "line 4",
      "line 5",
      "line 6",
      "line 7",
      "line 8",
      "line 9",
      "old beta",
      "line 11",
    ].join("\n");
    const modified = [
      "line 1",
      "new alpha very long identifier to test wrapping",
      "line 3",
      "line 4",
      "line 5",
      "line 6",
      "line 7",
      "line 8",
      "line 9",
      "new beta",
      "extra line",
      "line 11",
    ].join("\n");

    const node = await render(<MobileDiffView mode="diff" original={original} modified={modified} path="src/export/csv.ts" />);
    const rootEl = node.querySelector('[data-testid="mobile-diff-view"]');
    expect(rootEl?.getAttribute("data-wrap")).toBe("true");

    const delRow = node.querySelector('[data-testid="mobile-diff-row"][data-kind="del"]');
    const addRow = node.querySelector('[data-testid="mobile-diff-row"][data-kind="add"]');
    expect(delRow?.getAttribute("data-old-line")).toBe("2");
    expect(delRow?.getAttribute("data-new-line")).toBe("");
    expect(addRow?.getAttribute("data-old-line")).toBe("");
    expect(addRow?.getAttribute("data-new-line")).toBe("2");

    // 2 处改动，点击「下一处 / 上一处」切换激活改动块并滚动定位
    expect(node.querySelector('[data-testid="mobile-diff-counter"]')?.textContent).toBe("第 1 / 2 处改动");
    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="mobile-diff-next"]')?.click();
    });
    expect(node.querySelector('[data-testid="mobile-diff-counter"]')?.textContent).toBe("第 2 / 2 处改动");
    expect(scrollIntoView).toHaveBeenCalled();
    expect(node.querySelector('[data-testid="mobile-diff-row"][data-change-index="1"]')?.getAttribute("data-active-change")).toBe("true");

    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="mobile-diff-prev"]')?.click();
    });
    expect(node.querySelector('[data-testid="mobile-diff-counter"]')?.textContent).toBe("第 1 / 2 处改动");

    // 切换不换行（横向滚动）
    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="mobile-diff-wrap-toggle"]')?.click();
    });
    expect(rootEl?.getAttribute("data-wrap")).toBe("false");
  });

  it("patch 模式解析统一 diff 文本并展示 hunk、行号与增删行", async () => {
    const patch = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,3 +10,4 @@ export function demo()",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 20;",
      "+const c = 30;",
      " return a + b;",
    ].join("\n");

    const node = await render(<MobileDiffView mode="patch" patch={patch} path="src/a.ts" />);
    expect(node.querySelector('[data-testid="mobile-diff-view"]')?.getAttribute("data-mode")).toBe("patch");
    expect(node.querySelector('[data-testid="mobile-diff-hunk"]')?.textContent).toContain("@@ -10,3 +10,4 @@");

    const delRow = node.querySelector('[data-testid="mobile-diff-row"][data-kind="del"]');
    const addRows = node.querySelectorAll('[data-testid="mobile-diff-row"][data-kind="add"]');
    expect(delRow?.getAttribute("data-old-line")).toBe("11");
    expect(addRows.length).toBe(2);
    expect(addRows[0]?.getAttribute("data-new-line")).toBe("11");
    expect(addRows[1]?.getAttribute("data-new-line")).toBe("12");
    expect(node.querySelector('[data-testid="mobile-diff-counter"]')?.textContent).toBe("第 1 / 1 处改动");
  });
});

describe("MobileCodeView", () => {
  it("展示行号、换行开关、字号 A− / A+ 持久化到 localStorage，并滚动高亮定位行", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    const code = "const a = 1;\nconst b = 2;\nconst target = 3;\nconst d = 4;";
    const node = await render(<MobileCodeView text={code} path="src/demo.ts" revealLine={3} />);

    const lines = node.querySelectorAll('[data-testid="mobile-code-line"]');
    expect(lines.length).toBe(4);
    expect(lines[2]?.getAttribute("data-line")).toBe("3");
    expect(lines[2]?.getAttribute("data-highlighted")).toBe("true");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    // 换行切换
    const rootEl = node.querySelector('[data-testid="mobile-code-view"]');
    expect(rootEl?.getAttribute("data-wrap")).toBe("true");
    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="mobile-code-wrap-toggle"]')?.click();
    });
    expect(rootEl?.getAttribute("data-wrap")).toBe("false");

    // 字号 A+ / A− 调整并写入 localStorage
    expect(node.querySelector('[data-testid="mobile-code-font-size"]')?.textContent).toBe("12px");
    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="mobile-code-font-inc"]')?.click();
    });
    expect(node.querySelector('[data-testid="mobile-code-font-size"]')?.textContent).toBe("13px");
    expect(window.localStorage.getItem("suduo.mobile.codeFontSize")).toBe("13");

    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="mobile-code-font-dec"]')?.click();
      node.querySelector<HTMLButtonElement>('[data-testid="mobile-code-font-dec"]')?.click();
    });
    expect(node.querySelector('[data-testid="mobile-code-font-size"]')?.textContent).toBe("11px");
    expect(window.localStorage.getItem("suduo.mobile.codeFontSize")).toBe("11");
  });
});

describe("Drawer 手机档与电脑档形态切换", () => {
  it("手机档查看 diff、patch、代码时不请求 Monaco，且预览底部固定下载按钮地址正确", async () => {
    stubViewportWidth(393);
    const diffState = {
      mode: "diff" as const,
      diff: {
        path: "src/export/csv-formatter.ts",
        kind: "modified" as const,
        before: "const x = 1;\n",
        after: "const x = 2;\n",
      },
    };
    const node = await render(
      <Drawer state={diffState} projectId="p1" sessionId="s1" targets={[]} onClose={vi.fn()} onSystemOpen={vi.fn()} />,
    );
    await flush();
    expect(node.querySelector('[data-testid="mobile-diff-view"]')).not.toBeNull();
    expect(monacoProbe.loaded).not.toHaveBeenCalled();

    // 切到 patch 模式同样走 MobileDiffView
    await act(async () =>
      root?.render(
        <TooltipProvider>
          <Drawer
            state={{ mode: "patch", path: "src/a.ts", diff: "@@ -1,1 +1,1 @@\n-old\n+new", label: "待确认" }}
            projectId="p1"
            targets={[]}
            onClose={vi.fn()}
            onSystemOpen={vi.fn()}
          />
        </TooltipProvider>,
      ),
    );
    await flush();
    expect(node.querySelector('[data-testid="mobile-diff-view"]')?.getAttribute("data-mode")).toBe("patch");
    expect(monacoProbe.loaded).not.toHaveBeenCalled();

    // 切到代码预览：走 MobileCodeView、高亮定位行、底部固定下载按钮指向 raw 下载地址、不请求 Monaco
    const codeFile: FileContentDto = {
      path: "src/export/csv-formatter.ts",
      type: "text",
      text: "line 1\nline 2\nline 3",
      mediaType: "text/plain",
      size: 20,
      truncated: false,
    };
    await act(async () =>
      root?.render(
        <TooltipProvider>
          <Drawer
            state={{ mode: "preview", content: codeFile, line: 2 }}
            projectId="p1"
            sessionId="s1"
            targets={[]}
            onClose={vi.fn()}
            onSystemOpen={vi.fn()}
          />
        </TooltipProvider>,
      ),
    );
    await flush();
    expect(node.querySelector('[data-testid="mobile-code-view"]')).not.toBeNull();
    expect(node.querySelector('[data-testid="mobile-code-line"][data-line="2"]')?.getAttribute("data-highlighted")).toBe("true");
    const downloadHref = node.querySelector<HTMLAnchorElement>('[data-testid="drawer-download"]')?.getAttribute("href");
    expect(downloadHref).toBe("/api/v1/projects/p1/files/raw?path=src%2Fexport%2Fcsv-formatter.ts&sessionId=s1&download=1");
    expect(monacoProbe.loaded).not.toHaveBeenCalled();
  });

  it("手机档 Markdown、图片、PDF、CSV 预览沿用现有组件，并保留底部下载按钮", async () => {
    stubViewportWidth(393);
    const mdFile: FileContentDto = {
      path: "docs/guide.md",
      type: "text",
      text: "# 指南标题\n\n正文段落",
      mediaType: "text/markdown",
      size: 24,
      truncated: false,
    };
    const node = await render(
      <Drawer state={{ mode: "preview", content: mdFile }} projectId="p1" targets={[]} onClose={vi.fn()} onSystemOpen={vi.fn()} />,
    );
    expect(node.querySelector(".md h1")?.textContent).toBe("指南标题");
    expect(node.querySelector<HTMLAnchorElement>('[data-testid="drawer-download"]')?.getAttribute("href")).toContain("download=1");

    const imgFile: FileContentDto = {
      path: "assets/logo.png",
      type: "image",
      url: "/api/v1/projects/p1/files/raw?path=assets%2Flogo.png",
      mediaType: "image/png",
      size: 1024,
    };
    await act(async () =>
      root?.render(
        <TooltipProvider>
          <Drawer state={{ mode: "preview", content: imgFile }} projectId="p1" targets={[]} onClose={vi.fn()} onSystemOpen={vi.fn()} />
        </TooltipProvider>,
      ),
    );
    expect(node.querySelector("img")?.getAttribute("src")).toBe(imgFile.url);
    expect(node.querySelector('[data-testid="drawer-download"]')).not.toBeNull();

    const pdfFile: FileContentDto = {
      path: "docs/spec.pdf",
      type: "binary",
      mediaType: "application/pdf",
      size: 4096,
    };
    await act(async () =>
      root?.render(
        <TooltipProvider>
          <Drawer state={{ mode: "preview", content: pdfFile }} projectId="p1" targets={[]} onClose={vi.fn()} onSystemOpen={vi.fn()} />
        </TooltipProvider>,
      ),
    );
    expect(node.querySelector("iframe")?.getAttribute("src")).toContain("spec.pdf");
    expect(node.querySelector('[data-testid="drawer-pdf-open-tab"]')).not.toBeNull();

    const csvFile: FileContentDto = {
      path: "data/orders.csv",
      type: "text",
      text: "id,amount\n1,12.50\n2,99.00",
      mediaType: "text/csv",
      size: 32,
      truncated: false,
    };
    await act(async () =>
      root?.render(
        <TooltipProvider>
          <Drawer state={{ mode: "preview", content: csvFile }} projectId="p1" targets={[]} onClose={vi.fn()} onSystemOpen={vi.fn()} />
        </TooltipProvider>,
      ),
    );
    expect(node.querySelector("table")).not.toBeNull();
    expect(monacoProbe.loaded).not.toHaveBeenCalled();
  });

  it("电脑档 Drawer 保持使用 MonacoView，不渲染手机轻量查看器", async () => {
    stubViewportWidth(1440);
    const diffState = {
      mode: "diff" as const,
      diff: {
        path: "src/app.ts",
        kind: "modified" as const,
        before: "const a = 1;",
        after: "const a = 2;",
      },
    };
    const node = await render(
      <Drawer state={diffState} projectId="p1" targets={[]} onClose={vi.fn()} onSystemOpen={vi.fn()} />,
    );
    await vi.waitFor(() => expect(monacoProbe.loaded).toHaveBeenCalled());
    expect(node.querySelector('[data-testid="monaco-impl-stub"]')).not.toBeNull();
    expect(node.querySelector('[data-testid="mobile-diff-view"]')).toBeNull();
  });
});

describe("truncateMiddlePath", () => {
  it("短路径保持原样，长路径中间省略并尽量保留开头目录与文件名", () => {
    expect(truncateMiddlePath("src/a.ts", 34)).toBe("src/a.ts");
    const shortened = truncateMiddlePath("client/web/src/features/sessions/components/order-export.service.ts", 34);
    expect(shortened).toContain("…");
    expect(shortened.endsWith("order-export.service.ts")).toBe(true);
    expect(shortened.length).toBeLessThanOrEqual(34);
  });
});
