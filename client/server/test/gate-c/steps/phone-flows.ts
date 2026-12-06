import { resolve } from "node:path";
import type { Locator, Page } from "playwright";
import { GATE_C_FIXTURE_IDS, GATE_C_FIXTURE_NUMBERS } from "../requirements-service-fixture.js";
import { MODEL_WRAP_UP_TIMEOUT_MS, waitForFile, waitForTurnTerminal } from "./helpers.js";
import { assertNoHorizontalOverflow, capturePhone, phoneOf } from "./phone-shell.js";
import type { GateCStep, GateCStepContext } from "./types.js";

/**
 * 手机端各区域的业务流程（手机端适配 M6 对等验收）：在 iPhone 尺寸上把电脑能做的事走一遍，
 * 关键结果再到电脑页面或假云端核对，确认两边看到的是同一份业务数据。
 */

const DETAIL_TITLE = "看板草稿一";
const PHONE_COMMENT = "手机上发的评论：电脑也要看得到。";
const PHONE_ROOM_MESSAGE = "手机上发的讨论消息。";
const PHONE_THREAD_REPLY = "手机上在话题里回复。";
const ACCEPT_PROMPT = "执行 accept 阶段：严格按 skill 指令实际运行命令并创建 GATE_C_ACCEPT.md，然后简短回复。";

function requireProject(context: GateCStepContext, step: string): string {
  if (context.remoteProjectId === null) throw new Error(`${step} 需要 v2-user-path 建好的远程项目`);
  return context.remoteProjectId;
}

/** 手机上的点按：用触摸点按（tap），和真机一样走 pointer / touch 事件，不走鼠标。 */
async function tap(locator: Locator): Promise<void> {
  await locator.scrollIntoViewIfNeeded();
  await locator.tap();
}

/** 可点区域至少 44×44（设计原则 R5）。 */
async function assertTouchTarget(locator: Locator, what: string): Promise<void> {
  const box = await locator.boundingBox();
  if (box === null) throw new Error(`${what} 不可见`);
  if (box.height < 43.5 || box.width < 43.5) {
    throw new Error(`${what} 的点按区域 ${box.width.toFixed(0)}×${box.height.toFixed(0)} 小于 44×44`);
  }
}

async function topBarMenu(page: Page, item: RegExp | string): Promise<void> {
  await tap(page.getByTestId("mobile-topbar-more"));
  await tap(page.getByRole("menuitem", { name: item }).first());
}

/** 关底部面板：先等面板里再开的选择面板收起，再点面板右上角的关闭键（没有关闭键的按 Esc）。 */
async function closeSheet(page: Page, sheet: Locator): Promise<void> {
  await page.locator('[data-slot="adaptive-menu-sheet"]').first().waitFor({ state: "hidden", timeout: 10_000 }).catch(() => undefined);
  const close = sheet.getByRole("button", { name: "关闭", exact: true }).first();
  if ((await close.count()) > 0) {
    await tap(close);
  } else {
    await page.keyboard.press("Escape");
  }
  await sheet.waitFor({ state: "hidden", timeout: 10_000 });
}

/**
 * 需求（手机）：列表 → 搜索 → 详情 → 属性面板里改状态 → 写评论 → 返回列表；
 * 改的状态与评论到电脑详情页核对一致。
 */
export const phoneRequirementsStep: GateCStep = {
  id: "phone-requirements",
  async run(context) {
    const projectId = requireProject(context, "phone-requirements");
    const { page } = phoneOf(context);
    const listPath = `/p/${encodeURIComponent(projectId)}/requirements`;

    await page.goto(context.origin + listPath, { waitUntil: "domcontentloaded" });
    await page.getByTestId("requirements-list").waitFor({ timeout: 30_000 });
    const rows = page.getByTestId("requirement-row");
    await rows.first().waitFor({ timeout: 20_000 });
    await assertNoHorizontalOverflow(page, "需求列表");
    await capturePhone(context, "20-需求列表.png");

    // 搜索：只剩匹配的那一条；清空后恢复。
    const search = page.getByTestId("requirements-mobile-search");
    const before = await rows.count();
    await search.fill(DETAIL_TITLE);
    await page.waitForFunction(
      (title) => {
        const items = Array.from(document.querySelectorAll('[data-testid="requirement-row"]'));
        return items.length > 0 && items.every((item) => (item.textContent ?? "").includes(title));
      },
      DETAIL_TITLE,
      { timeout: 15_000 },
    );
    await search.fill("");
    await page.waitForFunction((count) => document.querySelectorAll('[data-testid="requirement-row"]').length >= count, before, {
      timeout: 15_000,
    });

    // 进详情。
    await tap(rows.filter({ hasText: DETAIL_TITLE }).first());
    await page.waitForURL((url) => url.pathname === `${listPath}/${String(GATE_C_FIXTURE_NUMBERS.reqDraft1)}`, { timeout: 15_000 });
    await page.getByTestId("requirement-detail").waitFor({ timeout: 20_000 });
    await page.getByRole("heading", { level: 1, name: DETAIL_TITLE }).waitFor();
    await assertNoHorizontalOverflow(page, "需求详情");
    await capturePhone(context, "21-需求详情.png");

    // 文件查看器：点附件名不新开页面，在查看器里看（文本直接显示）；左滑到下一个；返回键关掉、仍在详情页。
    const detailUrl = page.url();
    await tap(page.getByTestId("material-file-row").getByRole("button", { name: "发布材料.txt", exact: true }));
    const viewer = page.locator(".yarl__root");
    await viewer.waitFor({ timeout: 15_000 });
    await viewer
      .locator("[data-testid='media-viewer-text'] pre")
      .first()
      .waitFor({ timeout: 15_000 })
      .catch(async (error: unknown) => {
        // 失败时留下现场：截图与查看器里实际画了什么。
        await capturePhone(context, "24-文件查看器-失败.png");
        console.error("[phone-requirements] 文件查看器内容：", (await viewer.innerHTML()).slice(0, 3000));
        throw error;
      });
    const counter = viewer.locator(".yarl__counter");
    const firstCount = (await counter.textContent())?.replace(/\s/gu, "") ?? "";
    await capturePhone(context, "24-文件查看器.png");
    const box = await viewer.boundingBox();
    if (box === null) throw new Error("文件查看器不可见");
    // 停在最后一个时往右滑回上一个，否则往左滑到下一个（列表不循环）。
    const [position, total] = firstCount.split("/").map(Number);
    const towardPrevious = position !== undefined && total !== undefined && position >= total;
    const y = box.y + box.height / 2;
    const [from, to] = towardPrevious ? [0.15, 0.85] : [0.85, 0.15];
    await page.mouse.move(box.x + box.width * from, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.5, y, { steps: 6 });
    await page.mouse.move(box.x + box.width * to, y, { steps: 6 });
    await page.mouse.up();
    await page.waitForFunction(
      (before) => (document.querySelector(".yarl__counter")?.textContent ?? "").replace(/\s/gu, "") !== before,
      firstCount,
      { timeout: 10_000 },
    );
    await page.goBack();
    await viewer.waitFor({ state: "detached", timeout: 10_000 });
    if (page.url() !== detailUrl) throw new Error(`返回键应只关掉文件查看器，实际到了 ${page.url()}`);

    // 属性面板改状态：草稿 → 细化中（PATCH 到云端）。
    await tap(page.getByTestId("mobile-properties-summary"));
    const sheet = page.getByTestId("mobile-properties-sheet");
    await sheet.waitFor({ timeout: 10_000 });
    const patched = page.waitForResponse(
      (response) => response.request().method() === "PATCH" && response.url().includes(`/requirements/${GATE_C_FIXTURE_IDS.reqDraft1}`),
      { timeout: 15_000 },
    );
    await tap(sheet.getByTestId("mobile-prop-status"));
    await tap(page.locator('[data-status-option="in_refinement"]').first());
    if ((await patched).status() !== 200) throw new Error("手机上改状态的 PATCH 未成功");
    await capturePhone(context, "22-需求属性面板.png");
    await closeSheet(page, sheet);

    // 写评论：底部操作栏「写评论」→ 输入 → 发送，活动里出现。
    await tap(page.getByTestId("mobile-write-comment"));
    await page.getByTestId("mobile-comment-composer").waitFor({ timeout: 10_000 });
    await page.locator("#comment-composer").fill(PHONE_COMMENT);
    await assertTouchTarget(page.getByTestId("mobile-comment-send"), "评论发送按钮");
    await tap(page.getByTestId("mobile-comment-send"));
    await page.getByTestId("activity-comment").filter({ hasText: PHONE_COMMENT }).waitFor({ timeout: 20_000 });
    await capturePhone(context, "23-需求评论.png");

    // 顶栏返回回到列表。
    await tap(page.getByTestId("mobile-topbar-back"));
    await page.waitForURL((url) => url.pathname === listPath, { timeout: 15_000 });

    // 电脑详情页：同一条评论、同一个状态。
    const desktop = context.page;
    await desktop.goto(`${context.origin}${listPath}/${String(GATE_C_FIXTURE_NUMBERS.reqDraft1)}`, { waitUntil: "domcontentloaded" });
    await desktop.getByTestId("requirement-detail").waitFor({ timeout: 20_000 });
    await desktop.getByTestId("activity-comment").filter({ hasText: PHONE_COMMENT }).waitFor({ timeout: 20_000 });
    // 详情页的状态按钮按宽度有两份（另一份隐藏），只看显示出来的那个。
    await desktop
      .getByTestId("requirement-detail")
      .getByRole("button", { name: new RegExp(`^状态：${context.ui.requirements.status.in_refinement}`, "u") })
      .filter({ visible: true })
      .first()
      .waitFor({ timeout: 20_000 });
  },
};

/**
 * 讨论（手机）：房间列表 → 默认房间 → 发消息（假云端收到）→ 消息「…」→ 回复进话题 → 话题里回复 → 返回；
 * 顶栏「⋯」打开成员与共享 Agent 两个底部面板；@ 候选能打开也能关掉。
 */
export const phoneRoomsStep: GateCStep = {
  id: "phone-rooms",
  async run(context) {
    const projectId = requireProject(context, "phone-rooms");
    const { page } = phoneOf(context);
    const roomsPath = `/p/${encodeURIComponent(projectId)}/rooms`;
    const roomPath = `${roomsPath}/${GATE_C_FIXTURE_IDS.projectRoom}`;

    await page.goto(context.origin + roomsPath, { waitUntil: "domcontentloaded" });
    const item = page.locator(`[data-testid="room-list-item"][data-room-id="${GATE_C_FIXTURE_IDS.projectRoom}"]`);
    await item.waitFor({ timeout: 30_000 });
    await assertNoHorizontalOverflow(page, "讨论列表");
    await capturePhone(context, "30-讨论列表.png");
    await tap(item);
    await page.waitForURL((url) => url.pathname === roomPath, { timeout: 15_000 });
    await page.getByTestId("room-view").waitFor({ timeout: 30_000 });
    await page.getByTestId("room-message").first().waitFor({ timeout: 20_000 });

    // 发消息：回车换行不发送，点发送按钮才发。
    const input = page.getByTestId("room-composer-input");
    await tap(input);
    await input.fill(PHONE_ROOM_MESSAGE);
    await assertTouchTarget(page.getByTestId("room-send"), "讨论发送按钮");
    await tap(page.getByTestId("room-send"));
    await page.getByTestId("room-message").filter({ hasText: PHONE_ROOM_MESSAGE }).waitFor({ timeout: 20_000 });
    if (!context.requirementsFixture.roomMessageBodies().includes(PHONE_ROOM_MESSAGE)) {
      throw new Error("手机上发的讨论消息界面上有了，但假云端没收到");
    }
    await assertNoHorizontalOverflow(page, "讨论房间");
    await capturePhone(context, "31-讨论房间.png");

    // @ 候选：输入 @ 弹出全宽候选，关闭键能关掉，输入框里的 @ 留着。
    await input.fill("@");
    const picker = page.getByTestId("mention-picker");
    await picker.waitFor({ timeout: 10_000 });
    await capturePhone(context, "32-讨论@候选.png");
    await tap(page.getByTestId("mention-picker-close"));
    await picker.waitFor({ state: "hidden", timeout: 10_000 });
    await input.fill("");

    // 消息「…」→ 回复（进话题），在话题里回复，顶栏返回回到房间。
    const mine = page.getByTestId("room-message").filter({ hasText: PHONE_ROOM_MESSAGE }).first();
    await assertTouchTarget(mine.getByTestId("room-message-menu"), "消息「…」");
    await tap(mine.getByTestId("room-message-menu"));
    await tap(page.getByTestId("room-message-reply"));
    await page.waitForURL((url) => url.pathname === roomPath && url.searchParams.has("thread"), { timeout: 15_000 });
    const thread = page.getByTestId("thread-panel");
    await thread.waitFor({ timeout: 15_000 });
    const threadInput = thread.getByTestId("room-composer-input");
    await tap(threadInput);
    await threadInput.fill(PHONE_THREAD_REPLY);
    await tap(thread.getByTestId("room-send"));
    await thread.getByTestId("room-message").filter({ hasText: PHONE_THREAD_REPLY }).waitFor({ timeout: 20_000 });
    if (!context.requirementsFixture.roomMessageBodies().includes(PHONE_THREAD_REPLY)) {
      throw new Error("手机上在话题里的回复界面上有了，但假云端没收到");
    }
    await capturePhone(context, "33-讨论话题.png");
    await tap(page.getByTestId("mobile-topbar-back"));
    await page.waitForURL((url) => url.pathname === roomPath && !url.searchParams.has("thread"), { timeout: 15_000 });

    // 顶栏「⋯」：成员、共享 Agent 两个底部面板。
    await topBarMenu(page, /^成员/u);
    const members = page.getByTestId("room-header-members-sheet");
    await members.waitFor({ timeout: 10_000 });
    await capturePhone(context, "34-讨论成员.png");
    await closeSheet(page, members);
    await topBarMenu(page, /^共享 Agent/u);
    const share = page.getByTestId("room-header-share-sheet");
    await share.waitFor({ timeout: 10_000 });
    await share.getByTestId("share-agent-panel").waitFor({ timeout: 10_000 });
    await capturePhone(context, "35-讨论共享Agent.png");
    await closeSheet(page, share);

    // 电脑房间里看得到手机发的消息。
    const desktop = context.page;
    await desktop.goto(context.origin + roomPath, { waitUntil: "domcontentloaded" });
    await desktop.getByTestId("room-message").filter({ hasText: PHONE_ROOM_MESSAGE }).first().waitFor({ timeout: 20_000 });
  },
};

/**
 * 会话（手机）：会话列表 → 打开 v2-user-path 建的会话 → 输入框选 skill（候选点选）→ 发送 →
 * 回合里有停止按钮 → 审批卡批准（真实 Codex 运行命令建出 GATE_C_ACCEPT.md）→ 回合结束；
 * 会话信息与检查面板两个底部面板能打开；电脑会话页看到同一条消息。
 */
export const phoneSessionsStep: GateCStep = {
  id: "phone-sessions",
  async run(context) {
    const sessionId = context.sessionId;
    if (sessionId === null) throw new Error("phone-sessions 需要 v2-user-path 建立的会话");
    const { page } = phoneOf(context);

    await page.goto(context.origin + "/sessions", { waitUntil: "domcontentloaded" });
    await page.getByTestId("mobile-sessions-list-page").waitFor({ timeout: 30_000 });
    const row = page.locator(`[data-testid="session-row"][data-session-id="${sessionId}"]`).first();
    await row.waitFor({ timeout: 20_000 });
    await assertNoHorizontalOverflow(page, "会话列表");
    await capturePhone(context, "40-会话列表.png");
    await tap(row.getByTestId("session-row-title"));
    await page.waitForURL((url) => url.pathname === `/sessions/${sessionId}`, { timeout: 15_000 });
    await page.getByTestId("conversation-stream").waitFor({ timeout: 30_000 });
    await page.getByTestId("mobile-session-header").waitFor({ timeout: 10_000 });

    // 输入框：/ 唤出 skill 候选，手指点选（不是回车）。
    const input = page.getByTestId("message-input");
    await tap(input);
    await page.keyboard.type("/gate-c-workflow");
    await tap(page.getByTestId("palette-item").first());
    await page.getByTestId("skill-chip").waitFor({ timeout: 10_000 });
    await input.fill(ACCEPT_PROMPT);
    await assertTouchTarget(page.getByTestId("send-message"), "会话发送按钮");
    await tap(page.getByTestId("send-message"));

    // 回合进行中有停止按钮；审批卡在手机上批准。
    await page.getByTestId("interrupt-turn").waitFor({ timeout: 60_000 });
    const card = page.getByTestId("approval-card");
    await card.waitFor({ timeout: 180_000 });
    await assertTouchTarget(page.getByTestId("approval-accept"), "审批「批准」");
    await assertNoHorizontalOverflow(page, "会话审批");
    await capturePhone(context, "41-会话审批卡.png");
    await tap(page.getByTestId("approval-accept"));
    await waitForFile(resolve(context.projectRoot, "GATE_C_ACCEPT.md"), true, 60_000);
    await card.waitFor({ state: "hidden", timeout: 60_000 });
    await waitForTurnTerminal(page, MODEL_WRAP_UP_TIMEOUT_MS);
    await capturePhone(context, "42-会话回合结束.png");

    // 会话信息、检查面板（改动）。
    await tap(page.getByTestId("mobile-session-more"));
    await tap(page.getByTestId("mobile-session-info-action"));
    const info = page.getByTestId("mobile-session-info-sheet");
    await info.waitFor({ timeout: 10_000 });
    await capturePhone(context, "43-会话信息.png");
    await closeSheet(page, info);
    await tap(page.getByTestId("mobile-session-inspector"));
    await page.getByTestId("side-tab-changes").waitFor({ timeout: 10_000 });
    await capturePhone(context, "44-会话检查面板.png");
    await page.goBack();
    await page.getByTestId("conversation-stream").waitFor({ timeout: 10_000 });

    // 电脑会话页：同一条用户消息。
    const desktop = context.page;
    await desktop.goto(`${context.origin}/sessions/${encodeURIComponent(sessionId)}`, { waitUntil: "domcontentloaded" });
    await desktop.getByTestId("conversation-stream").getByText(ACCEPT_PROMPT).first().waitFor({ timeout: 30_000 });
  },
};

/**
 * 设置（手机）：分组列表 → 搜索直达 → 改需求服务地址出现保存条 → 顶栏返回弹「有未保存的更改」→
 * 继续编辑（草稿还在）→ 再返回选放弃 → 回到列表；外观切深色再切回；Agent 详情的子页签。
 */
export const phoneSettingsStep: GateCStep = {
  id: "phone-settings",
  async run(context) {
    const { page } = phoneOf(context);
    await page.goto(context.origin + "/settings", { waitUntil: "domcontentloaded" });
    const list = page.getByTestId("settings-mobile-list");
    await list.waitFor({ timeout: 30_000 });
    await assertNoHorizontalOverflow(page, "设置列表");
    await capturePhone(context, "50-设置列表.png");

    await tap(list.getByTestId("settings-mobile-item").filter({ hasText: /^需求服务/u }).first());
    await page.waitForURL((url) => url.pathname === "/settings/service", { timeout: 15_000 });
    const baseUrl = page.getByLabel("服务地址");
    await baseUrl.waitFor({ timeout: 15_000 });
    const original = await baseUrl.inputValue();
    await baseUrl.fill(original + "/draft");
    await page.getByTestId("settings-dirty-bar").waitFor({ timeout: 10_000 });
    await capturePhone(context, "51-设置未保存.png");

    await tap(page.getByTestId("mobile-topbar-back"));
    const unsaved = page.getByTestId("settings-unsaved-dialog");
    await unsaved.waitFor({ timeout: 10_000 });
    await tap(unsaved.getByRole("button", { name: "继续编辑" }));
    await unsaved.waitFor({ state: "hidden", timeout: 10_000 });
    if (new URL(page.url()).pathname !== "/settings/service" || (await baseUrl.inputValue()) !== original + "/draft") {
      throw new Error("手机上选「继续编辑」后应留在需求服务分组，草稿不丢");
    }
    await tap(page.getByTestId("mobile-topbar-back"));
    await unsaved.waitFor({ timeout: 10_000 });
    await tap(unsaved.getByRole("button", { name: "放弃更改" }));
    await page.waitForURL((url) => url.pathname === "/settings", { timeout: 15_000 });

    // 外观：切深色生效，再还原成原来的选项（后面的视觉步骤按「跟随系统」切深浅色）。
    await page.goto(context.origin + "/settings/appearance", { waitUntil: "domcontentloaded" });
    const theme = page.getByTestId("settings-theme");
    await theme.waitFor({ timeout: 15_000 });
    const originalLabel = await theme.locator('[role="radio"][aria-checked="true"]').getAttribute("aria-label");
    await tap(theme.getByRole("radio", { name: "深色" }));
    await page.waitForFunction(() => document.documentElement.dataset["theme"] === "dark", undefined, { timeout: 10_000 });
    await capturePhone(context, "52-设置外观深色.png");
    if (originalLabel !== null) await tap(theme.getByRole("radio", { name: originalLabel, exact: true }));
    await page.waitForFunction(() => document.documentElement.dataset["theme"] === "light", undefined, { timeout: 10_000 });

    // Agent 详情：横向子页签都能切。
    await page.goto(context.origin + "/settings/agents/codex", { waitUntil: "domcontentloaded" });
    const tabs = page.getByTestId("agent-detail-tabs");
    await tabs.waitFor({ timeout: 20_000 });
    for (const tab of ["access", "model", "permissions", "profile", "diagnostics"]) {
      await tap(tabs.locator(`[data-testid="agent-detail-tab"][data-tab="${tab}"]`));
      await page.locator(`[data-tab-panel="${tab}"]:not(.hidden)`).waitFor({ timeout: 10_000 });
    }
    await assertNoHorizontalOverflow(page, "Agent 详情");
    await capturePhone(context, "53-设置Agent详情.png");
  },
};

/**
 * 手机视觉（UI / UX 走查用）：主要页面在浅色、深色各截一张，深色下也检查没有横向溢出。
 * 主题按「跟随系统」走，用浏览器的配色偏好切换；收尾切回浅色。
 */
export const phoneVisualStep: GateCStep = {
  id: "phone-visual",
  async run(context) {
    const projectId = requireProject(context, "phone-visual");
    const sessionId = context.sessionId;
    const { page } = phoneOf(context);
    const project = `/p/${encodeURIComponent(projectId)}`;
    const pages: Array<{ name: string; path: string; ready: string }> = [
      { name: "我的工作", path: "/my", ready: "mobile-topbar" },
      { name: "需要我", path: "/attention", ready: "mobile-topbar" },
      { name: "需求列表", path: `${project}/requirements`, ready: "requirements-list" },
      { name: "需求详情", path: `${project}/requirements/${String(GATE_C_FIXTURE_NUMBERS.reqDraft1)}`, ready: "requirement-detail" },
      { name: "讨论列表", path: `${project}/rooms`, ready: "room-list-item" },
      { name: "讨论房间", path: `${project}/rooms/${GATE_C_FIXTURE_IDS.projectRoom}`, ready: "room-view" },
      { name: "会话列表", path: "/sessions", ready: "mobile-sessions-list-page" },
      ...(sessionId === null ? [] : [{ name: "会话", path: `/sessions/${encodeURIComponent(sessionId)}`, ready: "conversation-stream" }]),
      { name: "概览", path: `${project}/overview`, ready: "mobile-topbar" },
      { name: "设置列表", path: "/settings", ready: "settings-mobile-list" },
      { name: "搜索", path: "/search", ready: "mobile-search-page" },
    ];
    await page.evaluate(() => {
      localStorage.setItem("suduo.theme", "system");
      localStorage.setItem("suduo.theme.v5", "1");
    });
    try {
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        let index = 1;
        for (const target of pages) {
          await page.goto(context.origin + target.path, { waitUntil: "domcontentloaded" });
          await page.getByTestId(target.ready).first().waitFor({ timeout: 30_000 });
          await page.waitForFunction((expected) => document.documentElement.dataset["theme"] === expected, scheme, { timeout: 10_000 });
          // 等骨架屏与图片落定再截，免得截到加载中的半成品。
          await page.waitForFunction(() => document.querySelector('[aria-busy="true"]') === null, undefined, { timeout: 15_000 }).catch(() => undefined);
          await assertNoHorizontalOverflow(page, `${target.name}（${scheme === "dark" ? "深色" : "浅色"}）`);
          await capturePhone(context, `visual-${scheme}-${String(index).padStart(2, "0")}-${target.name}.png`);
          index += 1;
        }
      }
    } finally {
      await page.emulateMedia({ colorScheme: "light" });
    }
  },
};
