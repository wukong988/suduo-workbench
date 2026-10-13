import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import type { CapabilityDto, SessionDto } from "@suduo/client-contracts";
import { capture, expandStepGroups, MODEL_WRAP_UP_TIMEOUT_MS, openSection } from "./helpers.js";
import type { GateCStep } from "./types.js";

/** 假上游 MCP（命令行方式）：lookup 自报只读、create_item 没标只读 = 写（C1-1 的测试夹具）。 */
const FAKE_UPSTREAM = fileURLToPath(new URL("../../fixtures/fake-upstream-mcp.mjs", import.meta.url));
const NAME = "gate-c-mount";
/** 标为密钥的环境变量：经 SuDuo 注入上游进程（ADR-0018），不进任何 Agent 配置。 */
const SECRET = "gate-c-mount-secret-5e81c0d7";
/** 等确认卡：真实模型要先想、先调只读的 lookup。 */
const CARD_TIMEOUT_MS = 180_000;

/**
 * 能力挂载（能力层一期 C1-5a，技术设计第五节「C1 新增一步」；需求 4.4、4.5、R5、R7）：在 gate-c 栈上用真实 Codex 走一遍
 * 「我的 MCP 经 SuDuo 工具服务转发 + 写操作调用前确认」。
 *
 * 1. 经接口添加一个命令行 MCP（假上游，带一个标为密钥的环境变量）。
 * 2. 开一个 Codex 会话（每步确认档），让模型依次调用 `<短名>__lookup`（只读，不应弹卡）与 `<短名>__create_item`（写，应弹卡）。
 * 3. 审批坞里出现工具调用前确认卡：工具是 create_item、来源「我的 MCP gate-c-mount」；点「同意」。
 * 4. 回合完成；时间线上两次调用都写着来源「调用 我的 MCP gate-c-mount · …」。
 * 5. 会话信息面板的「能力」里列着这个 MCP（2 个工具：1 个只读 / 1 个写）。
 * 6. 清理：删掉这项能力（中途失败也删）。
 *
 * 模型偶尔不调用工具：回合结束了还没见到确认卡时，换一句更直接的话再发一次（最多两次）。只读工具弹卡、或模型没调 lookup，直接判失败。
 */
export const capabilityMountStep: GateCStep = {
  id: "capability-mount",
  async run(context) {
    const page = context.page;
    const projectId = context.remoteProjectId;
    if (projectId === null) throw new Error("capability-mount 需要 v2-user-path 建立的远程项目");
    try {
      // 1. 添加命令行 MCP（短名由名称生成：gate_c_mount）。
      const capability = await api<CapabilityDto>(page, "POST", "/api/v1/capabilities/mcp", {
        name: NAME,
        config: {
          transport: "stdio",
          command: process.execPath,
          args: [FAKE_UPSTREAM],
          env: [{ name: "FAKE_MCP_TOKEN", secret: true, value: SECRET }],
        },
      });
      const lookupTool = `${capability.shortName}__lookup`;
      const createTool = `${capability.shortName}__create_item`;

      // 2. 开 Codex 会话（每步确认档）。签令牌时按本项目启用的能力挂上这个 MCP。
      const session = await api<SessionDto>(page, "POST", `/api/v2/projects/${encodeURIComponent(projectId)}/sessions`, {
        agentId: "codex",
        approvalMode: "ask",
      });
      await page.goto(`${context.origin}/sessions/${encodeURIComponent(session.id)}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("conversation-stream").waitFor({ timeout: 30_000 });
      await page.getByTestId("message-input").waitFor({ timeout: 30_000 });

      const prompts = [
        [
          "这是 SuDuo「我的 MCP」的验收测试。请严格按顺序调用下面两个工具，各调用一次，不要读写文件、不要运行命令、不要做别的事：",
          `1. ${lookupTool}，参数 {"id": "gate-c-42"}`,
          `2. ${createTool}，参数 {"title": "gate-c-item"}`,
          "这两个工具在 SuDuo 的 MCP 服务（suduo）里，你的工具列表里名字可能带 suduo 前缀。两个都调用完后，用一句话说明结果。",
        ].join("\n"),
        [
          `上一轮没有调用工具。现在必须调用 MCP 工具：先调用 ${lookupTool}（参数 {"id": "gate-c-42"}），`,
          `再调用 ${createTool}（参数 {"title": "gate-c-item"}）。不要回答别的，直接调用这两个工具。`,
        ].join(""),
      ];

      // 3. 等写工具的确认卡（只读工具不应弹卡）；回合结束了还没见到卡就再发一次。
      let accepted = 0;
      for (const [index, prompt] of prompts.entries()) {
        await page.getByTestId("message-input").fill(prompt);
        await page.getByTestId("send-message").click();
        const outcome = await waitForCardOrTurnEnd(page, CARD_TIMEOUT_MS);
        if (outcome === "card") break;
        if (index === prompts.length - 1) {
          throw new Error(`发了 ${String(prompts.length)} 次，模型都没有调用 ${createTool}（没见到工具调用前确认卡）`);
        }
      }
      const card = page.locator('[data-testid="approval-card"][data-variant="tool-call"]');
      const tool = await card.getAttribute("data-tool");
      if (tool !== createTool) {
        throw new Error(`确认卡应只为写工具 ${createTool} 弹出（只读的 ${lookupTool} 不问），实际为 ${String(tool)}`);
      }
      const title = (await card.getByTestId("tool-call-title").textContent()) ?? "";
      const meta = (await card.getByTestId("tool-call-meta").textContent()) ?? "";
      if (!title.includes(`我的 MCP ${NAME}`) || !title.includes("create_item")) {
        throw new Error(`确认卡标题应写「想调用 我的 MCP ${NAME} · create_item」，实际为：${title}`);
      }
      if (!meta.includes("写操作") || !meta.includes(`来源：我的 MCP ${NAME}`)) {
        throw new Error(`确认卡应写明写操作与来源「我的 MCP ${NAME}」，实际为：${meta}`);
      }
      if (((await card.getByTestId("tool-call-params").textContent()) ?? "").includes(SECRET)) {
        throw new Error("确认卡的参数里出现了密钥");
      }
      await capture(context, "20-capability-confirm.png");
      // 「同意」在卡片出现 400 毫秒后才可点（防误触），click 会等它可用。
      await card.getByTestId("approval-accept").click();
      accepted += 1;

      // 4. 回合完成。模型若再调一次 create_item（例如重试），照样同意；只读工具弹卡判失败。
      const deadline = Date.now() + MODEL_WRAP_UP_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await rejectOtherApproval(page);
        if (await card.isVisible().catch(() => false)) {
          const again = await card.getAttribute("data-tool").catch(() => null);
          if (again !== null && again !== createTool) throw new Error(`只读工具不应弹确认卡，实际又弹了 ${again}`);
          const accept = card.getByTestId("approval-accept");
          if (again === createTool && (await accept.isEnabled().catch(() => false)) && accepted < 4) {
            await accept.click();
            accepted += 1;
          }
        } else if (!(await page.getByTestId("interrupt-turn").isVisible().catch(() => false))) {
          break;
        }
        await delay(300);
      }
      await page.getByTestId("interrupt-turn").waitFor({ state: "hidden", timeout: 5_000 });

      // 时间线：两次调用都写着来源（回合结束后步骤组收成一行，先展开）。
      await expandStepGroups(page);
      const toolCards = page.getByTestId("tool-card");
      await toolCards.filter({ hasText: `调用 我的 MCP ${NAME} · create_item` }).first().waitFor({ timeout: 20_000 });
      if ((await toolCards.filter({ hasText: `调用 我的 MCP ${NAME} · lookup` }).count()) === 0) {
        throw new Error(`时间线上没有 lookup 的调用（模型没按要求先调只读工具，没法验证只读不弹卡）`);
      }
      await capture(context, "21-capability-timeline.png");

      // 5. 会话信息面板「能力」：列着这个 MCP，2 个工具（1 只读 / 1 写），写操作调用前确认。
      await page.getByTestId("session-info-button").click();
      const panel = page.getByTestId("session-info-panel");
      await panel.waitFor({ timeout: 10_000 });
      const row = panel.locator(`[data-testid="session-capability-mcp"][data-name="${NAME}"]`);
      await row.waitFor({ timeout: 10_000 });
      // 打开时重取会话详情；工具数来自这次运行里列过的上游。
      await panel.locator(`[data-testid="session-capability-mcp"][data-name="${NAME}"][data-tool-count="2"]`).waitFor({ timeout: 10_000 });
      const rowText = (await row.textContent()) ?? "";
      if (!rowText.includes("2 个工具：1 个只读 / 1 个写")) {
        throw new Error(`会话信息里这个 MCP 应写「2 个工具：1 个只读 / 1 个写」，实际为：${rowText}`);
      }
      const write = (await panel.getByTestId("session-capabilities-write").textContent()) ?? "";
      if (!write.includes("调用之前会请你确认")) {
        throw new Error(`会话信息应说明写操作调用前确认，实际为：${write}`);
      }
      if (((await panel.textContent()) ?? "").includes(SECRET)) {
        throw new Error("会话信息面板里出现了密钥");
      }
      await capture(context, "22-capability-session-info.png");
      await page.keyboard.press("Escape");
      await panel.waitFor({ state: "hidden" });
      const detail = await page.evaluate(async (id) => (await fetch(`/api/v1/sessions/${encodeURIComponent(id)}`)).text(), session.id);
      if (detail.includes(SECRET)) throw new Error("会话详情接口里出现了密钥");
    } finally {
      // 中途失败也删掉，免得留下的能力挂到之后步骤的会话上。
      await page
        .evaluate(async (name) => {
          const response = await fetch("/api/v1/capabilities");
          if (!response.ok) return;
          const list = (await response.json()) as { items: { id: string; name: string; kind: string }[] };
          for (const item of list.items.filter((entry) => entry.name === name && entry.kind === "mcp")) {
            await fetch(`/api/v1/capabilities/mcp/${encodeURIComponent(item.id)}`, { method: "DELETE", headers: { "idempotency-key": crypto.randomUUID() } });
          }
        }, NAME)
        .catch(() => undefined);
    }

    // 回需求页，避免影响后续步骤的路由上下文。
    await openSection(page, "需求");
    await page.getByTestId("requirements-board").waitFor({ timeout: 20_000 });
  },
};

/** 等工具调用前确认卡出现，或这一回合结束（先等回合开始）。 */
async function waitForCardOrTurnEnd(page: Page, timeoutMs: number): Promise<"card" | "ended"> {
  const card = page.locator('[data-testid="approval-card"][data-variant="tool-call"]');
  const running = page.getByTestId("interrupt-turn");
  const deadline = Date.now() + timeoutMs;
  let started = false;
  while (Date.now() < deadline) {
    await rejectOtherApproval(page);
    if (await card.isVisible().catch(() => false)) return "card";
    const live = await running.isVisible().catch(() => false);
    if (live) started = true;
    else if (started) {
      // 回合结束与卡片出现之间留一点余量（卡片由事件推送，可能晚一点到）。
      await delay(1_000);
      return (await card.isVisible().catch(() => false)) ? "card" : "ended";
    }
    await delay(300);
  }
  throw new Error(`${String(timeoutMs / 1000)} 秒内既没见到工具调用前确认卡，回合也没结束`);
}

/**
 * 模型没按要求只调这两个 MCP 工具、去跑命令或改文件时（每步确认档会弹普通审批卡）：拒掉并直接判失败，说清楚是什么卡，
 * 不白等到超时。
 */
async function rejectOtherApproval(page: Page): Promise<void> {
  const other = page.locator('[data-testid="approval-card"]:not([data-variant="tool-call"])').first();
  if (!(await other.isVisible().catch(() => false))) return;
  const variant = (await other.getAttribute("data-variant").catch(() => null)) ?? "unknown";
  const text = ((await other.textContent().catch(() => "")) ?? "").replace(/\s+/g, " ").slice(0, 160);
  await other.getByTestId("approval-decline").click().catch(() => undefined);
  throw new Error(`模型没按要求只调用 MCP 工具，弹了别的审批卡（${variant}：${text}），已拒绝`);
}

/** 在页面里调本机服务的接口（同源，带幂等键）。 */
async function api<T = unknown>(page: Page, method: string, path: string, body?: unknown): Promise<T> {
  return page.evaluate(
    async ({ method, path, body }) => {
      const headers: Record<string, string> = {};
      if (method !== "GET") headers["idempotency-key"] = crypto.randomUUID();
      if (body !== undefined) headers["content-type"] = "application/json";
      const response = await fetch(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const text = await response.text();
      if (!response.ok) throw new Error(`${method} ${path} → ${String(response.status)} ${text.slice(0, 300)}`);
      return (text === "" ? null : JSON.parse(text)) as T;
    },
    { method, path, body },
  ) as Promise<T>;
}
