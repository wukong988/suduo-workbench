/// <reference lib="dom" />
import { chmodSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "playwright";
import type { AgentListDto, AgentSettingsDto, SessionDto } from "@suduo/client-contracts";
import type { RoomMessageDto } from "@suduo/cloud-contracts";
import { GATE_C_FIXTURE_IDS } from "../requirements-service-fixture.js";
import { openKeyPage } from "../visual-baseline.js";
import { capture, expandStepGroups } from "./helpers.js";
import type { GateCStep } from "./types.js";

/**
 * 讨论与会话互通端到端步骤（中文全量，登记在 registry 最后）：
 * 1. 用假 ACP Agent 建项目会话 S 并完成一轮 `@say 你好`；
 * 2. 在 S 会话头「共享到…」→「共享到讨论…」，共享到项目默认讨论，出现共享横幅；
 * 3. 在项目默认讨论 `@` S 发 `@say 讨论这边收到了`，核对状态行已完成、话题回帖作者含会话名、
 *    回到 S 看到「来自讨论」与「回到讨论」标记；
 * 4. 在 S 输入框 `@` 选中项目默认讨论并调用 `suduo_room_read`，核对时间线「读取了讨论」与回答含讨论内容；
 * 5. 在 S 会话头「共享到…」→「分享回合到讨论…」，选一轮发布，在讨论里展开看全文再撤回；
 * 6. 点横幅「关闭共享」，核对横幅消失且讨论 `@` 面板的「会话」分组不再列出 S。
 */
const FAKE_AGENT = fileURLToPath(new URL("../../fixtures/fake-script-agent.mjs", import.meta.url));
const TIMEOUT_MS = 90_000;
const SHARE_NAME = "互通验证会话";
const PROJECT_ROOM_NAME = "Gate C 远程项目";
const TEAMMATE_NAME = "Gate C 同事";
const TERMINAL_RUN = new Set(["completed", "failed", "stopped", "offline"]);

export const roomSessionBridgeStep: GateCStep = {
  id: "room-session-bridge",
  async run(context) {
    const page = context.page;
    const projectId = context.remoteProjectId;
    if (projectId === null) throw new Error("room-session-bridge 需要 v2-user-path 建立的远程项目");

    const projectRoomId = GATE_C_FIXTURE_IDS.projectRoom;
    const roomUrl = `${context.origin}/p/${encodeURIComponent(projectId)}/rooms/${encodeURIComponent(projectRoomId)}`;
    const slot = process.env["SUDUO_GATE_WALKTHROUGH_AGENT"] ?? "opencode";

    // 打开假云端的讨论与会话互通开关（声明 session_shares_v1、room_share_cards_v1）；结束时务必关掉。
    context.requirementsFixture.enableRoomSessionBridge();

    const wrapper = resolve(context.artifactRoot, "fake-script-agent.sh");
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGENT}" "$@"\n`);
    chmodSync(wrapper, 0o755);

    let previous: { binOverride: string | null; enabled: boolean } | null = null;
    let overrideApplied = false;
    try {
      const catalog = await api<AgentListDto>(page, "GET", "/api/v1/agents");
      if (catalog.agents.find((entry) => entry.id === slot)?.channel !== "acp") {
        throw new Error(`SUDUO_GATE_WALKTHROUGH_AGENT must name an ACP agent, got ${slot}`);
      }
      const before = await api<AgentSettingsDto>(page, "GET", "/api/v1/settings/agents");
      const prevEntry = before.agents.find((entry) => entry.id === slot) ?? null;
      previous = { binOverride: prevEntry?.binOverride ?? null, enabled: prevEntry?.enabled ?? true };
      await api(page, "PUT", "/api/v1/settings/agents", {
        agents: [{ id: slot, binOverride: wrapper, enabled: true }],
      });
      overrideApplied = true;
      const rechecked = await api<{ status: string }>(page, "POST", `/api/v1/agents/${slot}/recheck`, {});
      if (rechecked.status !== "installed" && rechecked.status !== "ready") {
        throw new Error(`fake agent not usable in slot ${slot}: ${rechecked.status}`);
      }

      // 1. 建会话：用假 Agent 开项目会话 S，发一句 `@say 你好`，让它有一点历史。
      const session = await api<SessionDto>(page, "POST", `/api/v2/projects/${encodeURIComponent(projectId)}/sessions`, {
        agentId: slot,
        approvalMode: "auto",
      });
      const sessionUrl = `${context.origin}/sessions/${encodeURIComponent(session.id)}`;
      await page.goto(sessionUrl);
      const messageInput = page.getByTestId("message-input");
      await messageInput.waitFor({ timeout: TIMEOUT_MS });
      await messageInput.fill("@say 你好");
      await page.getByTestId("send-message").click();
      await waitRounds(page, session.id, 1);
      await page.getByTestId("turn").first().getByText("你好", { exact: false }).first().waitFor({ timeout: TIMEOUT_MS });
      await capture(context, "bridge-01-session-created.png");

      // 2. 共享：在 S 的会话头点「共享到…」→「共享到讨论…」，填一个干净的名字并确认，出现共享横幅。
      const shareButton = page.getByTestId("share-session");
      await shareButton.waitFor({ timeout: TIMEOUT_MS });
      await shareButton.click();
      await page.getByTestId("share-to-room").click();
      const shareDialog = page.getByTestId("share-room-dialog");
      await shareDialog.waitFor({ timeout: 20_000 });
      await shareDialog.locator(`[data-testid="share-room-select"][data-room-id="${projectRoomId}"]`).waitFor({ timeout: 20_000 });
      await shareDialog.getByTestId("share-room-name").fill(SHARE_NAME);
      await shareDialog.getByTestId("share-room-confirm").click();
      await shareDialog.waitFor({ state: "hidden", timeout: 20_000 });
      const banner = page.getByTestId("session-share-banner");
      await banner.waitFor({ timeout: 20_000 });
      await banner.getByText(PROJECT_ROOM_NAME, { exact: false }).waitFor({ timeout: 10_000 });
      await capture(context, "bridge-02-session-shared.png");

      // 3. 在讨论里 @：打开项目默认讨论，输入 `@`，在「会话」分组选中 S，发 `@<名字> @say 讨论这边收到了`。
      const runsBefore = new Set(context.requirementsFixture.collab.agentRuns().map((run) => run.id));
      await openKeyPage(page, { name: "bridge-room", url: roomUrl, ready: "room-view" });
      const roomInput = page.getByTestId("room-composer-input").first();
      await roomInput.click();
      await page.keyboard.type("@");
      const picker = page.getByTestId("mention-picker");
      await picker.waitFor({ timeout: 20_000 });
      const sessionGroup = picker.locator('[data-testid="mention-group"][data-group="sessions"]');
      await sessionGroup.waitFor({ timeout: 20_000 });
      const sessionOption = sessionGroup
        .locator('[data-testid="mention-option"][data-kind="session"][data-availability="available"]')
        .filter({ hasText: SHARE_NAME })
        .first();
      await sessionOption.waitFor({ timeout: 20_000 });
      await sessionOption.click();
      await page.keyboard.insertText("@say 讨论这边收到了");
      await page.getByTestId("room-composer").first().getByTestId("room-send").click();

      const triggeredRun = await poll(async () => {
        return (
          context.requirementsFixture.collab
            .agentRuns()
            .find((run) => !runsBefore.has(run.id) && run.roomId === projectRoomId && run.sessionShare?.name === SHARE_NAME) ?? null
        );
      }, "session share run created");
      const completedRun = await poll(async () => {
        const current = context.requirementsFixture.collab.agentRuns().find((run) => run.id === triggeredRun.id);
        return current !== undefined && TERMINAL_RUN.has(current.status) ? current : null;
      }, "session share run terminal");
      if (completedRun.status !== "completed") {
        throw new Error(`共享会话任务未完成：${completedRun.status} ${completedRun.reasonCode ?? ""} ${completedRun.reason ?? ""}`);
      }

      const statusLine = page.locator(`[data-testid="run-status"][data-run-id="${completedRun.id}"][data-status="completed"]`);
      await statusLine.waitFor({ timeout: TIMEOUT_MS });
      await statusLine.getByRole("button").first().click();
      const threadMessages = page.getByTestId("thread-messages");
      await threadMessages.waitFor({ timeout: 20_000 });
      const agentReply = threadMessages.locator('[data-testid="room-message"][data-kind="agent"]').filter({ hasText: "讨论这边收到了" }).first();
      await agentReply.waitFor({ timeout: TIMEOUT_MS });
      await agentReply.locator("header").getByText(SHARE_NAME, { exact: false }).waitFor({ timeout: 10_000 });
      await capture(context, "bridge-03-room-mention-reply.png");

      // 回到会话 S：触发消息带「来自讨论」标签，这一回合带「回到讨论」标记。
      await page.goto(sessionUrl);
      await waitRounds(page, session.id, 2);
      const roomSource = page.getByTestId("user-message-room-source").first();
      await roomSource.waitFor({ timeout: TIMEOUT_MS });
      await roomSource.getByText("来自讨论", { exact: false }).waitFor({ timeout: 10_000 });
      const replyToRoom = page.getByTestId("turn-reply-to-room").first();
      await replyToRoom.waitFor({ timeout: TIMEOUT_MS });
      await replyToRoom.getByText("回到讨论", { exact: false }).waitFor({ timeout: 10_000 });
      await capture(context, "bridge-03b-session-room-source.png");

      // 4. 在会话里读讨论：输入框打 `@`，在「讨论」分组选项目默认讨论，接着写 `@call suduo_room_read` 并发送。
      const sessionInput = page.getByTestId("message-input");
      await sessionInput.waitFor({ timeout: TIMEOUT_MS });
      await sessionInput.click();
      await page.keyboard.type("@");
      const roomPaletteItem = page
        .getByTestId("palette-item")
        .filter({ has: page.getByTestId("palette-room").filter({ hasText: PROJECT_ROOM_NAME }) })
        .first();
      await roomPaletteItem.waitFor({ timeout: 20_000 });
      await roomPaletteItem.click();
      await page.keyboard.insertText(`@call suduo_room_read {"handle":"suduo://room/${projectRoomId}"}`);
      await page.getByTestId("send-message").click();
      await waitRounds(page, session.id, 3);
      await expandStepGroups(page);
      const roomReadTitle = page.locator(`[data-testid="room-read-title"][data-room-id="${projectRoomId}"]`).first();
      await roomReadTitle.waitFor({ timeout: TIMEOUT_MS });
      await roomReadTitle.getByText("读取了讨论", { exact: false }).waitFor({ timeout: 10_000 });
      const lastTurn = page.getByTestId("turn").last();
      await lastTurn.getByText("讨论这边收到了", { exact: false }).first().waitFor({ timeout: TIMEOUT_MS });
      await capture(context, "bridge-04-session-room-read.png");

      // 5. 分享回合：会话头「共享到…」→「分享回合到讨论…」，选一轮发布；讨论里看到卡片 → 展开看全文 → 撤回。
      await page.getByTestId("share-session").click();
      await page.getByTestId("share-rounds-to-room").click();
      const roundsDialog = page.getByTestId("share-rounds-dialog");
      await roundsDialog.waitFor({ timeout: 20_000 });
      const roundCheckboxes = roundsDialog.getByTestId("share-rounds-item");
      await roundCheckboxes.first().waitFor({ timeout: 20_000 });
      const totalRounds = await roundCheckboxes.count();
      // 默认全选：取消第 2 轮及之后，保留第 1 轮（`@say 你好` → `你好`）。
      for (let index = 1; index < totalRounds; index += 1) {
        await roundCheckboxes.nth(index).click();
      }
      await roundsDialog.getByTestId("share-rounds-next").click();
      await roundsDialog.waitFor({ state: "hidden", timeout: 20_000 });

      const cardDialog = page.getByTestId("share-card-dialog");
      await cardDialog.waitFor({ timeout: 20_000 });
      await cardDialog.getByTestId("share-card-preview").waitFor({ timeout: 20_000 });
      await cardDialog.locator(`[data-testid="share-card-room-select"][data-room-id="${projectRoomId}"]`).waitFor({ timeout: 20_000 });
      const cardBody = cardDialog.getByTestId("share-card-body");
      await cardBody.click();
      await page.keyboard.type("@");
      const cardMentionPicker = cardDialog.getByTestId("mention-picker");
      await cardMentionPicker.waitFor({ timeout: 20_000 });
      const teammateOption = cardMentionPicker
        .locator('[data-testid="mention-group"][data-group="people"] [data-testid="mention-option"][data-kind="user"]')
        .filter({ hasText: TEAMMATE_NAME })
        .first();
      await teammateOption.waitFor({ timeout: 20_000 });
      await teammateOption.click();
      await page.keyboard.insertText("分享第 1 轮结论");
      await cardDialog.getByTestId("share-card-publish").click();
      await cardDialog.waitFor({ state: "hidden", timeout: 20_000 });

      await openKeyPage(page, { name: "bridge-room-card", url: roomUrl, ready: "room-view" });
      const card = page.locator('[data-testid="room-share-card"][data-retracted="false"]').last();
      await card.waitFor({ timeout: TIMEOUT_MS });
      const cardId = await card.getAttribute("data-card-id");
      if (!cardId) throw new Error("分享卡片缺少 data-card-id");
      const cardMessage = page.locator('[data-testid="room-message"]').filter({ has: card }).last();
      await cardMessage.getByText(`@${TEAMMATE_NAME}`, { exact: false }).first().waitFor({ timeout: 20_000 });
      const cardMessageId = await cardMessage.getAttribute("data-message-id");
      if (!cardMessageId) throw new Error("分享卡片所在消息缺少 data-message-id");
      const fetchedCardMessage = await api<RoomMessageDto>(
        page,
        "GET",
        `/api/v2/rooms/${encodeURIComponent(projectRoomId)}/messages/${encodeURIComponent(cardMessageId)}`,
      );
      if (!fetchedCardMessage.mentions.some((mention) => mention.kind === "user" && mention.id === GATE_C_FIXTURE_IDS.userTeammate)) {
        throw new Error(`分享卡片消息的 mentions 未包含同事 @：${JSON.stringify(fetchedCardMessage.mentions)}`);
      }
      await card.scrollIntoViewIfNeeded();
      await card.getByTestId("room-share-card-toggle").click();
      const cardContent = card.getByTestId("room-share-card-content");
      await cardContent.waitFor({ timeout: 20_000 });
      await cardContent.getByText("@say 你好", { exact: true }).first().waitFor({ timeout: 20_000 });
      await cardContent.getByText("你好", { exact: true }).first().waitFor({ timeout: 20_000 });
      await capture(context, "bridge-05a-share-card-expanded.png");

      // 1440×900 下右下角悬浮的「讨论快捷入口」气泡（room-launcher）会盖住最底下一条分享卡片右下角的「撤回」按钮，
      // 用键盘焦点 + Enter 触发同一个按钮点击（不改产品代码，报告中另记该遮挡现象）。
      const retractButton = card.getByTestId("room-share-card-retract");
      await retractButton.focus();
      await page.keyboard.press("Enter");
      const confirmDialog = page.getByTestId("confirm-dialog");
      await confirmDialog.waitFor({ timeout: 10_000 });
      await confirmDialog.getByRole("button", { name: "确认撤回", exact: true }).click();
      await confirmDialog.waitFor({ state: "hidden", timeout: 10_000 });
      const retractedCard = page.locator(`[data-testid="room-share-card"][data-card-id="${cardId}"][data-retracted="true"]`);
      await retractedCard.waitFor({ timeout: 20_000 });
      await retractedCard.getByTestId("room-share-card-retracted-meta").waitFor({ timeout: 10_000 });
      await capture(context, "bridge-05b-share-card-retracted.png");

      // 6. 关闭共享：回到 S 点横幅上的「关闭共享」，横幅消失；讨论 @ 面板「会话」分组里不再有 S。
      await page.goto(sessionUrl);
      const activeBanner = page.getByTestId("session-share-banner");
      await activeBanner.waitFor({ timeout: TIMEOUT_MS });
      await activeBanner.getByTestId("session-share-banner-close").click();
      await activeBanner.waitFor({ state: "hidden", timeout: 20_000 });
      await capture(context, "bridge-06a-share-closed-banner.png");

      await openKeyPage(page, { name: "bridge-room-after-close", url: roomUrl, ready: "room-view" });
      const roomInputAfterClose = page.getByTestId("room-composer-input").first();
      await roomInputAfterClose.click();
      await page.keyboard.type("@");
      const pickerAfterClose = page.getByTestId("mention-picker");
      await pickerAfterClose.waitFor({ timeout: 20_000 });
      // 等「人」分组出现，确认候选加载完成，再断言「会话」分组里不再包含 S。
      await pickerAfterClose.locator('[data-testid="mention-group"][data-group="people"]').waitFor({ timeout: 20_000 });
      const leftover = await pickerAfterClose
        .locator('[data-testid="mention-group"][data-group="sessions"] [data-testid="mention-option"]')
        .filter({ hasText: SHARE_NAME })
        .count();
      if (leftover > 0) {
        throw new Error(`关闭共享后，讨论的 @ 面板「会话」分组里仍出现 ${SHARE_NAME}`);
      }
      await capture(context, "bridge-06b-room-mention-no-session.png");
    } finally {
      try {
        if (overrideApplied && previous !== null) {
          await api(page, "PUT", "/api/v1/settings/agents", {
            agents: [{ id: slot, binOverride: previous.binOverride, enabled: previous.enabled }],
          });
        }
      } finally {
        context.requirementsFixture.disableRoomSessionBridge();
      }
    }
  },
};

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

async function poll<T>(read: () => Promise<T | null>, label: string): Promise<T> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== null) return value;
    await delay(500);
  }
  throw new Error(`room-session-bridge: ${label} timed out`);
}

function waitRounds(page: Page, sessionId: string, count: number): Promise<unknown> {
  return poll(async () => {
    const rounds = (await api<{ items: Array<{ status: string }> }>(page, "GET", `/api/v1/sessions/${sessionId}/rounds`)).items;
    return rounds.length >= count && rounds.every((round) => round.status !== "running") ? rounds : null;
  }, `rounds of ${sessionId}`);
}
