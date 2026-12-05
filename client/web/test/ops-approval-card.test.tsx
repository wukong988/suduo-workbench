// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalDto, OpsToolCallPreviewDto, SessionDto } from "@suduo/client-contracts";
import { toolCallConfirmationOf } from "@suduo/client-contracts";

const apiMocks = vi.hoisted(() => ({ getSession: vi.fn(), getSessionContext: vi.fn() }));
vi.mock("../src/api/client.js", () => ({ api: apiMocks }));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  Toaster: () => null,
}));
vi.mock("@tanstack/react-router", () => ({ Link: () => null }));
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const { ApprovalDock } = await import("../src/features/sessions/ApprovalDock.js");
const { SessionInfoButton, SessionOpsAccounts } = await import("../src/features/sessions/SessionInfo.js");
const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
const { applyLocalePreference } = await import("../src/i18n/locale.js");

/**
 * 运维工具的确认卡（团队运维账号 4.4、D4，技术设计 4.7、K17）：首次使用生产账号、非生产写、生产写三种；语句太长时的省略说明；
 * 补充取不到时退回通用卡；会话信息里的「运维账号：N 个可用」。
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const CJK = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/u;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

const $ = (testid: string) => document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("footer button")].map((element) => element.textContent?.trim());

const FULL_OPTIONS = [
  { id: "accept", decision: "accept" },
  { id: "acceptForSession", decision: "acceptForSession" },
  { id: "decline", decision: "decline" },
];
const ASK_OPTIONS = [
  { id: "accept", decision: "accept" },
  { id: "decline", decision: "decline" },
];

function preview(patch: Partial<OpsToolCallPreviewDto> = {}, account: Partial<OpsToolCallPreviewDto["account"]> = {}): OpsToolCallPreviewDto {
  return {
    cardKind: "write",
    tool: "mysql_execute",
    account: {
      id: "acc-test",
      kind: "mysql",
      name: "订单库-测试",
      note: "测试库，可以随便改",
      environment: "test",
      readOnly: false,
      host: "10.0.2.20",
      port: 3306,
      username: "dev",
      database: "order",
      ...account,
    },
    statement: "UPDATE orders SET status = 'paid' WHERE id = 42",
    fullConsentOffered: true,
    ...patch,
  };
}

function card(ops: OpsToolCallPreviewDto | undefined, options = FULL_OPTIONS, tool = ops?.tool ?? "mysql_execute"): ApprovalDto {
  return {
    id: "ap-ops",
    sessionId: "s1",
    threadRef: { runtimeId: "codex", runtimeKind: "codex", threadId: "t" },
    turnRef: null,
    kind: "other",
    status: "pending",
    decision: null,
    request: {
      nativeMethod: "mcpServer/elicitation/request",
      subject: "tool",
      options,
      request: { tool },
      toolCall: {
        tool,
        upstreamTool: null,
        source: { kind: "suduo" },
        risk: "write",
        arguments: { account: "acc-test", sql: "UPDATE orders SET status = 'paid' WHERE id = 42" },
        agentId: "codex",
        agentName: "Codex",
        channel: "agent",
        expiresAt: null,
        ...(ops === undefined ? {} : { ops }),
      },
    },
    requestedAt: 1,
    decidedAt: null,
    version: 1,
  } as unknown as ApprovalDto;
}

async function render(element: React.ReactNode): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<TooltipProvider>{element}</TooltipProvider>));
  // 卡片出现 400 毫秒后按钮才可点。
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 450));
  });
}

beforeEach(() => applyLocalePreference("zh-CN"));

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
  applyLocalePreference("system");
});

describe("运维确认卡", () => {
  it("非生产写：说明谁想在数据库上执行写语句，账号行、备注、语句；按钮「拒绝 / 完全同意 / 同意」", async () => {
    const onDecide = vi.fn().mockResolvedValue(undefined);
    await render(<ApprovalDock approvals={[card(preview())]} onDecide={onDecide} />);
    const dock = $("approval-card")!;
    expect(dock.dataset["variant"]).toBe("ops");
    expect(dock.dataset["cardKind"]).toBe("write");
    expect($("tool-call-title")?.textContent).toBe("Codex 想在数据库上执行写语句");
    const account = $("ops-card-account")!;
    expect(account.textContent).toContain("订单库-测试");
    expect(account.textContent).toContain("MySQL");
    expect(account.querySelector('[data-testid="ops-environment-badge"]')?.textContent).toBe("测试");
    expect(account.textContent).toContain("dev@10.0.2.20/order");
    expect($("ops-card-note")?.textContent).toBe("备注：测试库，可以随便改");
    expect($("ops-card-statement")?.textContent).toBe("UPDATE orders SET status = 'paid' WHERE id = 42");
    expect($("ops-card-footnote")?.textContent).toContain("写操作，同意后才会执行");
    expect(buttons()).toEqual(["拒绝", "完全同意", "同意"]);
    // 「完全同意」对本会话之后的所有写操作生效（含其他写工具与运维的非生产写），写在卡上。
    expect($("ops-card-full-consent")?.textContent).toContain("本会话之后的写操作都不再询问");
    expect($("ops-card-full-consent")?.textContent).toContain("运维账号在非生产环境的 MySQL 写语句与 SSH 命令");
    expect($("approval-accept-session")?.getAttribute("title")).toBe($("ops-card-full-consent")?.textContent);
    await act(async () => $("approval-accept-session")?.click());
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ id: "ap-ops" }), "acceptForSession", "acceptForSession");
  });

  it("生产写：危险样式，写明「生产环境的写操作每次都会询问」，即使选项里有也不显示「完全同意」", async () => {
    const onDecide = vi.fn().mockResolvedValue(undefined);
    const ops = preview(
      { cardKind: "prod_write", tool: "ssh_exec", statement: "grep -c 'pay failed' /var/log/app/2026-10-24.log", fullConsentOffered: false },
      { id: "acc-ssh", kind: "ssh", name: "应用服务器-日志", note: "只看日志，别重启服务", environment: "prod", host: "10.0.1.30", port: 22, username: "deploy", database: null },
    );
    await render(<ApprovalDock approvals={[card(ops, FULL_OPTIONS)]} onDecide={onDecide} />);
    const dock = $("approval-card")!;
    expect(dock.dataset["cardKind"]).toBe("prod_write");
    expect(dock.className).toContain("border-danger");
    expect($("tool-call-title")?.textContent).toBe("Codex 想在服务器上执行命令");
    expect($("ops-card-account")?.textContent).toContain("deploy@10.0.1.30");
    expect($("ops-card-account")?.querySelector('[data-testid="ops-environment-badge"]')?.textContent).toBe("生产");
    expect($("ops-card-note")?.textContent).toBe("备注：只看日志，别重启服务");
    expect($("ops-card-footnote")?.textContent).toContain("生产环境的写操作每次都会询问");
    expect($("approval-accept-session")).toBeNull();
    expect($("ops-card-full-consent")).toBeNull();
    expect(buttons()).toEqual(["拒绝", "同意"]);
    await act(async () => $("approval-accept")?.click());
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ id: "ap-ops" }), "accept", "accept");
  });

  it("首次使用生产账号：写明查询结果会交给 Agent 和模型服务、之后本会话查询不再问；只有「同意 / 拒绝」", async () => {
    const ops = preview(
      { cardKind: "prod_first_use", tool: "mysql_query", statement: "SELECT count(*) FROM orders WHERE status = 'failed'", fullConsentOffered: false },
      { id: "acc-ro", name: "订单库-只读", environment: "prod", readOnly: true, host: "10.0.1.20", username: "ro_order", note: "" },
    );
    await render(<ApprovalDock approvals={[card(ops, ASK_OPTIONS)]} onDecide={vi.fn()} />);
    expect($("approval-card")?.dataset["cardKind"]).toBe("prod_first_use");
    expect($("tool-call-title")?.textContent).toBe("Codex 想使用生产账号");
    expect($("ops-card-first-use")?.textContent).toContain("本会话要使用生产账号「订单库-只读」。查询结果会交给 Agent 和模型服务。");
    expect($("ops-card-first-use")?.textContent).toContain("同意后，本会话再用这个账号查询不再询问。");
    expect($("ops-card-account")?.textContent).toContain("只读");
    expect($("ops-card-note")).toBeNull();
    expect(buttons()).toEqual(["拒绝", "同意"]);
  });

  it("语句太长：按本机服务单独给的头、尾、省略字数渲染，醒目写明省略了多少字、执行的是完整语句", async () => {
    const ops = preview({
      statement: "UPDATE a SET b = 1\n…[24000]…\nWHERE id = 1; DROP TABLE x",
      statementClipped: true,
      statementHead: "UPDATE a SET b = 1",
      statementTail: "WHERE id = 1; DROP TABLE x",
      statementOmittedChars: 24000,
    });
    await render(<ApprovalDock approvals={[card(ops)]} onDecide={vi.fn()} />);
    expect($("ops-card-clipped-marker")?.textContent).toBe("…… 中间省略 24000 字 ……");
    expect($("ops-card-statement")?.textContent).toContain("UPDATE a SET b = 1");
    expect($("ops-card-statement")?.textContent).toContain("DROP TABLE x");
    expect($("ops-card-statement")?.textContent).not.toContain("…[24000]…");
    expect($("ops-card-clipped")?.textContent).toBe("语句太长，卡上中间省略了 24000 字；同意后执行的是完整语句");
  });

  it("语句里本来就有长得像省略标记的文字：不当成省略，原样显示", async () => {
    const forged = "SELECT 1\n…[999]…\n; DROP TABLE users";
    await render(<ApprovalDock approvals={[card(preview({ statement: forged }))]} onDecide={vi.fn()} />);
    expect($("ops-card-clipped-marker")).toBeNull();
    expect($("ops-card-clipped")).toBeNull();
    expect($("ops-card-statement")?.textContent).toBe(forged);
  });

  it("较早的本机服务只标了 statementClipped、没给头尾：原样显示并写明只显示了开头与结尾", async () => {
    await render(<ApprovalDock approvals={[card(preview({ statement: "head\n…[5]…\ntail", statementClipped: true }))]} onDecide={vi.fn()} />);
    expect($("ops-card-clipped-marker")).toBeNull();
    expect($("ops-card-statement")?.textContent).toBe("head\n…[5]…\ntail");
    expect($("ops-card-clipped")?.textContent).toBe("语句太长，卡上只显示了开头与结尾；同意后执行的是完整语句");
  });

  it("几百个空行之后藏着命令：写明共多少行、向下滚动查看全部", async () => {
    const statement = "echo hello" + "\n".repeat(300) + "rm -rf /srv/app";
    await render(<ApprovalDock approvals={[card(preview({ tool: "ssh_exec", statement }, { kind: "ssh", database: null }))]} onDecide={vi.fn()} />);
    expect($("ops-card-lines")?.textContent).toBe("共 301 行，向下滚动查看全部");
    expect($("ops-card-statement")?.textContent).toContain("rm -rf /srv/app");
  });

  it("文字方向控制符（U+202E）、零宽字符、控制字符：显式标成可见符号并醒目提示，本身不输出", async () => {
    const rlo = String.fromCodePoint(0x202e);
    const zwsp = String.fromCodePoint(0x200b);
    const bell = String.fromCodePoint(0x7);
    const statement = `cat /var/log/app/${rlo}gol.ppa${zwsp} ${bell}`;
    await render(<ApprovalDock approvals={[card(preview({ tool: "ssh_exec", statement }, { kind: "ssh", database: null }))]} onDecide={vi.fn()} />);
    const marks = [...document.querySelectorAll<HTMLElement>('[data-testid="ops-card-hidden-char"]')].map((item) => item.dataset["code"]);
    expect(marks).toEqual(["U+202E", "U+200B", "U+0007"]);
    expect($("ops-card-statement")?.textContent).toContain("⟨U+202E⟩");
    expect($("ops-card-statement")?.textContent).not.toContain(rlo);
    expect($("ops-card-statement")?.textContent).not.toContain(zwsp);
    expect($("ops-card-hidden")?.textContent).toContain("语句里有 3 个看不见的字符");
    expect($("ops-card-lines")).toBeNull();
  });

  it("出卡前的补充取不到（卡上没有 ops）：退回通用卡，只有保守的「同意 / 拒绝」", async () => {
    await render(<ApprovalDock approvals={[card(undefined, ASK_OPTIONS, "mysql_execute")]} onDecide={vi.fn()} />);
    expect($("approval-card")?.dataset["variant"]).toBe("tool-call");
    expect(buttons()).toEqual(["拒绝", "同意"]);
  });

  it("契约认出卡上的 ops；认不出的种类不当成运维卡", () => {
    const parsed = toolCallConfirmationOf((card(preview()).request as { toolCall: unknown }) as never);
    expect(parsed?.ops?.cardKind).toBe("write");
    const broken = toolCallConfirmationOf({ toolCall: { ...(card(preview()).request as { toolCall: Record<string, unknown> }).toolCall, ops: { ...preview(), cardKind: "whatever" } } });
    expect(broken?.ops).toBeUndefined();
  });

  it("英文界面：三种卡没有中文框架文字", async () => {
    applyLocalePreference("en");
    const ascii = { name: "Orders DB", note: "Logs only" };
    await render(<ApprovalDock approvals={[card(preview({ cardKind: "prod_write", fullConsentOffered: false }, { ...ascii, environment: "prod" }))]} onDecide={vi.fn()} />);
    expect($("tool-call-title")?.textContent).toBe("Codex wants to run a write statement on a database");
    expect($("ops-card-footnote")?.textContent).toContain("Writes in production ask every time");
    expect(host?.textContent).not.toMatch(CJK);
  });
});

describe("会话信息里的运维账号", () => {
  const session: SessionDto = {
    id: "s-1",
    projectId: "p1",
    title: "支付失败排查",
    state: "active",
    purpose: "general",
    approvalMode: "ask",
    model: null,
    reasoningEffort: null,
    kind: "normal",
    agentId: "codex",
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1,
    version: 1,
    threads: [],
    capabilities: { skills: [], skillsNote: null, mcp: [], mcpNote: null, mcpPending: false },
  } as unknown as SessionDto;

  it("挂了运维工具：打开会话信息时显示「运维账号：N 个可用」", async () => {
    apiMocks.getSession.mockResolvedValue(session);
    apiMocks.getSessionContext.mockResolvedValue({ sessionId: "s-1", kind: "requirement", contextMode: "tools", remoteProjectId: "p1", requirement: null, opsAccounts: { available: 3 } });
    await render(<SessionInfoButton session={session} notices={[]} />);
    await act(async () => $("session-info-button")?.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(apiMocks.getSessionContext).toHaveBeenCalledWith("s-1");
    expect($("session-ops-accounts")?.textContent).toContain("运维账号：3 个可用");
    expect($("session-ops-accounts")?.dataset["available"]).toBe("3");
  });

  it("没挂运维工具（上下文里没有 opsAccounts）：不显示；查不到个数时写明", async () => {
    apiMocks.getSession.mockResolvedValue(session);
    apiMocks.getSessionContext.mockResolvedValue({ sessionId: "s-1", kind: "project", contextMode: "tools", remoteProjectId: "p1", requirement: null });
    await render(<SessionInfoButton session={session} notices={[]} />);
    await act(async () => $("session-info-button")?.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect($("session-ops-accounts")).toBeNull();
    await act(async () => root?.render(<SessionOpsAccounts available={null} />));
    expect($("session-ops-accounts")?.textContent).toContain("运维账号：暂时查不到可用的个数");
  });
});

describe("手机端对等修复 F2：工具确认卡的「完全同意」", () => {
  it("手机上非生产写的卡片也有「完全同意」，按危险操作先二次确认", async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      media: query,
      matches: query === "(max-width: 767px)",
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => true,
    })) as typeof window.matchMedia;
    try {
      const onDecide = vi.fn().mockResolvedValue(undefined);
      await render(<ApprovalDock approvals={[card(preview())]} onDecide={onDecide} />);
      const fullConsent = $("approval-accept-session");
      expect(fullConsent).not.toBeNull();
      await act(async () => fullConsent?.click());
      // 手机上运维卡按危险操作处理：先二次确认，确认后才提交「完全同意」。
      expect(onDecide).not.toHaveBeenCalled();
      const confirm = document.querySelector('[data-testid="confirm-dialog"]');
      expect(confirm).not.toBeNull();
      const confirmButtons = confirm!.querySelectorAll<HTMLButtonElement>("button");
      await act(async () => confirmButtons[confirmButtons.length - 1]!.click());
      expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ id: "ap-ops" }), "acceptForSession", "acceptForSession");
    } finally {
      window.matchMedia = original;
    }
  });
});

