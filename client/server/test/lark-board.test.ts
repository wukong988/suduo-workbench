import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRuntime, ApproveResult, LarkSite, RuntimeEventDraft, StartThreadResult, StartTurnResult } from "@suduo/client-contracts";
import type { ExternalItemDto, ProjectExternalBoardDto } from "@suduo/cloud-contracts";
import { ApiError } from "../src/application/api-error.js";
import { guessMapping, larkCacheSignal, LarkBoardService, snapshotTitle, toApiError } from "../src/application/lark/lark-board-service.js";
import { LarkBitable } from "../src/infrastructure/lark/lark-bitable.js";
import { LarkClient, type LarkTokenSource } from "../src/infrastructure/lark/lark-client.js";
import { LarkApiError } from "../src/infrastructure/lark/lark-errors.js";
import { LARK_FIELD_TYPES } from "../src/infrastructure/lark/lark-values.js";
import { RequirementsCredentialStore } from "../src/infrastructure/requirements-v2/credential-store.js";
import { RequirementsRemoteClient } from "../src/infrastructure/requirements-v2/remote-client.js";
import { RequirementsSettingsStore } from "../src/infrastructure/requirements-v2/settings-store.js";
import { FakeLark, type FakeRecord, type FakeTable } from "./helpers/fake-lark.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/**
 * Lark 看板（需求看板接入 Lark X3；技术设计第五节「集成（本机，假 Lark 服务）」）：识别链接（多维表格 / 知识库 / 没指明表 /
 * 站点不同 / 没有权限）、看板（翻页、5000 行上限、缓存与刷新、字段对应对不上）、行详情（现在的表、旧表、标题快照尽力更新）、
 * 错误归类与本机端点（含云端外部看板一比一转发）。全部对着本地假 Lark 与假云端，从不访问真实的 Lark。
 */

const BASE = "bascnBase1";
const TABLE = "tblReq";
const USER = { id: "user-1", displayName: "小苏" };
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const STATUS_OPTIONS = [
  { id: "opt1", name: "待办", color: 0 },
  { id: "opt2", name: "开发中", color: 5 },
  { id: "opt3", name: "已发布", color: 9 },
];

function reqTable(records: FakeRecord[] = defaultRecords()): FakeTable {
  return {
    table_id: TABLE,
    name: "需求",
    fields: [
      { field_id: "fldTitle", field_name: "需求名", type: LARK_FIELD_TYPES.text, ui_type: "Text", is_primary: true, property: null },
      { field_id: "fldStatus", field_name: "状态", type: LARK_FIELD_TYPES.singleSelect, ui_type: "SingleSelect", property: { options: STATUS_OPTIONS } },
      {
        field_id: "fldPri",
        field_name: "优先级",
        type: LARK_FIELD_TYPES.singleSelect,
        ui_type: "SingleSelect",
        property: { options: [{ id: "p0", name: "P0", color: 1 }, { id: "p1", name: "P1", color: 2 }] },
      },
      { field_id: "fldOwner", field_name: "负责人", type: LARK_FIELD_TYPES.user, ui_type: "User", property: null },
      { field_id: "fldModule", field_name: "模块", type: LARK_FIELD_TYPES.multiSelect, ui_type: "MultiSelect", property: { options: [{ id: "m1", name: "账号", color: 4 }] } },
      { field_id: "fldProgress", field_name: "进展", type: LARK_FIELD_TYPES.text, ui_type: "Text", property: null },
      { field_id: "fldDoc", field_name: "需求文档", type: LARK_FIELD_TYPES.url, ui_type: "Url", property: null },
    ],
    views: [
      { view_id: "vewAll", view_name: "全部", view_type: "grid" },
      { view_id: "vewDev", view_name: "开发中", view_type: "kanban" },
    ],
    records,
    viewRecords: { vewDev: ["rec2"] },
  };
}

function defaultRecords(): FakeRecord[] {
  return [
    {
      record_id: "rec1",
      fields: {
        需求名: [{ type: "text", text: "注册流程简化" }],
        状态: "开发中",
        优先级: "P1",
        负责人: [{ id: "ou_li", name: "小李" }],
        模块: ["账号"],
        进展: [{ type: "text", text: "10/16 完成手机号登录改造\n下一步接验证码" }],
        需求文档: { link: "https://acme.larksuite.com/docx/doxcnPrd", text: "需求文档" },
      },
    },
    { record_id: "rec2", fields: { 需求名: [{ type: "text", text: "订单导出" }], 状态: "待办" } },
    { record_id: "rec3", fields: { 需求名: [{ type: "text", text: "没分列的行" }] } },
  ];
}

function boardConfig(patch: Partial<ProjectExternalBoardDto> = {}): ProjectExternalBoardDto {
  return {
    id: "board-1",
    projectId: "proj-1",
    source: "lark",
    site: "lark",
    baseToken: BASE,
    tableId: TABLE,
    viewId: null,
    url: `https://acme.larksuite.com/base/${BASE}?table=${TABLE}`,
    tableName: "需求",
    fieldMapping: {
      title: "fldTitle",
      column: "fldStatus",
      priority: "fldPri",
      assignee: "fldOwner",
      tags: ["fldModule"],
      links: ["fldDoc"],
      sections: ["fldProgress"],
    },
    createdBy: USER,
    updatedBy: USER,
    createdAt: "2026-10-17T00:00:00.000Z",
    updatedAt: "2026-10-17T00:00:00.000Z",
    ...patch,
  };
}

function externalItem(patch: Partial<ExternalItemDto> = {}): ExternalItemDto {
  return {
    id: "item-1",
    projectId: "proj-1",
    source: "lark",
    site: "lark",
    baseToken: BASE,
    tableId: TABLE,
    recordId: "rec1",
    url: "https://acme.larksuite.com/record/rec1",
    titleSnapshot: "注册流程简化",
    number: 12,
    createdBy: USER,
    createdAt: "2026-10-17T00:00:00.000Z",
    updatedAt: "2026-10-17T00:00:00.000Z",
    ...patch,
  };
}

interface Setup {
  fake: FakeLark;
  service: LarkBoardService;
  remote: {
    getExternalBoard: ReturnType<typeof vi.fn>;
    listExternalItems: ReturnType<typeof vi.fn>;
    updateExternalItemTitle: ReturnType<typeof vi.fn>;
  };
  advance(ms: number): void;
  setSite(site: LarkSite | null): void;
  setTokenError(error: LarkApiError | null): void;
}

async function setup(options: { board?: ProjectExternalBoardDto | null; items?: ExternalItemDto[] } = {}): Promise<Setup> {
  const fake = await new FakeLark().start();
  cleanups.push(() => fake.close());
  fake.bases.set(BASE, { name: "迭代计划", tables: [reqTable(), { table_id: "tblBug", name: "缺陷", fields: [], views: [], records: [] }] });
  const token = fake.issue().access_token;
  let tokenError: LarkApiError | null = null;
  const tokens: LarkTokenSource = {
    accessToken: async () => {
      if (tokenError !== null) throw tokenError;
      return token;
    },
    recoverAccessToken: async () => token,
    openBaseUrl: () => fake.base,
  };
  let offset = 0;
  let site: LarkSite | null = "lark";
  const remote = {
    getExternalBoard: vi.fn(async () => ({ board: options.board === undefined ? boardConfig() : options.board })),
    listExternalItems: vi.fn(async () => ({ items: options.items ?? [] })),
    updateExternalItemTitle: vi.fn(async (id: string, title: string) => externalItem({ id, titleSnapshot: title })),
  };
  const service = new LarkBoardService({
    bitable: new LarkBitable(new LarkClient({ tokens, fetch, sleep: async () => undefined })),
    remote,
    appSite: () => site,
    larkUserKey: () => "ou_me",
    now: () => Date.now() + offset,
  });
  return {
    fake,
    service,
    remote,
    advance: (ms) => (offset += ms),
    setSite: (next) => (site = next),
    setTokenError: (error) => (tokenError = error),
  };
}

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  const error = await promise.then(
    () => null,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(ApiError);
  return error as ApiError;
}

describe("识别链接（inspect）", () => {
  it("多维表格链接：表名、表、字段、视图、猜的对应与前 3 行预览（按链接里的视图）", async () => {
    const { service, fake } = await setup();
    const result = await service.inspect({ url: `https://acme.larksuite.com/base/${BASE}?table=${TABLE}&view=vewDev` });
    expect(result).toMatchObject({
      site: "lark",
      linkKind: "base",
      baseToken: BASE,
      baseName: "迭代计划",
      linkBase: `https://acme.larksuite.com/base/${BASE}`,
      table: { id: TABLE, name: "需求" },
      viewId: "vewDev",
      tables: [
        { id: TABLE, name: "需求" },
        { id: "tblBug", name: "缺陷" },
      ],
    });
    expect(result.views.map((view) => view.id)).toEqual(["vewAll", "vewDev"]);
    expect(result.fields.find((field) => field.id === "fldStatus")?.options.map((option) => option.name)).toEqual(["待办", "开发中", "已发布"]);
    expect(result.guessedMapping).toEqual(boardConfig().fieldMapping);
    // 按视图「开发中」只有 rec2。
    expect(result.preview.map((row) => row.recordId)).toEqual(["rec2"]);
    expect(result.preview[0]!.cells["fldTitle"]).toEqual({ kind: "text", text: "订单导出" });
    const search = fake.requests.find((request) => request.path.endsWith("/records/search"))!;
    expect(search.query.get("page_size")).toBe("3");
    expect(JSON.parse(search.body)).toEqual({ view_id: "vewDev", automatic_fields: true });
  });

  it("知识库链接先换出多维表格；没指明表时回表清单让人选，选了再识别", async () => {
    const { service, fake } = await setup();
    fake.wikiNodes.set("wikcnNode1", { obj_type: "bitable", obj_token: BASE, title: "迭代计划" });
    const first = await service.inspect({ url: "https://acme.larksuite.com/wiki/wikcnNode1" });
    expect(first).toMatchObject({ linkKind: "wiki", baseToken: BASE, table: null, fields: [], guessedMapping: null, preview: [] });
    expect(first.tables).toHaveLength(2);
    const second = await service.inspect({ url: "https://acme.larksuite.com/wiki/wikcnNode1", tableId: TABLE });
    expect(second.table?.id).toBe(TABLE);
    expect(second.preview.map((row) => row.recordId)).toEqual(["rec1", "rec2", "rec3"]);
    expect(second.viewId).toBeNull();

    fake.wikiNodes.set("wikcnDoc", { obj_type: "docx", obj_token: "doxcn1", title: "文档" });
    expect(await rejection(service.inspect({ url: "https://acme.larksuite.com/wiki/wikcnDoc" }))).toMatchObject({ code: "LARK_LINK_INVALID", details: { kind: "wiki" } });
    expect(await rejection(service.inspect({ url: "https://acme.larksuite.com/wiki/wikcnMissing" }))).toMatchObject({ code: "LARK_NOT_FOUND", statusCode: 404 });
  });

  it("认不出、文档链接、链接里的表不存在：说明原因（输入校验）", async () => {
    const { service } = await setup();
    expect(await rejection(service.inspect({}))).toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await rejection(service.inspect({ url: "https://example.com/x" }))).toMatchObject({ code: "LARK_LINK_INVALID", details: { kind: "unknown" } });
    expect(await rejection(service.inspect({ url: "https://acme.larksuite.com/docx/doxcn1" }))).toMatchObject({ code: "LARK_LINK_INVALID", details: { kind: "docx" } });
    // 链接里的表找不到（已删或没有权限）：不报错，回表清单让人重新选。
    const missing = await service.inspect({ url: `https://acme.larksuite.com/base/${BASE}?table=tblGone&view=vewDev` });
    expect(missing).toMatchObject({ table: null, missingTableId: "tblGone", viewId: null, fields: [], guessedMapping: null });
    expect(missing.tables.map((table) => table.id)).toEqual([TABLE, "tblBug"]);
  });

  it("链接站点与设置的应用不同；没设置应用；没登录 / 登录过期原样告知", async () => {
    const context = await setup();
    const mismatch = await rejection(context.service.inspect({ url: `https://acme.feishu.cn/base/${BASE}` }));
    expect(mismatch).toMatchObject({ code: "LARK_SITE_MISMATCH", statusCode: 409, details: { linkSite: "feishu", appSite: "lark" } });
    expect(mismatch.message).toContain("飞书");
    context.setSite(null);
    expect(await rejection(context.service.inspect({ url: `https://acme.larksuite.com/base/${BASE}` }))).toMatchObject({ code: "LARK_NOT_CONFIGURED" });
    context.setSite("lark");
    context.setTokenError(new LarkApiError("not_logged_in", "no"));
    expect(await rejection(context.service.inspect({ url: `https://acme.larksuite.com/base/${BASE}` }))).toMatchObject({ code: "LARK_NOT_LOGGED_IN", statusCode: 409 });
    context.setTokenError(new LarkApiError("needs_relogin", "no", { reason: "expired" }));
    expect(await rejection(context.service.inspect({ url: `https://acme.larksuite.com/base/${BASE}` }))).toMatchObject({ code: "LARK_NEEDS_RELOGIN", details: { reason: "expired" } });
  });

  it("你在 Lark 里没有这张表的权限：LARK_PERMISSION（403）", async () => {
    const { service, fake } = await setup();
    fake.on(`GET /open-apis/bitable/v1/apps/${BASE}`, () => ({ status: 403, json: { code: 1254302, msg: "Permission denied." } }));
    const error = await rejection(service.inspect({ url: `https://acme.larksuite.com/base/${BASE}?table=${TABLE}` }));
    expect(error).toMatchObject({ code: "LARK_PERMISSION", statusCode: 403, details: { larkCode: 1254302 } });
    expect(error.message).toContain("没有这张表");
  });
});

describe("字段对应猜测", () => {
  it("没有叫「状态」的单选就取第一个单选；负责人没有人员字段时取叫负责人的文本；猜不出分列为空串", () => {
    const text = (id: string, name: string, primary = false) => ({ id, name, type: LARK_FIELD_TYPES.text, uiType: "Text", isPrimary: primary, options: [] });
    const single = (id: string, name: string) => ({ id, name, type: LARK_FIELD_TYPES.singleSelect, uiType: "SingleSelect", isPrimary: false, options: [] });
    expect(guessMapping([text("f1", "Title", true), single("f2", "Priority"), single("f3", "Team"), text("f4", "Owner"), text("f5", "Notes")])).toEqual({
      title: "f1",
      column: "f3",
      priority: "f2",
      assignee: "f4",
      tags: [],
      links: [],
      sections: ["f5"],
    });
    expect(guessMapping([text("f1", "名称", true)])).toMatchObject({ title: "f1", column: "", priority: null, assignee: null });
  });
});

describe("看板（board）", () => {
  it("按字段对应整理：列按选项顺序、没分列值的行在末尾一列；卡片的优先级、负责人、标签、摘要", async () => {
    const { service } = await setup();
    const board = await service.board("proj-1");
    expect(board.columns).toEqual([
      { key: "opt:待办", name: "待办", color: 0 },
      { key: "opt:开发中", name: "开发中", color: 5 },
      { key: "opt:已发布", name: "已发布", color: 9 },
      { key: "empty", name: null, color: null },
    ]);
    expect(board.records[0]).toEqual({
      recordId: "rec1",
      title: "注册流程简化",
      column: "opt:开发中",
      priority: { name: "P1", color: 2 },
      assignee: ["小李"],
      tags: [{ name: "账号", color: 4 }],
      summary: "10/16 完成手机号登录改造 下一步接验证码",
    });
    expect(board.records.map((record) => record.column)).toEqual(["opt:开发中", "opt:待办", "empty"]);
    expect(board.source).toMatchObject({ tableName: "需求", configuredViewId: null, viewId: null, site: "lark" });
    expect(board.views.map((view) => view.name)).toEqual(["全部", "开发中"]);
    expect(board.fields.map((field) => field.id).sort()).toEqual(["fldDoc", "fldModule", "fldOwner", "fldPri", "fldProgress", "fldStatus", "fldTitle"]);
    expect(board.truncated).toBe(false);
    expect(board.mappingIssues).toEqual([]);
    expect(board.viewMissing).toBeNull();
    // 负责人对应的是人员字段。
    expect(board.assigneeKind).toBe("people");
  });

  it("负责人对应的是文本字段：看板与行详情都标为 text（界面原样显示文字、不画头像）", async () => {
    const context = await setup();
    const table = reqTable();
    table.fields = table.fields.map((field) => (field.field_id === "fldOwner" ? { ...field, type: LARK_FIELD_TYPES.text, ui_type: "Text" } : field));
    context.fake.bases.set(BASE, { name: "迭代计划", tables: [table] });
    const board = await context.service.board("proj-1", { refresh: true });
    expect(board.assigneeKind).toBe("text");
    const record = await context.service.record("proj-1", "rec1");
    expect(record.assigneeKind).toBe("text");
  });

  it("翻页取全（每页 500）；超过 5000 行只取前 5000 行并标 truncated", async () => {
    const context = await setup();
    const many = Array.from({ length: 5_200 }, (_, index) => ({ record_id: `r${String(index)}`, fields: { 需求名: `第 ${String(index)} 条`, 状态: "待办" } }));
    context.fake.bases.get(BASE)!.tables[0] = reqTable(many);
    const board = await context.service.board("proj-1");
    expect(board.records).toHaveLength(5_000);
    expect(board.truncated).toBe(true);
    const searches = context.fake.requests.filter((request) => request.path.endsWith("/records/search"));
    expect(searches).toHaveLength(10);
    expect(searches.every((request) => request.query.get("page_size") === "500")).toBe(true);
    expect(searches[1]!.query.get("page_token")).toBe("500");
    // 刚好 5000 行、没有更多：不算超出。
    context.fake.bases.get(BASE)!.tables[0] = reqTable(many.slice(0, 5_000));
    const exact = await context.service.board("proj-1", { refresh: true });
    expect(exact).toMatchObject({ truncated: false });
    expect(exact.records).toHaveLength(5_000);
  });

  it("Lark 一直说还有下一页、却不给行：翻到上限就停（标 truncated），不会一直翻", async () => {
    const context = await setup();
    let calls = 0;
    context.fake.on(`POST /open-apis/bitable/v1/apps/${BASE}/tables/${TABLE}/records/search`, () => {
      calls += 1;
      return { json: { code: 0, msg: "success", data: { items: [], has_more: true, page_token: `p${String(calls)}`, total: 9 } } };
    });
    const board = await context.service.board("proj-1");
    expect(board).toMatchObject({ records: [], truncated: true });
    expect(calls).toBe(12);
  });

  it("手动刷新与先发起的读取同时进行：后完成的旧结果不覆盖刷新拿到的新结果", async () => {
    const context = await setup();
    let calls = 0;
    context.fake.on(`POST /open-apis/bitable/v1/apps/${BASE}/tables/${TABLE}/records/search`, async () => {
      calls += 1;
      const title = calls === 1 ? "旧的读取" : "刷新读到的";
      if (calls === 1) await new Promise((resolve) => setTimeout(resolve, 150));
      return { json: { code: 0, msg: "success", data: { items: [{ record_id: "rec1", fields: { 需求名: title, 状态: "待办" } }], has_more: false, total: 1 } } };
    });
    const slow = context.service.board("proj-1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const refreshed = await context.service.board("proj-1", { refresh: true });
    expect(refreshed.records[0]!.title).toBe("刷新读到的");
    expect((await slow).records[0]!.title).toBe("旧的读取");
    expect((await context.service.board("proj-1")).records[0]!.title).toBe("刷新读到的");
  });

  it("缓存 30 秒（同一配置、视图、账号）；refresh 跳过缓存；过期重读；本机改了配置就丢掉", async () => {
    const context = await setup();
    const searches = () => context.fake.requests.filter((request) => request.path.endsWith("/records/search")).length;
    await context.service.board("proj-1");
    await context.service.board("proj-1");
    expect(searches()).toBe(1);
    await context.service.board("proj-1", { refresh: true });
    expect(searches()).toBe(2);
    context.advance(31_000);
    await context.service.board("proj-1");
    expect(searches()).toBe(3);
    context.service.dropCache("proj-1");
    await context.service.board("proj-1");
    expect(searches()).toBe(4);
    // 同时来两个请求只读一次。
    context.service.dropCache("proj-1");
    await Promise.all([context.service.board("proj-1"), context.service.board("proj-1")]);
    expect(searches()).toBe(5);
  });

  it("丢缓存时进行中的读取（写入前发起的）：不再被复用，结果也不写回缓存（X7 复核 M3）", async () => {
    const context = await setup();
    let calls = 0;
    context.fake.on(`POST /open-apis/bitable/v1/apps/${BASE}/tables/${TABLE}/records/search`, async () => {
      calls += 1;
      const title = calls === 1 ? "写入前" : "写入后";
      if (calls === 1) await new Promise((resolve) => setTimeout(resolve, 150));
      return { json: { code: 0, msg: "success", data: { items: [{ record_id: "rec1", fields: { 需求名: title, 状态: "待办" } }], has_more: false, total: 1 } } };
    });
    const before = context.service.board("proj-1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    // 本机写了 Lark（或云端推来别人写了这一行）：丢掉这个项目的看板缓存。
    context.service.dropCache("proj-1");
    const after = await context.service.board("proj-1");
    expect(after.records[0]!.title).toBe("写入后");
    expect((await before).records[0]!.title).toBe("写入前");
    // 写入前那次读取晚回来，也不盖掉缓存里的新值。
    expect((await context.service.board("proj-1")).records[0]!.title).toBe("写入后");
    expect(calls).toBe(2);
    // 登录换了人：全部丢掉。
    context.service.dropAll();
    await context.service.board("proj-1");
    expect(calls).toBe(3);
  });

  it("云端推来的哪些事件要丢本机的 Lark 缓存：看板配置变了、这一行有了写入记录（X7 复核 M3）", () => {
    const frame = (data: Record<string, unknown>, event = "message") => ({ event, data: JSON.stringify({ id: "e1", projectId: "proj-1", occurredAt: "2026-10-17T00:00:00.000Z", ...data }) });
    expect(larkCacheSignal(frame({ type: "external_board.changed" }))).toEqual({ projectId: "proj-1", scope: "config" });
    expect(larkCacheSignal(frame({ type: "external_item.changed", externalItemId: "item-1", what: "activity" }))).toEqual({ projectId: "proj-1", scope: "data" });
    // 提案的新建 / 不用了不改 Lark（确认写入另有写入记录）。
    expect(larkCacheSignal(frame({ type: "external_item.changed", externalItemId: "item-1", what: "proposals" }))).toBeNull();
    expect(larkCacheSignal(frame({ type: "external_item.changed", externalItemId: "item-1", what: "rooms" }))).toBeNull();
    expect(larkCacheSignal(frame({ type: "requirement.changed" }))).toBeNull();
    // 房间事件（具名）、坏数据都不算。
    expect(larkCacheSignal(frame({ type: "external_board.changed" }, "room"))).toBeNull();
    expect(larkCacheSignal({ event: "message", data: "not json" })).toBeNull();
  });

  it("按视图读：?view 覆盖接入时的视图，空串表示不按视图；接入时选了视图就默认按它", async () => {
    const context = await setup({ board: boardConfig({ viewId: "vewDev" }) });
    const byConfig = await context.service.board("proj-1");
    expect(byConfig.records.map((record) => record.recordId)).toEqual(["rec2"]);
    expect(byConfig.source).toMatchObject({ configuredViewId: "vewDev", viewId: "vewDev" });
    const all = await context.service.board("proj-1", { view: "" });
    expect(all.records).toHaveLength(3);
    expect(all.source.viewId).toBeNull();
    expect(await rejection(context.service.board("proj-1", { view: "bad view" }))).toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("视图在 Lark 里被删了（接入时选的或 ?view= 带的）：不按视图读、照样显示全部行，并标出 viewMissing", async () => {
    const context = await setup({ board: boardConfig({ viewId: "vewGone" }) });
    const board = await context.service.board("proj-1");
    expect(board.records).toHaveLength(3);
    expect(board).toMatchObject({ viewMissing: "vewGone", source: { configuredViewId: "vewGone", viewId: null } });
    const search = context.fake.requests.find((request) => request.path.endsWith("/records/search"))!;
    expect(JSON.parse(search.body)).toEqual({ automatic_fields: true });
    const byParam = await context.service.board("proj-1", { view: "vewAlsoGone" });
    expect(byParam.viewMissing).toBe("vewAlsoGone");
    expect((await context.service.board("proj-1", { view: "vewDev" })).viewMissing).toBeNull();
  });

  it("读看板时顺手更新有锚点、标题变了的行的标题快照（尽力而为，不等它）", async () => {
    const context = await setup({ items: [externalItem({ titleSnapshot: "旧标题" }), externalItem({ id: "item-2", recordId: "rec2", titleSnapshot: "订单导出", number: 13 })] });
    await context.service.board("proj-1");
    await context.service.anchorSync;
    expect(context.remote.updateExternalItemTitle).toHaveBeenCalledTimes(1);
    expect(context.remote.updateExternalItemTitle).toHaveBeenCalledWith("item-1", "注册流程简化");
    context.remote.listExternalItems.mockRejectedValueOnce(new ApiError(503, "DEPENDENCY_UNAVAILABLE", "down"));
    const board = await context.service.board("proj-1", { refresh: true });
    await context.service.anchorSync;
    expect(board.records).toHaveLength(3);
  });

  it("字段对应对不上：标出被删的字段与类型变了的分列，照样显示能显示的", async () => {
    const context = await setup({
      board: boardConfig({
        fieldMapping: { ...boardConfig().fieldMapping, column: "fldModule", priority: "fldGone", sections: ["fldProgress", "fldGone2"] },
      }),
    });
    const board = await context.service.board("proj-1");
    expect(board.mappingIssues).toEqual([
      { slot: "column", fieldId: "fldModule", problem: "wrong_type" },
      { slot: "priority", fieldId: "fldGone", problem: "missing" },
      { slot: "sections", fieldId: "fldGone2", problem: "missing" },
    ]);
    expect(board.columns).toEqual([{ key: "empty", name: null, color: null }]);
    expect(board.records[0]).toMatchObject({ title: "注册流程简化", column: "empty", priority: null });
  });

  it("没接看板、站点与应用不同、表是空的（高级权限下看不到行）", async () => {
    const none = await setup({ board: null });
    expect(await rejection(none.service.board("proj-1"))).toMatchObject({ code: "LARK_BOARD_NOT_CONFIGURED", statusCode: 409 });
    const feishu = await setup({ board: boardConfig({ site: "feishu" }) });
    expect(await rejection(feishu.service.board("proj-1"))).toMatchObject({ code: "LARK_SITE_MISMATCH" });
    const empty = await setup();
    empty.fake.bases.get(BASE)!.tables[0] = reqTable([]);
    const board = await empty.service.board("proj-1");
    expect(board.records).toEqual([]);
    expect(board.columns.map((column) => column.name)).toEqual(["待办", "开发中", "已发布"]);
  });
});

describe("行详情（record）", () => {
  it("现在的表：对应上的字段、分段文字、链接分类、在 Lark 打开的链接；有锚点时带上（标题没变不更新）", async () => {
    const context = await setup({ items: [externalItem()] });
    const record = await context.service.record("proj-1", "rec1");
    expect(record).toMatchObject({
      recordId: "rec1",
      fromCurrentTable: true,
      title: "注册流程简化",
      sharedUrl: "https://example.larksuite.com/record/rec1",
      column: { name: "开发中", color: 5 },
      priority: { name: "P1", color: 2 },
      assignee: ["小李"],
      tags: [{ name: "账号", color: 4 }],
      sections: [{ fieldId: "fldProgress", name: "进展", text: "10/16 完成手机号登录改造\n下一步接验证码" }],
      links: [{ text: "需求文档", url: "https://acme.larksuite.com/docx/doxcnPrd", target: "lark_doc", fieldName: "需求文档" }],
      externalItem: { id: "item-1", number: 12 },
    });
    expect(record.fields.map((field) => field.name)).toEqual(["需求名", "状态", "优先级", "负责人", "模块", "进展", "需求文档"]);
    const batch = context.fake.requests.find((request) => request.path.endsWith("/records/batch_get"))!;
    expect(JSON.parse(batch.body)).toEqual({ record_ids: ["rec1"], with_shared_url: true, automatic_fields: true });
    expect(context.remote.listExternalItems).toHaveBeenCalledWith("proj-1", { baseToken: BASE, tableId: TABLE });
    expect(context.remote.updateExternalItemTitle).not.toHaveBeenCalled();
  });

  it("标题变了就更新锚点的标题快照；更新失败、查锚点失败都不影响读这一行", async () => {
    const context = await setup({ items: [externalItem({ titleSnapshot: "旧标题" })] });
    const record = await context.service.record("proj-1", "rec1");
    expect(context.remote.updateExternalItemTitle).toHaveBeenCalledWith("item-1", "注册流程简化");
    expect(record.externalItem?.titleSnapshot).toBe("注册流程简化");
    context.remote.updateExternalItemTitle.mockRejectedValueOnce(new ApiError(503, "DEPENDENCY_UNAVAILABLE", "down"));
    expect((await context.service.record("proj-1", "rec1")).externalItem?.titleSnapshot).toBe("旧标题");
    context.remote.listExternalItems.mockRejectedValueOnce(new ApiError(503, "DEPENDENCY_UNAVAILABLE", "down"));
    const again = await context.service.record("proj-1", "rec1");
    expect(again.title).toBe("注册流程简化");
    expect(again.externalItem).toBeNull();
  });

  it("换表后旧表的行：不套用现在的对应，标题取主字段，按原字段名显示，链接收所有超链接字段", async () => {
    const context = await setup();
    context.fake.bases.set("bascnOld", {
      name: "旧计划",
      tables: [
        {
          table_id: "tblOld",
          name: "旧需求",
          fields: [
            { field_id: "fA", field_name: "名称", type: LARK_FIELD_TYPES.text, ui_type: "Text", is_primary: true },
            { field_id: "fB", field_name: "设计稿", type: LARK_FIELD_TYPES.url, ui_type: "Url" },
            { field_id: "fC", field_name: "截止", type: LARK_FIELD_TYPES.dateTime, ui_type: "DateTime", property: { date_formatter: "yyyy/MM/dd" } },
          ],
          views: [],
          records: [{ record_id: "recOld", fields: { 名称: "旧的一行", 设计稿: { link: "https://www.figma.com/file/x", text: "设计稿" }, 截止: 1_700_000_000_000, 新加的: "x" } }],
        },
      ],
    });
    const record = await context.service.record("proj-1", "recOld", { baseToken: "bascnOld", tableId: "tblOld" });
    expect(record).toMatchObject({
      fromCurrentTable: false,
      baseToken: "bascnOld",
      tableId: "tblOld",
      title: "旧的一行",
      column: null,
      sections: [],
      links: [{ text: "设计稿", url: "https://www.figma.com/file/x", target: "web", fieldName: "设计稿" }],
    });
    expect(record.fields.map((field) => [field.name, field.cell.kind])).toEqual([
      ["名称", "text"],
      ["设计稿", "url"],
      ["截止", "date"],
      ["新加的", "text"],
    ]);
    // 日期带上 Lark 里设的显示格式；旧表的行不套用负责人对应。
    expect(record.fields.find((field) => field.name === "截止")?.cell.format).toBe("yyyy/MM/dd");
    expect(record.assigneeKind).toBe("text");
  });

  it("行不存在 / 没有这一行的权限 / 行 id 不对；没接看板也没指明表", async () => {
    const context = await setup();
    expect(await rejection(context.service.record("proj-1", "recGone"))).toMatchObject({ code: "LARK_NOT_FOUND", statusCode: 404 });
    context.fake.bases.get(BASE)!.tables[0]!.forbidden = ["rec1"];
    expect(await rejection(context.service.record("proj-1", "rec1"))).toMatchObject({ code: "LARK_PERMISSION" });
    expect(await rejection(context.service.record("proj-1", "rec 1"))).toMatchObject({ code: "VALIDATION_ERROR" });
    const none = await setup({ board: null });
    expect(await rejection(none.service.record("proj-1", "rec1"))).toMatchObject({ code: "LARK_BOARD_NOT_CONFIGURED" });
  });
});

describe("错误归类与标题快照", () => {
  it("LarkApiError → 本机接口错误（登录类 409，不用 401）", () => {
    expect(toApiError(new LarkApiError("not_configured", "x"))).toMatchObject({ statusCode: 409, code: "LARK_NOT_CONFIGURED" });
    expect(toApiError(new LarkApiError("app_error", "x", { reason: "app_disabled" }))).toMatchObject({ statusCode: 409, code: "LARK_APP_ERROR", details: { reason: "app_disabled" } });
    const scope = toApiError(new LarkApiError("permission", "x", { code: 99991679 }));
    expect(scope.message).toContain("缺少 Lark 权限");
    expect(scope.details).toMatchObject({ reason: "scope" });
    expect(toApiError(new LarkApiError("permission", "x", { code: 1254302 })).details).toMatchObject({ reason: "resource" });
    expect(toApiError(new LarkApiError("rate_limited", "x"))).toMatchObject({ statusCode: 429, code: "LARK_RATE_LIMITED" });
    expect(toApiError(new LarkApiError("network", "ECONNREFUSED"))).toMatchObject({ statusCode: 502, code: "LARK_UNREACHABLE" });
    const other = toApiError(new LarkApiError("other", "something odd", { code: 1254002 }));
    expect(other).toMatchObject({ statusCode: 502, code: "LARK_REQUEST_FAILED" });
    expect(other.localizedMessage("en")).toBe("Couldn't read from Lark: something odd");
  });

  it("标题快照与云端同一规则（空白并成空格、截到 200）", () => {
    expect(snapshotTitle("  a\n\tb  ")).toBe("a b");
    expect(Array.from(snapshotTitle("字".repeat(300)))).toHaveLength(200);
    expect(snapshotTitle("字".repeat(300)).endsWith("…")).toBe(true);
  });
});

// ── 本机端点 ──────────────────────────────────────────────────────────────────

class IdleRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  async startThread(): Promise<StartThreadResult> {
    throw new Error("unused");
  }
  async startTurn(): Promise<StartTurnResult> {
    throw new Error("unused");
  }
  async approve(): Promise<ApproveResult> {
    return { acknowledged: true };
  }
  async interrupt(): Promise<void> {}
  async *subscribe(): AsyncIterable<RuntimeEventDraft> {
    yield* [];
  }
}

const REMOTE_BASE_URL = "https://requirements.test";
const WRITE_HEADERS = { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" };

describe("本机端点", () => {
  async function routes() {
    const context = await setup({ items: [externalItem()] });
    const directory = mkdtempSync(join(tmpdir(), "suduo-lark-board-routes-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const settings = new RequirementsSettingsStore(directory, REMOTE_BASE_URL);
    const credentials = new RequirementsCredentialStore(directory);
    credentials.save({
      baseUrl: REMOTE_BASE_URL,
      accessToken: "token-1",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      user: { id: "user-1", displayName: "小苏", loginName: "xiaosu", createdAt: "2026-09-01T00:00:00.000Z" },
    });
    const forwarded: Array<{ method: string; url: URL; body: string | null }> = [];
    const remote = new RequirementsRemoteClient(settings, credentials, async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";
      forwarded.push({ method, url, body: typeof init?.body === "string" ? init.body : null });
      const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
      if (url.pathname === "/v2/projects/proj-1/external-board" && method === "GET") return json(200, { board: boardConfig() });
      if (url.pathname === "/v2/projects/proj-1/external-board" && method === "PUT") return json(200, boardConfig());
      if (url.pathname === "/v2/projects/proj-1/external-board" && method === "DELETE") return json(200, { disconnected: true });
      if (url.pathname === "/v2/projects/proj-1/external-items" && method === "GET") return json(200, { items: [externalItem()] });
      if (url.pathname === "/v2/projects/proj-1/external-items" && method === "POST") return json(201, externalItem());
      if (url.pathname === "/v2/external-items/item-1" && method === "GET") return json(200, externalItem());
      if (url.pathname === "/v2/external-items/item-1" && method === "PATCH") return json(200, externalItem({ titleSnapshot: "新" }));
      if (url.pathname === "/v2/external-items/item-1/activity") return json(200, { items: [], nextCursor: null });
      if (url.pathname === "/v2/external-items/missing") return json(404, { error: { code: "NOT_FOUND", message: "nope", requestId: "r" } });
      return json(404, { error: { code: "NOT_FOUND", message: "nope", requestId: "r" } });
    });
    const dropCache = vi.spyOn(context.service, "dropCache");
    const onBoardChanged = vi.fn();
    const http = createMinimalHttpContext(new IdleRuntime(), { larkBoard: { service: context.service, remote, onBoardChanged } });
    cleanups.push(() => http.close());
    return { ...context, http, forwarded, dropCache, onBoardChanged };
  }

  it("看板、行详情、识别链接走本机服务；错误按本机错误格式回", async () => {
    const { http, fake } = await routes();
    const board = await http.server.inject({ method: "GET", url: "/api/v2/projects/proj-1/lark/board?refresh=1&view=vewDev" });
    expect(board.statusCode).toBe(200);
    expect(board.headers["cache-control"]).toBe("no-store");
    expect(board.json()).toMatchObject({ source: { viewId: "vewDev" }, records: [{ recordId: "rec2" }] });
    const record = await http.server.inject({ method: "GET", url: "/api/v2/projects/proj-1/lark/records/rec1" });
    expect(record.json()).toMatchObject({ title: "注册流程简化", externalItem: { number: 12 } });
    const inspect = await http.server.inject({
      method: "POST",
      url: "/api/v2/lark/inspect",
      headers: WRITE_HEADERS,
      payload: { url: `https://acme.larksuite.com/base/${BASE}?table=${TABLE}` },
    });
    expect(inspect.statusCode).toBe(200);
    expect(inspect.json()).toMatchObject({ baseName: "迭代计划", table: { id: TABLE } });
    fake.on(`POST /open-apis/bitable/v1/apps/${BASE}/tables/${TABLE}/records/batch_get`, () => ({ status: 400, json: { code: 1254302, msg: "RolePermNotAllow" } }));
    const denied = await http.server.inject({ method: "GET", url: "/api/v2/projects/proj-1/lark/records/rec1", headers: { "x-suduo-locale": "en" } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error: { code: "LARK_PERMISSION" } });
  });

  it("云端外部看板与外部条目一比一转发（方法、查询串、正文、状态码）；本机改了配置丢掉看板缓存", async () => {
    const { http, forwarded, dropCache, onBoardChanged } = await routes();
    const get = await http.server.inject({ method: "GET", url: "/api/v2/projects/proj-1/external-board" });
    expect(get.json()).toMatchObject({ board: { tableName: "需求" } });
    const put = await http.server.inject({
      method: "PUT",
      url: "/api/v2/projects/proj-1/external-board",
      headers: WRITE_HEADERS,
      payload: { source: "lark", tableName: "需求" },
    });
    expect(put.statusCode).toBe(200);
    expect(forwarded.at(-1)).toMatchObject({ method: "PUT" });
    expect(JSON.parse(forwarded.at(-1)!.body!)).toEqual({ source: "lark", tableName: "需求" });
    expect(dropCache).toHaveBeenCalledWith("proj-1");
    const del = await http.server.inject({ method: "DELETE", url: "/api/v2/projects/proj-1/external-board", headers: WRITE_HEADERS });
    expect(del.json()).toEqual({ disconnected: true });
    expect(forwarded.at(-1)).toMatchObject({ method: "DELETE", body: null });
    expect(dropCache).toHaveBeenCalledTimes(2);
    // 会话里的 Lark 工具按项目缓存的配置也一起丢（新会话按新配置决定挂不挂工具，X7 复核 M3）。
    expect(onBoardChanged.mock.calls).toEqual([["proj-1"], ["proj-1"]]);

    const list = await http.server.inject({ method: "GET", url: "/api/v2/projects/proj-1/external-items?baseToken=b&tableId=t" });
    expect(list.statusCode).toBe(200);
    expect(forwarded.at(-1)!.url.search).toBe("?baseToken=b&tableId=t");
    const created = await http.server.inject({ method: "POST", url: "/api/v2/projects/proj-1/external-items", headers: WRITE_HEADERS, payload: { recordId: "rec1" } });
    expect(created.statusCode).toBe(201);
    expect((await http.server.inject({ method: "GET", url: "/api/v2/external-items/item-1" })).json()).toMatchObject({ number: 12 });
    const patched = await http.server.inject({ method: "PATCH", url: "/api/v2/external-items/item-1", headers: WRITE_HEADERS, payload: { title: "新" } });
    expect(patched.json()).toMatchObject({ titleSnapshot: "新" });
    await http.server.inject({ method: "GET", url: "/api/v2/external-items/item-1/activity?limit=5&cursor=c1" });
    expect(forwarded.at(-1)!.url.search).toBe("?limit=5&cursor=c1");
    const missing = await http.server.inject({ method: "GET", url: "/api/v2/external-items/missing" });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});
