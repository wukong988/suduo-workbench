// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider, type AnyRouter } from "@tanstack/react-router";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApplyChangeProposalResponse, ChangeProposalPreviewDto, LarkConnectionDto } from "@suduo/client-contracts";
import type { ChangeProposalDecisionDto, ChangeProposalDto, ExternalItemActivityEntryDto, ListChangeProposalsResponse, RoomDto } from "@suduo/cloud-contracts";
import { changeProposalStatus } from "@suduo/cloud-contracts";
import { agent, ME, message, room, run, WANG } from "./fixtures/rooms.js";

const apiMocks = vi.hoisted(() => ({
  applyChangeProposal: vi.fn(),
  decideChangeProposal: vi.fn(),
  larkConnection: vi.fn(),
  larkLoginStatus: vi.fn(),
  listChangeProposals: vi.fn(),
  previewChangeProposal: vi.fn(),
  requirementsSettings: vi.fn(),
  startLarkLogin: vi.fn(),
  cancelLarkLogin: vi.fn(),
}));
const toastMock = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }));

vi.mock("../src/api/client.js", () => ({
  api: apiMocks,
  ApiClientError: class ApiClientError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));
vi.mock("sonner", () => ({ toast: toastMock, Toaster: () => null }));

const { ApiClientError } = await import("../src/api/client.js");
const { MessageItem } = await import("../src/features/rooms/components/MessageItem.js");
const { RunStatusLine } = await import("../src/features/rooms/components/RunStatusLine.js");
const { ChangeProposalsProvider } = await import("../src/features/rooms/proposals.js");
const { applyRoomEvent } = await import("../src/features/rooms/realtime.js");
const { roomKeys } = await import("../src/features/rooms/keys.js");
const { lastMessagePreview, lastMessageOf } = await import("../src/features/rooms/model.js");
const { LarkActivityFeed, activityEntries } = await import("../src/features/lark/board/LarkRecordContent.js");
const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
const { applyLocalePreference } = await import("../src/i18n/locale.js");
const { messagesFor } = await import("../src/i18n/messages/index.js");

/**
 * 需求看板接入 Lark X6（讨论里的改动提案）的界面：提案卡挂在 Agent 回答下（回答出来前挂在任务卡下），各状态（待确认、已写入、
 * 已写入后有人点了不用了、不用了、写入失败、未校验），看 Lark 当前内容（以你本人的身份），确认写入 / 不用了 / 删除的二次确认，
 * 你没登录 Lark 时按钮换成就地登录；推送写缓存；系统消息按看的人的语言；SuDuo 动态里的改动提案；英文界面。
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const CJK = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;

function connection(kind: LarkConnectionDto["kind"]): LarkConnectionDto {
  return {
    kind,
    app: kind === "no_app" ? null : { site: "lark", appId: "cli_x", appIdMasked: "cli_x", secretSet: true, consoleUrl: "https://open.larksuite.com/app/cli_x" },
    user: kind === "signed_in" ? { name: "李娜", avatarUrl: null, openId: "ou_1", tenantKey: null } : null,
    authorizedAt: null,
    accessExpiresAt: null,
    refreshExpiresAt: null,
    grantedScopes: [],
    missingScopes: [],
    reason: null,
    reloginSince: null,
    pendingLogin: null,
    proxyNote: null,
    saveFailed: false,
  };
}

const EXTERNAL_ROOM: RoomDto = room({
  id: "room-x",
  projectId: "proj-1",
  kind: "external",
  name: "注册流程简化 讨论",
  externalItem: {
    id: "item-1",
    number: 12,
    title: "注册流程简化",
    url: "https://acme.larksuite.com/record/rec1",
    source: "lark",
    site: "lark",
    baseToken: "bascnBase1",
    tableId: "tblReq",
    recordId: "rec1",
  },
});

function decision(patch: Partial<ChangeProposalDecisionDto>): ChangeProposalDecisionDto {
  return {
    id: "d-1",
    proposalId: "p-1",
    decision: "applied",
    decidedBy: ME,
    larkUser: { openId: "ou_1", name: "李娜" },
    result: null,
    createdAt: "2026-10-17T02:42:00.000Z",
    ...patch,
  };
}

function proposal(patch: Partial<ChangeProposalDto> = {}): ChangeProposalDto {
  const decisions = patch.decisions ?? [];
  return {
    id: "p-1",
    roomId: "room-x",
    runId: "run-1",
    replyMessageId: "m-reply",
    externalItemId: "item-1",
    agent: agent(),
    operation: "update",
    recordId: "rec1",
    title: "注册流程简化",
    fields: [{ fieldId: "fldDecide", name: "待决策", mode: "append", value: "注册是否强制验证手机号？A …… / B ……", text: "注册是否强制验证手机号？A …… / B ……" }],
    validated: true,
    createdAt: "2026-10-17T02:40:00.000Z",
    status: changeProposalStatus(decisions),
    decisions,
    ...patch,
  };
}

const PREVIEW: ChangeProposalPreviewDto = {
  preview: {
    operation: "update",
    record: { recordId: "rec1", title: "注册流程简化", code: "LK-12" },
    fields: [{ name: "待决策", current: "先发验证码？", next: "先发验证码？\n注册是否强制验证手机号？A …… / B ……", appended: "注册是否强制验证手机号？A …… / B ……" }],
    identity: { name: "李娜" },
  },
  problems: [],
  renamed: [],
};

const REPLY = message({
  id: "m-reply",
  roomId: "room-x",
  seq: 5,
  authorKind: "agent",
  author: WANG,
  agent: agent(),
  body: "建议在「待决策」里补上这个问题。",
  threadRootId: "m-2",
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let router: AnyRouter | null = null;
let client: QueryClient;

async function flush(rounds = 10) {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(view: () => ReactElement) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const home = createRoute({ getParentRoute: () => rootRoute, path: "/", component: view });
  const settings = createRoute({ getParentRoute: () => rootRoute, path: "/settings/$section", component: () => null });
  router = createRouter({ routeTree: rootRoute.addChildren([home, settings]), history: createMemoryHistory({ initialEntries: ["/"] }) });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <RouterProvider router={router!} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await flush(14);
  return host;
}

function Reply({ roomDto = EXTERNAL_ROOM }: { roomDto?: RoomDto }) {
  return (
    <ChangeProposalsProvider room={roomDto}>
      <MessageItem message={REPLY} compact={false} meId={ME.id} variant="thread" onOpenThread={() => undefined} onOpenRun={() => undefined} />
    </ChangeProposalsProvider>
  );
}

const $ = (testid: string) => document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
const $$ = (testid: string) => Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${testid}"]`));
/** 提示条收到的是包好的元素：取里面的文字。 */
const toasted = (mock: { mock: { calls: unknown[][] } }) =>
  mock.mock.calls.map((call) => {
    const first = call[0] as { props?: { children?: unknown } } | string;
    return typeof first === "string" ? first : String(first.props?.children ?? "");
  });
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
  await flush();
};

beforeEach(() => {
  applyLocalePreference("zh-CN");
  vi.clearAllMocks();
  apiMocks.requirementsSettings.mockResolvedValue({ configured: true, baseUrl: "https://requirements.fixture", session: { user: { ...ME, loginName: "lina" } } });
  apiMocks.larkConnection.mockResolvedValue(connection("signed_in"));
  apiMocks.listChangeProposals.mockResolvedValue({ items: [proposal()] } satisfies ListChangeProposalsResponse);
  apiMocks.previewChangeProposal.mockResolvedValue(PREVIEW);
  apiMocks.startLarkLogin.mockResolvedValue({ loginId: "login-1", userCode: "KXQPM7TZM", verificationUri: "https://accounts.lark.test/verify", expiresAt: Date.now() + 600_000 });
  apiMocks.larkLoginStatus.mockResolvedValue({ loginId: "login-1", status: "pending", user: null, error: null, appErrorReason: null, detail: null });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  router = null;
});

describe("提案卡：挂在 Agent 回答下，待确认", () => {
  it("改动提案 · 待确认；标题（LK-12） · 字段 · 追加；+ 内容；「不用了」与唯一的主要按钮「确认写入」；以你的 Lark 身份写入", async () => {
    await render(() => <Reply />);
    expect(apiMocks.listChangeProposals).toHaveBeenCalledWith("room-x", expect.anything());
    const card = $("change-proposal-card")!;
    expect(card.dataset["status"]).toBe("pending");
    expect(card.textContent).toContain("改动提案");
    expect($("proposal-status")!.textContent).toBe("待确认");
    expect($("proposal-target")!.textContent).toBe("注册流程简化（LK-12） · 待决策 · 追加");
    expect($("proposal-value")!.textContent).toBe("+ 注册是否强制验证手机号？A …… / B ……");
    expect($("proposal-unvalidated")).toBeNull();
    expect(card.textContent).toContain("以你的 Lark 身份写入");
    expect(card.querySelectorAll('[data-variant="primary"]')).toHaveLength(1);
    expect($("proposal-apply")!.textContent).toContain("确认写入");
    expect($("proposal-dismiss")!.textContent).toBe("不用了");
  });

  it("「看 Lark 当前内容」以你本人的身份读：字段 / 当前 / 写入后；对不上的地方与改名告知；未校验标记", async () => {
    apiMocks.listChangeProposals.mockResolvedValue({ items: [proposal({ validated: false, fields: [{ fieldId: null, name: "待决策", mode: "append", value: "x", text: "x" }] })] });
    apiMocks.previewChangeProposal.mockResolvedValue({ ...PREVIEW, problems: ["表里没有字段「工时」（可能改了名、删了，或名字写错了）。"], renamed: [{ from: "进展", to: "进度说明" }] });
    await render(() => <Reply />);
    expect($("proposal-unvalidated")!.textContent).toBe("未校验");
    expect($("change-proposal-card")!.textContent).toContain("提案没能在所有者那边核对");
    expect(apiMocks.previewChangeProposal).not.toHaveBeenCalled();
    await click($("proposal-preview-toggle"));
    expect(apiMocks.previewChangeProposal).toHaveBeenCalledWith("p-1");
    const preview = $("proposal-preview")!;
    expect(preview.textContent).toContain("以你的 Lark 账号「李娜」读到");
    expect($("proposal-problems")!.textContent).toContain("表里没有字段「工时」");
    expect(preview.textContent).toContain("字段「进展」已改名为「进度说明」");
    expect($("lark-change-table")!.textContent).toContain("先发验证码？");
    expect($("lark-change-appended")!.textContent).toBe("+ 注册是否强制验证手机号？A …… / B ……");
  });

  it("确认写入：以你本人的身份执行，回来的决定直接写缓存（已写入）；不用了：追加一条决定", async () => {
    const applied = proposal({ decisions: [decision({ result: { recordId: "rec1" } })] });
    apiMocks.applyChangeProposal.mockResolvedValue({ outcome: "applied", proposal: applied, recorded: true } satisfies ApplyChangeProposalResponse);
    await render(() => <Reply />);
    await click($("proposal-apply"));
    expect(apiMocks.applyChangeProposal).toHaveBeenCalledWith("p-1");
    expect(toastMock.success).toHaveBeenCalled();
    const card = $("change-proposal-card")!;
    expect(card.dataset["status"]).toBe("applied");
    expect($("proposal-outcome")!.textContent).toMatch(/李娜 \d{2}:\d{2} 以 Lark 账号「李娜」写入/);
    expect($("proposal-open-in-lark")!.getAttribute("href")).toBe("https://acme.larksuite.com/record/rec1");
    expect($("proposal-apply")).toBeNull();
    expect($("proposal-preview-toggle")).toBeNull();

    // 写成了却没记上：如实提示，不要再点。
    apiMocks.listChangeProposals.mockResolvedValue({ items: [proposal({ id: "p-2" })] });
    apiMocks.applyChangeProposal.mockResolvedValue({ outcome: "applied", proposal: null, recorded: false });
    await act(async () => root?.unmount());
    host?.remove();
    await render(() => <Reply />);
    await click($("proposal-apply"));
    expect(toasted(toastMock.warning).join("\n")).toContain("SuDuo 里没记上");

    apiMocks.decideChangeProposal.mockResolvedValue(proposal({ id: "p-2", decisions: [decision({ decision: "dismissed", larkUser: null })] }));
    apiMocks.listChangeProposals.mockResolvedValue({ items: [proposal({ id: "p-2" })] });
    await act(async () => root?.unmount());
    host?.remove();
    await render(() => <Reply />);
    await click($("proposal-dismiss"));
    expect(apiMocks.decideChangeProposal).toHaveBeenCalledWith("p-2", { decision: "dismissed" });
    expect($("change-proposal-card")!.dataset["status"]).toBe("dismissed");
    expect($("proposal-outcome")!.textContent).toMatch(/李娜 \d{2}:\d{2} 不用了/);
    expect($("proposal-apply")!.textContent).toContain("仍然写入");
    expect($("change-proposal-card")!.querySelectorAll('[data-variant="primary"]')).toHaveLength(0);
  });

  it("已写入后有人点了「不用了」：仍显示已写入，告知后来的「不用了」；写入失败：原因（带字段）、重试与复制内容", async () => {
    apiMocks.listChangeProposals.mockResolvedValue({
      items: [
        proposal({ decisions: [decision({}), decision({ id: "d-2", decision: "dismissed", decidedBy: WANG, larkUser: null })] }),
        proposal({ id: "p-3", decisions: [decision({ id: "d-3", decision: "failed", result: { code: "field_changed", field: "待决策", message: "表里已经没有字段「待决策」" } })] }),
      ],
    });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await render(() => <Reply />);
    const [applied, failed] = $$("change-proposal-card");
    expect(applied!.dataset["status"]).toBe("applied");
    expect(applied!.querySelector('[data-testid="proposal-dismissed-after"]')!.textContent).toBe("之后 小王 点了「不用了」，已写入的内容不受影响。");
    expect(failed!.dataset["status"]).toBe("failed");
    expect(failed!.textContent).toContain("写入失败：字段已改名或删除（字段「待决策」）");
    expect(failed!.querySelector('[data-testid="proposal-apply"]')!.textContent).toContain("重试");
    expect(failed!.querySelectorAll('[data-variant="primary"]')).toHaveLength(1);
    await click(failed!.querySelector('[data-testid="proposal-copy"]'));
    expect(writeText).toHaveBeenCalledWith("注册流程简化（LK-12） · 改字段\n待决策（追加）：注册是否强制验证手机号？A …… / B ……");

    // 写入失败的回包：提示原因（不自动重试）。
    apiMocks.applyChangeProposal.mockResolvedValue({ outcome: "failed", proposal: null, recorded: true, message: "你的 Lark 账号没有编辑这张表（或这一行）的权限。" });
    await click(failed!.querySelector('[data-testid="proposal-apply"]'));
    expect(apiMocks.applyChangeProposal).toHaveBeenCalledTimes(1);
    expect(toasted(toastMock.warning)).toContain("写入 Lark 失败：你的 Lark 账号没有编辑这张表（或这一行）的权限。");
  });

  it("失败原因是「其他」时显示点按者记下的说明（Lark 给的原因），不换成笼统的「Lark 没有写成功」（X7 复核 L5）", async () => {
    apiMocks.listChangeProposals.mockResolvedValue({
      items: [proposal({ decisions: [decision({ decision: "failed", result: { code: "other", message: "Lark 没有写成功：单元格超出长度限制" } })] })],
    });
    await render(() => <Reply />);
    expect($("proposal-outcome")!.textContent).toContain("写入失败：Lark 没有写成功：单元格超出长度限制");
  });

  it("确认写入写成了：以 Lark 身份读到的一切（看板、行详情、别的提案预览）整组重读（X7 复核 M3）", async () => {
    const applied = proposal({ decisions: [decision({ result: { recordId: "rec1" } })] });
    apiMocks.applyChangeProposal.mockResolvedValue({ outcome: "applied", proposal: applied, recorded: true } satisfies ApplyChangeProposalResponse);
    await render(() => <Reply />);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await click($("proposal-apply"));
    const keys = invalidate.mock.calls.map(([filters]) => JSON.stringify((filters as { queryKey: unknown }).queryKey));
    expect(keys).toContain(JSON.stringify(["lark"]));
    expect(keys).toContain(JSON.stringify(["rooms", "proposal"]));
  });

  it("卡上显示真正会写进去的取值（不用提的一方另给的说明文字）；失败卡也能点「不用了」（X6 复核 M1）", async () => {
    apiMocks.listChangeProposals.mockResolvedValue({
      items: [
        proposal({ fields: [{ fieldId: "fldStatus", name: "状态", mode: "set", value: "已发布", text: "测试中" }] }),
        proposal({ id: "p-4", decisions: [decision({ decision: "failed", result: { code: "permission" } })] }),
      ],
    });
    await render(() => <Reply />);
    const [crafted, failed] = $$("change-proposal-card");
    expect(crafted!.querySelector('[data-testid="proposal-value"]')!.textContent).toBe("已发布");
    expect(failed!.querySelector('[data-testid="proposal-dismiss"]')).not.toBeNull();
  });

  it("改别的行的删除提案：以你本人的身份读这一行现在的标题显示在卡上与确认框里（不用提案里没核对过的标题）；读不到时写明（X6 复核 H1）", async () => {
    apiMocks.listChangeProposals.mockResolvedValue({ items: [proposal({ operation: "delete", recordId: "recLegacy", title: "随便写的标题", fields: [] })] });
    apiMocks.previewChangeProposal.mockResolvedValue({
      preview: { operation: "delete", record: { recordId: "recLegacy", title: "旧版积分页下线", code: null }, fields: [], identity: { name: "李娜" } },
      problems: [],
      renamed: [],
    });
    apiMocks.applyChangeProposal.mockResolvedValue({ outcome: "applied", proposal: null, recorded: true });
    await render(() => <Reply />);
    expect(apiMocks.previewChangeProposal).toHaveBeenCalledWith("p-1");
    expect($("proposal-target")!.textContent).toBe("旧版积分页下线（recLegacy） · 删除行");
    expect($("proposal-other-row")!.textContent).toContain("改的不是这个讨论所属的那一行：Lark 里这一行现在是「旧版积分页下线」");
    expect($("change-proposal-card")!.textContent).not.toContain("随便写的标题");
    await click($("proposal-apply"));
    expect($("confirm-dialog")!.textContent).toContain("将以你的 Lark 身份删除「旧版积分页下线（recLegacy）」");
    await act(async () => root?.unmount());
    host?.remove();

    apiMocks.previewChangeProposal.mockResolvedValue({
      preview: { operation: "delete", record: { recordId: "recLegacy", title: "", code: null }, fields: [], identity: { name: "李娜" }, previewError: "unreadable" },
      problems: [],
      renamed: [],
    });
    await render(() => <Reply />);
    expect($("proposal-target")!.textContent).toBe("行 recLegacy · 删除行");
    await click($("proposal-apply"));
    expect($("confirm-dialog")!.textContent).toContain("读不到这一行现在的标题");
  });

  it("没有改动提案的云端（X6 之前）：列表 404 当作没有提案", async () => {
    apiMocks.listChangeProposals.mockRejectedValue(new ApiClientError(404, "NOT_FOUND", "not found"));
    await render(() => <Reply />);
    expect($("change-proposal-card")).toBeNull();
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it("删除提案：危险样式「删除这一行」，先二次确认「删除这一行？」再以你本人的身份删", async () => {
    apiMocks.listChangeProposals.mockResolvedValue({ items: [proposal({ operation: "delete", fields: [] })] });
    apiMocks.applyChangeProposal.mockResolvedValue({ outcome: "applied", proposal: null, recorded: true });
    await render(() => <Reply />);
    const card = $("change-proposal-card")!;
    expect(card.dataset["operation"]).toBe("delete");
    expect($("proposal-target")!.textContent).toBe("注册流程简化（LK-12） · 删除行");
    expect($("proposal-delete-note")!.textContent).toContain("Lark 里删除后可能无法恢复");
    expect($("proposal-apply")!.dataset["variant"]).toBe("danger");
    expect(card.querySelectorAll('[data-variant="primary"]')).toHaveLength(0);
    await click($("proposal-apply"));
    expect(apiMocks.applyChangeProposal).not.toHaveBeenCalled();
    const dialog = $("confirm-dialog")!;
    expect(dialog.textContent).toContain("删除这一行？");
    expect(dialog.textContent).toContain("Lark 里删除后可能无法恢复");
    await click(Array.from(dialog.querySelectorAll("button")).find((element) => element.textContent?.trim() === "删除这一行"));
    expect(apiMocks.applyChangeProposal).toHaveBeenCalledWith("p-1");
  });
});

describe("你的 Lark 没设置 / 没登录 / 要重新登录：主要按钮换成就地登录", () => {
  it("没登录：「登录 Lark 后写入」打开登录弹窗；看 Lark 当前内容提示先登录、不去读", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection("signed_out"));
    await render(() => <Reply />);
    expect($("proposal-apply")).toBeNull();
    const gate = $("proposal-gate")!;
    expect(gate.dataset["gate"]).toBe("login");
    expect(gate.textContent).toContain("登录 Lark 后写入");
    expect($("change-proposal-card")!.textContent).not.toContain("以你的 Lark 身份写入");
    await click($("proposal-preview-toggle"));
    expect($("change-proposal-card")!.textContent).toContain("用你的 Lark 账号登录后显示当前内容。");
    expect(apiMocks.previewChangeProposal).not.toHaveBeenCalled();
    await click(gate);
    expect($("lark-login-dialog")).not.toBeNull();
    expect(apiMocks.startLarkLogin).toHaveBeenCalled();
  });

  it("没设置：「设置 Lark 后写入」去设置；要重新登录：「重新登录后写入」；写入时本机说要登录：不弹失败、重取连接状态", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection("no_app"));
    await render(() => <Reply />);
    expect($("proposal-gate")!.textContent).toContain("设置 Lark 后写入");
    expect($("proposal-gate")!.getAttribute("href")).toBe("/settings/lark");
    await act(async () => root?.unmount());
    host?.remove();

    apiMocks.larkConnection.mockResolvedValue({ ...connection("needs_relogin"), reason: "expired" });
    await render(() => <Reply />);
    expect($("proposal-gate")!.textContent).toContain("重新登录后写入");
    await act(async () => root?.unmount());
    host?.remove();

    apiMocks.larkConnection.mockResolvedValue(connection("signed_in"));
    apiMocks.applyChangeProposal.mockRejectedValue(new ApiClientError(409, "LARK_NOT_LOGGED_IN", "还没登录 Lark"));
    await render(() => <Reply />);
    const calls = apiMocks.larkConnection.mock.calls.length;
    await click($("proposal-apply"));
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(apiMocks.larkConnection.mock.calls.length).toBeGreaterThan(calls);
  });
});

describe("挂在哪、推送与系统消息", () => {
  it("回答出来之前挂在任务卡下；主消息流的状态行旁有「N 个改动提案待确认」；不是外部讨论不取提案", async () => {
    apiMocks.listChangeProposals.mockResolvedValue({ items: [proposal({ replyMessageId: null })] });
    const running = run({ id: "run-1", roomId: "room-x", status: "running" });
    const trigger = message({ id: "m-2", roomId: "room-x", seq: 4, body: "@小王的Codex 补一下待决策", runs: [running] });
    await render(() => (
      <ChangeProposalsProvider room={EXTERNAL_ROOM}>
        <MessageItem message={trigger} compact={false} meId={ME.id} variant="thread" onOpenThread={() => undefined} onOpenRun={() => undefined} />
        <RunStatusLine run={running} meId={ME.id} onOpen={() => undefined} />
      </ChangeProposalsProvider>
    ));
    expect($("run-proposals")!.querySelectorAll('[data-testid="change-proposal-card"]')).toHaveLength(1);
    expect($("run-proposals-chip")!.textContent).toBe("1 个改动提案待确认");
    await act(async () => root?.unmount());
    host?.remove();

    apiMocks.listChangeProposals.mockClear();
    await render(() => <Reply roomDto={room({ id: "room-1", kind: "project_default" })} />);
    expect(apiMocks.listChangeProposals).not.toHaveBeenCalled();
    expect($("change-proposal-card")).toBeNull();
  });

  it("推送：room.change_proposal 写进列表；任务完成（room.run 带回答）时提案改挂到回答下", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData<ListChangeProposalsResponse>(roomKeys.proposals("room-x"), { items: [proposal({ replyMessageId: null })] });
    applyRoomEvent(queryClient, { id: 1, type: "room.change_proposal", projectId: "proj-1", roomId: "room-x", proposal: proposal({ id: "p-9", replyMessageId: null }), occurredAt: "" });
    expect(queryClient.getQueryData<ListChangeProposalsResponse>(roomKeys.proposals("room-x"))!.items.map((item) => item.id)).toEqual(["p-1", "p-9"]);
    applyRoomEvent(queryClient, { id: 2, type: "room.change_proposal", projectId: "proj-1", roomId: "room-x", proposal: proposal({ replyMessageId: null, decisions: [decision({})], status: "applied" }), occurredAt: "" });
    expect(queryClient.getQueryData<ListChangeProposalsResponse>(roomKeys.proposals("room-x"))!.items[0]!.status).toBe("applied");
    applyRoomEvent(queryClient, { id: 3, type: "room.run", projectId: "proj-1", roomId: "room-x", run: run({ id: "run-1", roomId: "room-x", status: "completed", replyMessageId: "m-reply" }), occurredAt: "" });
    expect(queryClient.getQueryData<ListChangeProposalsResponse>(roomKeys.proposals("room-x"))!.items.map((item) => item.replyMessageId)).toEqual(["m-reply", "m-reply"]);
  });

  it("系统消息「X 确认写入了 Lark · 字段」按看的人的语言显示；房间列表的最后一条同样", async () => {
    const system = message({
      id: "m-sys",
      roomId: "room-x",
      seq: 6,
      authorKind: "system",
      author: ME,
      body: "李娜 wrote to Lark · 待决策",
      threadRootId: "m-2",
      system: { kind: "change_proposal_applied", params: { proposalId: "p-1", actorName: "李娜", larkUserName: "李娜", operation: "update", fields: ["待决策", "状态"] } },
    });
    await render(() => <MessageItem message={system} compact={false} meId={ME.id} variant="thread" onOpenThread={() => undefined} onOpenRun={() => undefined} />);
    expect(document.querySelector('[data-kind="system"]')!.textContent).toBe("李娜 确认写入了 Lark · 待决策、状态");
    const last = lastMessageOf(system);
    expect(lastMessagePreview(last)).toBe("李娜 确认写入了 Lark · 待决策、状态");
    expect(lastMessagePreview(last, messagesFor("en"))).toBe("李娜 wrote to Lark · 待决策, 状态");
    // 认不出的类型：显示正文兜底。
    expect(lastMessagePreview({ ...last, system: null, text: "Someone did something" })).toBe("Someone did something");
  });
});

describe("SuDuo 动态里的改动提案", () => {
  function entry(patch: Partial<ExternalItemActivityEntryDto>): ExternalItemActivityEntryDto {
    return {
      id: "a-1",
      externalItemId: "item-1",
      actor: ME,
      action: "change_proposal.created",
      resourceType: "change_proposal",
      resourceId: "p-1",
      createdAt: new Date().toISOString(),
      write: null,
      proposal: { proposalId: "p-1", roomId: "room-x", operation: "update", title: "注册流程简化", fields: ["待决策"], agent: null, larkUser: null, code: null, message: null, validated: null },
      ...patch,
    };
  }

  it("谁通过哪个 Agent 提出、谁确认写入（Lark 账号）/ 不用了、写入失败的原因；同一次写入的写入记录不重复显示", async () => {
    const entries = [
      entry({ id: "a-5", action: "external_item.written", resourceType: "external_item", resourceId: "item-1", proposal: null, write: { operation: "update", recordId: "rec1", fields: [{ name: "待决策", value: "+ x" }], larkUser: { openId: "ou_1", name: "李娜" }, origin: { kind: "proposal", ref: "p-1" } } }),
      entry({ id: "a-4", action: "change_proposal.dismissed", actor: WANG }),
      entry({ id: "a-3", action: "change_proposal.applied", proposal: { ...entry({}).proposal!, larkUser: { openId: "ou_1", name: "李娜" } } }),
      entry({ id: "a-2", action: "change_proposal.failed", proposal: { ...entry({}).proposal!, code: "permission", larkUser: { openId: "ou_1", name: "李娜" } } }),
      entry({ id: "a-2b", action: "change_proposal.failed", proposal: { ...entry({}).proposal!, code: "other", message: "Lark 没有写成功：单元格超出长度限制", larkUser: { openId: "ou_1", name: "李娜" } } }),
      entry({ id: "a-1", action: "change_proposal.created", actor: WANG, proposal: { ...entry({}).proposal!, agent: { kind: "codex", ownerName: "小王", deviceName: "Mac" }, validated: false } }),
      entry({ id: "a-1b", action: "change_proposal.created", actor: WANG, proposal: { ...entry({}).proposal!, operation: "delete", title: "旧版积分页下线", fields: [], agent: { kind: "codex", ownerName: "小王", deviceName: "Mac" } } }),
      entry({ id: "a-0", action: "external_item.written", resourceType: "external_item", resourceId: "item-1", proposal: null, write: { operation: "update", recordId: "rec1", fields: [{ name: "状态", value: "测试中" }], larkUser: { openId: "ou_1", name: "李娜" }, origin: { kind: "session", ref: "s-1" } } }),
    ];
    expect(activityEntries(entries).map((item) => item.id)).toEqual(["a-4", "a-3", "a-2", "a-2b", "a-1", "a-1b", "a-0"]);
    const activity = vi.fn(async () => ({ items: entries, nextCursor: null }));
    (apiMocks as Record<string, unknown>)["externalItemActivity"] = activity;
    await render(() => <LarkActivityFeed externalItemId="item-1" />);
    const rows = $$("lark-activity-entry").map((row) => row.textContent ?? "");
    expect(rows).toHaveLength(7);
    expect(rows[0]).toContain("小王 不用这条改动提案 · 待决策");
    expect(rows[1]).toContain("李娜 确认写入了 Lark · 待决策");
    expect(rows[1]).toContain("以 李娜 的 Lark 身份");
    expect(rows[2]).toContain("写入 Lark 失败（待决策）：没有编辑这张表（或这一行）的权限");
    // 「其他」时用记下的原话（X7 复核 L5）。
    expect(rows[3]).toContain("写入 Lark 失败（待决策）：Lark 没有写成功：单元格超出长度限制");
    expect(rows[4]).toContain("小王 通过 小王 的 Codex 提出了改动提案 · 待决策");
    expect(rows[4]).toContain("未校验");
    expect(rows[5]).toContain("小王 通过 小王 的 Codex 提出了改动提案 · 删除行 · 旧版积分页下线");
    expect(rows[6]).toContain("写入了 Lark · 状态");
  });
});

describe("英文界面", () => {
  it("提案卡的框架文字都是英文（表里的内容原样）", async () => {
    applyLocalePreference("en");
    apiMocks.listChangeProposals.mockResolvedValue({
      items: [proposal({ title: "Signup", fields: [{ fieldId: "fldDecide", name: "Decide", mode: "append", value: "Force phone check?", text: "Force phone check?" }] })],
    });
    apiMocks.larkConnection.mockResolvedValue({ ...connection("signed_in"), user: { name: "Lina", avatarUrl: null, openId: "ou_1", tenantKey: null } });
    await render(() => <Reply roomDto={{ ...EXTERNAL_ROOM, name: "Signup room", externalItem: { ...EXTERNAL_ROOM.externalItem!, title: "Signup" } }} />);
    const card = $("change-proposal-card")!;
    expect($("proposal-target")!.textContent).toBe("Signup (LK-12) · Decide · Append");
    expect(card.textContent).toContain("Change proposal");
    expect(card.textContent).toContain("Waiting");
    expect(card.textContent).toContain("Write it");
    expect(card.textContent).not.toMatch(CJK);
    applyLocalePreference("zh-CN");
  });
});
