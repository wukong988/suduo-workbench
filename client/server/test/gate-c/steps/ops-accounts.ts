import type { Locator } from "playwright";
import { GATE_C_FIXTURE_IDS } from "../requirements-service-fixture.js";
import { capture, openSection } from "./helpers.js";
import type { GateCStep } from "./types.js";

/** 新建账号用的名称与密码（相当于用户输入；收尾时删掉这个账号）。 */
const ACCOUNT_NAME = "Gate C 订单库-测试";
const ACCOUNT_SECRET = "gate-c-ops-secret-1";

/**
 * 团队运维账号（O3，需求 4.1–4.5、模拟示例 1 与 6 的界面一侧）：项目设置 › 运维账号，在假云端上走一遍（不在虚拟机里连库）。
 *
 * 1. 打开项目设置 → 「运维账号」页签：我是管理员，页顶有两句固定提示，云端是 HTTPS（没有明文警示）。
 * 2. 新建 MySQL 账号（环境「测试」、主机、用户名、密码、默认库），列表里出现，密码状态是「已设置」。
 * 3. 分配给同事：行上出现他。
 * 4. 查看密码：显示的就是刚填的密码、写明这次查看已记录，30 秒内一直可见；到点自动隐藏。
 * 5. 使用记录里出现我的「查看密码」。
 * 收尾（中途失败也做）：经接口删掉这个账号，之后的步骤看到的运维账号与开始时一样（没有）。
 */
export const opsAccountsStep: GateCStep = {
  id: "ops-accounts",
  async run(context) {
    const page = context.page;
    const projectId = context.remoteProjectId ?? context.requirementsFixture.projectId;
    const teammate = GATE_C_FIXTURE_IDS.userTeammate;
    let accountId: string | null = null;
    try {
      // 不能用 networkidle：SSE 长连接常驻。
      await page.goto(`${context.origin}/p/${encodeURIComponent(projectId)}/requirements`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("requirements-board").waitFor({ timeout: 30_000 });
      await page.getByTestId("project-switcher").click();
      await page.getByRole("option", { name: context.ui.lark.manageProject }).click();
      const dialog = page.getByTestId("project-settings-dialog");
      await dialog.waitFor({ timeout: 20_000 });

      // 1. 运维账号页签（排在成员之后）
      const tabs = await dialog.getByTestId("project-settings-tab").evaluateAll((items) => items.map((item) => item.getAttribute("data-tab")));
      if (tabs.indexOf("ops") !== tabs.indexOf("members") + 1) throw new Error(`「运维账号」页签应紧跟在「成员」之后，实际顺序 ${tabs.join(", ")}`);
      await dialog.locator('[data-testid="project-settings-tab"][data-tab="ops"]').click();
      const tab = dialog.getByTestId("ops-accounts-tab");
      await tab.waitFor({ timeout: 20_000 });
      if ((await tab.getAttribute("data-my-role")) !== "admin") throw new Error("运维账号页应按管理员视角显示");
      await tab.getByTestId("ops-accounts-notes").waitFor();
      await page.waitForFunction(() => document.querySelector('[data-testid="ops-accounts-tab"]')?.getAttribute("data-transport") === "secure", undefined, { timeout: 20_000 });
      if ((await tab.getByTestId("ops-transport-blocked").count()) !== 0 || (await tab.getByTestId("ops-transport-http").count()) !== 0) {
        throw new Error("假云端是 HTTPS：不应出现明文传输的提示");
      }

      // 2. 新建 MySQL 账号
      await tab.getByTestId("ops-account-create").click();
      const form = page.getByTestId("ops-account-form");
      await form.waitFor({ timeout: 10_000 });
      if ((await form.getAttribute("data-kind")) !== "mysql") throw new Error("新建账号默认应是 MySQL");
      await form.getByTestId("ops-form-name").fill(ACCOUNT_NAME);
      await form.getByTestId("ops-form-environment").getByText(context.ui.ops.environmentTest, { exact: true }).click();
      await form.getByTestId("ops-form-host").fill("10.0.2.20");
      await form.getByTestId("ops-form-username").fill("dev");
      await form.getByTestId("ops-form-password").fill(ACCOUNT_SECRET);
      await form.getByTestId("ops-form-database").fill("order");
      await form.getByTestId("ops-form-notes").waitFor();
      await form.getByTestId("ops-form-submit").click();
      await form.waitFor({ state: "detached", timeout: 20_000 });
      const row = tab.locator('[data-testid="ops-account-row"]', { has: page.getByTestId("ops-account-name").getByText(ACCOUNT_NAME, { exact: true }) });
      await row.waitFor({ timeout: 20_000 });
      accountId = await row.getAttribute("data-account-id");
      if (accountId === null) throw new Error("新建的账号行没有 data-account-id");
      if ((await row.getAttribute("data-environment")) !== "test" || (await row.getAttribute("data-secret")) !== "set") {
        throw new Error(`新建的账号应是测试环境、密码已设置，实际 environment=${String(await row.getAttribute("data-environment"))} secret=${String(await row.getAttribute("data-secret"))}`);
      }
      const target = ((await row.getByTestId("ops-account-target").textContent()) ?? "").trim();
      if (target !== "dev@10.0.2.20/order") throw new Error(`账号目标应写成 dev@10.0.2.20/order，实际为「${target}」`);

      // 3. 分配给同事
      await openRowMenu(row);
      await page.getByTestId("ops-account-assign").click();
      const assign = page.getByTestId("ops-assign-dialog");
      await assign.waitFor({ timeout: 10_000 });
      await assign.locator(`[data-testid="ops-assign-member"][data-user-id="${teammate}"]`).getByTestId("ops-assign-check").click();
      await assign.getByTestId("ops-assign-save").click();
      await assign.waitFor({ state: "detached", timeout: 20_000 });
      await row.locator(`[data-testid="ops-account-assignee"][data-user-id="${teammate}"]`).waitFor({ timeout: 20_000 });
      await capture(context, "ops-01-accounts.png");

      // 4. 查看密码：30 秒内可见，到点自动隐藏
      await row.getByTestId("ops-account-reveal").click();
      const panel = row.getByTestId("ops-reveal-panel");
      await panel.waitFor({ timeout: 20_000 });
      const shown = ((await panel.getByTestId("ops-reveal-value").textContent()) ?? "").trim();
      if (shown !== ACCOUNT_SECRET) throw new Error("查看密码显示的不是刚填的密码");
      await panel.getByTestId("ops-reveal-recorded").waitFor();
      await capture(context, "ops-02-reveal.png");
      await page.waitForTimeout(3_000);
      if (!(await panel.isVisible())) throw new Error("查看密码不到 30 秒就隐藏了");
      await panel.waitFor({ state: "detached", timeout: 35_000 });

      // 5. 使用记录里出现「查看密码」
      await tab.getByTestId("ops-accounts-view").getByText(context.ui.ops.viewUsage, { exact: true }).click();
      const usage = tab.getByTestId("ops-usage-view");
      await usage.waitFor({ timeout: 20_000 });
      await usage.locator(`[data-testid="ops-usage-row"][data-action="reveal"][data-account-id="${accountId}"]`).first().waitFor({ timeout: 20_000 });
      await capture(context, "ops-03-usage.png");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden", timeout: 10_000 });
    } finally {
      // 中途失败也删掉这个账号，免得留下的账号影响之后的步骤与下一轮。
      if (accountId !== null) {
        await page
          .evaluate(async (id) => {
            await fetch(`/api/v2/ops-accounts/${encodeURIComponent(id)}`, { method: "DELETE" });
          }, accountId)
          .catch(() => undefined);
      }
    }
    if (context.requirementsFixture.opsAccountCount() !== 0) throw new Error("「运维账号」步骤收尾后假云端还留着运维账号");

    // 回需求页，避免影响后续步骤的路由上下文
    await openSection(page, context.ui.nav.requirements);
    await page.getByTestId("requirements-board").waitFor({ timeout: 20_000 });
  },
};

/** 行上的「更多」菜单：上一次的浮层关完再开下一次。 */
async function openRowMenu(row: Locator): Promise<void> {
  const page = row.page();
  await page.waitForFunction(() => document.querySelector('[data-testid="ops-account-actions"]') === null, undefined, { timeout: 5_000 });
  await row.getByTestId("ops-account-more").click();
  await page.getByTestId("ops-account-actions").waitFor({ timeout: 5_000 });
}
