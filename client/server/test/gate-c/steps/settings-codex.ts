import type { Response } from "playwright";
import { capture, openSection } from "./helpers.js";
import type { GateCStep } from "./types.js";

/**
 * 设置页里依赖 Codex 的部分：AI Agent › Codex 详情页（A1 起「模型服务」并在它的「接入」里，A2 起是两种接入方式二选一）、Skills、诊断。
 *
 * 最关键的一条是 **Codex 的配置提醒真的能被看见**——它同时端到端验收 pr3 建的全局状态投影链路：
 * codex 发出无 `threadId` 的 `configWarning` → 白名单判定 → 内存投影 →
 * `/api/v1/codex/status` 推送 → Codex 详情页「接入」里的提醒横幅 + 「AI Agent」导航提示点。
 *
 * 告警来源必须是**确定性的**：Codex 0.159 起配置里有它不认识的键，每次启动都会发 configWarning。
 * `scripts/gate-c-vm.sh` 给 gate-c 的 CODEX_HOME 顶层加了 `suduo_gate_c_probe = true`；
 * 在别的 gate-c 主机上，Linux 没装 bubblewrap 时 Codex 也会发（「could not find bubblewrap on PATH」）。
 */
export const settingsCodexStep: GateCStep = {
  id: "settings-codex",
  async run(context) {
    const page = context.page;
    const nav = page.getByRole("navigation", { name: "设置分组" });
    // 不能用 networkidle：SSE 长连接常驻，网络永远不空闲。旧地址 /settings/model 跳到 Codex 详情页（A1）。
    await page.goto(context.origin + "/settings/model", { waitUntil: "domcontentloaded" });
    await page.getByTestId("settings-page").waitFor();
    await page.waitForURL((url) => url.pathname === "/settings/agents/codex", { timeout: 20_000 });
    await page.getByRole("heading", { level: 2, name: "Codex", exact: true }).waitFor();
    const access = page.getByTestId("codex-access");
    await access.waitFor({ timeout: 30_000 });
    await access.getByRole("heading", { level: 3, name: "接入", exact: true }).waitFor();

    // 1. 配置提醒经推送到达界面（横幅），分组导航亮起提示点
    const warning = page.getByTestId("model-config-warning");
    await warning.waitFor({ timeout: 30_000 }).catch((error: unknown) => {
      throw new Error(
        "等不到 Codex 的配置提醒：gate-c 的 CODEX_HOME 需要能确定性触发它——在 config.toml 顶层加一个 Codex 不认识的键" +
          "（如 suduo_gate_c_probe = true；scripts/gate-c-vm.sh 会自动加），或在没装 bubblewrap 的 Linux 上跑。原始错误：" +
          String(error),
      );
    });
    const warningText = (await warning.textContent()) ?? "";
    if (!warningText.includes("Codex 对当前配置有提醒")) {
      throw new Error(`Codex 详情页的「接入」应显示 Codex 的配置提醒，实际：${warningText}`);
    }
    const agentsLink = nav.getByRole("link", { name: /^AI Agent/ });
    // 提示点要等 Codex 的登录状态读回来（每次读起一个临时 app-server，虚拟机里要几秒），横幅可能先到：等它亮，不只读一次。
    const lit = await agentsLink
      .filter({ hasText: /需要留意|有问题/ })
      .waitFor({ timeout: 30_000 })
      .then(() => true, () => false);
    if (!lit) {
      throw new Error(`有配置提醒时「AI Agent」分组应有提示点，实际：${(await agentsLink.textContent()) ?? ""}`);
    }

    // 2. 接入两种方式二选一（A2，需求 4.4）：只看、不切换（切换会改这台机器的接入设置）。
    //    不管选了哪种，界面上都不出现 Key 明文（R4：只显示后 4 位的掩码）；不用「中转站」一词（ADR-0018 第 5 条）。
    const mode = access.getByTestId("access-mode");
    await mode.waitFor();
    await access.getByTestId("access-mode-agent").waitFor();
    await access.getByTestId("access-mode-suduo-key").waitFor();
    const selected = await mode.getAttribute("data-access");
    if (selected === "suduo_key") {
      const maskedText = (await access.getByTestId("access-key-masked").textContent()) ?? "";
      if (!maskedText.includes("••••") && !maskedText.includes("还没填")) {
        throw new Error(`SuDuo 保管的 Key 必须只显示掩码，实际：${maskedText}`);
      }
    } else if (selected === "agent") {
      // 用 Codex 自己的登录：ChatGPT 账号这一行在。
      await access.getByTestId("model-chatgpt").waitFor();
    } else {
      throw new Error(`「接入方式」应是 agent 或 suduo_key，实际：${String(selected)}`);
    }
    await access.getByTestId("access-source").waitFor();
    const accessText = (await access.textContent()) ?? "";
    if (/sk-[A-Za-z0-9_-]{12,}/.test(accessText)) {
      throw new Error("界面上出现了未脱敏的 Key 明文，违反 R4");
    }
    if (accessText.includes("中转站")) {
      throw new Error("「接入」里不该出现「中转站」一词（ADR-0018 第 5 条）");
    }
    if (!accessText.includes("只在 SuDuo 启动的会话里使用，不改你终端里的配置")) {
      throw new Error("「接入」应说明 SuDuo 保管的 Key 只用于 SuDuo 启动的会话");
    }
    // 0.11.0 写进 ~/.codex 的遗留（gate-c 的 CODEX_HOME 可能就是 0.11.0 写过的）：有就要给三个选择，不点。
    const legacy = access.getByTestId("codex-legacy-notice");
    if ((await legacy.count()) > 0) {
      await legacy.getByTestId("codex-legacy-refill").waitFor();
      await legacy.getByTestId("codex-legacy-restore").waitFor();
      await legacy.getByTestId("codex-legacy-dismiss").waitFor();
    }
    await capture(context, "11-settings-model.png");

    // 2b. Codex 详情页的其余几块：状态、Codex 的权限表、诊断里 Codex 的两项、「直接编辑配置文件」（从「关于」挪来，不点）
    await page.getByTestId("agent-detail-status").waitFor({ timeout: 30_000 });
    const permission = page.getByTestId("agent-permission-table");
    if ((await permission.getAttribute("data-profile")) !== "codex") {
      throw new Error(`Codex 详情页的权限表应按 Codex 说明，实际：${String(await permission.getAttribute("data-profile"))}`);
    }
    await page.locator('[data-testid="agent-health-item"][data-key="codex"]').waitFor({ timeout: 60_000 });
    await page.getByTestId("settings-open-config-file").waitFor();
    // 「模型」块（A4，需求 4.3）：Codex 也有，列表来自 Codex 自己（model/list）；只看、不改默认。
    const modelBlock = page.getByTestId("agent-model-block");
    await modelBlock.waitFor({ timeout: 30_000 });
    await modelBlock.getByTestId("agent-default-model").waitFor({ timeout: 60_000 });

    // 3. Skills 与 MCP 各有分组（能力层 C1-4 起导航名为「…（Codex 自带）」，SuDuo 托管的在「我的能力」）
    await nav.getByRole("link", { name: /^Skills（Codex 自带）/ }).click();
    await page.getByRole("switch", { name: "使用个人 Skills 目录" }).waitFor();
    await nav.getByRole("link", { name: /^MCP（Codex 自带）/ }).click();
    await page.getByTestId("mcp-panel").waitFor({ timeout: 30_000 });

    // 4. 诊断：每项给出确定结论；MCP 一项必须读到列表（不接受「没能完成检查」）
    //    直接打开诊断页，并记下界面这次拿到的自检结果（第 5 条按同一份对照；另发一次自检的结果可能不同，
    //    比如虚拟机连中转站时通时不通，2026-10-12 误报过一次）。
    let shownDoctor: Promise<{ checks: Array<{ status: string; remediation?: string | null }> }> | null = null;
    const onResponse = (response: Response): void => {
      if (new URL(response.url()).pathname === "/api/v1/doctor" && response.request().method() === "GET") {
        shownDoctor = response.json() as Promise<{ checks: Array<{ status: string; remediation?: string | null }> }>;
      }
    };
    page.on("response", onResponse);
    await page.goto(context.origin + "/settings/diagnostics", { waitUntil: "domcontentloaded" });
    const health = page.getByRole("list", { name: "健康检查" });
    await health.waitFor();
    // 异步读取，首帧必然是「检查中」——等它落定再断言，而不是把断言放宽。
    const mcpItem = health.locator('[data-testid="health-item"][data-key="mcp"]:not([data-status="checking"])');
    await mcpItem.waitFor({ timeout: 60_000 });
    if ((await mcpItem.getAttribute("data-status")) === "unknown") {
      throw new Error(`诊断里的 MCP 一项应读到服务器列表，实际：${(await mcpItem.textContent()) ?? ""}`);
    }
    await health.locator('[data-testid="health-item"][data-key="model"]:not([data-status="checking"])').waitFor({ timeout: 60_000 });

    // 5. 自检的处理建议必须透出——团队成员卡住时最需要这个。界面上「处理建议」的条数必须等于
    //    自检结果里「没通过且带处理建议」的项数（有就不能漏）。Codex 0.143 时 installation / updates
    //    两项在 pnpm 工作区里必失败并带建议；0.159 起它们认得 pnpm 安装、通常是 ok，所以按实际结果对照。
    await page.getByTestId("settings-doctor-checks").waitFor({ timeout: 60_000 });
    page.off("response", onResponse);
    const body = await (shownDoctor ?? page.evaluate(async () => (await fetch("/api/v1/doctor")).json() as Promise<{ checks: Array<{ status: string; remediation?: string | null }> }>));
    const expectedRemediations = body.checks.filter(
      (check) => check.status !== "pass" && typeof check.remediation === "string" && check.remediation !== "",
    ).length;
    const remediationCount = await page.getByTestId("doctor-remediation").count();
    if (remediationCount !== expectedRemediations) {
      throw new Error(`自检里有 ${String(expectedRemediations)} 项带处理建议，界面只透出了 ${String(remediationCount)} 条`);
    }
    await capture(context, "12-settings-doctor.png");

    // 回需求页，避免影响后续步骤的路由上下文
    await openSection(page, "需求");
    await page.getByTestId("requirements-board").waitFor({ timeout: 20_000 });
  },
};
