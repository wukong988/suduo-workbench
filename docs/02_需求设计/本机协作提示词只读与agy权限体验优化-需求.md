---
id: suduo-requirement-local-collab-readonly-agy-perm-001
title: 本机协作提示词只读约束与 Antigravity CLI 权限审批体验优化
doc_type: requirement
status: delivered
created: 2026-11-27
---

# 本机协作提示词只读约束与 Antigravity CLI 权限审批体验优化需求设计

> 一句话：将「硬只读参数/扩展阉割」收敛到多人房间共享任务（`room_task`），本机派工与本机交叉评审统一改为「继承父会话档位 + 提示词只读约束」，同时修正 `agy` 在 `auto / full` 档下的模式与沙箱映射、支持运行中切档即时生效与外部 MCP 工具归类免批 ｜ 最后更新: 2026-11-27
>
> **状态(frontmatter `status`)**：`drafting` 起草 → `planning` 规划 → `delivering` 交付中 → `delivered` 已交付；另有 `deferred` 暂缓 / `cancelled` 取消。由 Claude 手动维护。
>
> 前置与关联：[支持 Google Antigravity CLI（agy）](支持Antigravity-CLI-需求.md)、[主理与执行支持 Antigravity CLI（Claude + agy 协作模式）](主理与执行支持Antigravity-CLI协作-需求.md)、[多 Agent 协作机制](多Agent协作机制-需求.md)、[ADR-0004](../06_决策记录/ADR-0004-人机协作系统的一致性边界.md)、[ADR-0009](../06_决策记录/ADR-0009-房间共享Agent的数据边界.md)、[ADR-0026](../06_决策记录/ADR-0026-讨论里的任务读不到SuDuo数据目录-本机接口凭口令访问.md)、[ADR-0030](../06_决策记录/ADR-0030-主理Agent像管自己的子代理一样管执行方-写代码的委派进独立目录采用才合回.md)、[ADR-0031](../06_决策记录/ADR-0031-Claude-Code的自动档在沙箱里执行命令.md)。

---

## 需求描述

在实际项目对话（如「人才库」会话：主会话 `Claude Code` 处于 `full` 完全访问档，派工给已配置 Figma MCP 的 `Antigravity CLI` 做「逐帧对稿：读 Figma 设计稿对照本地前端实现」）中，暴露出四处体验断层：

1. **本机协作误套用「防外人」的硬只读阉割，且工具参数诱使主理主动降权**：
   - `suduo_delegate_start` 向主理模型暴露了 `approvalMode: "readonly / ask / auto / full"` 参数。主理看到「对稿 / 排查 / 代码复核」等不改文件的任务时，会好心主动传 `readonly` 或 `ask`：
     - 传 `readonly` 时，`agy` 被强加 `--agent research --include-default-customizations=false`（`claude-code` / `opencode` 同样被关掉外部 MCP 与项目配置），导致用户本机刚配好的 **Figma MCP、Skills、Rules 被直接屏蔽**，无法读设计稿；
     - 传 `ask` 时，每一次工具调用都弹确认卡打断用户；
   - 本机交叉评审（`suduo_review_request` 与界面「请其他 Agent 评审」）同样写死了 `approvalMode: "readonly"` 硬阉割，不仅屏蔽了用户本机 MCP / 项目配置与只读诊断命令（如 `pnpm typecheck`），还把 `gemini`、`copilot`、`cursor`、`qwen-code`、`kimi-code` 等未做硬拦截适配的 Agent 挡在评审门外。
2. **`agy` 的 `auto`（越界时确认）档映射严了一档，且 `full`（完全访问）档未摘除 `--sandbox`**：
   - 设置页写实说明定义 `auto` 为「工作目录内直接改，命令在沙箱里运行不问你，要出沙箱时问你」，但 `acp-profiles.ts` 将 `auto` 映射成了 `agy` 的 `accept-edits`（而非 `agy` 的 `auto`），导致沙箱内命令与 Figma 等外部 MCP 工具全部触发 `session/request_permission`；而 `AcpRuntime` 的 `auto` 分支只自动放行 `read` 与目录内 `edit`，造成 `MCP Tool get_design_context` 每调一次就弹一张审批卡；
   - `catalog.ts` 将 `--sandbox` 写死在固定启动参数 `launchArgs` 中，导致用户即便选了 `full`（完全访问），`agy` 仍被关在无网沙箱内。
3. **运行中切换会话确认方式不立即生效**：
   - `SessionService.update` 更新 `approvalMode` 后未实时同步给运行中的运行时会话，`AcpRuntime` 只在下一轮 `startTurn` 时才读取新档位；当前长回合正在连续调用工具时，用户在界面切到「完全访问」无法立刻止住后续弹窗。
4. **外部 MCP 工具在 ACP 审批卡中被误归类为终端命令**：
   - `agy` 对外部 MCP 调用（如 `MCP Tool get_design_context`）上报 `kind: "execute"`，`describeAcpPermission` 直接将其当作终端命令展示，且在 `ask` 档下缺少按工具维度的会话级放行记忆。

---

## 原话（verbatim）

> 第一轮：
> 关于 claude 对其他agent派工 需要 “只读” 这个设定，目前是什么逻辑？是否可以直接提示词之类的去让他只读而不是强制改其他agent的什么配置、设置、命令参数？
>
> 第二轮：
> suduo正在运行的一个对话“人才库”，现在agy一直在让我批准。 你看看如何优化吧
>
> 第三轮（确认范围）：
> - 本机协作的「只读」机制：全部纳入——本机派工与本机交叉评审均改为「继承父会话档位 + 提示词只读约束」，硬只读隔离仅保留给多人房间任务（`room_task`）
> - 本次权限与审批体验的优化范围：按上述 4 点一并优化（`agy` 的 `auto/full` 档对齐 + 本机协作提示词只读 + 运行中切档即时生效 + MCP 工具审批归类）

---

## 二、背景与目标

**核心原则区分信任边界**：
- **多人房间共享任务（`kind === "room_task"`）**：调用方是房间里的其他团队成员，属于跨人信任边界（ADR-0009、ADR-0026），**必须保留进程参数/沙箱/屏蔽全局自定义扩展的硬只读隔离**。
- **个人本机多 Agent 协作（派工 `suduo_delegate_start`、交叉评审 `suduo_review_request` / 评审弹窗）**：主理与执行均运行在用户自己本机、服务于用户自己的当前任务，**不应篡改其他 Agent 的启动命令参数、屏蔽用户配好的全局 MCP（如 Figma）/ Skills / 项目配置**，而应直接继承父会话（或被评会话）的确认方式，通过角色与任务提示词约束「只读不改文件」，并由 SuDuo 现有的 `git` 改动量取（`measureFacts`）与独立 `worktree` 自然兜底。

**目标**：
1. 本机派工与本机交叉评审彻底告别硬参数阉割，完整保留用户本机全局 MCP（如 Figma）、Skills 与项目配置；放开所有已安装可用的 Agent 参与本机交叉评审。
2. 对齐 `agy` 四档权限的实际行为与产品说明：`auto` 档在 `--sandbox` 下切 `agy` 的 `auto` 模式并放行用户已配的外部 MCP（常规读写、沙箱内命令、Figma MCP 零弹窗，越界/出沙箱才问）；`full` 档不挂 `--sandbox` 真正完全放行。
3. 会话运行途中切换确认方式（如 `ask / auto → full`）立即对当前正在运行的回合及后续权限请求生效。
4. 修正 ACP 外部 MCP 工具权限请求的识别、审批卡归类（`subject: "tool"`）及本会话放行记忆。

---

## 三、讨论与决策

### 讨论 1：本机派工与本机交叉评审如何实现「只读」？

- **备选 A**：保留 `approvalMode: "readonly"` 硬模式，只把 `--include-default-customizations=false` 去掉。缺点：`Claude Code`、`OpenCode`、`Codex` 等在硬 `readonly` 下仍有各自的配置裁剪与命令禁用（无法跑 `pnpm typecheck` 等只读检查），且 `suduo_delegate_start` 留着 `approvalMode` 仍会让主理模型在 `full` 主会话下误传 `ask` 导致弹窗。
- **最终决策 + 理由**：**硬只读隔离仅保留给多人房间任务（`room_task`）；本机派工与本机交叉评审统一改为「继承父/被评会话的常规确认方式 + 提示词只读约束」**（同时评审会话继续保留 `reviewerDropsTool` 不挂 SuDuo 自身的写工具）：
  1. `suduo_delegate_start` 工具 schema 移除 `approvalMode` 字段，本机委派子会话直接继承发起会话的生效确认方式（发起会话是 `full` 则子会话也是 `full`，发起会话是 `auto` 则子会话也是 `auto`）；当派工单 `taskType` 为 `investigate` 或 `review` 时，SuDuo 自动在子会话开场/首条说明中注入明确的只读不改文件提示词约束；
  2. `suduo_review_request` 与前端「请其他 Agent 评审」创建的评审会话继承被评会话的常规确认方式（若被评会话本身处于手动 `readonly`，则回退使用本机默认确认方式如 `auto`），通过评审者角色提示词强约束只读，并解除 `readOnlyCapable` 对本机评审的准入限制。

### 讨论 2：`agy` 在四种确认方式下的启动参数与 ACP 模式怎么配？

- **最终决策 + 理由**：将 `--sandbox` 从 `catalog.ts` 的固定 `launchArgs` 移入 `acp-profiles.ts` 按档位动态挂载（`AcpRuntime.envKey` 已原生支持按 `args` 差异在回合间自动重启续接）：
  1. **`readonly`（多人房间 `roomTask: true`）**：`--sandbox --agent research --include-default-customizations=false` + ACP `plan` 模式 + 协议层只放行读类工具（硬隔离不变）；
  2. **`readonly`（用户在个人会话手动选只读）**：`--sandbox` + ACP `plan` 模式（不加 `--include-default-customizations=false`，保留用户自己的只读辅助配置，协议层拒写编辑与写命令）；
  3. **`ask`（每步确认）**：`--sandbox` + ACP `default` 模式（改文件、跑命令、调外部 MCP 前询问）；
  4. **`auto`（越界时确认）**：`--sandbox` + **ACP `auto` 模式**，且 `AcpRuntime` 在 `auto` 档放行目录内编辑、读类工具及用户本机配置的外部 MCP 工具 —— 沙箱内命令、目录内改文件、调 Figma MCP 全程零弹窗，仅当 `agy` 请求 `BypassSandbox` 出沙箱（联网或写目录外）或改目录外文件时才向用户弹确认卡；
  5. **`full`（完全访问）**：**不带 `--sandbox`** + ACP `auto` 模式 + `AcpRuntime` 全放行，真正做到文件、命令、网络均不受限且零询问。

---

## 四、功能 / 范围

### 4.1 本机派工与本机交叉评审改为「继承权限档 + 提示词只读」

| 项 | 说明 |
|----|------|
| 做什么 | 移除 `suduo_delegate_start` 工具 schema 中的 `approvalMode` 诱导字段，委派子会话统一继承发起会话确认方式，对 `investigate / review` 类型派工自动附只读提示词；交叉评审会话（`suduo_review_request` 与界面发起）改为继承被评会话常规确认方式 + 角色提示词强约束只读（仍剥离 SuDuo 写工具），放开所有可用 Agent 参与评审；硬只读隔离仅用于 `room_task`。 |
| 谁用 | 主理 Agent、被委派/评审的子 Agent、发起评审的用户 |
| 怎么触发 | 主理调用 `suduo_delegate_start` / `suduo_review_request`，或用户在会话顶栏点击「请其他 Agent 评审」 |
| 前置条件 | 目标 Agent 已安装启用 |
| 预期结果 | 主会话在 `auto` 或 `full` 时，派 `agy` 用 Figma 对稿或请 `gemini / agy / codex` 做代码评审全程保留全局 MCP 与项目配置，不再因硬降权丢工具或连环弹窗 |

### 4.2 `agy` 的 `auto / full` 档沙箱与模式对齐

| 项 | 说明 |
|----|------|
| 做什么 | `catalog.ts` 中 `agy` 基础启动参数改为 `["acp"]`；`acp-profiles.ts` 按档位挂 `--sandbox`（`full` 不挂），并将 `auto` 档 ACP 模式从 `accept-edits` 调整为 `auto`；同步微调设置页权限说明文案使之一致。 |
| 谁用 | 使用 `Antigravity CLI` 的所有个人会话与委派/评审子会话 |
| 怎么触发 | 以 `auto` 或 `full` 档运行 `agy` 会话 |
| 前置条件 | `agy` 已安装 |
| 预期结果 | `auto` 档下目录内改文件、沙箱内跑命令、调 Figma 等外部 MCP 零弹窗，出沙箱/越界才问；`full` 档无沙箱限制且零弹窗 |

### 4.3 运行中切换会话确认方式即时生效

| 项 | 说明 |
|----|------|
| 做什么 | 用户通过界面（`PATCH /api/v1/sessions/:id`）修改 `approvalMode` 时，`SessionService` 立即通知 `RuntimeSupervisor` 同步更新已加载会话的内存 `approvalMode` 并下发运行时模式切换（ACP `setSessionMode` / Claude `setPermissionMode`）。 |
| 谁用 | 在长回合执行途中想放开或收紧权限的用户 |
| 怎么触发 | 回合运行中在输入框下方切换「每步确认 / 越界时确认 / 完全访问」 |
| 前置条件 | 会话线程已加载 |
| 预期结果 | 当前回合后续到达的权限请求立即按新档位裁决（无需等下一轮消息）；若涉及进程级启动参数变化（如 `--sandbox` 增减），当前回合先按新权限策略裁决、下一回合开始前自动无缝重启续接进程 |

### 4.4 ACP 外部 MCP 工具识别、审批卡归类与会话记忆

| 项 | 说明 |
|----|------|
| 做什么 | 在 `acp-translator.ts` 与 `acp-runtime.ts` 中识别非 SuDuo 的外部 MCP 工具权限请求（如 `MCP Tool get_design_context`、`mcp_<server>_<tool>`）：① `describeAcpPermission` 将其归类为 `kind: "other", subject: "tool"` 并提取干净的工具名；② `auto` 档（非 `roomTask`）自动放行用户本机已配置的外部 MCP 工具；③ `ask` 档下若用户选择「本会话允许 / 始终允许」（`acceptForSession` / `acceptAlways`），按工具名在当前会话内记住并自动放行后续同名工具请求。 |
| 谁用 | 在 `agy` 及其他 ACP Agent 中挂载外部 MCP（如 Figma）的用户 |
| 怎么触发 | ACP Agent 发起外部 MCP 工具的 `session/request_permission` |
| 前置条件 | 无 |
| 预期结果 | `auto` 档调外部 MCP 零打扰；`ask` 档卡片准确显示为工具调用（不再伪装成终端命令），点一次会话允许后不再对同一工具重复连弹十几次 |

---

## 五、业务规则

| 编号 | 规则 | 说明 |
|------|------|------|
| R1 | 硬只读隔离与本机协作只读解耦 | 进程参数级硬只读（如 `agy` 的 `--agent research --include-default-customizations=false`、房间目录拒读、外部扩展屏蔽）严格保留给 `kind === "room_task"` 多人房间共享任务（ADR-0009、ADR-0026）；本机委派与本机交叉评审不篡改子 Agent 启动配置、不屏蔽用户本机全局 MCP 与项目配置。 |
| R2 | 本机委派继承父会话档位，不向模型暴露降权开关 | `suduo_delegate_start` 工具定义不再暴露 `approvalMode` 参数，Agent 发起的委派一律继承父会话当前生效的确认方式；排查（`investigate`）与只读复核（`review`）类派工通过开场/派工提示词明确约束只读不改文件。 |
| R3 | 本机交叉评审采用提示词只读 + 剥离 SuDuo 写工具 | 本机交叉评审会话继承被评会话的常规确认方式（若被评会话自身为 `readonly`，则取本机默认确认方式并受管理员上限约束），保留 `reviewerDropsTool`（不挂 SuDuo 写工具）与评审角色强提示词只读约束；本机所有 `runtimeAvailable && enabled` 的 Agent 均可参与交叉评审。 |
| R4 | `agy` 的 `auto` 与 `full` 档名实一致 | `agy` 在 `ask` / `auto` 档带 `--sandbox` 启动，其中 `auto` 档切 ACP `auto` 模式并自动放行目录内编辑、读类工具与用户配置的外部 MCP 工具（仅越界编辑或出沙箱请求询问用户）；`full` 档不带 `--sandbox` 启动并自动放行全部请求。 |
| R5 | 运行中切档对后续权限请求立即生效 | 会话运行途中修改 `approvalMode` 时，立即更新运行时内存档位并尝试在线切换会话模式，不等下一回合；不因在线切档强杀正在执行的当前回合子进程（启动参数变化留待下一回合开始前平滑重启续接）。 |
| R6 | 外部 MCP 审批准确归类为工具并支持会话内记忆 | `MCP Tool <name>` / `mcp_<server>_<tool>`（非 `suduo`）在审批卡中归为 `subject: "tool"`；在 `ask` 档下用户点选 `acceptForSession` 或 `acceptAlways` 后，同一会话内后续同名工具调用自动放行。 |

---

## 六、边界 / 不做项

- **不放松多人房间共享任务（`room_task`）的任何安全边界**：房间共享 Agent 的准入白名单（`ROOM_SHAREABLE_AGENT_IDS`）、`readOnlyCapable` 校验、SuDuo 数据目录与凭据拒读均保持原样不动（ADR-0009、ADR-0026）。
- **不放开交叉评审会话里的 SuDuo 写工具**：`reviewerDropsTool` 保持不变，评审 Agent 依然拿不到改看板、改 Lark、写记忆、建需求等 SuDuo 写工具。
- **不新增数据库迁移、不改动 `cloud/` 服务端**：全部改动收敛在 `client/server` 与 `client/web`。
- **不强杀正在跑工具的子进程**：运行中从 `auto` 切到 `full` 时，当前回合靠 `AcpRuntime` 内存 `approvalMode = "full"` 自动秒过所有 `BypassSandbox` / 越界审批即可达到免打扰效果，进程去 `--sandbox` 重启留到下一回合开始前执行，避免中断半截工作。

---

## 七、开放问题 / 假设

全部关键范围已由用户拍板确认，无遗留待决问题。

---

## 八、拆分预览

单次完整交付（只动 `client/`，免迁移）：
1. **`agy` 权限与 ACP 外部 MCP 治理**：`catalog.ts`、`acp-profiles.ts`、`acp-translator.ts`、`acp-runtime.ts`
2. **本机派工与交叉评审提示词只读化**：`session-tools/catalog.ts`、`delegation-tools.ts`、`delegation-service.ts`、`agent-catalog-service.ts`、`server-application.ts`、`ReviewDialog.tsx` 及中英双语词表
3. **运行中切档即时同步**：`runtime-ports` / `acp-runtime.ts` / `claude-runtime.ts` / `runtime-supervisor.ts` / `session-service.ts`
4. **测试与质量门验证**：补充单测并跑通 `client` 全套 `typecheck`、`lint`、`test`

---

## 九、数据(草案)

无数据库表结构或迁移变更。`AgentDto.readOnlyCapable` 字段保留给房间共享面板（`ShareAgentPanel`）和个人会话手动「只读」开关使用，但不再阻塞本机交叉评审。

---

## 十、接口(草案)

无新增 HTTP 路由；调整内部 MCP 工具契约与运行时端口：
- `suduo_delegate_start`：从 `inputSchema.properties` 移除 `approvalMode`；
- `AgentRuntime`（内部接口）：新增可选方法 `setApprovalMode?(input: { threadRef: ThreadRef; approvalMode: RuntimeApprovalMode }): Promise<void> | void`，由 `SessionService.update` 在 `approvalMode` 变更时经 `RuntimeSupervisor` 调用。
