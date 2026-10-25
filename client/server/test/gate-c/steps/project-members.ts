import type { Locator, Page } from "playwright";
import { GATE_C_FIXTURE_IDS, GATE_C_FIXTURE_NEWCOMER_LOGIN } from "../requirements-service-fixture.js";
import { capture, openSection } from "./helpers.js";
import type { GateCStep } from "./types.js";

/**
 * 项目成员与角色（M2，需求 4.1、4.3、4.8；模拟示例 2–4 的管理员一侧）：项目设置 › 成员。
 *
 * 1. 项目切换器「管理」打开项目设置：管理员视角下「常规」页的改名、归档可用（没有「只有项目管理员可以修改」的旁注）。
 * 2. 「成员」页：我是管理员，同事是成员。
 * 3. 添加成员：按登录名搜「Gate C 新同事」（已注册、不在项目里），以成员身份加入，名单里出现他。
 * 4. 改角色：把他设为管理员。
 * 5. 移出（确认）：名单里不再有他。
 * 6. 成员变动记录里有加入、改角色、移出。
 * 中途失败也经接口把他移出，不影响之后的步骤（之后的视觉基线与无障碍检查看到的成员名单与开始时一样）。
 */
export const projectMembersStep: GateCStep = {
  id: "project-members",
  async run(context) {
    const page = context.page;
    const projectId = context.remoteProjectId ?? context.requirementsFixture.projectId;
    const me = GATE_C_FIXTURE_IDS.userMe;
    const teammate = GATE_C_FIXTURE_IDS.userTeammate;
    const newcomer = GATE_C_FIXTURE_IDS.userNewcomer;
    try {
      // 不能用 networkidle：SSE 长连接常驻。
      await page.goto(`${context.origin}/p/${encodeURIComponent(projectId)}/requirements`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("requirements-board").waitFor({ timeout: 30_000 });
      await page.getByTestId("project-switcher").click();
      await page.getByRole("option", { name: context.ui.lark.manageProject }).click();
      const dialog = page.getByTestId("project-settings-dialog");
      await dialog.waitFor({ timeout: 20_000 });

      // 1. 常规页：管理员不置灰
      await dialog.locator('[data-testid="project-settings-panel"][data-tab="general"]').waitFor({ timeout: 20_000 });
      if ((await dialog.getAttribute("data-my-role")) !== "admin") {
        throw new Error(`项目设置应认出我是管理员（myRole=admin），实际 data-my-role=${String(await dialog.getAttribute("data-my-role"))}`);
      }
      if ((await dialog.getByTestId("project-settings-admin-only").count()) !== 0 || (await dialog.getByTestId("project-settings-name").isDisabled())) {
        throw new Error("管理员的「常规」页不应置灰改名，也不应写「只有项目管理员可以修改」");
      }

      // 2. 成员页：我是管理员，同事是成员
      await dialog.locator('[data-testid="project-settings-tab"][data-tab="members"]').click();
      const tab = dialog.getByTestId("project-members-tab");
      await tab.waitFor({ timeout: 20_000 });
      await expectRole(tab, me, "admin", "我");
      await expectRole(tab, teammate, "member", "同事");
      const myBadge = ((await memberRow(tab, me).getByTestId("project-member-role").textContent()) ?? "").trim();
      if (myBadge !== context.ui.members.roles.admin) {
        throw new Error(`我的角色应显示「${context.ui.members.roles.admin}」，实际为「${myBadge}」`);
      }
      await capture(context, "20-project-members.png");

      // 3. 添加新同事为成员
      await tab.getByTestId("project-member-add").click();
      const panel = tab.getByTestId("project-member-add-panel");
      await panel.waitFor();
      // 按登录名搜（显示名也能搜）
      await panel.getByTestId("project-member-search").fill(GATE_C_FIXTURE_NEWCOMER_LOGIN);
      await panel.locator(`[data-testid="project-member-candidate"][data-user-id="${newcomer}"]`).click();
      await panel.getByTestId("project-member-add-submit").click();
      await panel.waitFor({ state: "detached", timeout: 20_000 });
      await expectRole(tab, newcomer, "member", "新加的同事");

      // 4. 改角色：设为管理员
      await openRowMenu(page, tab, newcomer);
      await page.getByTestId("project-member-make-admin").click();
      await tab.locator(`[data-testid="project-member-row"][data-user-id="${newcomer}"][data-role="admin"]`).waitFor({ timeout: 20_000 });

      // 5. 移出（确认）
      await openRowMenu(page, tab, newcomer);
      await page.getByTestId("project-member-remove").click();
      const confirm = page.getByTestId("confirm-dialog");
      await confirm.waitFor();
      await confirm.locator('button[data-variant="danger"]').click();
      await memberRow(tab, newcomer).waitFor({ state: "detached", timeout: 20_000 });
      // 确认框关闭动画期间按 Esc 会被它接走（与菜单同理）：等它离开 DOM，最后的 Esc 才落到项目设置对话框上。
      await confirm.waitFor({ state: "detached", timeout: 10_000 });

      // 6. 成员变动记录
      for (const action of ["project_member.added", "project_member.role_changed", "project_member.removed"]) {
        await tab.locator(`[data-testid="project-member-activity-entry"][data-action="${action}"]`).waitFor({ timeout: 20_000 });
      }
      await capture(context, "21-project-members-changes.png");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden", timeout: 10_000 });
    } finally {
      // 中途失败也把新同事移出，免得留下的成员影响之后的步骤与下一轮。
      await page
        .evaluate(
          async ({ project, user }) => {
            await fetch(`/api/v2/projects/${encodeURIComponent(project)}/members/${encodeURIComponent(user)}`, { method: "DELETE" });
          },
          { project: projectId, user: newcomer },
        )
        .catch(() => undefined);
    }

    // 回需求页，避免影响后续步骤的路由上下文
    await openSection(page, context.ui.nav.requirements);
    await page.getByTestId("requirements-board").waitFor({ timeout: 20_000 });
  },
};

function memberRow(tab: Locator, userId: string): Locator {
  return tab.locator(`[data-testid="project-member-row"][data-user-id="${userId}"]`);
}

async function expectRole(tab: Locator, userId: string, role: "admin" | "member", who: string): Promise<void> {
  const row = memberRow(tab, userId);
  await row.waitFor({ timeout: 20_000 });
  const actual = await row.getAttribute("data-role");
  if (actual !== role) throw new Error(`成员名单里${who}应是 ${role}，实际为 ${String(actual)}`);
}

/** 行上的操作（浮层）：上一次的浮层关完再开下一次，免得点到正在关的那个。 */
async function openRowMenu(page: Page, tab: Locator, userId: string): Promise<void> {
  await page.waitForFunction(() => document.querySelector('[data-testid="project-member-actions"]') === null, undefined, { timeout: 5_000 });
  await memberRow(tab, userId).getByTestId("project-member-more").click();
  await page.getByTestId("project-member-actions").waitFor({ timeout: 5_000 });
}
