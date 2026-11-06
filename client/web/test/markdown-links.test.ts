import { describe, expect, it } from "vitest";
import { checkProjectAndLocal, FileExistenceStore } from "../src/ui/file-existence.js";
import {
  isLocalPath,
  markdownUrlTransform,
  normalizeLocalPath,
  normalizeRelativePath,
  pathTokenCandidates,
  resolveMarkdownLink,
  resolvePathText,
} from "../src/ui/markdown-links.js";

const ROOT = "/code/order";

describe("Markdown 链接分类（需求 4.6）", () => {
  it("网页与邮件链接照旧新标签打开；页内锚点照旧", () => {
    expect(resolveMarkdownLink("https://example.com/a?b=1", ROOT)).toEqual({ kind: "external", href: "https://example.com/a?b=1" });
    expect(resolveMarkdownLink("http://127.0.0.1:3000", ROOT)).toEqual({ kind: "external", href: "http://127.0.0.1:3000" });
    expect(resolveMarkdownLink("mailto:pm@example.com", ROOT)).toEqual({ kind: "external", href: "mailto:pm@example.com" });
    expect(resolveMarkdownLink("#user-content-fn-1", ROOT)).toEqual({ kind: "anchor", href: "#user-content-fn-1" });
  });

  it("项目内相对路径：src/a.ts、./src/a.ts，行号写法 :12、:12:5、#L12、:12-20", () => {
    expect(resolveMarkdownLink("src/a.ts", ROOT)).toEqual({ kind: "file", path: "src/a.ts", line: null });
    expect(resolveMarkdownLink("./src/a.ts", ROOT)).toEqual({ kind: "file", path: "src/a.ts", line: null });
    expect(resolveMarkdownLink("src/a.ts:12", ROOT)).toEqual({ kind: "file", path: "src/a.ts", line: 12 });
    expect(resolveMarkdownLink("src/a.ts:12:5", ROOT)).toEqual({ kind: "file", path: "src/a.ts", line: 12 });
    expect(resolveMarkdownLink("src/a.ts#L12", ROOT)).toEqual({ kind: "file", path: "src/a.ts", line: 12 });
    expect(resolveMarkdownLink("src/a.ts#L12-L20", ROOT)).toEqual({ kind: "file", path: "src/a.ts", line: 12 });
    expect(resolveMarkdownLink("src/a.ts:12-20", ROOT)).toEqual({ kind: "file", path: "src/a.ts", line: 12 });
    expect(resolveMarkdownLink("README.md#安装", ROOT)).toEqual({ kind: "file", path: "README.md", line: null });
  });

  it("没有目录的文件名带行号（a.ts:12）不当成协议", () => {
    expect(resolveMarkdownLink("a.ts:12", ROOT)).toEqual({ kind: "file", path: "a.ts", line: 12 });
    expect(resolveMarkdownLink("Makefile", ROOT)).toEqual({ kind: "file", path: "Makefile", line: null });
  });

  it("项目内绝对路径换成相对路径；file:// 也认", () => {
    expect(resolveMarkdownLink("/code/order/src/a.ts", ROOT)).toEqual({ kind: "file", path: "src/a.ts", line: null });
    expect(resolveMarkdownLink("/code/order/src/a.ts:30", ROOT)).toEqual({ kind: "file", path: "src/a.ts", line: 30 });
    expect(resolveMarkdownLink("file:///code/order/src/a.ts#L7", ROOT)).toEqual({ kind: "file", path: "src/a.ts", line: 7 });
    expect(resolveMarkdownLink("/code/order/src/a.ts", "/code/order/")).toEqual({ kind: "file", path: "src/a.ts", line: null });
    // 写法不规整的项目内绝对路径先规整再比，仍按项目内处理（⌘ 点击用编辑器打开）。
    for (const href of ["/code/./order/src/a.ts", "/code/order/../order/src/a.ts", "/code//order/src/a.ts"]) {
      expect(resolveMarkdownLink(href, ROOT)).toEqual({ kind: "file", path: "src/a.ts", line: null });
    }
  });

  it("URL 编码先解码（中文、空格）", () => {
    expect(resolveMarkdownLink("docs/%E9%9C%80%E6%B1%82%20%E8%AF%B4%E6%98%8E.md:3", ROOT)).toEqual({
      kind: "file",
      path: "docs/需求 说明.md",
      line: 3,
    });
    expect(resolveMarkdownLink("/code/order/%E4%B8%AD%E6%96%87.ts", ROOT)).toEqual({ kind: "file", path: "中文.ts", line: null });
  });

  it("项目外的绝对路径与 ~/ 开头的：也是文件路径，保留绝对写法（会话回答里生成文件与项目外路径可点击 R1）", () => {
    expect(resolveMarkdownLink("/etc/hosts", ROOT)).toEqual({ kind: "file", path: "/etc/hosts", line: null });
    expect(resolveMarkdownLink("/code/order-2/a.ts:7", ROOT)).toEqual({ kind: "file", path: "/code/order-2/a.ts", line: 7 });
    expect(resolveMarkdownLink("/tmp/lk19-mockup/out/", ROOT)).toEqual({ kind: "file", path: "/tmp/lk19-mockup/out", line: null });
    expect(resolveMarkdownLink("/code/order/../other/./a.ts", ROOT)).toEqual({ kind: "file", path: "/code/other/a.ts", line: null });
    expect(resolveMarkdownLink("~/notes.md", ROOT)).toEqual({ kind: "file", path: "~/notes.md", line: null });
    expect(resolveMarkdownLink("file:///tmp/a.png", ROOT)).toEqual({ kind: "file", path: "/tmp/a.png", line: null });
  });

  it("越出项目的相对路径、越过根的绝对路径、~user、不认识的协议：只显示文字", () => {
    expect(resolveMarkdownLink("../other/a.ts", ROOT)).toEqual({ kind: "text" });
    expect(resolveMarkdownLink("src/../../a.ts", ROOT)).toEqual({ kind: "text" });
    expect(resolveMarkdownLink("/../a.ts", ROOT)).toEqual({ kind: "text" });
    expect(resolveMarkdownLink("/", ROOT)).toEqual({ kind: "text" });
    expect(resolveMarkdownLink("~", ROOT)).toEqual({ kind: "text" });
    expect(resolveMarkdownLink("~sue/notes.md", ROOT)).toEqual({ kind: "text" });
    expect(resolveMarkdownLink("vscode://file/code/order/a.ts", ROOT)).toEqual({ kind: "text" });
    expect(resolveMarkdownLink("tel:10086", ROOT)).toEqual({ kind: "text" });
    expect(resolveMarkdownLink("", ROOT)).toEqual({ kind: "text" });
    expect(resolveMarkdownLink(undefined, ROOT)).toEqual({ kind: "text" });
  });

  it("不知道项目目录时：绝对路径按项目外处理，相对路径仍按项目内处理", () => {
    expect(resolveMarkdownLink("/code/order/src/a.ts", "")).toEqual({ kind: "file", path: "/code/order/src/a.ts", line: null });
    expect(resolveMarkdownLink("src/a.ts:4", "")).toEqual({ kind: "file", path: "src/a.ts", line: 4 });
  });

  it("Windows 路径", () => {
    expect(resolveMarkdownLink("C:\\work\\order\\src\\a.ts:9", "C:\\work\\order")).toEqual({ kind: "file", path: "src/a.ts", line: 9 });
    expect(resolveMarkdownLink("C:/other/a.ts", "C:\\work\\order")).toEqual({ kind: "file", path: "C:/other/a.ts", line: null });
  });

  it("相对路径规整：去掉 . 与多余斜杠，折叠 ..", () => {
    expect(normalizeRelativePath("./src//a/../b.ts")).toBe("src/b.ts");
    expect(normalizeRelativePath("..")).toBeNull();
    expect(normalizeRelativePath(".")).toBeNull();
  });

  it("项目外路径规整与区分：保留开头的 / 或盘符；项目内的是相对路径", () => {
    expect(normalizeLocalPath("/tmp//x/./y/../a.png")).toBe("/tmp/x/a.png");
    expect(normalizeLocalPath("C:/work/../a.ts")).toBe("C:/a.ts");
    expect(normalizeLocalPath("/..")).toBeNull();
    expect(normalizeLocalPath("src/a.ts")).toBeNull();
    for (const path of ["/tmp/a.png", "~/a.md", "C:/a.ts", "C:\\a.ts", "\\server\\a"]) expect(isLocalPath(path)).toBe(true);
    for (const path of ["src/a.ts", ".suduo/out/a.png", "~a/b", "a:b"]) expect(isLocalPath(path)).toBe(false);
  });

  it("地址过滤：放行带行号的文件名与相对路径，拦掉会执行脚本的协议", () => {
    expect(markdownUrlTransform("a.ts:12")).toBe("a.ts:12");
    expect(markdownUrlTransform("src/a.ts#L3")).toBe("src/a.ts#L3");
    expect(markdownUrlTransform("https://example.com")).toBe("https://example.com");
    expect(markdownUrlTransform("javascript:alert(1)")).toBe("");
    expect(markdownUrlTransform(" JavaScript:alert(1)")).toBe("");
    expect(markdownUrlTransform("data:text/html;base64,xx")).toBe("");
  });
});

describe("会话回答里的文件路径：候选识别", () => {
  it("带 / 或有扩展名、没有空白的才是候选；标识符、版本号、命令、网址不是", () => {
    expect(resolvePathText("Appreciation-admin/src/views/A.vue:401", "/p")).toEqual({
      path: "Appreciation-admin/src/views/A.vue",
      line: 401,
    });
    expect(resolvePathText("src/a.ts#L12", "/p")).toEqual({ path: "src/a.ts", line: 12 });
    expect(resolvePathText("package.json", "/p")).toEqual({ path: "package.json", line: null });
    expect(resolvePathText("/p/src/a.ts:3", "/p")).toEqual({ path: "src/a.ts", line: 3 });
    expect(resolvePathText(".suduo/out/profile/1-默认.png", "/p")).toEqual({ path: ".suduo/out/profile/1-默认.png", line: null });
    // 项目外的绝对路径与 ~/ 开头的也是候选（会话回答里生成文件与项目外路径可点击）。
    expect(resolvePathText("/etc/hosts", "/p")).toEqual({ path: "/etc/hosts", line: null });
    expect(resolvePathText("/tmp/lk19-mockup/out/", "/p")).toEqual({ path: "/tmp/lk19-mockup/out", line: null });
    expect(resolvePathText("~/.codex/config.toml", "/p")).toEqual({ path: "~/.codex/config.toml", line: null });
    for (const text of ["receiverSnapshot", "2.0.1", "npm run build", "https://a.com/x.js", "../x.ts", "/", "~", ""]) {
      expect(resolvePathText(text, "/p")).toBeNull();
    }
  });

  it("正文片段：依次尝试整段、去掉前后贴着的中文、去掉句末的点", () => {
    const candidates = pathTokenCandidates("金额在src/cart.js:16里", "/p");
    expect(candidates.map((item) => [item.before, item.text, item.after])).toEqual([
      ["", "金额在src/cart.js:16里", ""],
      ["金额在", "src/cart.js:16里", ""],
      ["", "金额在src/cart.js:16", "里"],
      ["金额在", "src/cart.js:16", "里"],
    ]);
    expect(candidates.at(-1)).toMatchObject({ path: "src/cart.js", line: 16 });
    const dotted = pathTokenCandidates("src/a.ts.", "/p");
    expect(dotted[0]).toMatchObject({ path: "src/a.ts", text: "src/a.ts", after: "." });
  });
});

describe("文件存在确认：批量、缓存与过期", () => {
  it("同一轮的请求合成一批；存在的永久缓存，不存在的 15 秒后重问；失败当作不知道", async () => {
    let now = 0;
    const calls: string[][] = [];
    let fail = false;
    const store = new FileExistenceStore(async (paths) => {
      calls.push([...paths]);
      if (fail) throw new Error("offline");
      return { files: paths.filter((path) => path.startsWith("src/")), directories: paths.filter((path) => path === "docs") };
    }, () => now);
    store.request("src/a.ts");
    store.request("x.ts");
    store.request("docs");
    store.request("src/a.ts");
    expect(store.get("src/a.ts")).toBe("unknown");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual([["src/a.ts", "x.ts", "docs"]]);
    expect(store.get("src/a.ts")).toBe("file");
    expect(store.get("docs")).toBe("directory");
    expect(store.get("x.ts")).toBe("missing");

    store.request("src/a.ts");
    store.request("docs");
    store.request("x.ts");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toHaveLength(1);
    now = 16_000;
    store.request("x.ts");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual([["src/a.ts", "x.ts", "docs"], ["x.ts"]]);

    fail = true;
    store.request("src/b.ts");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.get("src/b.ts")).toBe("unknown");
  });
});

describe("项目内外分两路确认", () => {
  const isLocal = (path: string) => path.startsWith("/");

  it("两路结果合并；一路失败只把那一路记作失败；超长路径不发出去", async () => {
    const sent: string[][] = [];
    const long = "/" + "a".repeat(1100);
    const result = await checkProjectAndLocal(
      ["src/a.ts", "/tmp/x.png", "docs", long],
      isLocal,
      async (paths) => {
        sent.push(paths);
        return { files: ["src/a.ts"], directories: ["docs"] };
      },
      async (paths) => {
        sent.push(paths);
        throw new Error("400");
      },
    );
    expect(sent).toEqual([["src/a.ts", "docs"], ["/tmp/x.png"]]);
    expect(result).toEqual({ files: ["src/a.ts"], directories: ["docs"], failed: ["/tmp/x.png"] });
  });

  it("没有某一路的路径时不发那一路的请求", async () => {
    let local = 0;
    const result = await checkProjectAndLocal(["src/a.ts"], isLocal, async () => ({ files: ["src/a.ts"], directories: [] }), async () => {
      local += 1;
      return { files: [], directories: [] };
    });
    expect(local).toBe(0);
    expect(result.files).toEqual(["src/a.ts"]);
  });

  it("存在确认按 failed 记作失败：只显示文字，30 秒后重问", async () => {
    let now = 0;
    const calls: string[][] = [];
    const store = new FileExistenceStore(async (paths) => {
      calls.push([...paths]);
      return { files: ["src/a.ts"], directories: [], failed: ["/tmp/x.png"] };
    }, () => now);
    store.request("src/a.ts");
    store.request("/tmp/x.png");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.get("src/a.ts")).toBe("file");
    expect(store.get("/tmp/x.png")).toBe("unknown");
    now = 20_000;
    store.request("/tmp/x.png");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toHaveLength(1);
    now = 31_000;
    store.request("/tmp/x.png");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual([["src/a.ts", "/tmp/x.png"], ["/tmp/x.png"]]);
  });
});
