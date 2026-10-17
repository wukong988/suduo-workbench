import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { capture, openSection } from "./helpers.js";
import type { GateCStep } from "./types.js";

/** 假上游 MCP（命令行方式）：lookup 自报只读、create_item 没标只读 = 写（C1-1 的测试夹具）。 */
const FAKE_UPSTREAM = fileURLToPath(new URL("../../fixtures/fake-upstream-mcp.mjs", import.meta.url));
const NAME = "gate-c-fake-mcp";
/** 标为密钥的环境变量的值：界面、接口读回与页面源码里都不能出现它的明文（只显示掩码 ••••后 4 位）。 */
const SECRET = "gate-c-secret-7f3a9d2b41";

/** 参数一行文本的写法（与界面的 formatArgs 同一规则：含空白或引号的加双引号）。 */
function quoteArg(value: string): string {
  return /[\s"'\\]/.test(value) ? `"${value.replace(/(["\\])/g, "\\$1")}"` : value;
}

/**
 * 能力页（能力层一期 C1-4，需求 4.1–4.2、R6）：设置 › 能力 › 我的能力。
 *
 * 1. 「能力」组三项：我的能力（排第一）、Skills（Codex 自带）、MCP（Codex 自带）；我的能力页能打开、导航停在它上面。
 * 2. 添加一个命令行 MCP（假上游，带一个标为密钥的环境变量），列表里凭据只有掩码。
 * 3. 「测试」列出 2 个工具，只读 / 写判定正确（lookup 只读、create_item 写），工具统计跟着更新。
 * 4. 界面不出现密钥明文：页面源码、输入框的值、修改对话框（值留空、只提示掩码）、接口读回都没有。
 * 5. 删除（确认后），列表里不再有它。
 * 中途失败也经接口删掉这一项，不影响后面的步骤。
 */
export const capabilitiesPageStep: GateCStep = {
  id: "capabilities-page",
  async run(context) {
    const page = context.page;
    const nav = page.getByRole("navigation", { name: "设置分组" });
    try {
      // 不能用 networkidle：SSE 长连接常驻。
      await page.goto(context.origin + "/settings/capabilities", { waitUntil: "domcontentloaded" });
      await page.getByTestId("capabilities-page").waitFor({ timeout: 30_000 });
      await page.getByRole("heading", { level: 2, name: "我的能力", exact: true }).waitFor();
      if ((await nav.getByTestId("settings-nav-capabilities").getAttribute("aria-current")) !== "page") {
        throw new Error("在我的能力页时，导航应停在「我的能力」");
      }
      const band = await nav.locator('[data-testid^="settings-nav-"]').evaluateAll((links) =>
        links.map((link) => (link.getAttribute("data-testid") ?? "").replace(/^settings-nav-/, "")),
      );
      const start = band.indexOf("capabilities");
      // 需求看板接入 Lark X2 起「我的能力」之后是 Lark（本机设置）。
      if (band.slice(start, start + 4).join(",") !== "capabilities,lark,skills,mcp") {
        throw new Error(`「能力」组应为 我的能力、Lark、Skills（Codex 自带）、MCP（Codex 自带），实际导航为 ${band.join(",")}`);
      }
      await nav.getByRole("link", { name: /^Skills（Codex 自带）/ }).waitFor();
      await nav.getByRole("link", { name: /^MCP（Codex 自带）/ }).waitFor();

      // 2. 添加命令行 MCP（MCP 视图）
      await page.getByTestId("capability-view").getByRole("radio", { name: /^MCP/ }).click();
      await page.getByTestId("capability-add").click();
      const form = page.getByTestId("capability-mcp-form");
      await form.waitFor();
      await form.getByTestId("capability-mcp-name").fill(NAME);
      await form.getByTestId("capability-mcp-command").fill(process.execPath);
      await form.getByTestId("capability-mcp-args").fill(quoteArg(FAKE_UPSTREAM));
      await form.locator('[data-testid="capability-field-add"][data-kind="env"]').click();
      const envRow = form.locator('[data-testid="capability-field-row"][data-kind="env"]').first();
      await envRow.getByTestId("capability-field-name").fill("FAKE_MCP_TOKEN");
      await envRow.getByTestId("capability-field-secret").click();
      const secretInput = envRow.getByTestId("capability-field-value");
      // 密钥框遮成圆点：Chromium 用文本框 + -webkit-text-security（不是密码框，浏览器不会填登录密码、不提示保存）。
      const mask = await secretInput.getAttribute("data-secret-mask");
      const security = await secretInput.evaluate((element) => getComputedStyle(element).getPropertyValue("-webkit-text-security"));
      if (!(mask === "css" && security === "disc") && !(mask === "password" && (await secretInput.getAttribute("type")) === "password")) {
        throw new Error(`标为密钥的值应遮成圆点输入，实际 data-secret-mask=${String(mask)}、-webkit-text-security=${security}`);
      }
      if ((await secretInput.getAttribute("type")) === "password" && (await secretInput.getAttribute("autocomplete")) !== "new-password") {
        throw new Error("退回密码框时应为 autocomplete=new-password（不填已存的登录密码）");
      }
      await secretInput.fill(SECRET);
      await form.getByTestId("capability-mcp-submit").click();
      await form.waitFor({ state: "hidden", timeout: 20_000 });

      const row = page.locator(`[data-testid="capability-row"][data-name="${NAME}"]`);
      await row.waitFor({ timeout: 20_000 });
      const credentials = (await row.getByTestId("capability-credentials").textContent()) ?? "";
      if (!credentials.includes("FAKE_MCP_TOKEN") || !credentials.includes("••••") || credentials.includes(SECRET)) {
        throw new Error(`凭据应只显示名字与掩码，实际为：${credentials}`);
      }

      // 3. 测试：2 个工具，lookup 只读、create_item 写
      await row.getByTestId("capability-test").click();
      const result = row.locator('[data-testid="capability-test-result"]:is([data-status="ok"], [data-status="failed"])');
      await result.waitFor({ timeout: 90_000 });
      if ((await result.getAttribute("data-status")) !== "ok") {
        throw new Error(`测试应能连上假上游 MCP，实际：${((await result.textContent()) ?? "").trim()}`);
      }
      const tools = await result
        .getByTestId("capability-tool")
        .evaluateAll((items) => items.map((item) => `${item.getAttribute("data-tool") ?? ""}:${item.getAttribute("data-risk") ?? ""}`));
      if (tools.join(",") !== "lookup:read,create_item:write") {
        throw new Error(`测试应列出 2 个工具且 lookup 只读、create_item 写，实际为：${tools.join(",")}`);
      }
      const stats = (await row.getByTestId("capability-tools").textContent()) ?? "";
      if (!stats.includes("工具 2 个（1 个只读、1 个会写）")) {
        throw new Error(`测试之后工具统计应更新为 2 个（1 只读、1 写），实际为：${stats}`);
      }
      await capture(context, "19-capabilities-page.png");

      // 4. 界面不出现密钥明文
      await expectNoSecret(page, "测试之后的能力页");
      await row.getByTestId("capability-more").click();
      await page.getByRole("menuitem", { name: "修改", exact: true }).click();
      const edit = page.getByTestId("capability-mcp-form");
      await edit.waitFor();
      const kept = edit.locator('[data-testid="capability-field-row"][data-kind="env"]').first().getByTestId("capability-field-value");
      if ((await kept.inputValue()) !== "" || !((await kept.getAttribute("placeholder")) ?? "").includes("••••")) {
        throw new Error("修改时已保存的密钥应留空、只在提示里显示掩码");
      }
      await expectNoSecret(page, "修改对话框");
      // 菜单的关闭动画（约 150 毫秒）还没放完时按 Esc，会被正在关的菜单接走、对话框不关：等它离开页面再按。
      await page.waitForFunction(() => document.querySelector('[role="menu"]') === null, undefined, { timeout: 5_000 });
      await page.keyboard.press("Escape");
      await edit.waitFor({ state: "hidden" });
      const listed = await page.evaluate(async () => (await fetch("/api/v1/capabilities")).text());
      if (listed.includes(SECRET)) throw new Error("接口读回（GET /api/v1/capabilities）里出现了密钥明文");

      // 5. 删除（确认后）
      await row.getByTestId("capability-more").click();
      await page.getByRole("menuitem", { name: "删除", exact: true }).click();
      const confirm = page.getByTestId("confirm-dialog");
      await confirm.waitFor();
      await confirm.getByRole("button", { name: "删除", exact: true }).click();
      await row.waitFor({ state: "detached", timeout: 20_000 });
    } finally {
      // 中途失败时也删掉，免得留下的能力影响之后的步骤与下一轮。
      await page
        .evaluate(async (name) => {
          const response = await fetch("/api/v1/capabilities");
          if (!response.ok) return;
          const list = (await response.json()) as { items: { id: string; name: string; kind: string }[] };
          for (const item of list.items.filter((entry) => entry.name === name && entry.kind === "mcp")) {
            await fetch(`/api/v1/capabilities/mcp/${encodeURIComponent(item.id)}`, { method: "DELETE" });
          }
        }, NAME)
        .catch(() => undefined);
    }

    // 回需求页，避免影响后续步骤的路由上下文
    await openSection(page, "需求");
    await page.getByTestId("requirements-board").waitFor({ timeout: 20_000 });
  },
};

/** 页面源码与所有输入框的值里都没有密钥明文。 */
async function expectNoSecret(page: Page, where: string): Promise<void> {
  const html = await page.content();
  const values = await page.evaluate(() => [...document.querySelectorAll("input, textarea")].map((element) => (element as HTMLInputElement).value));
  if (html.includes(SECRET) || values.some((value) => value.includes(SECRET))) {
    throw new Error(`${where}里出现了密钥明文`);
  }
}
