import { describe, expect, it } from "vitest";
import { larkTableUrl } from "@suduo/client-contracts";
import { larkLinkTarget, larkSiteOfHost, parseLarkLink } from "../src/infrastructure/lark/lark-url.js";
import { cellNames, cellOptions, LARK_CELL_TEXT_MAX, LARK_FIELD_TYPES, larkCell } from "../src/infrastructure/lark/lark-values.js";

/** 链接解析与单元格的读取侧转换（需求看板接入 Lark X3；技术设计第五节「单元（本机）」）。 */

describe("parseLarkLink", () => {
  it("多维表格链接：站点按域名（租户子域名也认）、token、表与视图", () => {
    expect(parseLarkLink("https://acme.sg.larksuite.com/base/bascnAbc123?table=tblXyz&view=vewQ1")).toEqual({
      site: "lark",
      kind: "base",
      token: "bascnAbc123",
      tableId: "tblXyz",
      viewId: "vewQ1",
      linkBase: "https://acme.sg.larksuite.com/base/bascnAbc123",
    });
    expect(parseLarkLink("acme.feishu.cn/base/bascnAbc123")).toMatchObject({ site: "feishu", kind: "base", tableId: null, viewId: null });
    expect(parseLarkLink("https://x.larkoffice.com/base/bascnAbc123?table=tbl1")).toMatchObject({ site: "feishu", tableId: "tbl1" });
  });

  it("知识库与文档链接；认不出的链接与站点", () => {
    expect(parseLarkLink("https://acme.larksuite.com/wiki/wikcnNode9?table=tblA&view=vewB")).toMatchObject({
      site: "lark",
      kind: "wiki",
      token: "wikcnNode9",
      tableId: "tblA",
      viewId: "vewB",
      linkBase: "https://acme.larksuite.com/wiki/wikcnNode9",
    });
    expect(parseLarkLink("https://acme.feishu.cn/docx/doxcnD0c")).toMatchObject({ site: "feishu", kind: "docx", token: "doxcnD0c" });
    expect(parseLarkLink("https://example.com/base/bascnAbc123")).toMatchObject({ site: null, kind: "unknown" });
    expect(parseLarkLink("https://acme.larksuite.com/sheets/shtcn1")).toMatchObject({ site: "lark", kind: "unknown" });
    expect(parseLarkLink("not a link at all")).toMatchObject({ kind: "unknown" });
    expect(parseLarkLink("")).toMatchObject({ kind: "unknown" });
    expect(parseLarkLink("ftp://acme.larksuite.com/base/x")).toMatchObject({ kind: "unknown" });
    // 带奇怪字符的表 id 不认（只挡明显不对的）。
    expect(parseLarkLink("https://acme.larksuite.com/base/bascn1?table=t%20b").tableId).toBeNull();
  });

  it("域名到站点；链接指向哪里；表链接拼法", () => {
    expect(larkSiteOfHost("open.larksuite.com")).toBe("lark");
    expect(larkSiteOfHost("FEISHU.CN")).toBe("feishu");
    expect(larkSiteOfHost("notlarksuite.com")).toBeNull();
    expect(larkLinkTarget("https://acme.larksuite.com/docx/doxcn1")).toBe("lark_doc");
    expect(larkLinkTarget("https://acme.feishu.cn/wiki/wikcn1")).toBe("lark_wiki");
    expect(larkLinkTarget("https://acme.feishu.cn/base/bascn1")).toBe("lark_base");
    expect(larkLinkTarget("https://acme.feishu.cn/file/boxcn1")).toBe("lark_other");
    expect(larkLinkTarget("https://www.figma.com/file/abc")).toBe("web");
    expect(larkLinkTarget("not a url")).toBe("web");
    expect(larkTableUrl("https://acme.larksuite.com/base/bascn1", "tbl1", "vew1")).toBe("https://acme.larksuite.com/base/bascn1?table=tbl1&view=vew1");
    expect(larkTableUrl("https://acme.larksuite.com/wiki/wik1", "tbl1", null)).toBe("https://acme.larksuite.com/wiki/wik1?table=tbl1");
  });
});

describe("larkCell", () => {
  const T = LARK_FIELD_TYPES;

  it("文本：字符串、分段数组（含 @ 与超链接分段）；空值为 null", () => {
    expect(larkCell("你好", { type: T.text })).toEqual({ kind: "text", text: "你好" });
    expect(
      larkCell(
        [
          { type: "text", text: "见 " },
          { type: "url", text: "需求文档", link: "https://acme.larksuite.com/docx/doxcn1" },
          { type: "mention", mentionType: "User", name: "小李", text: "@小李" },
        ],
        { type: T.text },
      ),
    ).toEqual({ kind: "text", text: "见 需求文档@小李", links: [{ text: "需求文档", url: "https://acme.larksuite.com/docx/doxcn1" }] });
    // 邮箱的 mailto 不当链接。
    expect(larkCell([{ type: "url", text: "a@b.c", link: "mailto:a@b.c" }], { type: T.text, uiType: "Email" })).toEqual({ kind: "text", text: "a@b.c" });
    expect(larkCell(null, { type: T.text })).toBeNull();
    expect(larkCell("  ", { type: T.text })).toBeNull();
    expect(larkCell([], { type: T.text })).toBeNull();
    expect(larkCell("x".repeat(LARK_CELL_TEXT_MAX + 10), { type: T.text })!.text).toHaveLength(LARK_CELL_TEXT_MAX + 1);
  });

  it("数字、进度、电话、自动编号", () => {
    expect(larkCell(2323.5, { type: T.number })).toEqual({ kind: "number", text: "2323.5" });
    expect(larkCell(0.66, { type: T.number, uiType: "Progress" })).toEqual({ kind: "number", text: "66%" });
    expect(larkCell("100", { type: T.number })).toEqual({ kind: "number", text: "100" });
    expect(larkCell("13800000000", { type: T.phone })).toEqual({ kind: "text", text: "13800000000" });
    expect(larkCell("17", { type: T.autoNumber })).toEqual({ kind: "text", text: "17" });
  });

  it("单选 / 多选带选项颜色序号；不在选项里的值颜色为 null", () => {
    const options = [
      { id: "opt1", name: "P0", color: 3 },
      { id: "opt2", name: "P1", color: 7 },
    ];
    expect(larkCell("P0", { type: T.singleSelect, options })).toEqual({ kind: "select", text: "P0", options: [{ name: "P0", color: 3 }] });
    expect(larkCell(["P1", "新的"], { type: T.multiSelect, options })).toEqual({
      kind: "select",
      text: "P1, 新的",
      options: [
        { name: "P1", color: 7 },
        { name: "新的", color: null },
      ],
    });
  });

  it("日期、创建时间（毫秒）→ ISO；复选框只认勾选", () => {
    expect(larkCell(1_700_000_000_000, { type: T.dateTime })).toEqual({ kind: "date", text: "2023-11-14T22:13:20.000Z", iso: "2023-11-14T22:13:20.000Z" });
    expect(larkCell(1_700_000_000_000, { type: T.createdTime })?.iso).toBe("2023-11-14T22:13:20.000Z");
    // 字段在 Lark 里设了显示格式：原样带给界面；text 仍是 ISO（搜索、Agent 用）。
    expect(larkCell(1_700_000_000_000, { type: T.modifiedTime, dateFormat: "yyyy/MM/dd" })).toEqual({
      kind: "date",
      text: "2023-11-14T22:13:20.000Z",
      iso: "2023-11-14T22:13:20.000Z",
      format: "yyyy/MM/dd",
    });
    expect(larkCell(true, { type: T.checkbox })).toEqual({ kind: "checkbox", text: "true", checked: true });
    expect(larkCell(false, { type: T.checkbox })).toBeNull();
  });

  it("人员、创建人（数组或单个对象）、群组 → 名字", () => {
    expect(larkCell([{ id: "ou_1", name: "小李", en_name: "Li" }, { id: "ou_2", en_name: "Wang" }], { type: T.user })).toEqual({
      kind: "people",
      text: "小李, Wang",
      names: ["小李", "Wang"],
    });
    expect(larkCell({ id: "ou_3", name: "小苏" }, { type: T.createdUser })).toMatchObject({ names: ["小苏"] });
    expect(larkCell([{ id: "oc_1", name: "项目群" }], { type: T.groupChat })).toMatchObject({ names: ["项目群"] });
  });

  it("超链接、附件（只给文件名）、关联（新旧两种写法）", () => {
    expect(larkCell({ link: "https://figma.com/x", text: "设计稿" }, { type: T.url })).toEqual({
      kind: "url",
      text: "设计稿",
      links: [{ text: "设计稿", url: "https://figma.com/x" }],
    });
    expect(larkCell({ link: "https://figma.com/x", text: "" }, { type: T.url })?.links).toEqual([{ text: "https://figma.com/x", url: "https://figma.com/x" }]);
    // 只认 http(s) 的链接（界面会做成可点的）。
    expect(larkCell({ link: "javascript:alert(1)", text: "x" }, { type: T.url })).toBeNull();
    const files = larkCell([{ file_token: "box1", name: "a.png", size: 1, type: "image/png", url: "u", tmp_url: "t" }], { type: T.attachment });
    expect(files).toEqual({ kind: "files", text: "a.png", names: ["a.png"] });
    expect(larkCell({ link_record_ids: ["rec1", "rec2"] }, { type: T.duplexLink })).toEqual({ kind: "other", text: "rec1, rec2" });
    expect(larkCell([{ record_ids: ["rec1"], table_id: "tbl", text: "上游", text_arr: ["上游"], type: "text" }], { type: T.singleLink })).toEqual({
      kind: "other",
      text: "上游",
    });
  });

  it("公式 / 查找引用：按内层类型转换；裸分段数组也认", () => {
    expect(larkCell({ type: 1, value: [{ type: "text", text: "合计 3" }] }, { type: T.formula })).toEqual({ kind: "text", text: "合计 3" });
    expect(larkCell({ type: 2, value: [42] }, { type: T.formula })).toEqual({ kind: "number", text: "42" });
    expect(larkCell({ type: 5, value: [1_700_000_000_000] }, { type: T.lookup })?.kind).toBe("date");
    // 查找引用的多个值逐个转换再连起来，不拼成一串。
    expect(larkCell({ type: 2, value: [1, 2, 3] }, { type: T.lookup })).toEqual({ kind: "number", text: "1, 2, 3" });
    expect(larkCell({ type: 3, value: ["P0", "P1"] }, { type: T.lookup })).toMatchObject({ kind: "select", text: "P0, P1", options: [{ name: "P0" }, { name: "P1" }] });
    expect(larkCell([{ type: "text", text: "旧接口" }], { type: T.lookup })).toEqual({ kind: "text", text: "旧接口" });
  });

  it("地理位置；不知道类型时按形状猜；认不出给截短的 JSON", () => {
    expect(larkCell({ full_address: "上海市某路 1 号", location: "121,31" }, { type: T.location })).toEqual({ kind: "text", text: "上海市某路 1 号" });
    expect(larkCell([{ type: "text", text: "a" }], null)).toEqual({ kind: "text", text: "a" });
    expect(larkCell(["x", "y"], null)).toEqual({ kind: "text", text: "x, y" });
    expect(larkCell(3, null)).toEqual({ kind: "number", text: "3" });
    expect(larkCell({ link: "https://x.test", text: "x" }, null)?.kind).toBe("url");
    expect(larkCell([{ name: "小李", id: "ou" }], null)?.names).toEqual(["小李"]);
    const unknown = larkCell({ weird: "x".repeat(400) }, { type: 9999 });
    expect(unknown?.kind).toBe("other");
    expect(unknown!.text.length).toBeLessThanOrEqual(201);
  });

  it("cellOptions / cellNames：负责人、标签、优先级取值", () => {
    expect(cellOptions(larkCell("P0", { type: T.singleSelect, options: [{ id: "o", name: "P0", color: 1 }] }))).toEqual([{ name: "P0", color: 1 }]);
    expect(cellOptions(larkCell("账号", { type: T.text }))).toEqual([{ name: "账号", color: null }]);
    expect(cellNames(larkCell([{ id: "ou", name: "小李" }], { type: T.user }))).toEqual(["小李"]);
    expect(cellNames(larkCell("产品-小李", { type: T.text }))).toEqual(["产品-小李"]);
    expect(cellNames(null)).toEqual([]);
  });
});
