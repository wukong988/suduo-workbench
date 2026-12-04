import { capture, openSection } from "./helpers.js";
import type { GateCStep } from "./types.js";

/**
 * 设置导航里分组链接的顺序（gate-c 在浏览器里跑，没有「桌面应用」）。Agent 接入整合 A1 的信息架构；能力组 C1-4 起是三项，
 * 需求看板接入 Lark X2 起在「我的能力」之后多了 Lark（本机设置，不看云端是否支持外部看板）；远程访问起「网络代理」之后多了「远程访问」。
 */
const NAV_ORDER = [
  "appearance",
  "notifications",
  "account",
  "service",
  "workspace",
  "agents",
  "execution",
  "proxy",
  "remote-access",
  "capabilities",
  "lark",
  "skills",
  "mcp",
  "diagnostics",
  "about",
];

/**
 * 设置页外壳（UI/UX 重设计 P4 起按分组路由 `/settings/$section`；A1 起 AI Agent 下每家有详情页 `/settings/agents/$agentId`）。
 *
 * 四件必须真跑：
 * 1. 分组深链接刷新后仍停在原组；旧版 `/settings#组` 重定向到对应分组；原「模型服务」的旧地址跳到 AI Agent › Codex。
 * 2. 分组导航：通用 · 能力 · 其他三段，没有「Codex」段与「模型服务」；可达各组（按可访问名定位，异常红点不影响名称前缀），
 *    AI Agent 总览点一行进这家的详情页、导航仍落在「AI Agent」。
 *    能力组（C1-4 起三项，X2 起加 Lark）：我的能力、Lark、Skills（Codex 自带）、MCP（Codex 自带）；两个旧页面的页头写明只对 Codex 生效，并能跳到我的能力。
 * 3. `SUDUO_MAX_APPROVAL_MODE` 生效时「执行与安全」显示锁定态：「完全访问」不可选，
 *    说明写清是管理员限制、该找谁（界面主文案不出现环境变量名）。
 * 4. 多字段表单有未保存的更改时，离开分组先提醒：继续编辑留在原处，放弃后才离开。
 */
export const settingsShellStep: GateCStep = {
  id: "settings-shell",
  async run(context) {
    const page = context.page;
    const nav = page.getByRole("navigation", { name: "设置分组" });

    // 不能用 networkidle：会话已建立后 SSE 长连接常驻，网络永远不空闲。
    await page.goto(context.origin + "/settings/workspace", { waitUntil: "domcontentloaded" });
    await page.getByTestId("settings-page").waitFor();

    // 1. 深链接：刷新后仍停在代码目录；旧版锚点重定向
    await page.getByRole("heading", { level: 2, name: "代码目录" }).waitFor();
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { level: 2, name: "代码目录" }).waitFor({ timeout: 20_000 });
    await page.goto(context.origin + "/settings#security", { waitUntil: "domcontentloaded" });
    await page.waitForURL((url) => url.pathname === "/settings/execution", { timeout: 20_000 });
    await page.goto(context.origin + "/settings/model", { waitUntil: "domcontentloaded" });
    await page.waitForURL((url) => url.pathname === "/settings/agents/codex", { timeout: 20_000 });
    await page.goto(context.origin + "/settings#model", { waitUntil: "domcontentloaded" });
    await page.waitForURL((url) => url.pathname === "/settings/agents/codex", { timeout: 20_000 });

    // 2. 分组导航：三段、顺序、没有「Codex」段与「模型服务」
    await nav.getByTestId("settings-nav-appearance").waitFor();
    const order = await nav.locator('[data-testid^="settings-nav-"]').evaluateAll((links) =>
      links.map((link) => (link.getAttribute("data-testid") ?? "").replace(/^settings-nav-/, "")),
    );
    if (order.join(",") !== NAV_ORDER.join(",")) {
      throw new Error(`设置导航的分组顺序应为 ${NAV_ORDER.join(",")}，实际为 ${order.join(",")}`);
    }
    for (const band of ["通用", "能力", "其他"]) {
      await nav.getByText(band, { exact: true }).waitFor();
    }
    if ((await nav.getByText("Codex", { exact: true }).count()) > 0) {
      throw new Error("设置导航里不应再有「Codex」一段");
    }
    if ((await nav.getByRole("link", { name: /^模型服务/ }).count()) > 0) {
      throw new Error("「模型服务」已并入 AI Agent › Codex，导航里不应再有这一项");
    }

    // AI Agent 总览 → 点一行进详情（Claude Code 不一定装了，Codex 一定在）
    await nav.getByRole("link", { name: /^AI Agent/ }).click();
    await page.getByRole("heading", { level: 2, name: "AI Agent" }).waitFor();
    const codexRow = page.locator('[data-testid="agent-overview-row"][data-agent-id="codex"]');
    await codexRow.waitFor({ timeout: 20_000 });
    await codexRow.getByTestId("agent-overview-link").click();
    await page.waitForURL((url) => url.pathname === "/settings/agents/codex", { timeout: 20_000 });
    await page.getByRole("heading", { level: 2, name: "Codex", exact: true }).waitFor();
    if ((await nav.getByTestId("settings-nav-agents").getAttribute("aria-current")) !== "page") {
      throw new Error("在 Agent 详情页时，导航应停在「AI Agent」");
    }
    await page.getByTestId("agent-detail-back").click();
    await page.waitForURL((url) => url.pathname === "/settings/agents", { timeout: 20_000 });

    // 能力组（C1-4）：Codex 自带的两页写明只对 Codex 生效，页头能跳到「我的能力」。
    await nav.getByRole("link", { name: /^Skills（Codex 自带）/ }).click();
    await page.getByRole("heading", { level: 2, name: "Skills（Codex 自带）", exact: true }).waitFor();
    const codexOnly = page.getByTestId("codex-only-note");
    await codexOnly.waitFor();
    const codexOnlyText = (await codexOnly.textContent()) ?? "";
    if (!codexOnlyText.includes("只对 Codex 生效") || !codexOnlyText.includes("我的能力")) {
      throw new Error(`Skills（Codex 自带）的页头应写明只对 Codex 生效并指向「我的能力」，实际为：${codexOnlyText}`);
    }
    await nav.getByRole("link", { name: /^MCP（Codex 自带）/ }).click();
    await page.getByRole("heading", { level: 2, name: "MCP（Codex 自带）", exact: true }).waitFor();
    await page.getByTestId("codex-only-link").click();
    await page.waitForURL((url) => url.pathname === "/settings/capabilities", { timeout: 20_000 });
    await page.getByRole("heading", { level: 2, name: "我的能力", exact: true }).waitFor();

    // 3. 锁定态：gate-c 的服务以 SUDUO_MAX_APPROVAL_MODE=auto 启动
    await nav.getByRole("link", { name: /^执行与安全/ }).click();
    await page.getByRole("heading", { level: 2, name: "执行与安全" }).waitFor();
    const fullOption = page.getByRole("radio", { name: /^完全访问/ });
    await fullOption.waitFor();
    if (!(await fullOption.isDisabled())) {
      throw new Error("cap=auto 时默认确认方式里的「完全访问」必须不可选");
    }
    const lockReason = page.getByTestId("settings-lock-reason").first();
    await lockReason.waitFor();
    const reasonText = (await lockReason.textContent()) ?? "";
    if (!reasonText.includes("管理员已限制最高权限")) {
      throw new Error(`锁定说明必须写明是管理员限制，实际为：${reasonText}`);
    }
    if (!reasonText.includes("联系管理员")) {
      throw new Error(`锁定说明必须告知联系管理员，实际为：${reasonText}`);
    }
    if (reasonText.includes("SUDUO_")) {
      throw new Error(`锁定说明不应出现环境变量名，实际为：${reasonText}`);
    }
    // 执行与安全挪到通用段后，权限效果按 Agent 分列（至少 Codex、Claude Code、OpenCode 三列）。
    const columns = await page
      .getByTestId("execution-permission-matrix")
      .locator("thead th")
      .evaluateAll((cells) => cells.map((cell) => (cell.textContent ?? "").trim()));
    if (columns.slice(1).join(",") !== "Codex,Claude Code,Antigravity CLI,OpenCode") {
      throw new Error(`执行与安全的权限表应按 Agent 分列（Codex、Claude Code、Antigravity CLI、OpenCode），实际列头为：${columns.join(",")}`);
    }
    await capture(context, "10-settings-shell.png");

    // 4. 未保存提醒：改服务地址 → 切分组 → 继续编辑 / 放弃更改
    await nav.getByRole("link", { name: /^需求服务/ }).click();
    const baseUrl = page.getByLabel("服务地址");
    await baseUrl.waitFor();
    const original = await baseUrl.inputValue();
    await baseUrl.fill(original + "/draft");
    await page.getByRole("region", { name: "未保存的更改" }).waitFor();
    await nav.getByRole("link", { name: /^代码目录/ }).click();
    const unsaved = page.getByRole("dialog", { name: "有未保存的更改" });
    await unsaved.waitFor();
    await unsaved.getByRole("button", { name: "继续编辑" }).click();
    await unsaved.waitFor({ state: "hidden" });
    if (new URL(page.url()).pathname !== "/settings/service" || (await baseUrl.inputValue()) !== original + "/draft") {
      throw new Error("选择「继续编辑」后应留在需求服务分组，草稿不丢");
    }
    await nav.getByRole("link", { name: /^代码目录/ }).click();
    await unsaved.waitFor();
    await unsaved.getByRole("button", { name: "放弃更改" }).click();
    await page.getByRole("heading", { level: 2, name: "代码目录" }).waitFor();

    // 回需求页，避免影响后续步骤的路由上下文
    await openSection(page, "需求");
    await page.getByTestId("requirements-board").waitFor({ timeout: 20_000 });
  },
};
