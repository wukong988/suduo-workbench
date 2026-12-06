---
id: suduo-agent-upgrade-design-001
title: Agent 版本检查与一键升级 技术设计
doc_type: technical_design
status: delivering
created: 2026-12-06
---

# Agent 版本检查与一键升级 技术设计

> 对应需求：[Agent版本检查与一键升级](../02_需求设计/Agent版本检查与一键升级-需求.md) ｜ 决策：[ADR-0035](../06_决策记录/ADR-0035-用户点了才替他运行Agent官方升级命令-不下载替换不提权.md)、[ADR-0016](../06_决策记录/ADR-0016-AI账号凭据边界-只驱动官方CLI由用户自行登录.md) ｜ 最后更新：2026-12-06

---

## 一、改动总览

| 片 | 内容 | 主要位置 |
|---|---|---|
| P1 拿掉 Gemini CLI | 配置表删掉 `gemini`；删掉目录信任（`trustCheck`、`folder-trust.ts`、`/api/v1/agents/:id/folder-trust`、`AgentFolderTrustDto`、界面里的调用）；测试里把 `gemini` 当「某家 ACP Agent」用的，换成 `qwen-code` | `server/src/application/agents/`、`contracts/src/agents.ts`、`web/src/features/agents/` |
| P2 版本检查与升级（服务端） | 配置表加 `update` 描述；新增 `AgentUpdateService`（查最新版本、运行升级、记录结果、每天检查、自动升级）；Claude 的模型探测；运行时报告运行中的进程数 | `catalog.ts`、新文件 `agent-update-service.ts`、`agent-upgrade-runner.ts`、`claude-runtime.ts`、`acp-runtime.ts`、`agents-routes.ts`、`server-application.ts` |
| P3 界面 | 详情页的版本块（新版本标记、升级按钮、进度与输出、自动升级开关、上次结果）；总览列表的标记；开工对话框里的一行提示 | `web/src/features/settings/sections/agents/`、`web/src/features/agents/StartOptions.tsx`、i18n |

P1 和 P2、P3 互不依赖，可以先做 P1。

---

## 二、P1 拿掉 Gemini CLI

- `catalog.ts`：删掉 `gemini` 条目和 `trustCheck` 字段。
- `folder-trust.ts` 整个文件删掉；`AgentCatalogService.folderTrust`、构造选项 `folderTrust`、路由 `GET /api/v1/agents/:agentId/folder-trust`、契约 `AgentFolderTrustDto`、web `api/client.ts` 里的调用、开工对话框（`StartOptions` / `ReadinessCard`）里「目录没被信任」的提示和 i18n 文案，一并删掉。
- 历史数据不迁移：
  - 老会话的 `agentId = "gemini"` 原样保留。打开时运行时找不到，按已有的 `session.agentUnavailable` 报错，不另外处理；
  - web 的 `known-agents.ts` 保留 `gemini → "Gemini CLI"` 的显示名，让历史会话、委派记录的名字不变成 id；
  - 本机设置文件 `agent-settings.json` 里 gemini 那一条不删，读的时候按配置表过滤，自然就忽略了；
  - 分工组合里如果有 gemini，保持现状（`workModePresets()` 本来就不过滤）。开工时该执行 Agent 不可用，按现有逻辑提示。
- 语音输入（`voice-service.ts`，用 Gemini API）不动。
- 文档：`docs/01_架构设计/client-server-架构.md` 等提到「八家 Agent / Gemini」的地方同步改掉。

---

## 三、P2 服务端

### 3.1 配置表：每家怎么查版本、怎么升级

```ts
/** 最新版本从哪里查（只读公开的发布信息，ADR-0035 第 5 条）。 */
export type AgentLatestSource =
  | { kind: "claude-releases" }            // https://downloads.claude.ai/claude-code-releases/{latest|stable}，返回纯文本版本号
  | { kind: "npm"; packageName: string };  // https://registry.npmjs.org/<包>/latest 的 version

/** 升级命令。 */
export type AgentUpgradeCommand =
  | { kind: "self"; args: string[] }       // 用这家 Agent 自己的可执行文件，如 ["update"]
  | { kind: "npm-global"; packageName: string };

export interface AgentUpdateSpec {
  latest: AgentLatestSource | null;        // null = 没有公开接口，只给「检查并升级」
  command: AgentUpgradeCommand;
}
// AgentDescriptor.update?: AgentUpdateSpec   没有这一项 = 不支持升级（Codex、Kimi）
```

| id | latest | command |
|---|---|---|
| claude-code | claude-releases | self `["update"]` |
| agy | null | self `["update"]` |
| copilot | npm `@github/copilot` | npm-global `@github/copilot` |
| opencode | npm `opencode-ai` | self `["upgrade"]` |
| qwen-code | npm `@qwen-code/qwen-code` | npm-global `@qwen-code/qwen-code` |
| cursor | null | self `["update"]` |

Claude 的渠道：读 `~/.claude/settings.json` 的 `autoUpdatesChannel`，值为 `stable` 就查 `/stable`，否则查 `/latest`。读的方式和 `claudeDefaultModel` 一样，只读这一个字段。

### 3.2 怎么运行升级命令（`agent-upgrade-runner.ts`）

根据 `executablePath(agentId)`（尊重用户在设置里填的路径）决定怎么跑：

- **self**：`spawn(executablePath, args)`。
- **npm-global**：先 `realpath(executablePath)`，在路径里找 `…/lib/node_modules/<包名>/`（Windows 找 `…\node_modules\<包名>\`），得到 npm 的 prefix：
  - npm 用 `<prefix>/bin/npm`（Windows 用 `<prefix>\npm.cmd`），找不到再按 PATH 找；
  - `<prefix>/lib/node_modules` 不可写（`access W_OK` 失败），说明要提权，就不运行，结果是 `manual`，原因写 `needs_elevation`；
  - 路径里找不到这个包，说明不是 npm 装的，不运行，结果是 `manual`，原因写 `unknown_install`；
  - 运行 `npm install -g <包名>@latest`。
- 进程环境用 `agentChildEnv(env)`，再按「网络代理」设置补上 `HTTPS_PROXY` 等变量（和其他出网动作同一套设置）。
- stdin 关闭（`ignore`），有交互提示的命令会直接结束，不会卡住；超时 10 分钟；stdout 和 stderr 合在一起，只保留最后 64 KB。
- Windows 下 `.cmd` 用 `cmd.exe /d /s /c` 包一层，和 `execAgentCommand` 的写法一样。

「复制命令」的文本：self 是 `"<可执行文件路径>" update`，npm-global 是 `npm install -g <包名>@latest`。

### 3.3 `AgentUpdateService`（`agent-update-service.ts`）

依赖：`AgentCatalogService`（可执行文件、版本、重新检测）、`fetch`（`ProxyFetchClient.fetch`）、runner、`liveProcesses(agentId)`、`probeModels(agentId)`、状态文件路径、`now`。

内存状态（每家一份）：
- `latest`：`{ version: string | null; checkedAt: number; error: string | null }`；
- `job`：当前或最近一次升级 `{ id, origin: "user" | "auto", state: "running" | "succeeded" | "failed", startedAt, finishedAt, fromVersion, toVersion, output, reasonCode, staleProcesses }`。

持久化：和 `settings.json` 同目录的 `agent-updates.json`，写法照 `agent-model-cache.ts`（写临时文件再改名，读不到当没有）。存两样：
- 每家最近一次升级结果（不含 output），用于详情页的「上次升级」（R16）；
- `autoFailedVersion`：自动升级在哪个目标版本上失败过，这个版本不再自动重试（R16）。

自动升级开关放在 `agent-settings-store`，每家新增字段 `autoUpgrade: boolean`（默认 false），通过已有的 `PUT /api/v1/settings/agents` 修改。只有 `update.latest` 不为 null 的 Agent 才接受 true，其余报 400。

方法：
- `overview(refresh: boolean)`：给每家已安装、且有 `update` 描述的 Agent 出一条 `AgentUpdateDto`（见 3.5）。`refresh` 为真，或缓存超过 6 小时，就在后台查一次最新版本，这次请求先回缓存。打开设置页时界面带 `refresh=true`（R1）。
- `checkAll()`：查所有已安装 Agent 的最新版本；查完对 `autoUpgrade` 打开、有新版本、新版本不是 `autoFailedVersion`、`liveProcesses === 0` 的 Agent 发起自动升级（R15）。
- `start()`：服务启动 1 分钟后跑一次 `checkAll()`，之后每 24 小时跑一次（R1，Q3），`setInterval(...).unref()`。
- `upgrade(agentId, origin)`：
  1. 这家正在升级，就直接返回进行中的 job（R9，界面状态，不报错）；
  2. 算出命令；结果是 manual 时，job 直接以 `failed` 结束，带上 `reasonCode` 和可复制的命令；
  3. 记下 `fromVersion`，运行命令，输出实时写进 `job.output`；
  4. 结束后调 `agents.recheck(agentId)` 拿新版本（R11）。退出码为 0 就算成功（版本没变也算，比如本来就是最新）；退出码不为 0 算失败；
  5. 成功且是 claude-code 时调 `probeModels`（R12）；
  6. `staleProcesses = liveProcesses(agentId)`（R13）；
  7. 写 `agent-updates.json`。

为什么不按「升级后版本变了」来判定成功：agy、Cursor 查不到最新版本，`update` 运行后已是最新也是正常结果。

### 3.4 运行时：运行中的进程数、Claude 模型探测

- 契约 `AgentRuntime` 加一个可选方法 `liveProcessCount?(): number`：
  - Claude：`session.query !== null` 的会话数；
  - ACP：进程还活着的会话数；
  - Codex 不实现（不在升级范围内）。
- `ClaudeRuntime.probeModels(): Promise<ModelInfo[] | null>`：
  - 用 `sdk.query` 起一次，prompt 是一个永远不产出的异步迭代器，`persistSession: false`，`cwd` 用系统临时目录，`settingSources: []`，不挂 MCP 和工具；
  - 等 `supportedModels()`（超时 30 秒），然后 `close()`；
  - 不发消息、不花额度，也不留会话记录；拿到结果后走已有的 `onSupportedModels` 写模型缓存；
  - 环境和真会话一样（用 SuDuo 保管的 Key 时，带 flag 层的设置文件），这样报出来的列表和真会话一致。
- ACP 不探测（需求 R12）。界面的模型块按「模型缓存的 updatedAt 早于这家最近一次升级成功的时间」显示「升级前的列表，下次开工后更新」。

### 3.5 契约（`contracts/src/agents.ts`）

```ts
export type AgentUpgradeReasonCode =
  | "exit_nonzero" | "timeout" | "spawn_failed"
  | "needs_elevation" | "unknown_install" | "not_installed";

export interface AgentUpgradeJobDto {
  id: string;
  origin: "user" | "auto";
  state: "running" | "succeeded" | "failed";
  startedAt: number;
  finishedAt: number | null;
  fromVersion: string | null;
  toVersion: string | null;
  /** 命令输出（只保留最后 64 KB）；上次运行留下的结果没有输出。 */
  output: string;
  reasonCode: AgentUpgradeReasonCode | null;
  /** 结束时还在用旧版本的进程数（R13）。 */
  staleProcesses: number;
  /** manual 时给用户复制的命令。 */
  manualCommand: string | null;
}

export interface AgentUpdateDto {
  agentId: string;
  currentVersion: string | null;
  /** 查到的最新版本；查不到（agy、Cursor、断网）为 null。 */
  latestVersion: string | null;
  latestCheckedAt: number | null;
  /** 有新版本：true / false；不知道为 null。 */
  updateAvailable: boolean | null;
  /** 能不能自动查最新版本（决定显示「升级」还是「检查并升级」、有没有自动升级开关）。 */
  latestKnownSource: boolean;
  /** 界面上展示的命令（运行的就是它）。 */
  command: string;
  autoUpgrade: boolean;
  job: AgentUpgradeJobDto | null;
}

export interface AgentUpdatesDto { agents: AgentUpdateDto[] }
```

`AgentSettingDto` 加 `autoUpgrade?: boolean`；`UpdateAgentSettingsRequest.agents[]` 加 `autoUpgrade?: boolean`。

### 3.6 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/agents/updates?refresh=true` | 各家的版本与升级状态；refresh 在后台查最新版本，这次请求先回缓存 |
| POST | `/api/v1/agents/:agentId/upgrade` | 开始升级，返回 `AgentUpdateDto`（job 是 running）；正在升级时返回进行中的那个 |
| GET | `/api/v1/agents/:agentId/upgrade` | 这家当前的 `AgentUpdateDto`（界面升级时每秒轮询，读输出） |

`agentId` 不在配置表里报 404；在配置表里但没有 `update` 描述（Codex、Kimi）报 400。

远程访问（手机、iPad）也能发起升级。这期没有把升级写进远程访问的「操作记录」：那份记录目前只记远程访问自己的设置动作，要记的话另加一类动作。

### 3.7 一致性（ADR-0004）

- 「正在升级就返回同一个 job」不是拒绝，用户得到的是进度；
- 不加锁、不做版本校验：两台设备同时点也只会跑一次（同一个进程内存里的 job）；
- 自动升级要求「没有运行中的进程」，这是为了不让正在用的进程被换掉文件，不是拒绝用户的操作：用户手动点升级不受这个条件限制（官方升级不会结束正在运行的进程）。

---

## 四、P3 界面

- **详情页「版本」块**（`AgentDetail.tsx`）：
  - 当前版本；有新版本时显示「有新版本 x.y.z」和「升级」按钮；`latestKnownSource = false` 时按钮叫「检查并升级」；
  - 升级中：按钮变成「升级中…」，下面展开输出（等宽、最多 20 行，可滚动），每秒轮询；
  - 结束：成功显示「已升级到 x.y.z」（版本没变就显示「已是最新」），`staleProcesses > 0` 时加一句提示（R13）；失败显示原因、输出和「复制命令」；
  - 「自动升级」开关（只有 `latestKnownSource` 的才显示）和「上次升级：时间 · 结果」；
  - 原来的「SuDuo 不代装，也不替换你自己装的版本」改成「没装的 Agent SuDuo 不代装；装了的可以替你运行官方的升级命令」。
- **总览列表**（`AgentsOverview.tsx`）：版本旁边显示「有新版本」的小标记。
- **开工对话框**（`StartOptions.tsx`）：选中的 Agent 有新版本时，在 Agent 选择框下面加一行小字「有新版本 x.y.z · 升级」，点「升级」跳到详情页。
- **模型块**（`AgentModelBlock.tsx`）：ACP 的列表比最近一次升级旧时，显示「升级前的列表，下次开工后更新」。
- 新增 data-testid：`agent-update-badge`、`agent-upgrade-button`、`agent-upgrade-output`、`agent-upgrade-result`、`agent-auto-upgrade-toggle`、`start-agent-update-hint`；改完跑 `pnpm testid:baseline`。
- 中英文案都要加。

---

## 五、测试

- 服务端单测：
  - runner：self / npm-global 选命令、realpath 定位 prefix、不可写给 `needs_elevation`、不是 npm 装的给 `unknown_install`、超时、输出截断；
  - service：版本比较、Claude 渠道、npm 查询失败当 null、并发点击得到同一个 job、成功后重新检测并探测模型、自动升级的三个条件（开关、新版本、无进程）、失败过的版本不再自动重试、状态文件读写；
  - 路由：404 / 400、轮询。
- Claude 模型探测：用假 SDK 测「调用 supportedModels 后 close，并且 persistSession 为 false」。
- Web：详情页的四种状态（有新版本、升级中、成功、失败）、只有能查最新版本的 Agent 才有自动升级开关、开工对话框的提示、Gemini 不出现。
- 真机验证：在本机对 Claude Code 2.1.284 手动升级，确认升级后不开会话就能在模型下拉框里看到新模型；`agy update` 跑一次看输出。

---

## 六、实施记录（2026-12-06）

- P1、P2、P3 已实施，`client/` 的 typecheck / lint / test 通过；testid 基线已同步。
- 新增文件：`server/src/application/agents/agent-upgrade-runner.ts`、`agent-update-service.ts`，`server/test/agent-update.test.ts`，`web/src/features/agents/updates.ts`、`web/src/features/settings/sections/agents/AgentUpgradeRows.tsx`。
- 本机实测（不改本机环境）：查最新版本拿到 Claude Code 2.1.337（本机 2.1.284，渠道 latest），agy 为「查不到」；`claude`、`agy` 的升级计划都是直接运行自带的 `update`；Claude 模型探测不发消息就拿到了 12 个模型。
- 真机升级（用户 2026-12-06「更新，提交推送并合并到main」）：走 `AgentUpdateService.upgrade` 同一条路径跑了真实的 `claude update`，2.1.284 → 2.1.337 成功，升级后探测到的模型里有 Fable 5.2。界面上的按钮没有在真实应用里点过（界面由组件测试覆盖）。
- 提交前独立复核后补的修正：
  - 超时结束整个进程组（npm 的子进程占着输出管道时不会一直停在「升级中」），再兜底 10 秒按超时结束；
  - 命令说成功了、版本却没跟上查到的最新版本，算失败 `not_updated`（Homebrew 等管着的安装），自动升级不再每天重跑；
  - 打开设置页强制重查最新版本时，1 分钟内不重复查（升级中界面每秒轮询）；
  - Claude 模型探测带上用户设置里 env 的中转地址与令牌（仍不读用户设置本身，免得触发 hooks）。
- 已知限制：Windows 上 npm 装的 Copilot、Qwen 的可执行文件是 `.cmd` 包装，顺着真实路径找不到 npm 全局目录，会退回「复制命令」；以后要支持再按 `.cmd` 所在目录推 prefix。

## 七、风险与未验证

- Cursor CLI 的 `update` 子命令没实测（本机没装）；如果命令不对，只会以失败结束并给出输出。
- npm 全局目录如果是用 nvm、mise 这类版本管理器装的，prefix 下的 npm 能用，但用户切换 Node 版本后可执行文件可能变了；这属于用户自己的环境，升级结果如实告知。
- `claude update` 遇到 Homebrew 装的 Claude Code 会提示用 brew 升级并以非 0 退出，界面原样显示它的输出。
