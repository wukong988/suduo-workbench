/// <reference lib="dom" />
import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "playwright";
import type { AgentRunSummaryDto, ChangeProposalDto } from "@suduo/cloud-contracts";
import { REQUIRED_LARK_SCOPES } from "@suduo/client-contracts";
import { GATE_C_LARK } from "../lark-fixture.js";
import { GATE_C_FIXTURE_ME_NAME } from "../requirements-service-fixture.js";
import { auditUntranslatedText } from "../untranslated-audit.js";
import { openKeyPage } from "../visual-baseline.js";
import { capture, completeStartSessionDialog } from "./helpers.js";
import type { GateCStep, GateCStepContext } from "./types.js";

/** 等房间任务（真实 Codex 在讨论里只读执行一回合）结束。 */
const RUN_TIMEOUT_MS = 300_000;
/** 模型没把两条提案都提出来时，在同一个话题里再 @ 它几次。 */
const PROPOSE_ATTEMPTS = 3;
const TERMINAL_RUN = new Set(["completed", "failed", "stopped", "offline"]);

/** 改动提案要追加的那段文字（用户写的内容，英文冒烟里用英文）。 */
function appendText(context: GateCStepContext): string {
  return context.locale === "zh-CN" ? "gate-c：灰度方案已和设计确认" : "gate-c: rollout plan confirmed with design";
}

/**
 * 需求看板接入 Lark（X7，技术设计第五节「端到端」）：gate-c 不接真实的 Lark，本机服务经 `SUDUO_LARK_DEV_ENDPOINT`
 * 指到 gate-c 起的假 Lark（lark-fixture.ts），假云端（collab-fixture.ts）这时才打开外部看板与 Agent 登记。走一遍：
 * 1. 设置 › Lark：填应用 → 保存后直接用 Lark 登录（设备授权码，假 Lark 第一次轮询就发令牌）→ 显示已登录与账号。
 * 2. 项目设置 › Lark 看板：粘贴表链接 → 识别 → 字段对应（自动猜）→ 接入，核对存到团队服务器的配置与字段对应。
 * 3. 需求页切到 Lark 看板：卡片在对应的列里；点卡片看速览。
 * 4. 从这一行开工：开始会话对话框 → 会话头部写「LK-n 标题 · Lark」。
 * 5. 在这一行下建讨论，把本机的 Codex 共享进讨论，在输入框里 @ 它，请它用 `suduo_change_propose` 提两条改动提案
 *    （追加 Progress、删除另一行）。真实 Codex 在所有者本机只读执行（房间任务接收器 RoomAgentRunner），提案经本机校验后存到假云端。
 *    模型偶尔没提全：在同一个话题里换一句更直接的话再 @ 它（最多共 3 次）。
 * 6. 看的人「确认写入」追加的那条：以看的人本人的 Lark 身份写进假 Lark，卡片变成已写入，话题里有系统消息「X 确认写入了 Lark · Progress」，
 *    这一行的 SuDuo 动态里有「确认写入了 Lark · Progress」。
 * 7. 删除提案点「删除这一行」要先过二次确认（这里点取消，假 Lark 里那一行还在、没收到删除请求）。
 * 8. 在设置里退出 Lark 后再看这张删除提案卡：写入按钮换成「登录 Lark 后写入」。
 * 英文冒烟（`SUDUO_GATE_LOCALE=en`）走同一步，各页面做漏翻检查；假 Lark 里的中文演示数据登记在 `GATE_C_LARK_HUMAN_TEXTS`。
 * 放在最后：会让需求页记住 Lark 看板、在设置里留下 Lark 应用，之前的视觉基线与无障碍检查都不受影响。
 */
export const larkBoardStep: GateCStep = {
  id: "lark-board",
  async run(context) {
    const projectId = context.remoteProjectId;
    if (projectId === null) throw new Error("lark-board 需要 v2-user-path 建立的远程项目");
    // 0. 假云端声明 external_board_v1、收 Agent 登记（本机 Agent 每 30 秒重试登记，之后就登记上了）。
    context.requirementsFixture.enableExternalBoard();

    await signInToLark(context);
    await connectBoard(context, projectId);
    await openLarkBoard(context, projectId);
    await startSessionFromRow(context, projectId);
    const roomId = await createRoomOnRow(context, projectId);
    const { rootId, update, remove } = await askAgentToPropose(context, projectId, roomId);
    const threadUrl = `${context.origin}/p/${encodeURIComponent(projectId)}/rooms/${encodeURIComponent(roomId)}?thread=${encodeURIComponent(rootId)}`;
    await confirmUpdate(context, threadUrl, update);
    await deleteNeedsSecondConfirmation(context, threadUrl, remove);
    await activityShowsApplied(context, projectId);
    await signedOutViewerSeesSignIn(context, threadUrl, remove);
  },
};

// ---------- 1. 设置 › Lark：填应用、用 Lark 登录 ----------

async function signInToLark(context: GateCStepContext): Promise<void> {
  const page = context.page;
  const text = context.ui.lark;
  await openKeyPage(page, { name: "settings-lark", url: `${context.origin}/settings/lark`, ready: "lark-setup" });
  const setup = page.getByTestId("lark-setup");
  await setup.getByTestId("lark-site-lark").click();
  await setup.getByTestId("lark-app-id").fill(GATE_C_LARK.appId);
  await setup.getByTestId("lark-app-secret").fill(GATE_C_LARK.appSecret);
  await auditUntranslatedText(context, "lark-settings-setup", { mustCover: ["lark-setup", "lark-scopes"] });
  await setup.getByTestId("lark-app-save").click();

  // 保存后直接弹出登录（引导第 ③ 步）：授权码、倒计时、「打开 Lark 授权页」；假 Lark 第一次轮询就发令牌。
  const dialog = page.getByTestId("lark-login-dialog");
  await dialog.waitFor({ timeout: 20_000 });
  await dialog
    .locator('[data-testid="lark-login-result"][data-result="succeeded"]')
    .getByText(text.loginSucceeded(GATE_C_LARK.userName), { exact: true })
    .waitFor({ timeout: 60_000 });
  // 成功后停一会儿自动关闭。
  await dialog.waitFor({ state: "hidden", timeout: 10_000 });
  await page.getByTestId("lark-identity").getByText(GATE_C_LARK.userName, { exact: false }).waitFor({ timeout: 20_000 });
  await page.getByText(text.statusSignedIn, { exact: true }).first().waitFor();
  if (context.lark.fake.count("POST /oauth/v1/device_authorization") === 0) {
    throw new Error("界面显示已登录，但假 Lark 没收到设备授权请求（本机服务没有走 SUDUO_LARK_DEV_ENDPOINT？）");
  }
  // 授予了 SuDuo 要的全部权限：权限清单每一项都标「已授予」，没有标「缺少」的（不渲染状态时两者都数不到，不会空过）。
  const granted = await page.locator('[data-testid="lark-scopes"] [data-missing="false"]').count();
  const missing = await page.locator('[data-testid="lark-scopes"] [data-missing="true"]').count();
  if (granted !== REQUIRED_LARK_SCOPES.length || missing > 0) {
    throw new Error(`假 Lark 授予了全部权限，设置里却是 ${String(granted)} 项已授予、${String(missing)} 项缺少（应为 ${String(REQUIRED_LARK_SCOPES.length)} / 0）`);
  }
  await capture(context, "lark-01-settings-signed-in.png");
  await auditUntranslatedText(context, "lark-settings", { mustCover: ["lark-account", "lark-scopes", "lark-app"] });
}

// ---------- 2. 项目设置 › Lark 看板：识别 → 字段对应 → 接入 ----------

async function connectBoard(context: GateCStepContext, projectId: string): Promise<void> {
  const page = context.page;
  // 重新载入：前端重新做健康检查，才看到云端新声明的 external_board_v1（项目设置里出现「Lark 看板」）。
  await openKeyPage(page, {
    name: "requirements",
    url: `${context.origin}/p/${encodeURIComponent(projectId)}/requirements?view=board`,
    ready: "requirements-board",
  });
  await page.getByTestId("project-switcher").click();
  await page.getByRole("option", { name: context.ui.lark.manageProject }).click();
  const settings = page.getByTestId("project-settings-dialog");
  await settings.waitFor({ timeout: 20_000 });
  // 项目设置分页签（项目成员与角色 M2）：Lark 看板在「外部看板」页签里。
  await settings.locator('[data-testid="project-settings-tab"][data-tab="board"]').click();
  const section = settings.getByTestId("lark-board-setting");
  await section.waitFor({ timeout: 30_000 });
  await section.getByTestId("lark-board-connect").click();

  const dialog = page.getByTestId("lark-connect-dialog");
  await dialog.waitFor({ timeout: 20_000 });
  await dialog.getByTestId("lark-connect-url").fill(GATE_C_LARK.url);
  await dialog.getByTestId("lark-connect-inspect").click();
  await dialog.getByTestId("lark-connect-recognized").getByText(GATE_C_LARK.baseName, { exact: false }).waitFor({ timeout: 30_000 });
  const mapping = dialog.getByTestId("lark-connect-mapping");
  await mapping.waitFor({ timeout: 20_000 });
  // 自动猜的字段对应：标题 = 主字段，分列 = 名为 Stage 的单选，优先级 = Priority。
  for (const [slot, field] of [
    ["title", GATE_C_LARK.fields.title],
    ["column", GATE_C_LARK.fields.status],
    ["priority", GATE_C_LARK.fields.priority],
  ] as const) {
    const select = mapping.locator(`[data-testid="lark-map-select"][data-lark-slot="${slot}"]`);
    await select.getByText(field, { exact: true }).waitFor({ timeout: 10_000 }).catch(async () => {
      throw new Error(`字段对应「${slot}」应自动选 ${field}，实际为「${(await select.textContent()) ?? ""}」`);
    });
  }
  await dialog.getByTestId("lark-connect-preview").waitFor();
  await capture(context, "lark-02-connect-mapping.png");
  await auditUntranslatedText(context, "lark-connect", { mustCover: ["lark-connect-dialog", "lark-connect-mapping"] });
  // 接入后对话框关上（之后可能有「去看看」的提示消息）。
  await page.getByTestId("lark-connect-save").click();
  await dialog.waitFor({ state: "hidden", timeout: 20_000 });
  await section.getByTestId("lark-board-setting-table").getByText(GATE_C_LARK.tableName, { exact: false }).waitFor({ timeout: 20_000 });

  const board = context.requirementsFixture.collab.externalBoard();
  const expected = {
    title: "fldGateCTitle",
    column: "fldGateCStatus",
    priority: "fldGateCPriority",
    assignee: "fldGateCOwner",
    tags: ["fldGateCModule"],
    links: ["fldGateCDoc"],
    sections: ["fldGateCProgress", "fldGateCDecide"],
  };
  if (
    board === null ||
    board.baseToken !== GATE_C_LARK.baseToken ||
    board.tableId !== GATE_C_LARK.tableId ||
    board.viewId !== GATE_C_LARK.viewId ||
    board.site !== "lark" ||
    JSON.stringify({ ...board.fieldMapping, sections: [...board.fieldMapping.sections].sort() }) !==
      JSON.stringify({ ...expected, sections: [...expected.sections].sort() })
  ) {
    throw new Error(`团队服务器上的 Lark 看板配置不对：${JSON.stringify(board)}`);
  }
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden", timeout: 10_000 });
}

// ---------- 3. 需求页切到 Lark 看板，看速览 ----------

async function openLarkBoard(context: GateCStepContext, projectId: string): Promise<void> {
  const page = context.page;
  await openKeyPage(page, {
    name: "requirements",
    url: `${context.origin}/p/${encodeURIComponent(projectId)}/requirements?view=board`,
    ready: "board-source-switch",
  });
  await page.getByTestId("board-source-switch").getByRole("radio", { name: context.ui.lark.boardSourceLark, exact: true }).click();
  await page.getByTestId("lark-requirements-page").waitFor({ timeout: 30_000 });
  const column = page.getByTestId("lark-board").getByRole("region", { name: GATE_C_LARK.mainColumn, exact: true });
  const card = column.locator(`[data-testid="lark-card"][data-lark-record-id="${GATE_C_LARK.records.main}"]`);
  await card.waitFor({ timeout: 30_000 });
  await page.locator(`[data-testid="lark-card"][data-lark-record-id="${GATE_C_LARK.records.legacy}"]`).waitFor();
  await capture(context, "lark-03-board.png");
  await auditUntranslatedText(context, "lark-board", { mustCover: ["lark-requirements-page", "lark-board"] });

  await card.click();
  const peek = page.getByTestId("lark-peek");
  await peek.getByTestId("lark-record-title").getByText(GATE_C_LARK.titles.main, { exact: true }).waitFor({ timeout: 30_000 });
  await peek.getByTestId("lark-peek-start").waitFor();
  await capture(context, "lark-04-peek.png");
  await auditUntranslatedText(context, "lark-peek", { mustCover: ["lark-peek"] });
}

// ---------- 4. 从这一行开工：会话头部写 LK-n ----------

async function startSessionFromRow(context: GateCStepContext, projectId: string): Promise<void> {
  const page = context.page;
  await page.getByTestId("lark-peek").getByTestId("lark-peek-start").click();
  const sessionId = await completeStartSessionDialog(context);
  const item = context.requirementsFixture.collab.externalItems().find((candidate) => candidate.recordId === GATE_C_LARK.records.main);
  if (item === undefined || item.projectId !== projectId) {
    throw new Error("从 Lark 行开工后，团队服务器上没有这一行的外部条目（锚点）");
  }
  const chip = context.ui.lark.sessionChip(`LK-${String(item.number)}`, GATE_C_LARK.titles.main);
  await page.getByTestId("side-requirement-entry").getByText(chip, { exact: true }).waitFor({ timeout: 30_000 });
  console.info(`[lark-board] 从 Lark 行开工，进入 /sessions/${sessionId}（${chip}）`);
  await capture(context, "lark-05-session.png");
  await auditUntranslatedText(context, "lark-session", { mustCover: ["side-requirement-entry"] });
}

// ---------- 5. 在这一行下建讨论 ----------

async function createRoomOnRow(context: GateCStepContext, projectId: string): Promise<string> {
  const page = context.page;
  await openKeyPage(page, {
    name: "lark-peek",
    url: `${context.origin}/p/${encodeURIComponent(projectId)}/requirements?board=lark&lark=${GATE_C_LARK.records.main}`,
    ready: "lark-peek",
  });
  const peek = page.getByTestId("lark-peek");
  await peek.locator('[data-testid="lark-room-button"][data-mode="create"]').click();
  const form = page.getByTestId("create-lark-room-form");
  await form.waitFor({ timeout: 20_000 });
  await form.getByTestId("create-lark-room").click();
  await form.waitFor({ state: "hidden", timeout: 20_000 });
  // 建好后速览底部的按钮变成「进入讨论」，带上讨论 id。
  const enter = peek.locator('[data-testid="lark-room-button"][data-mode="enter"]');
  await enter.waitFor({ timeout: 30_000 });
  const roomId = await enter.getAttribute("data-room-id");
  if (roomId === null || roomId === "") throw new Error("在 Lark 行下建讨论后没拿到讨论 id");
  return roomId;
}

// ---------- 6. 讨论里 @ Codex，请它提两条改动提案 ----------

async function askAgentToPropose(
  context: GateCStepContext,
  projectId: string,
  roomId: string,
): Promise<{ rootId: string; update: ChangeProposalDto; remove: ChangeProposalDto }> {
  const page = context.page;
  const collab = context.requirementsFixture.collab;
  // 本机 Codex 登记上（外部看板打开后，本机 Agent 下一次重试登记就成功）。
  const agentId = await waitFor("本机 Codex 在团队服务器上登记", 120_000, async () => {
    const self = await api<{ status: string; agent: { id: string } | null }>(page, "GET", "/api/v2/agents/self");
    return self.status === "ready" && self.agent !== null ? self.agent.id : null;
  });
  await api(page, "POST", `/api/v2/rooms/${encodeURIComponent(roomId)}/shares`, { agentId, duration: "until_closed" });

  const roomUrl = `${context.origin}/p/${encodeURIComponent(projectId)}/rooms/${encodeURIComponent(roomId)}`;
  await openKeyPage(page, { name: "lark-room", url: roomUrl, ready: "room-view" });
  const input = page.getByTestId("room-composer-input").first();
  await input.click();
  await page.keyboard.type("@");
  // 选 @ 框里自己共享进来的 Codex（可用的 Agent）。
  await page.locator('[data-testid="mention-option"][data-kind="agent"][data-availability="available"]').first().click();
  const prompt = proposePrompt(context, ["update", "delete"]);
  await page.keyboard.insertText(prompt);
  await page.getByTestId("room-composer").first().getByTestId("room-send").click();

  const started = Date.now();
  const firstRun = await waitFor("讨论里的 @ 建出一条 Agent 任务", 30_000, async () =>
    collab.agentRuns().find((run) => run.roomId === roomId && run.agent.id === agentId) ?? null,
  );
  const rootId = firstRun.threadRootId;
  let runs: AgentRunSummaryDto[] = [firstRun];
  for (let attempt = 1; ; attempt += 1) {
    const done = await waitFor("房间任务（真实 Codex）结束", RUN_TIMEOUT_MS, async () => {
      const latest = collab.agentRuns().find((run) => run.id === runs.at(-1)!.id);
      return latest !== undefined && TERMINAL_RUN.has(latest.status) ? latest : null;
    });
    if (done.status === "offline") throw new Error(`Agent 任务没能派到本机（离线）：${done.reason ?? ""}`);
    const found = proposalsOf(collab.changeProposals(), runs.map((run) => run.id));
    if (found.update !== null && found.remove !== null) {
      console.info(`[lark-board] 第 ${String(attempt)} 次 @ 后两条提案都有了（${String(Math.round((Date.now() - started) / 1000))} 秒）`);
      await capture(context, "lark-06-room-run.png");
      return { rootId, update: found.update, remove: found.remove };
    }
    if (attempt >= PROPOSE_ATTEMPTS) {
      throw new Error(
        `@ 了 ${String(attempt)} 次，Codex 没把两条改动提案都提出来（最后一次任务：${done.status} ${done.reasonCode ?? ""} ${done.summary ?? ""}）；` +
          `现有提案：${JSON.stringify(collab.changeProposals().map((proposal) => [proposal.operation, proposal.recordId, proposal.fields.map((field) => field.name)]))}`,
      );
    }
    // 在同一个话题里再 @ 它一次，只要缺的那条（经本机接口发，带上 @）。
    const missing = [...(found.update === null ? (["update"] as const) : []), ...(found.remove === null ? (["delete"] as const) : [])];
    const before = new Set(collab.agentRuns().map((run) => run.id));
    await api(page, "POST", `/api/v2/rooms/${encodeURIComponent(roomId)}/messages`, {
      clientId: `gate-c-lark-retry-${String(attempt)}-${String(Date.now())}`,
      body: proposePrompt(context, missing, true),
      mentions: [{ kind: "agent", id: agentId }],
      threadRootId: rootId,
    });
    const next = await waitFor("再 @ 一次建出新任务", 30_000, async () =>
      collab.agentRuns().find((run) => !before.has(run.id) && run.roomId === roomId) ?? null,
    );
    runs = [...runs, next];
  }
}

/** 发给 Codex 的话（@ 之后的部分）：要它按顺序调用 suduo_change_propose。重试时只列缺的那几条。 */
function proposePrompt(context: GateCStepContext, operations: readonly ("update" | "delete")[], retry = false): string {
  const { fields, records } = GATE_C_LARK;
  const update = `{"operation": "update", "fields": {"${fields.progress}": {"append": "${appendText(context)}"}}}`;
  const remove = `{"operation": "delete", "record_id": "${records.legacy}"}`;
  const zh = context.locale === "zh-CN";
  const head = zh
    ? retry
      ? "上一轮没有把改动提案提全。现在直接调用 suduo_change_propose，不要回答别的："
      : "这是 SuDuo 改动提案的验收测试。请严格按顺序调用 suduo_change_propose，每条各调用一次，不要读写文件、不要运行命令、不要做别的事："
    : retry
      ? "Not all change proposals were made last time. Call suduo_change_propose now and nothing else:"
      : "This is an acceptance test for SuDuo change proposals. Call suduo_change_propose exactly once for each item below, in order. Do not read or write files, run commands, or do anything else:";
  const items = operations.map((operation, index) => {
    const number = `${String(index + 1)}. `;
    if (operation === "delete") return `${number}${zh ? "参数" : "Arguments"} ${remove}`;
    return zh ? `${number}参数 ${update}（改这个讨论所属的那一行）` : `${number}Arguments ${update} (the row this discussion belongs to)`;
  });
  const tail = zh
    ? "这个工具在 SuDuo 的 MCP 服务（suduo）里，你的工具列表里名字可能带 suduo 前缀。都提完后用一句话说明。"
    : "The tool is in SuDuo's MCP server (suduo); its name in your tool list may have a suduo prefix. When done, reply with one sentence in English.";
  return [head, ...items, tail].join("\n");
}

/** 这几次任务里的两条提案：追加 Progress 的那条（改讨论所属的那一行）与删除另一行的那条。 */
function proposalsOf(all: readonly ChangeProposalDto[], runIds: readonly string[]): { update: ChangeProposalDto | null; remove: ChangeProposalDto | null } {
  const mine = all.filter((proposal) => runIds.includes(proposal.runId));
  return {
    update:
      mine.find(
        (proposal) =>
          proposal.operation === "update" &&
          proposal.recordId === GATE_C_LARK.records.main &&
          proposal.fields.some((field) => field.name === GATE_C_LARK.fields.progress && field.mode === "append"),
      ) ?? null,
    remove: mine.find((proposal) => proposal.operation === "delete" && proposal.recordId === GATE_C_LARK.records.legacy) ?? null,
  };
}

// ---------- 7. 确认写入：已写入、系统消息、假 Lark 里的内容 ----------

async function confirmUpdate(context: GateCStepContext, threadUrl: string, update: ChangeProposalDto): Promise<void> {
  const page = context.page;
  const text = context.ui.lark;
  await openKeyPage(page, { name: "lark-thread", url: threadUrl, ready: "thread-messages" });
  const card = page.locator(`[data-testid="change-proposal-card"][data-proposal-id="${update.id}"]`);
  await card.waitFor({ timeout: 30_000 });
  await card.getByTestId("proposal-status").getByText(text.proposalStatus.pending, { exact: true }).waitFor();
  if (!((await card.getByTestId("proposal-value").textContent()) ?? "").includes(appendText(context))) {
    throw new Error("改动提案卡上没有要追加的内容");
  }
  await card.scrollIntoViewIfNeeded();
  await capture(context, "lark-07-proposals.png");
  await auditUntranslatedText(context, "lark-proposals", { allowed: await aiAndUserTexts(context), mustCover: ["change-proposal-card", "thread-messages"] });

  await card.getByTestId("proposal-apply").click();
  await page.locator(`[data-testid="change-proposal-card"][data-proposal-id="${update.id}"][data-status="applied"]`).waitFor({ timeout: 60_000 });
  await card.getByTestId("proposal-status").getByText(text.proposalStatus.applied, { exact: true }).waitFor();
  await card.getByTestId("proposal-outcome").getByText(GATE_C_LARK.userName, { exact: false }).waitFor();
  // 话题里的系统消息「Gate C 用户 确认写入了 Lark · Progress」（作者是点按的人，按看的人的语言渲染）。
  const system = text.systemApplied(GATE_C_FIXTURE_ME_NAME, [GATE_C_LARK.fields.progress]);
  await page.getByTestId("thread-messages").locator('[data-testid="room-message"][data-kind="system"]').getByText(system, { exact: true }).waitFor({ timeout: 30_000 });
  // 假 Lark 里那一行的 Progress：原来的内容后面另起一行接上追加的那段。
  const progress = JSON.stringify(context.lark.recordFields(GATE_C_LARK.records.main)?.[GATE_C_LARK.fields.progress] ?? null);
  if (!progress.includes(appendText(context))) throw new Error(`确认写入后假 Lark 里的 Progress 没有追加的内容：${progress}`);
  const decision = context.requirementsFixture.collab.changeProposals().find((proposal) => proposal.id === update.id)?.decisions.at(-1);
  if (decision?.decision !== "applied" || decision.larkUser?.name !== GATE_C_LARK.userName) {
    throw new Error(`提案的决定记录应是以 ${GATE_C_LARK.userName} 的 Lark 身份写入：${JSON.stringify(decision)}`);
  }
  await card.scrollIntoViewIfNeeded();
  await capture(context, "lark-08-applied.png");
  await auditUntranslatedText(context, "lark-proposal-applied", { allowed: await aiAndUserTexts(context), mustCover: ["change-proposal-card", "thread-messages"] });
}

// ---------- 8. 删除提案要二次确认 ----------

async function deleteNeedsSecondConfirmation(context: GateCStepContext, threadUrl: string, remove: ChangeProposalDto): Promise<void> {
  const page = context.page;
  const text = context.ui.lark;
  await openKeyPage(page, { name: "lark-thread", url: threadUrl, ready: "thread-messages" });
  const card = page.locator(`[data-testid="change-proposal-card"][data-proposal-id="${remove.id}"]`);
  await card.waitFor({ timeout: 30_000 });
  // 删的是别的行：以看的人本人的身份读到这一行现在的标题。
  await card.getByTestId("proposal-other-row").getByText(GATE_C_LARK.titles.legacy, { exact: false }).waitFor({ timeout: 30_000 });
  await card.getByTestId("proposal-delete-note").waitFor();
  await card.getByTestId("proposal-apply").click();
  const confirm = page.getByTestId("confirm-dialog");
  await confirm.getByRole("heading", { name: text.confirmDeleteTitle, exact: true }).waitFor({ timeout: 10_000 });
  await capture(context, "lark-09-delete-confirm.png");
  await auditUntranslatedText(context, "lark-delete-confirm", { allowed: await aiAndUserTexts(context), mustCover: ["confirm-dialog"] });
  await confirm.getByRole("button", { name: text.dialogCancel, exact: true }).click();
  await confirm.waitFor({ state: "hidden", timeout: 10_000 });
  await page.locator(`[data-testid="change-proposal-card"][data-proposal-id="${remove.id}"][data-status="pending"]`).waitFor();
  const deletes = context.lark.fake.requests.filter((request) => request.method === "DELETE").length;
  if (deletes > 0 || context.lark.recordFields(GATE_C_LARK.records.legacy) === null) {
    throw new Error("删除提案在二次确认里点了取消，假 Lark 却收到了删除请求");
  }
}

// ---------- 9. 这一行的 SuDuo 动态 ----------

async function activityShowsApplied(context: GateCStepContext, projectId: string): Promise<void> {
  const page = context.page;
  await openKeyPage(page, {
    name: "lark-detail",
    url: `${context.origin}/p/${encodeURIComponent(projectId)}/requirements/lark/${GATE_C_LARK.records.main}`,
    ready: "lark-detail",
  });
  const entry = page.getByTestId("lark-activity").locator('[data-testid="lark-activity-entry"][data-action="change_proposal.applied"]');
  await entry.getByText(context.ui.lark.activityApplied(GATE_C_LARK.fields.progress), { exact: true }).waitFor({ timeout: 30_000 });
  await capture(context, "lark-10-activity.png");
  await auditUntranslatedText(context, "lark-detail", { allowed: await aiAndUserTexts(context), mustCover: ["lark-detail", "lark-activity"] });
}

// ---------- 10. 没登录 Lark 的人看提案卡 ----------

async function signedOutViewerSeesSignIn(context: GateCStepContext, threadUrl: string, remove: ChangeProposalDto): Promise<void> {
  const page = context.page;
  const text = context.ui.lark;
  await openKeyPage(page, { name: "settings-lark", url: `${context.origin}/settings/lark`, ready: "lark-account" });
  await page.getByTestId("lark-sign-out").click();
  await page.getByTestId("confirm-dialog").getByRole("button", { name: text.signOutConfirm, exact: true }).click();
  await page.getByTestId("lark-sign-in").waitFor({ timeout: 20_000 });
  await page.getByText(text.statusSignedOut, { exact: true }).first().waitFor();

  await openKeyPage(page, { name: "lark-thread", url: threadUrl, ready: "thread-messages" });
  const card = page.locator(`[data-testid="change-proposal-card"][data-proposal-id="${remove.id}"]`);
  await card.waitFor({ timeout: 30_000 });
  await card
    .locator('[data-testid="proposal-gate"][data-gate="login"]')
    .getByText(text.proposalSignIn, { exact: true })
    .waitFor({ timeout: 20_000 });
  if ((await card.getByTestId("proposal-apply").count()) > 0) throw new Error("没登录 Lark 时提案卡上不该再有「确认写入」");
  await card.scrollIntoViewIfNeeded();
  await capture(context, "lark-11-signed-out-viewer.png");
  await auditUntranslatedText(context, "lark-proposal-signed-out", { allowed: await aiAndUserTexts(context), mustCover: ["change-proposal-card"] });
}

// ---------- 工具 ----------

/** 这一步里人写（发给 Agent 的话、要追加的内容）与 AI 写（回答、任务摘要）的文字：英文漏翻检查原样放过。 */
async function aiAndUserTexts(context: GateCStepContext): Promise<string[]> {
  const collab = context.requirementsFixture.collab;
  return [
    appendText(context),
    ...collab.externalRoomMessages().filter((message) => message.authorKind !== "system").map((message) => message.body),
    ...collab.agentRuns().flatMap((run) => (run.summary === null ? [] : [run.summary])),
    ...collab.changeProposals().flatMap((proposal) => [proposal.title, ...proposal.fields.map((field) => field.text)]),
  ];
}

async function waitFor<T>(what: string, timeoutMs: number, check: () => Promise<T | null>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== null) return value;
    await delay(500);
  }
  throw new Error(`等不到：${what}（${String(timeoutMs / 1000)} 秒）`);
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
