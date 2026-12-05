// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpsAccountAssigneeDto, OpsAccountDto, OpsUsageRecordDto, ProjectMemberDto, UserSummaryDto } from "@suduo/cloud-contracts";
import type { OpsRevealResponseDto } from "@suduo/client-contracts";

const apiMocks = vi.hoisted(() => ({
  requirementsSettings: vi.fn(),
  testRequirementsSettings: vi.fn(),
  listProjectMembers: vi.fn(),
  removeProjectMember: vi.fn(),
  listRequirementsAudit: vi.fn(),
  listUsers: vi.fn(),
  getOpsTransport: vi.fn(),
  listOpsAccounts: vi.fn(),
  createOpsAccount: vi.fn(),
  updateOpsAccount: vi.fn(),
  deleteOpsAccount: vi.fn(),
  putOpsAccountAssignments: vi.fn(),
  revealOpsAccount: vi.fn(),
  testOpsConnection: vi.fn(),
  listOpsUsage: vi.fn(),
}));
const toastMocks = vi.hoisted(() => ({ toast: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() }));

vi.mock("../src/api/client.js", () => {
  class ApiClientError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
      readonly details?: Record<string, unknown>,
    ) {
      super(message);
    }
  }
  return { api: apiMocks, ApiClientError };
});
vi.mock("sonner", () => ({
  toast: Object.assign(toastMocks.toast, { success: toastMocks.success, error: toastMocks.error, warning: toastMocks.warning }),
  Toaster: () => null,
}));
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

import { ApiClientError, type RequirementsProjectDto } from "../src/api/client.js";
import { parseRequirementsEvent } from "../src/components/requirements-v2/requirements-events.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import {
  emptyOpsDraft,
  memberSecretExposure,
  opsDraftFrom,
  opsTargetLabel,
  opsTransportState,
  fingerprintOutcome,
  lineCount,
  planOpsSave,
  planOpsTest,
  statementSegments,
  switchOpsKind,
  unassignNotices,
} from "../src/features/ops-accounts/logic.js";
import { OpsAccountsTab } from "../src/features/ops-accounts/OpsAccountsTab.js";
import { opsAccountKeys } from "../src/features/ops-accounts/queries.js";
import { OpsRevealPanel } from "../src/features/ops-accounts/RevealPanel.js";
import { ProjectMembersTab } from "../src/features/project-members/MembersTab.js";
import { onMembersChanged } from "../src/features/project-members/realtime.js";
import { invalidateForEvent } from "../src/features/requirements/realtime.js";
import { queryKeys } from "../src/app/queries.js";
import { applyLocalePreference } from "../src/i18n/locale.js";
import { messagesFor } from "../src/i18n/messages/index.js";

/**
 * 团队运维账号的界面（O3）：项目设置 › 运维账号（管理员 / 成员两种视角、传输三态、旧云端）、新建 / 修改对话框（按类型的字段、
 * 留空不改、测试连接填指纹与「指纹变了」）、查看密码 30 秒、分配与收回告知、删除确认、使用记录、移出成员时的收回告知、
 * `ops_accounts.changed` 的处理，以及表单逻辑的纯函数。
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ME = "10000000-0000-4000-8000-0000000000a1";
const LIN = "10000000-0000-4000-8000-0000000000a2";
const ZHOU = "10000000-0000-4000-8000-0000000000a3";
const users: Record<string, UserSummaryDto> = { [ME]: { id: ME, displayName: "阿明" }, [LIN]: { id: LIN, displayName: "小林" }, [ZHOU]: { id: ZHOU, displayName: "老周" } };
const FP1 = `SHA256:${"a".repeat(43)}`;
const FP2 = `SHA256:${"b".repeat(43)}`;
const T0 = "2026-10-24T13:03:00.000Z";
const zh = messagesFor("zh-CN").opsAccounts;

function assignee(userId: string, revealCount = 0, useCount = 0, lastRevealedAt: string | null = null, lastUsedAt: string | null = null): OpsAccountAssigneeDto {
  return { user: users[userId]!, assignedBy: users[ME]!, assignedAt: T0, revealCount, lastRevealedAt, useCount, lastUsedAt };
}

const base = {
  projectId: "p1",
  note: "",
  readOnly: false,
  secretSet: true,
  secretUnreadable: false,
  secretVersion: 1,
  createdBy: users[ME]!,
  updatedBy: users[ME]!,
  createdAt: T0,
  updatedAt: T0,
};

function orderReadOnly(patch: Partial<OpsAccountDto> = {}): OpsAccountDto {
  return {
    ...base,
    id: "acc-ro",
    kind: "mysql",
    name: "订单库-只读",
    environment: "prod",
    readOnly: true,
    note: "只读账号，查订单用",
    connection: { host: "10.0.1.20", port: 3306, username: "ro_order", database: "order", tls: "off" },
    assignees: [assignee(LIN, 0, 0), assignee(ZHOU, 2, 1, "2026-10-24T13:03:00.000Z", "2026-10-23T09:00:00.000Z")],
    ...patch,
  } as OpsAccountDto;
}

function orderTest(patch: Partial<OpsAccountDto> = {}): OpsAccountDto {
  return {
    ...base,
    id: "acc-test",
    kind: "mysql",
    name: "订单库-测试",
    environment: "test",
    connection: { host: "10.0.2.20", port: 3306, username: "dev", tls: "off" },
    assignees: [assignee(LIN, 1, 0, T0)],
    ...patch,
  } as OpsAccountDto;
}

function appServer(patch: Partial<OpsAccountDto> = {}): OpsAccountDto {
  return {
    ...base,
    id: "acc-ssh",
    kind: "ssh",
    name: "应用服务器-日志",
    environment: "prod",
    note: "只看日志，别重启服务",
    connection: { host: "10.0.1.30", port: 22, username: "deploy", auth: "privateKey", hostKeyFingerprint: FP1 },
    assignees: [assignee(LIN)],
    ...patch,
  } as OpsAccountDto;
}

/** 成员视角：列表只有分配给自己的，不带分配。 */
function memberView(account: OpsAccountDto): OpsAccountDto {
  const copy = { ...account };
  delete copy.assignees;
  return copy;
}

function member(userId: string, role: "admin" | "member"): ProjectMemberDto {
  return { userId, loginName: userId === ME ? "aming" : userId === LIN ? "lin" : "zhou", displayName: users[userId]!.displayName, role, addedBy: null, addedAt: T0, updatedAt: T0 };
}

function project(patch: Partial<RequirementsProjectDto> = {}): RequirementsProjectDto {
  return { id: "p1", name: "商城", isArchived: false, createdBy: users[ME]!, updatedBy: users[ME]!, createdAt: T0, updatedAt: T0, version: 1, myRole: "admin", ...patch };
}

function usageRecord(patch: Partial<OpsUsageRecordDto> = {}): OpsUsageRecordDto {
  return {
    id: "use-1",
    projectId: "p1",
    account: { id: "acc-test", name: "订单库-测试", kind: "mysql", environment: "test", deleted: false },
    user: users[LIN]!,
    action: "reveal",
    tool: null,
    statement: null,
    session: null,
    status: "succeeded",
    secretVersion: 1,
    durationMs: null,
    rowCount: null,
    affectedRows: null,
    exitCode: null,
    error: null,
    createdAt: T0,
    finishedAt: T0,
    ...patch,
  };
}

let root: Root | null = null;
let node: HTMLDivElement | null = null;
let queryClient: QueryClient | null = null;

async function flush(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(element: ReactNode): Promise<void> {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <QueryClientProvider client={queryClient!}>
        <TooltipProvider>{element}</TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await flush();
}

const $ = (testid: string, scope: ParentNode = document) => scope.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
const $$ = (testid: string, scope: ParentNode = document) => Array.from(scope.querySelectorAll<HTMLElement>(`[data-testid="${testid}"]`));
const accountRow = (id: string) => document.querySelector<HTMLElement>(`[data-testid="ops-account-row"][data-account-id="${id}"]`);
const segment = (testid: string, label: string) => Array.from($(testid)?.querySelectorAll("button") ?? []).find((button) => button.textContent === label) ?? null;

async function click(element: Element | null | undefined): Promise<void> {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
  await flush();
}

/** Radix 下拉：聚焦触发后按 Enter 打开。 */
async function openMenu(trigger: Element | null | undefined): Promise<void> {
  expect(trigger).toBeTruthy();
  await act(async () => {
    (trigger as HTMLElement).focus();
    trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await flush();
}

async function typeInto(element: HTMLElement | null, value: string): Promise<void> {
  expect(element).toBeTruthy();
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush(2);
}

function toastTexts(mock: ReturnType<typeof vi.fn>): string[] {
  return mock.mock.calls.map((call) => String((call[0] as ReactElement<{ children: unknown }>).props.children));
}

/** 打开某个账号行的「更多」菜单并点一项。 */
async function rowAction(accountId: string, action: string): Promise<void> {
  await openMenu($("ops-account-more", accountRow(accountId)!));
  await click($(action));
}

const proto = Element.prototype as { scrollIntoView?: () => void; hasPointerCapture?: () => boolean };

beforeEach(() => {
  proto.scrollIntoView = () => undefined;
  proto.hasPointerCapture = () => false;
  applyLocalePreference("zh-CN");
  apiMocks.requirementsSettings.mockResolvedValue({
    configured: true,
    baseUrl: "https://cloud.test",
    session: { user: { id: ME, displayName: "阿明", loginName: "aming", createdAt: T0 }, expiresAt: "2030-01-01T00:00:00.000Z" },
    mappingCount: 1,
  });
  apiMocks.testRequirementsSettings.mockResolvedValue({ reachable: true, features: ["ops_accounts_v1"], version: null });
  apiMocks.getOpsTransport.mockResolvedValue({ secure: true, allowHttp: false });
  apiMocks.listOpsAccounts.mockResolvedValue({ items: [orderReadOnly(), orderTest(), appServer()] });
  apiMocks.listProjectMembers.mockResolvedValue({ items: [member(ME, "admin"), member(LIN, "member"), member(ZHOU, "member")] });
  apiMocks.listRequirementsAudit.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.listUsers.mockResolvedValue({ items: [] });
  apiMocks.listOpsUsage.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.deleteOpsAccount.mockResolvedValue(undefined);
  apiMocks.removeProjectMember.mockResolvedValue(undefined);
});

afterEach(async () => {
  if (root !== null) await act(async () => root!.unmount());
  root = null;
  node?.remove();
  node = null;
  document.body.innerHTML = "";
  queryClient?.clear();
  vi.clearAllMocks();
  vi.useRealTimers();
  applyLocalePreference("system");
});

describe("运维账号页（管理员视角）", () => {
  it("列出全部账号：类型、名称、环境（生产醒目）、只读、目标、备注、被分配者、密码状态；页顶两句固定提示", async () => {
    apiMocks.listOpsAccounts.mockResolvedValue({
      items: [orderReadOnly(), orderTest({ secretSet: false, secretVersion: 0 }), appServer({ secretUnreadable: true })],
    });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    expect($("ops-accounts-tab")?.dataset["myRole"]).toBe("admin");
    expect(document.body.textContent).toContain("运维账号 · 3 个");
    expect($("ops-account-create")).not.toBeNull();
    expect($("ops-accounts-notes")?.textContent).toContain("Agent 看不到密码；查询结果与命令输出会交给 Agent 与模型服务");
    expect($("ops-accounts-notes")?.textContent).toContain("执行从成员的电脑发出，成员电脑要连得到这台主机");

    const ro = accountRow("acc-ro")!;
    expect($("ops-account-name", ro)?.textContent).toBe("订单库-只读");
    expect($("ops-kind-badge", ro)?.textContent).toBe("MySQL");
    expect($("ops-environment-badge", ro)?.dataset["environment"]).toBe("prod");
    expect($("ops-environment-badge", ro)?.textContent).toBe("生产");
    expect($("ops-account-read-only", ro)?.textContent).toBe("只读");
    expect($("ops-account-target", ro)?.textContent).toBe("ro_order@10.0.1.20/order");
    expect($("ops-account-note", ro)?.textContent).toBe("只读账号，查订单用");
    expect($$("ops-account-assignee", ro).map((item) => item.dataset["userId"])).toEqual([LIN, ZHOU]);
    expect($$("ops-account-assignee", ro).map((item) => item.textContent?.endsWith(users[item.dataset["userId"]!]!.displayName))).toEqual([true, true]);
    expect($$("ops-account-assignee", ro)[1]?.title).toBe("查看 2 次 · 取用 1 次");
    expect($("ops-account-secret", ro)?.textContent).toBe("已设置密码");

    expect($("ops-account-secret", accountRow("acc-test")!)?.textContent).toBe("未设置密码");
    expect($("ops-account-read-only", accountRow("acc-test")!)).toBeNull();
    const ssh = accountRow("acc-ssh")!;
    expect($("ops-account-target", ssh)?.textContent).toBe("deploy@10.0.1.30");
    expect($("ops-kind-badge", ssh)?.textContent).toBe("SSH");
    expect($("ops-account-secret", ssh)?.textContent).toBe("密码读不出：服务器密钥已更换，请重新填写");
  });

  it("手机端对等修复 F6：手机 / 触屏没有悬停，被分配者的查看 / 取用次数直接写在名字后；电脑仍只在悬停提示里", async () => {
    apiMocks.listOpsAccounts.mockResolvedValue({ items: [orderReadOnly()] });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    expect($$("ops-account-assignee-stats")).toHaveLength(0);
    await act(async () => root!.unmount());
    root = null;
    node?.remove();
    node = null;
    document.body.innerHTML = "";

    vi.stubGlobal("matchMedia", (query: string) => ({
      media: query,
      matches: query === "(max-width: 767px)",
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => true,
    }));
    try {
      await render(<OpsAccountsTab project={project()} meId={ME} />);
      const stats = $$("ops-account-assignee-stats", accountRow("acc-ro")!).map((item) => item.textContent);
      expect(stats).toContain("查看 2 次 · 取用 1 次");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("没有账号时说明怎么用；目标里非默认端口与 IPv6 照写", async () => {
    apiMocks.listOpsAccounts.mockResolvedValue({ items: [] });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    expect($("ops-accounts-empty")?.textContent).toContain("还没有运维账号");
    expect(opsTargetLabel("mysql", { host: "db.internal", port: 3307, username: "app", database: null })).toBe("app@db.internal:3307");
    expect(opsTargetLabel("ssh", { host: "fe80::1", port: 2222, username: "ops" })).toBe("ops@[fe80::1]:2222");
  });
});

describe("运维账号页（成员视角）", () => {
  it("只列分配给自己的账号：没有新建、修改、分配、删除，只能查看密码", async () => {
    apiMocks.listOpsAccounts.mockResolvedValue({ items: [memberView(orderTest())] });
    await render(<OpsAccountsTab project={project({ myRole: "member" })} meId={LIN} />);
    expect($("ops-accounts-tab")?.dataset["myRole"]).toBe("member");
    expect(document.body.textContent).toContain("分配给我的运维账号 · 1 个");
    expect($$("ops-account-row")).toHaveLength(1);
    expect($("ops-account-create")).toBeNull();
    expect($("ops-account-more")).toBeNull();
    expect($("ops-account-assignees")).toBeNull();
    expect($("ops-accounts-member-note")?.textContent).toBe("只有项目管理员可以登记、修改、分配和删除运维账号");
    expect(($("ops-account-reveal") as HTMLButtonElement).disabled).toBe(false);
  });

  it("没有分配时写明；使用记录只看自己的（不给按成员筛选）", async () => {
    apiMocks.listOpsAccounts.mockResolvedValue({ items: [] });
    await render(<OpsAccountsTab project={project({ myRole: "member" })} meId={LIN} />);
    expect($("ops-accounts-empty")?.textContent).toBe("管理员还没有把运维账号分配给你。");
    await click(segment("ops-accounts-view", "使用记录"));
    expect($("ops-usage-view")).not.toBeNull();
    expect($("ops-usage-filter-user")).toBeNull();
    expect($("ops-usage-mine-only")?.textContent).toBe("这里只有你自己的使用记录");
    expect(apiMocks.listProjectMembers).not.toHaveBeenCalled();
  });
});

describe("传输与旧云端", () => {
  it("明文 HTTP 且没放开：页顶写明不可用，查看密码与表单里的密码置灰", async () => {
    apiMocks.getOpsTransport.mockResolvedValue({ secure: false, allowHttp: false });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    expect($("ops-accounts-tab")?.dataset["transport"]).toBe("blocked");
    expect($("ops-transport-blocked")?.textContent).toContain("服务器没有启用 HTTPS，运维账号不可用；请部署方配置 HTTPS");
    expect($("ops-transport-http")).toBeNull();
    expect($$("ops-account-reveal").every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
    await click($("ops-account-create"));
    expect(($("ops-form-password") as HTMLInputElement).disabled).toBe(true);
    expect($("ops-account-form")?.textContent).toContain("服务器没有启用 HTTPS，不能填写密码");
    await click(segment("ops-form-kind", "SSH"));
    await click(segment("ops-form-auth", "私钥"));
    expect(($("ops-form-private-key") as HTMLTextAreaElement).disabled).toBe(true);
    expect(($("ops-form-passphrase") as HTMLInputElement).disabled).toBe(true);
  });

  it("放开了 HTTP：页顶持续警示明文传输，照常可用", async () => {
    apiMocks.getOpsTransport.mockResolvedValue({ secure: false, allowHttp: true });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    expect($("ops-transport-http")?.textContent).toContain("运维账号经明文 HTTP 传输");
    expect($("ops-transport-blocked")).toBeNull();
    expect(($("ops-account-reveal") as HTMLButtonElement).disabled).toBe(false);
  });

  it("HTTPS：没有警示，可以填写密码", async () => {
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    expect($("ops-accounts-tab")?.dataset["transport"]).toBe("secure");
    expect($("ops-transport-http")).toBeNull();
    expect($("ops-transport-blocked")).toBeNull();
    expect($("ops-transport-unknown")).toBeNull();
    await click($("ops-account-create"));
    expect(($("ops-form-password") as HTMLInputElement).disabled).toBe(false);
    expect($("ops-form-secret-unavailable")).toBeNull();
    expect(opsTransportState(null, "error")).toBe("unknown");
    expect(opsTransportState(undefined, "pending")).toBe("checking");
    expect(opsTransportState({ secure: true, allowHttp: true })).toBe("secure");
    expect(opsTransportState({ secure: false, allowHttp: true })).toBe("http");
    expect(opsTransportState({ secure: false, allowHttp: false })).toBe("blocked");
  });

  it("还没确认是否 HTTPS：凭据字段置灰并写明正在确认；查看密码不拦（云端会先拒绝）", async () => {
    apiMocks.getOpsTransport.mockReturnValue(new Promise(() => undefined));
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    expect($("ops-accounts-tab")?.dataset["transport"]).toBe("checking");
    expect(($("ops-account-reveal") as HTMLButtonElement).disabled).toBe(false);
    await click($("ops-account-create"));
    expect(($("ops-form-password") as HTMLInputElement).disabled).toBe(true);
    expect(($("ops-form-no-password") as HTMLButtonElement).disabled).toBe(true);
    expect($("ops-form-secret-unavailable")?.textContent).toContain("正在确认服务器是否启用 HTTPS");
    expect($("ops-form-transport-retry")).toBeNull();
  });

  it("确认不了是否 HTTPS（请求失败）：页顶说明并给重试，表单里凭据置灰也给重试；重试成功后可以填写", async () => {
    apiMocks.getOpsTransport.mockRejectedValue(new ApiClientError(503, "REMOTE_UNAVAILABLE", "需求服务暂时连不上"));
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await flush(20);
    expect($("ops-accounts-tab")?.dataset["transport"]).toBe("unknown");
    expect($("ops-transport-unknown")?.textContent).toContain("没能确认服务器是否启用 HTTPS");
    await click($("ops-account-create"));
    expect(($("ops-form-password") as HTMLInputElement).disabled).toBe(true);
    expect($("ops-form-secret-unavailable")?.textContent).toContain("没能确认服务器是否启用 HTTPS");
    apiMocks.getOpsTransport.mockResolvedValue({ secure: true, allowHttp: false });
    await click($("ops-form-transport-retry"));
    await flush();
    expect(($("ops-form-password") as HTMLInputElement).disabled).toBe(false);
  });

  it("填完以后才变成不能填（重新确认是没放开的明文）：草稿里的密码清掉，保存与测试连接的请求里都没有凭据", async () => {
    apiMocks.createOpsAccount.mockResolvedValue(orderTest());
    apiMocks.testOpsConnection.mockResolvedValue({ outcome: "fingerprint_only", hostKeyFingerprint: FP1, fingerprintMatches: null, tlsFingerprint: null, tlsFingerprintMatches: null, serverVersion: null, errorKind: null, message: "", durationMs: 1, secretSource: "form" });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await click($("ops-account-create"));
    await typeInto($("ops-form-name"), "订单库-测试");
    await click(segment("ops-form-environment", "测试"));
    await typeInto($("ops-form-host"), "10.0.2.20");
    await typeInto($("ops-form-username"), "dev");
    await typeInto($("ops-form-password"), "typed-secret");
    apiMocks.getOpsTransport.mockResolvedValue({ secure: false, allowHttp: false });
    await act(async () => queryClient!.invalidateQueries({ queryKey: opsAccountKeys.transport }));
    await flush();
    expect(($("ops-form-password") as HTMLInputElement).value).toBe("");
    expect(($("ops-form-password") as HTMLInputElement).disabled).toBe(true);
    await click($("ops-form-submit"));
    expect(apiMocks.createOpsAccount).toHaveBeenCalledWith("p1", expect.not.objectContaining({ secret: expect.anything() }));
    // 纯函数：不允许凭据时请求体里绝不放凭据。
    const text = messagesFor("zh-CN").opsAccounts.form;
    const draft = { ...emptyOpsDraft("mysql"), name: "x", environment: "dev" as const, host: "h", username: "u", password: "pw" };
    const plan = planOpsSave(draft, null, text, false);
    expect(plan.kind === "create" && "secret" in plan.body).toBe(false);
    const testPlan = planOpsTest({ ...draft, kind: "ssh", port: "22" }, appServer(), text, false, "x");
    expect(testPlan.ok && "secret" in testPlan.body).toBe(false);
  });

  it("云端没声明 ops_accounts_v1：提示升级云端，不去读账号", async () => {
    apiMocks.testRequirementsSettings.mockResolvedValue({ reachable: true, features: ["external_board_v1"], version: null });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    expect($("ops-accounts-legacy")?.textContent).toBe("云端版本较旧，升级云端后可以使用运维账号");
    expect(apiMocks.listOpsAccounts).not.toHaveBeenCalled();
  });

  it("云端一时连不上（测不到功能声明）：不误报「云端较旧」，照样去读，读不到就照实说", async () => {
    apiMocks.testRequirementsSettings.mockResolvedValue({ reachable: false, message: "timeout", version: null });
    apiMocks.listOpsAccounts.mockRejectedValue(new ApiClientError(503, "REMOTE_UNAVAILABLE", "需求服务暂时连不上"));
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    expect($("ops-accounts-legacy")).toBeNull();
    expect(apiMocks.listOpsAccounts).toHaveBeenCalledWith("p1");
    expect(document.body.textContent).toContain("运维账号读不到");
  });

  it("接口不存在（框架默认的 404）：同样提示升级云端", async () => {
    apiMocks.listOpsAccounts.mockRejectedValue(new ApiClientError(404, "NOT_FOUND", "not found", { remoteRouteMissing: true }));
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    expect($("ops-accounts-legacy")).not.toBeNull();
  });

  it("云端说不存在（已不在项目里）：写明，不当成旧云端", async () => {
    apiMocks.listOpsAccounts.mockRejectedValue(new ApiClientError(404, "NOT_FOUND", "not found"));
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    expect($("ops-accounts-not-member")?.textContent).toBe("你已不在这个项目里");
    expect($("ops-accounts-legacy")).toBeNull();
  });
});

describe("新建与修改", () => {
  it("按类型显示字段：MySQL 有默认库、加密连接、只读；换成 SSH 端口跟着换，有认证方式与指纹；私钥时有口令", async () => {
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await click($("ops-account-create"));
    expect($("ops-account-form")?.dataset["kind"]).toBe("mysql");
    expect(($("ops-form-port") as HTMLInputElement).value).toBe("3306");
    expect($("ops-form-database")).not.toBeNull();
    expect($("ops-form-tls")).not.toBeNull();
    expect($("ops-form-read-only")).not.toBeNull();
    expect($("ops-form-auth")).toBeNull();
    expect($("ops-form-fingerprint")).toBeNull();
    expect($("ops-form-notes")?.textContent).toContain("Agent 看不到密码");

    await click(segment("ops-form-kind", "SSH"));
    expect($("ops-account-form")?.dataset["kind"]).toBe("ssh");
    expect(($("ops-form-port") as HTMLInputElement).value).toBe("22");
    expect($("ops-form-database")).toBeNull();
    expect($("ops-form-read-only")).toBeNull();
    expect($("ops-form-fingerprint")).not.toBeNull();
    expect($("ops-form-password")).not.toBeNull();
    await click(segment("ops-form-auth", "私钥"));
    expect($("ops-form-password")).toBeNull();
    expect($("ops-form-private-key")).not.toBeNull();
    expect($("ops-form-passphrase")).not.toBeNull();
    // 端口改过就不跟着换。
    expect(switchOpsKind({ ...emptyOpsDraft("mysql"), port: "13306" }, "ssh").port).toBe("13306");
  });

  it("新建 MySQL：环境必选；填好后提交完整请求体（密码一起给），登记后提示", async () => {
    apiMocks.createOpsAccount.mockResolvedValue(orderTest());
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await click($("ops-account-create"));
    await typeInto($("ops-form-name"), "订单库-测试");
    await typeInto($("ops-form-host"), "10.0.2.20");
    await typeInto($("ops-form-username"), "dev");
    await typeInto($("ops-form-password"), " pa ss ");
    await click($("ops-form-submit"));
    expect(apiMocks.createOpsAccount).not.toHaveBeenCalled();
    expect($("ops-account-form")?.textContent).toContain("请选择环境");
    await click(segment("ops-form-environment", "测试"));
    await click(segment("ops-form-tls", "要求"));
    await click($("ops-form-read-only"));
    await click($("ops-form-submit"));
    expect(apiMocks.createOpsAccount).toHaveBeenCalledWith("p1", {
      kind: "mysql",
      name: "订单库-测试",
      environment: "test",
      readOnly: true,
      connection: { host: "10.0.2.20", port: 3306, username: "dev", tls: "required" },
      // 凭据原样，不修剪。
      secret: { password: " pa ss " },
    });
    expect(toastTexts(toastMocks.success)).toContain("已登记「订单库-测试」");
  });

  it("修改：类型不能改；密码留空表示不改，只发改了的项；连接信息整份替换", async () => {
    apiMocks.updateOpsAccount.mockResolvedValue(orderReadOnly({ name: "订单库-只读（新）" }));
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await rowAction("acc-ro", "ops-account-edit");
    expect($("ops-form-kind")).toBeNull();
    expect($("ops-form-kind-fixed")?.textContent).toContain("类型创建后不能改");
    expect(($("ops-form-password") as HTMLInputElement).value).toBe("");
    expect($("ops-account-form")?.textContent).toContain("已设置；留空表示不改");
    await typeInto($("ops-form-name"), "订单库-只读（新）");
    await click($("ops-form-submit"));
    expect(apiMocks.updateOpsAccount).toHaveBeenLastCalledWith("acc-ro", { name: "订单库-只读（新）" });

    await rowAction("acc-ro", "ops-account-edit");
    await typeInto($("ops-form-database"), "order_v2");
    await typeInto($("ops-form-password"), "new-secret");
    await click($("ops-form-submit"));
    expect(apiMocks.updateOpsAccount).toHaveBeenLastCalledWith("acc-ro", {
      connection: { host: "10.0.1.20", port: 3306, username: "ro_order", database: "order_v2", tls: "off" },
      secret: { password: "new-secret" },
    });
  });

  it("什么都没改：直接关上，不发请求；SSH 已有凭据时换认证方式要同时填新凭据", () => {
    const text = messagesFor("zh-CN").opsAccounts.form;
    expect(planOpsSave(opsDraftFrom(orderReadOnly()), orderReadOnly(), text)).toEqual({ kind: "unchanged" });
    const ssh = appServer();
    const switched = { ...opsDraftFrom(ssh), auth: "password" as const };
    const plan = planOpsSave(switched, ssh, text);
    expect(plan.kind).toBe("invalid");
    expect(plan.kind === "invalid" ? plan.errors.password : undefined).toBe("换认证方式要同时填写新的密码或私钥");
    expect(planOpsSave({ ...switched, password: "pw" }, ssh, text)).toEqual({ kind: "update", body: { connection: { host: "10.0.1.30", port: 22, username: "deploy", auth: "password", hostKeyFingerprint: FP1 }, secret: { password: "pw" } } });
    // 还没填凭据的 SSH 账号可以直接换。
    expect(planOpsSave(switched, appServer({ secretSet: false }), text).kind).toBe("update");
    // 公钥不是私钥；口令改了也要一起给私钥。
    const keyDraft = { ...emptyOpsDraft("ssh"), name: "x", environment: "dev" as const, host: "h", username: "u", auth: "privateKey" as const };
    const badKey = planOpsSave({ ...keyDraft, privateKey: "ssh-ed25519 AAAA… me@host" }, null, text);
    expect(badKey.kind === "invalid" ? badKey.errors.privateKey : undefined).toBe(text.errors.privateKey);
    const onlyPassphrase = planOpsSave({ ...keyDraft, passphrase: "p" }, null, text);
    expect(onlyPassphrase.kind === "invalid" ? onlyPassphrase.errors.privateKey : undefined).toBe(text.errors.privateKey);
    // 端口与指纹的格式按契约校验。
    const badPort = planOpsSave({ ...keyDraft, port: "70000", fingerprint: "SHA256:short" }, null, text);
    expect(badPort.kind === "invalid" ? [badPort.errors.port, badPort.errors.fingerprint] : []).toEqual([text.errors.port, text.errors.fingerprint]);
  });

  it("测试连接（新 SSH、还没有指纹）：用表单的值测，把取得的指纹填进表单并说明", async () => {
    apiMocks.testOpsConnection.mockResolvedValue({
      outcome: "fingerprint_only",
      hostKeyFingerprint: FP1,
      fingerprintMatches: null,
      serverVersion: null,
      errorKind: null,
      message: "已取到服务器指纹",
      durationMs: 12,
      secretSource: "form",
    });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await click($("ops-account-create"));
    await click(segment("ops-form-kind", "SSH"));
    await typeInto($("ops-form-host"), "10.0.1.30");
    await typeInto($("ops-form-username"), "deploy");
    await click($("ops-form-test"));
    expect(apiMocks.testOpsConnection).toHaveBeenCalledWith({ kind: "ssh", connection: { host: "10.0.1.30", port: 22, username: "deploy", auth: "password" } });
    expect(($("ops-form-fingerprint") as HTMLInputElement).value).toBe(FP1);
    expect($("ops-form-fingerprint-filled")?.textContent).toContain(FP1);
    expect($("ops-form-test-result")?.dataset["outcome"]).toBe("fingerprint_only");
    expect($("ops-form-fingerprint-changed")).toBeNull();
  });

  it("测试连接（已保存的 SSH，指纹变了）：不替换，醒目写「服务器指纹变了」，由人点「改用新指纹」", async () => {
    apiMocks.testOpsConnection.mockResolvedValue({
      outcome: "failed",
      hostKeyFingerprint: FP2,
      fingerprintMatches: false,
      serverVersion: null,
      errorKind: "host_key_mismatch",
      message: "服务器指纹不符",
      durationMs: 30,
      secretSource: "saved",
    });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await rowAction("acc-ssh", "ops-account-edit");
    await click($("ops-form-test"));
    expect(apiMocks.testOpsConnection).toHaveBeenCalledWith({
      accountId: "acc-ssh",
      kind: "ssh",
      connection: { host: "10.0.1.30", port: 22, username: "deploy", auth: "privateKey", hostKeyFingerprint: FP1 },
    });
    // 不自动替换：表单里仍是登记的指纹。
    expect(($("ops-form-fingerprint") as HTMLInputElement).value).toBe(FP1);
    const changed = $("ops-form-fingerprint-changed");
    expect(changed?.textContent).toContain("服务器指纹变了，可能被冒充或服务器重装过");
    expect(changed?.textContent).toContain(FP1);
    expect(changed?.textContent).toContain(FP2);
    expect($("ops-form-test-result")?.dataset["outcome"]).toBe("failed");
    await click($("ops-form-fingerprint-use-new"));
    expect(($("ops-form-fingerprint") as HTMLInputElement).value).toBe(FP2);
    expect($("ops-form-fingerprint-changed")).toBeNull();
    expect(fingerprintOutcome("", FP1)).toEqual({ kind: "filled", value: FP1 });
    expect(fingerprintOutcome(`${FP1}=`, FP1)).toBeNull();
    expect(fingerprintOutcome(FP1, null)).toBeNull();
  });

  it("测试连接（新 MySQL）：没填密码先说明；填了就用表单的值测，结果照实显示、不阻止保存", async () => {
    apiMocks.testOpsConnection.mockResolvedValue({
      outcome: "connected",
      hostKeyFingerprint: null,
      fingerprintMatches: null,
      serverVersion: "8.4.13",
      errorKind: null,
      message: "连接成功（MySQL 8.4.13）",
      durationMs: 8,
      secretSource: "form",
    });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await click($("ops-account-create"));
    await typeInto($("ops-form-host"), "127.0.0.1");
    await typeInto($("ops-form-port"), "13307");
    await typeInto($("ops-form-username"), "root");
    await click($("ops-form-test"));
    expect(apiMocks.testOpsConnection).not.toHaveBeenCalled();
    expect($("ops-account-form")?.textContent).toContain("请填写密码");
    await typeInto($("ops-form-password"), "pw");
    await click($("ops-form-test"));
    expect(apiMocks.testOpsConnection).toHaveBeenCalledWith({
      kind: "mysql",
      connection: { host: "127.0.0.1", port: 13307, username: "root", tls: "off" },
      secret: { password: "pw" },
    });
    expect($("ops-form-test-result")?.textContent).toContain("连接成功（MySQL 8.4.13）");
  });

  it("行菜单里的测试连接：用已存的凭据，结果写在这一行", async () => {
    apiMocks.testOpsConnection.mockResolvedValue({
      outcome: "failed",
      hostKeyFingerprint: null,
      fingerprintMatches: null,
      serverVersion: null,
      errorKind: "unreachable",
      message: "你这台电脑连不到 10.0.2.20:3306（超时）",
      durationMs: 10_000,
      secretSource: "saved",
    });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await rowAction("acc-test", "ops-account-test");
    expect(apiMocks.testOpsConnection).toHaveBeenCalledWith({ accountId: "acc-test" });
    expect($("ops-account-test-result", accountRow("acc-test")!)?.textContent).toContain("连不到 10.0.2.20:3306");
  });
});

describe("查看密码", () => {
  const revealed = (patch: Partial<OpsRevealResponseDto> = {}): OpsRevealResponseDto => ({
    accountId: "acc-test",
    kind: "mysql",
    name: "订单库-测试",
    environment: "test",
    secret: { password: "s3cret!" },
    secretVersion: 1,
    usageId: "use-9",
    displaySeconds: 30,
    ...patch,
  });

  it("点「查看密码」现取一次：显示密码、写明这次查看已记录、可复制；隐藏后清掉", async () => {
    apiMocks.revealOpsAccount.mockResolvedValue(revealed());
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await render(<OpsAccountsTab project={project({ myRole: "member" })} meId={LIN} />);
    await click($("ops-account-reveal", accountRow("acc-test")!));
    expect(apiMocks.revealOpsAccount).toHaveBeenCalledWith("acc-test");
    const panel = $("ops-reveal-panel")!;
    expect($("ops-reveal-value", panel)?.textContent).toBe("s3cret!");
    expect($("ops-reveal-recorded", panel)?.textContent).toBe("这次查看已记录");
    expect($("ops-reveal-countdown", panel)?.textContent).toBe("30 秒后自动隐藏");
    // 显示期间不能再点（不重复记录）。
    expect(($("ops-account-reveal", accountRow("acc-test")!) as HTMLButtonElement).disabled).toBe(true);
    await click($("ops-reveal-copy", panel));
    expect(writeText).toHaveBeenCalledWith("s3cret!");
    expect(toastTexts(toastMocks.success)).toContain("已复制密码");
    await click($("ops-reveal-hide"));
    expect($("ops-reveal-panel")).toBeNull();
    expect(document.body.textContent).not.toContain("s3cret!");
    // 换到使用记录再回来：显示着的密码不留着。
    await click($("ops-account-reveal", accountRow("acc-test")!));
    expect($("ops-reveal-panel")).not.toBeNull();
    await click(segment("ops-accounts-view", "使用记录"));
    await click(segment("ops-accounts-view", "账号"));
    expect($("ops-reveal-panel")).toBeNull();
  });

  it("30 秒后自动隐藏，之前一直可见（倒计时跟着走）", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    apiMocks.revealOpsAccount.mockResolvedValue(revealed());
    await render(<OpsAccountsTab project={project({ myRole: "member" })} meId={LIN} />);
    await click($("ops-account-reveal", accountRow("acc-test")!));
    expect(document.activeElement).toBe($("ops-reveal-panel"));
    await act(async () => vi.advanceTimersByTime(10_000));
    expect($("ops-reveal-countdown")?.textContent).toBe("20 秒后自动隐藏");
    await act(async () => vi.advanceTimersByTime(19_000));
    expect($("ops-reveal-panel")).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(1_000));
    expect($("ops-reveal-panel")).toBeNull();
    expect(document.body.textContent).not.toContain("s3cret!");
  });

  it("这一行没了（取消分配 / 删除）：明文立即清掉；请求在路上时换了视图，回来的明文不显示", async () => {
    apiMocks.revealOpsAccount.mockResolvedValue(revealed());
    await render(<OpsAccountsTab project={project({ myRole: "member" })} meId={LIN} />);
    await click($("ops-account-reveal", accountRow("acc-test")!));
    expect($("ops-reveal-panel")).not.toBeNull();
    apiMocks.listOpsAccounts.mockResolvedValue({ items: [orderReadOnly()] });
    await act(async () => queryClient!.invalidateQueries({ queryKey: opsAccountKeys.project("p1") }));
    await flush();
    expect($("ops-reveal-panel")).toBeNull();
    expect(document.body.textContent).not.toContain("s3cret!");

    let resolve: (value: OpsRevealResponseDto) => void = () => undefined;
    apiMocks.revealOpsAccount.mockReturnValue(new Promise<OpsRevealResponseDto>((done) => (resolve = done)));
    await click($("ops-account-reveal", accountRow("acc-ro")!));
    await click(segment("ops-accounts-view", "使用记录"));
    await click(segment("ops-accounts-view", "账号"));
    await act(async () => resolve(revealed({ accountId: "acc-ro", secret: { password: "late-secret" } })));
    await flush();
    expect($("ops-reveal-panel")).toBeNull();
    expect(document.body.textContent).not.toContain("late-secret");
  });

  it("取不到密码：写明「没能取到密码：原因」", async () => {
    apiMocks.revealOpsAccount.mockRejectedValue(new ApiClientError(404, "OPS_NOT_ASSIGNED", "这个运维账号已不再分配给你"));
    await render(<OpsAccountsTab project={project({ myRole: "member" })} meId={LIN} />);
    await click($("ops-account-reveal", accountRow("acc-test")!));
    expect(accountRow("acc-test")?.textContent).toContain("没能取到密码：这个运维账号已不再分配给你");
  });

  it("SSH 私钥多行显示，有口令另起一行；还没填密码时写明", async () => {
    node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
    const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\nBBBB\n-----END OPENSSH PRIVATE KEY-----";
    await act(async () => root!.render(<OpsRevealPanel reveal={revealed({ kind: "ssh", secret: { privateKey: key, passphrase: "pp" } })} secondsLeft={30} onHide={() => undefined} />));
    const values = $$("ops-reveal-value");
    expect(values.map((item) => item.dataset["field"])).toEqual(["privateKey", "passphrase"]);
    expect(values[0]?.tagName).toBe("PRE");
    expect(values[0]?.textContent).toBe(key);
    await act(async () => root!.render(<OpsRevealPanel reveal={revealed({ secret: null, usageId: "use-10" })} secondsLeft={30} onHide={() => undefined} />));
    expect($("ops-reveal-empty")?.textContent).toBe("管理员还没有填写密码");
  });
});

describe("分配、删除与收回告知", () => {
  it("分配：从项目成员里多选；取消勾选查看过密码的人时写明次数并建议改密码；跳过的人照实告知", async () => {
    apiMocks.putOpsAccountAssignments.mockResolvedValue({ ...orderReadOnly(), skippedUserIds: [ME] });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await rowAction("acc-ro", "ops-account-assign");
    const checked = () => $$("ops-assign-member").filter((item) => $("ops-assign-check", item)?.getAttribute("data-state") === "checked").map((item) => item.dataset["userId"]);
    expect(checked()).toEqual([LIN, ZHOU]);
    expect($("ops-assign-revoke")).toBeNull();
    expect($("ops-assign-client-notice")?.textContent).toContain("被分配的人要用新版 SuDuo 客户端");
    expect($("ops-assign-client-notice")?.textContent).toContain("进而取到这个账号的密码");
    const zhouRow = document.querySelector(`[data-testid="ops-assign-member"][data-user-id="${ZHOU}"]`)!;
    await click($("ops-assign-check", zhouRow));
    const line = $("ops-revoke-line", $("ops-assign-revoke")!);
    expect(line?.textContent).toContain("老周 查看过密码 2 次、取用过 1 次（最近 ");
    expect(line?.textContent).toContain("如需彻底收回请修改密码");
    // 取消勾选从没拿到过密码的人：不提示。
    const linRow = document.querySelector(`[data-testid="ops-assign-member"][data-user-id="${LIN}"]`)!;
    await click($("ops-assign-check", linRow));
    expect($$("ops-revoke-line", $("ops-assign-revoke")!).map((item) => item.dataset["userId"])).toEqual([ZHOU]);
    const meRow = document.querySelector(`[data-testid="ops-assign-member"][data-user-id="${ME}"]`)!;
    await click($("ops-assign-check", meRow));
    await click($("ops-assign-save"));
    expect(apiMocks.putOpsAccountAssignments).toHaveBeenCalledWith("acc-ro", [ME]);
    expect(toastTexts(toastMocks.warning)).toContain("阿明 不在这个项目里，已跳过");
  });

  it("删除：确认框写明密码随即抹掉、分配取消、记录保留，并列出谁拿到过密码；确认后删除", async () => {
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await rowAction("acc-ro", "ops-account-remove");
    const dialog = $("confirm-dialog")!;
    expect(dialog.textContent).toContain("删除运维账号「订单库-只读」？");
    expect(dialog.textContent).toContain(
      "删除后，云端存的密码会随即抹掉、无法恢复，这个账号的分配也一并取消；使用记录会保留。以后要再用，需要重新登记并填写密码。",
    );
    expect($$("ops-revoke-line", dialog).map((item) => item.dataset["userId"])).toEqual([ZHOU]);
    expect($("ops-revoke-line", dialog)?.textContent).toContain("老周 查看过密码 2 次、取用过 1 次");
    await click(dialog.querySelector('button[data-variant="danger"]'));
    expect(apiMocks.deleteOpsAccount).toHaveBeenCalledWith("acc-ro");
    expect(toastTexts(toastMocks.success)).toContain("已删除「订单库-只读」");
  });

  it("移出成员：确认框列出他拿到过密码的账号，建议改密码", async () => {
    await render(<ProjectMembersTab project={project()} meId={ME} onLeft={() => undefined} />);
    await openMenu(document.querySelector(`[data-testid="project-member-row"][data-user-id="${ZHOU}"] [data-testid="project-member-more"]`));
    await click($("project-member-remove"));
    const notice = $("project-member-ops-revoke")!;
    expect(notice.textContent).toContain("老周 在本项目的运维账号分配会一并取消");
    expect($$("ops-revoke-line", notice).map((item) => item.dataset["accountId"])).toEqual(["acc-ro"]);
    expect(notice.textContent).toContain("「订单库-只读」：查看过密码 2 次、取用过 1 次");
    expect(notice.textContent).toContain("如需彻底收回，请修改这些账号的密码。");
  });

  it("移出没拿到过密码的成员：确认框只有原来的说明", async () => {
    apiMocks.listOpsAccounts.mockResolvedValue({ items: [orderReadOnly(), orderTest({ assignees: [assignee(LIN)] })] });
    await render(<ProjectMembersTab project={project()} meId={ME} onLeft={() => undefined} />);
    await openMenu(document.querySelector(`[data-testid="project-member-row"][data-user-id="${LIN}"] [data-testid="project-member-more"]`));
    await click($("project-member-remove"));
    expect($("confirm-dialog")?.textContent).toContain("把 小林 移出项目？");
    expect($("project-member-ops-revoke")).toBeNull();
  });

  it("收回告知的算法：只算当前这版密码到过电脑上的人", () => {
    expect(unassignNotices(orderReadOnly(), new Set([LIN])).map((item) => item.user.id)).toEqual([ZHOU]);
    expect(unassignNotices(orderReadOnly(), new Set([LIN, ZHOU]))).toEqual([]);
    expect(memberSecretExposure([orderReadOnly(), orderTest(), appServer()], LIN).map((item) => item.account.id)).toEqual(["acc-test"]);
  });
});

describe("使用记录", () => {
  it("每行：时间、成员、账号、动作、工具、语句（可展开）、状态、耗时、影响行数或退出码、会话标题；翻页带游标", async () => {
    apiMocks.listOpsUsage
      .mockResolvedValueOnce({
        items: [
          usageRecord(),
          usageRecord({
            id: "use-2",
            action: "execute",
            tool: "suduo_mysql_execute",
            statement: "UPDATE orders SET status = 'paid' WHERE id = 42",
            status: "succeeded",
            durationMs: 85,
            affectedRows: 1,
            session: { localSessionId: "s1", title: "支付失败排查", agent: "codex" },
          }),
          usageRecord({
            id: "use-3",
            action: "execute",
            account: { id: "acc-ssh", name: "应用服务器-日志", kind: "ssh", environment: "prod", deleted: true },
            tool: "suduo_ssh_exec",
            statement: "grep -c 'pay failed' /var/log/app/2026-10-24.log",
            status: "failed",
            durationMs: 2_400,
            exitCode: 2,
            error: "No such file",
          }),
          usageRecord({ id: "use-4", action: "execute", tool: "suduo_mysql_execute", statement: "DELETE FROM orders", status: "declined" }),
        ],
        nextCursor: "c2",
      })
      .mockResolvedValueOnce({ items: [usageRecord({ id: "use-5", action: "test", status: "succeeded" })], nextCursor: null });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await click(segment("ops-accounts-view", "使用记录"));
    expect($("ops-accounts-tab")?.dataset["view"]).toBe("usage");
    expect(apiMocks.listOpsUsage).toHaveBeenCalledWith("p1", { limit: 30 });
    const rows = $$("ops-usage-row");
    expect(rows.map((row) => [row.dataset["action"], row.dataset["status"]])).toEqual([
      ["reveal", "succeeded"],
      ["execute", "succeeded"],
      ["execute", "failed"],
      ["execute", "declined"],
    ]);
    expect(rows[0]?.textContent).toContain("小林");
    expect($("ops-usage-action", rows[0]!)?.textContent).toBe("查看密码");
    expect(rows[1]?.textContent).toContain("MySQL 执行");
    expect(rows[1]?.textContent).toContain("85 毫秒");
    expect(rows[1]?.textContent).toContain("影响 1 行");
    expect($("ops-usage-session", rows[1]!)?.textContent).toBe("会话「支付失败排查」· Codex");
    expect(rows[2]?.textContent).toContain("应用服务器-日志（已删除）");
    expect(rows[2]?.textContent).toContain("退出码 2");
    expect($("ops-usage-status", rows[2]!)?.textContent).toBe("失败");
    expect($("ops-usage-status", rows[3]!)?.textContent).toBe("未同意");
    expect($("ops-usage-statement", rows[2]!)?.tagName).toBe("CODE");
    expect($("ops-usage-error", rows[2]!)).toBeNull();
    await click($("ops-usage-expand", rows[2]!));
    expect($("ops-usage-statement", rows[2]!)?.tagName).toBe("PRE");
    expect($("ops-usage-error", rows[2]!)?.textContent).toBe("原因：No such file");

    await click($("ops-usage-more"));
    expect(apiMocks.listOpsUsage).toHaveBeenLastCalledWith("p1", { limit: 30, cursor: "c2" });
    expect($$("ops-usage-row")).toHaveLength(5);
    expect($("ops-usage-more")).toBeNull();
  });

  it("从账号行打开使用记录：按这个账号筛选；管理员可以按成员筛选", async () => {
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await rowAction("acc-test", "ops-account-usage");
    expect($("ops-usage-view")).not.toBeNull();
    expect(apiMocks.listOpsUsage).toHaveBeenCalledWith("p1", { limit: 30, accountId: "acc-test" });
    expect($("ops-usage-filter-account")?.textContent).toBe("订单库-测试");
    expect($("ops-usage-filter-user")?.textContent).toBe("全部成员");
    expect($("ops-usage-empty")?.textContent).toBe("还没有使用记录");
  });
});

describe("实时推送", () => {
  it("ops_accounts.changed 通过事件关卡，到来时重取这个项目的账号与使用记录", async () => {
    const event = parseRequirementsEvent(JSON.stringify({ id: "e1", type: "ops_accounts.changed", projectId: "p1", occurredAt: T0 }));
    expect(event?.type).toBe("ops_accounts.changed");
    const client = new QueryClient();
    client.setQueryData(opsAccountKeys.list("p1", "admin"), { legacy: false, items: [] });
    client.setQueryData(opsAccountKeys.usage("p1", {}), { pages: [], pageParams: [] });
    client.setQueryData(opsAccountKeys.list("p2", "admin"), { legacy: false, items: [] });
    invalidateForEvent(client, event!);
    expect(client.getQueryState(opsAccountKeys.list("p1", "admin"))?.isInvalidated).toBe(true);
    expect(client.getQueryState(opsAccountKeys.usage("p1", {}))?.isInvalidated).toBe(true);
    expect(client.getQueryState(opsAccountKeys.list("p2", "admin"))?.isInvalidated).toBe(false);
    client.clear();
  });

  it("推来变化时页面跟着重取（别人改了分配）", async () => {
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    expect($$("ops-account-row")).toHaveLength(3);
    apiMocks.listOpsAccounts.mockResolvedValue({ items: [orderTest()] });
    await act(async () => invalidateForEvent(queryClient!, { id: "e2", type: "ops_accounts.changed", projectId: "p1", occurredAt: T0 }));
    await flush();
    expect($$("ops-account-row").map((row) => row.dataset["accountId"])).toEqual(["acc-test"]);
  });
});

describe("文案", () => {
  it("确认卡上的不可见字符分段标出；行数按换行数", () => {
    const rlo = String.fromCodePoint(0x202e);
    const zwsp = String.fromCodePoint(0x200b);
    const { segments, hiddenCount } = statementSegments(`rm -rf /tmp/a${rlo}fdp.txt${zwsp}\tok\n`);
    expect(hiddenCount).toBe(2);
    expect(segments).toEqual([
      { kind: "text", text: "rm -rf /tmp/a" },
      { kind: "hidden", code: "U+202E" },
      { kind: "text", text: "fdp.txt" },
      { kind: "hidden", code: "U+200B" },
      { kind: "text", text: "\tok\n" },
    ]);
    expect(lineCount("a\nb\nc")).toBe(3);
  });

  it("英文界面：运维账号页没有中文框架文字", async () => {
    applyLocalePreference("en");
    apiMocks.listOpsAccounts.mockResolvedValue({ items: [{ ...orderTest(), name: "Orders DB - test", note: "", assignees: [] } as OpsAccountDto] });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    const text = $("ops-accounts-tab")?.textContent ?? "";
    expect(text).toContain("Ops accounts · 1");
    expect(text).toContain("Agents never see the passwords");
    expect(text).not.toMatch(/[\u3400-\u9fff]/u);
    expect(zh.tab.legacy).toBe("云端版本较旧，升级云端后可以使用运维账号");
  });
});

describe("第二轮复核", () => {
  it("角色变了：账号列表按新角色重取（角色进查询键）；我的成员变动推来时整组失效", async () => {
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    expect($("ops-account-more")).not.toBeNull();
    apiMocks.listOpsAccounts.mockResolvedValue({ items: [memberView(orderTest())] });
    await act(async () =>
      root!.render(
        <QueryClientProvider client={queryClient!}>
          <TooltipProvider>
            <OpsAccountsTab project={project({ myRole: "member" })} meId={ME} />
          </TooltipProvider>
        </QueryClientProvider>,
      ),
    );
    await flush();
    expect($("ops-accounts-tab")?.dataset["myRole"]).toBe("member");
    expect($$("ops-account-row").map((row) => row.dataset["accountId"])).toEqual(["acc-test"]);
    expect($("ops-account-more")).toBeNull();

    const client = new QueryClient();
    client.setQueryData(queryKeys.settings, { configured: true, baseUrl: "https://cloud.test", session: { user: { id: ME, displayName: "阿明" } }, mappingCount: 1 });
    client.setQueryData(opsAccountKeys.list("p1", "admin"), { legacy: false, items: [] });
    await onMembersChanged(client, { id: "e3", type: "project.members_changed", projectId: "p1", userId: ME, occurredAt: T0 });
    expect(client.getQueryState(opsAccountKeys.list("p1", "admin"))?.isInvalidated).toBe(true);
    client.clear();
  });

  it("分配框拿到的是成员视角的数据（没有分配）：不勾、不让保存，免得把原有分配清掉", async () => {
    apiMocks.listOpsAccounts.mockResolvedValue({ items: [memberView(orderReadOnly())] });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await rowAction("acc-ro", "ops-account-assign");
    expect($("ops-assign-stale")?.textContent).toContain("正在按你现在的角色重新读取账号");
    expect(($("ops-assign-save") as HTMLButtonElement).disabled).toBe(true);
  });

  it("MySQL「无密码」：新建、修改、测试连接都发空密码", async () => {
    apiMocks.createOpsAccount.mockResolvedValue(orderTest());
    apiMocks.updateOpsAccount.mockResolvedValue(orderTest());
    apiMocks.testOpsConnection.mockResolvedValue({ outcome: "connected", hostKeyFingerprint: null, fingerprintMatches: null, tlsFingerprint: null, tlsFingerprintMatches: null, serverVersion: "8.4.13", errorKind: null, message: "ok", durationMs: 1, secretSource: "form" });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await click($("ops-account-create"));
    await typeInto($("ops-form-name"), "本机库");
    await click(segment("ops-form-environment", "开发"));
    await typeInto($("ops-form-host"), "127.0.0.1");
    await typeInto($("ops-form-username"), "root");
    await typeInto($("ops-form-password"), "will-be-dropped");
    await click($("ops-form-no-password"));
    expect(($("ops-form-password") as HTMLInputElement).disabled).toBe(true);
    expect(($("ops-form-password") as HTMLInputElement).value).toBe("");
    await click($("ops-form-test"));
    expect(apiMocks.testOpsConnection).toHaveBeenCalledWith(expect.objectContaining({ secret: { password: "" } }));
    await click($("ops-form-submit"));
    expect(apiMocks.createOpsAccount).toHaveBeenCalledWith("p1", expect.objectContaining({ secret: { password: "" } }));

    await rowAction("acc-test", "ops-account-edit");
    await click($("ops-form-no-password"));
    await click($("ops-form-submit"));
    expect(apiMocks.updateOpsAccount).toHaveBeenLastCalledWith("acc-test", { secret: { password: "" } });
  });

  it("MySQL 证书指纹：第一次测试连接取到就填入并说明只走加密连接；与登记的不同则不替换、可改用新指纹；列表写明已固定证书", async () => {
    const TFP1 = `SHA256:${"c".repeat(43)}`;
    const TFP2 = `SHA256:${"d".repeat(43)}`;
    const tested = (tlsFingerprint: string, matches: boolean | null) => ({
      outcome: matches === false ? "failed" : "connected",
      hostKeyFingerprint: null,
      fingerprintMatches: null,
      tlsFingerprint,
      tlsFingerprintMatches: matches,
      serverVersion: "8.4.13",
      errorKind: matches === false ? "tls_fingerprint_mismatch" : null,
      message: "",
      durationMs: 3,
      secretSource: "saved",
    });
    apiMocks.listOpsAccounts.mockResolvedValue({
      items: [orderTest(), orderReadOnly({ connection: { host: "10.0.1.20", port: 3306, username: "ro_order", database: "order", tls: "required", tlsFingerprint: TFP1 } } as Partial<OpsAccountDto>)],
    });
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    expect($("ops-account-pinning", accountRow("acc-ro")!)?.textContent).toBe("已固定证书");
    expect($("ops-account-pinning", accountRow("acc-test")!)).toBeNull();

    apiMocks.testOpsConnection.mockResolvedValue(tested(TFP1, null));
    await rowAction("acc-test", "ops-account-edit");
    await click($("ops-form-test"));
    expect(($("ops-form-tls-fingerprint") as HTMLInputElement).value).toBe(TFP1);
    expect($("ops-form-fingerprint-filled")?.textContent).toContain("填上后只走加密连接，并核对证书");
    await act(async () => document.querySelector<HTMLElement>('[data-testid="form-dialog"] button[aria-label]')?.click());
    await flush();

    apiMocks.testOpsConnection.mockResolvedValue(tested(TFP2, false));
    await rowAction("acc-ro", "ops-account-edit");
    await click($("ops-form-test"));
    expect(apiMocks.testOpsConnection).toHaveBeenLastCalledWith({
      accountId: "acc-ro",
      kind: "mysql",
      connection: { host: "10.0.1.20", port: 3306, username: "ro_order", database: "order", tls: "required", tlsFingerprint: TFP1 },
    });
    expect(($("ops-form-tls-fingerprint") as HTMLInputElement).value).toBe(TFP1);
    expect($("ops-form-fingerprint-changed")?.textContent).toContain("服务器证书指纹变了，可能被冒充或证书换过");
    await click($("ops-form-fingerprint-use-new"));
    expect(($("ops-form-tls-fingerprint") as HTMLInputElement).value).toBe(TFP2);
  });

  it("环境没选：分段控件标 aria-invalid；修改时换认证方式没填新凭据，测试连接先说明、不发请求", async () => {
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await click($("ops-account-create"));
    await click($("ops-form-submit"));
    expect($("ops-form-environment")?.getAttribute("aria-invalid")).toBe("true");
    await act(async () => document.querySelector<HTMLElement>('[data-testid="form-dialog"] button[aria-label]')?.click());
    await flush();
    const discard = $("form-dialog-discard")?.querySelector<HTMLElement>('button[data-variant="danger"]');
    if (discard !== null && discard !== undefined) await click(discard);

    await rowAction("acc-ssh", "ops-account-edit");
    await click(segment("ops-form-auth", "密码"));
    await click($("ops-form-test"));
    expect(apiMocks.testOpsConnection).not.toHaveBeenCalled();
    expect($("ops-account-form")?.textContent).toContain("换认证方式要同时填写新的密码或私钥");
  });

  it("浏览器遮不住多行文字时，私钥只接粘贴（框里不显示内容，写明粘贴了几行），保存时照原样发出", async () => {
    apiMocks.createOpsAccount.mockResolvedValue(appServer());
    await render(<OpsAccountsTab project={project()} meId={ME} />);
    await click($("ops-account-create"));
    await click(segment("ops-form-kind", "SSH"));
    await click(segment("ops-form-auth", "私钥"));
    const input = $("ops-form-private-key") as HTMLInputElement;
    expect(input.tagName).toBe("INPUT");
    const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\nBBBB\n-----END OPENSSH PRIVATE KEY-----\n";
    await act(async () => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { getData: () => key } });
      input.dispatchEvent(event);
    });
    await flush(2);
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("已粘贴私钥（4 行，不显示内容）");
    await typeInto($("ops-form-name"), "应用服务器-日志");
    await click(segment("ops-form-environment", "生产"));
    await typeInto($("ops-form-host"), "10.0.1.30");
    await typeInto($("ops-form-username"), "deploy");
    await click($("ops-form-submit"));
    expect(apiMocks.createOpsAccount).toHaveBeenCalledWith("p1", expect.objectContaining({ secret: { privateKey: key } }));
  });

  it("移出成员：还在读他的运维账号情况时先不让确认", async () => {
    apiMocks.listOpsAccounts.mockReturnValue(new Promise(() => undefined));
    await render(<ProjectMembersTab project={project()} meId={ME} onLeft={() => undefined} />);
    await openMenu(document.querySelector(`[data-testid="project-member-row"][data-user-id="${ZHOU}"] [data-testid="project-member-more"]`));
    await click($("project-member-remove"));
    expect($("project-member-ops-checking")?.textContent).toContain("正在读取他查看、取用运维账号密码的情况");
    expect(($("confirm-dialog")?.querySelector('button[data-variant="danger"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it("成员看到「密码读不出」时请他联系管理员；使用记录写出是哪家 Agent", async () => {
    apiMocks.listOpsAccounts.mockResolvedValue({ items: [memberView(orderTest({ secretUnreadable: true }))] });
    apiMocks.listOpsUsage.mockResolvedValue({
      items: [usageRecord({ action: "execute", tool: "suduo_mysql_query", statement: "SELECT 1", session: { localSessionId: "s1", title: "支付失败排查", agent: "claude-code" } })],
      nextCursor: null,
    });
    await render(<OpsAccountsTab project={project({ myRole: "member" })} meId={LIN} />);
    expect($("ops-account-secret")?.textContent).toBe("密码读不出，请联系项目管理员");
    await click(segment("ops-accounts-view", "使用记录"));
    expect($("ops-usage-session")?.textContent).toBe("会话「支付失败排查」· Claude Code");
  });
});
