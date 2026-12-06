---
id: suduo-agent-upgrade-001
title: Agent 版本检查与一键升级：发现新版本就提醒，用户点一下用官方命令升级，新会话立即用上
doc_type: requirement
status: delivering
created: 2026-12-06
---

# Agent 版本检查与一键升级 需求设计

> 一句话：SuDuo 定期检查本机各家 Agent 有没有新版本，有就提醒；用户点「升级」，SuDuo 运行这家 Agent 官方的升级命令，升级后自动重新检测并刷新模型列表，新开的会话直接用新版；可选开启自动升级。Gemini CLI 官方已停用，从 SuDuo 里拿掉 ｜ 最后更新：2026-12-06
>
> **状态（frontmatter `status`）**：`drafting` 起草 → `planning` 规划 → `delivering` 交付中 → `delivered` 已交付；另有 `deferred` 暂缓 / `cancelled` 取消。由 Claude 手动维护。
>
> 技术设计：[Agent版本检查与一键升级-技术设计](../03_开发计划/Agent版本检查与一键升级-技术设计.md)。决策：[ADR-0035](../06_决策记录/ADR-0035-用户点了才替他运行Agent官方升级命令-不下载替换不提权.md)；相关：[ADR-0016](../06_决策记录/ADR-0016-AI账号凭据边界-只驱动官方CLI由用户自行登录.md)（只驱动官方、未修改的 CLI）、[ADR-0007](../06_决策记录/ADR-0007-Codex升级到0.159.2-配置按官方指引.md)（Codex 随 SuDuo 捆绑锁定版本）、[ADR-0004](../06_决策记录/ADR-0004-人机协作系统的一致性边界.md)。

---

## 需求描述

用户在开工对话框里选不到 Fable 5.2。原因是本机 Claude Code 还停在 2.1.284（2026-09-29 安装），这个版本还不认识 Fable 5.2。SuDuo 的模型下拉框完全来自 Agent 自己报的列表（`supportedModels()`，见 `client/server/src/application/agents/agent-models.ts`），所以 Agent 不升级，新模型就出不来。

现状：
- SuDuo 只读本机 Agent 的版本，配置表里写了最低版本才提示「版本过低」。各家目前都没写（`minVersion: null`），所以老版本不会有任何提醒；
- Agent 详情页只给「复制安装命令」，界面原话是「SuDuo 不代装，也不替换你自己装的版本」；
- Claude 的模型列表要等开过一个会话才刷新（`agent-models.json` 缓存）；
- 实测（2026-12-06）：本机 `~/.claude.json` 里是 `"autoUpdates": false`，所以 Claude Code 也不会自己更新；官方最新版是 2.1.337（stable 渠道是 2.1.332）。

本需求要做到：
1. **发现新版本**：SuDuo 知道每家 Agent 的最新版本，比本机新就提醒；
2. **手动一键升级**：用户点「升级」，SuDuo 运行这家 Agent 官方的升级命令，界面能看到进度和结果；
3. **升级后直接生效**：不用重启 SuDuo，新开的会话就是新版，模型列表也马上刷新；
4. **可选自动升级**：用户可以对某家 Agent 打开自动升级，默认关闭。

另外，Gemini CLI 官方已停用，从 SuDuo 里拿掉。

---

## 原话（verbatim）

> 为什么我现在suduo不能选择fable 5.2？是需要操作什么吗？

> suduo带这种更新的能力吗？

> 提醒之后，是否可以具备可以手动更新并且直接生效的能力？

> 所有都做，另外写在 gemini cli 现在官方已经停用了，只有agy cli可以用了

> geimini cli 直接拿掉不要了。开始推进

「所有都做」回答的是 Claude 上一轮提的三个待定项，三项都取「全做」：
- 范围：所有有官方升级途径的 Agent 都做，不只 Claude Code；
- 检查时机：打开设置时检查，后台也定期检查；
- 自动升级：做「自动升级」开关。

之后的三个待定项：Gemini CLI 直接拿掉，是用户原话；补 ADR、后台每天检查一次，是用户说「开始推进」后按 Claude 的推荐定的。

---

## 范围

### 纳入的 Agent

| Agent | 最新版本从哪里查（2026-12-06 实测） | 升级命令 | 说明 |
|---|---|---|---|
| Claude Code | `https://downloads.claude.ai/claude-code-releases/latest`，和官方安装脚本用的是同一处；用户设了 stable 渠道就查 `/stable` | `claude update` | 由它自己判断是怎么装的（官方安装器或 npm），Homebrew 等其他装法它会提示怎么升级 |
| Antigravity CLI（agy） | 没找到公开的版本接口 | `agy update` | 它自己就会定期检查更新；SuDuo 不显示「有新版本」，只给「检查并升级」按钮 |
| GitHub Copilot CLI | npm 仓库 `@github/copilot` | `npm install -g @github/copilot@latest`，用装它的那个 npm 运行 | |
| OpenCode | npm 仓库 `opencode-ai` | `opencode upgrade` | 由它自己判断是怎么装的 |
| Qwen Code | npm 仓库 `@qwen-code/qwen-code` | `npm install -g @qwen-code/qwen-code@latest`，用装它的那个 npm 运行 | |
| Cursor CLI | 没找到公开的版本接口 | `cursor-agent update` | 本机没装，没实测；和 agy 一样只给「检查并升级」 |

**不纳入**：
- **Codex**：随 SuDuo 捆绑并锁定版本（ADR-0007），跟着 SuDuo 发版升级；
- **Kimi Code**：安装方式还没核实（配置表里也没有安装命令），这期不做；
- **Gemini CLI**：官方已停用，从 SuDuo 里拿掉，见下一节。

### 拿掉 Gemini CLI

Google 在 2026 年 5 月宣布 Gemini CLI 迁移到 Antigravity CLI（agy）。2026-06-18 起，个人用户不能再用 Gemini CLI，只能改用 Antigravity CLI。

SuDuo 的处理（用户定：直接拿掉）：
- 从 Agent 配置表里删掉 Gemini CLI，设置、开工对话框、分工、讨论共享里都不再出现；
- 只为它做的「目录信任」检查（`/api/v1/agents/:id/folder-trust`）一并删掉；
- 以前用 Gemini CLI 开的会话：记录照常能看，名字仍显示「Gemini CLI」，但不能再继续对话，提示和其他「这家 Agent 用不了」的情况一样；
- 不影响语音输入：语音输入用的是 Gemini 的 API 做转写，不是 Gemini CLI，不动。

---

## 业务规则

### 发现新版本

- **R1 检查时机**：打开「设置 → Agent」时检查一次；SuDuo 运行期间后台每天检查一次。只检查本机已经装了的 Agent。
- **R2 最新版本从哪里来**：见上表。查不到（没有公开接口、断网）就当作「不知道」：不提示「有新版本」，也不算出错。只要这家 Agent 有升级命令，「检查并升级」按钮照样提供，升级命令自己会去查有没有新版本。
- **R3 提醒的位置**：
  - Agent 列表和详情页：版本旁边显示「有新版本 x.y.z」，旁边是「升级」按钮；
  - 开工对话框：选中的 Agent 有新版本时，在 Agent 选择框下面显示一行小字，带「升级」入口。只提示，不挡开工。
- **R4 不打扰**：后台检查到新版本只改界面上的标记，不弹通知。

### 手动升级

- **R5 怎么升级**：用户点「升级」后，SuDuo 在本机运行这家 Agent 官方的升级命令（见上表），自己不下载文件、不替换二进制，这样用的仍是「官方、未修改的 CLI」（ADR-0016 第 1 条）。
- **R6 按安装方式选命令**：有自带升级命令的（Claude Code、agy、OpenCode、Cursor）一律用它自带的，怎么装的由它自己判断。npm 包（Copilot、Qwen）由 SuDuo 顺着可执行文件找到它所在的 npm 全局目录，用同一个目录里的 npm 升级。找不到就不自动运行，退回「复制升级命令」，让用户自己在终端里跑。
- **R7 过程可见**：升级时界面实时显示命令输出。结束后显示成功（旧版本 → 新版本）或失败（原样给出输出）。失败不影响原来的版本，也不会自动重试。
- **R8 需要管理员权限的情况**：比如 npm 全局目录需要 sudo 才能写，SuDuo 不提权，直接说明原因，并给出可以复制到终端里自己跑的命令。
- **R9 同一家 Agent 正在升级时**：按钮显示「升级中」，再点只是打开进度。这只是界面状态，不是拒绝式守卫：重复运行官方升级命令，最坏也就是多跑一次，用户能自己恢复（ADR-0004）。

### 升级后直接生效

- **R10 新会话直接用新版**：SuDuo 每次开会话都会按可执行文件名重新查找并启动 Agent 进程，所以升级完新开的会话就是新版，不用重启 SuDuo。
- **R11 自动重新检测**：升级成功后，SuDuo 自动重新检测这家 Agent 的版本和登录状态，界面马上显示新版本。
- **R12 模型列表马上刷新**：Claude Code 升级成功后，SuDuo 主动启动一次 Claude，不发消息、不花额度，只问它有哪些模型（`supportedModels()`），然后更新模型缓存，开工对话框的模型下拉框立刻就有新模型。ACP 各家要真开一个会话才拿得到模型列表，会在它自己的历史里留一条记录，所以不主动探测；模型块上标「升级前的列表，下次开工后更新」。
- **R13 正在运行的会话**：不打断，这些会话继续用旧进程。升级结果里写明「还有 N 个会话在用旧版本的进程，进程结束后（空闲回收或重启 SuDuo）再开就是新版」，不在每个会话上单独打标记。

### 自动升级

- **R14 开关**：每家 Agent 都有一个「自动升级」开关，默认关闭。只有能查到最新版本的 Agent 才有这个开关（Claude Code、Copilot、OpenCode、Qwen）。
- **R15 什么时候升级**：开关打开后，后台检查发现新版本时，只要这家 Agent **当前没有运行中的进程**，就按 R5–R8 自动升级。有运行中的进程，就等下次检查时再看。
- **R16 告知结果**：自动升级成功或失败都记在 Agent 详情页（时间、旧版本 → 新版本、失败原因）。失败时界面上给一个标记，不弹窗；同一个版本失败过，就不再自动重试。

### 不做

- 不降级，也不支持选择指定版本；
- 不替用户安装还没装的 Agent，没装的仍然只给「复制安装命令」；
- 不改 Agent 自己的自动更新设置（比如 Claude Code 的 `autoUpdates`）。

---

## 验收标准

1. 本机 Claude Code 是 2.1.284 时，打开「设置 → Agent」能看到「有新版本」和「升级」按钮。点击后升级成功，版本显示为新版本。接着打开开工对话框，不用先开会话，模型下拉框里就有只有新版本才有的模型（以本次的 Fable 5.2 为例，前提是账号能用）。
2. 升级时有 Claude 会话正在运行：这些会话不受影响，升级结果里写明还有几个会话在用旧进程；新开的会话用的是新版本。
3. 升级失败（比如断网、没有权限）：界面显示失败原因和可以复制的命令，原来的版本照常能用。
4. 打开某家 Agent 的自动升级，模拟出现新版本：没有运行中的进程时自动升级；有运行中的进程时这次不升级，等下次检查。
5. 设置、开工对话框、分工里都没有 Gemini CLI；以前的 Gemini CLI 会话记录能打开看，继续对话时提示用不了。
6. agy 显示「检查并升级」（不显示「有新版本」），点了能运行 `agy update` 并显示结果。
7. Codex、Kimi Code 没有升级按钮。
8. 质量门：`client/` 的 typecheck / lint / test 全部通过；新增或修改了 data-testid 的，同步更新 gate-c 基线。

---

## 参考

- Google 公告：[An important update: Transitioning Gemini CLI to Antigravity CLI](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/)
- [9to5Google：Gemini CLI 2026-06-18 停止服务](https://9to5google.com/2026/06/17/gemini-cli-code-assist-shutting-down/)
