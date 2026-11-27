---
id: suduo-tech-design-lead-worker-agy-001
title: 主理与执行支持 Antigravity CLI（Claude + agy 协作模式）技术设计
doc_type: technical_design
requirement_id: suduo-requirement-lead-worker-agy-001
expression_spec: v1
updated: 2026-11-27
---

# 主理与执行支持 Antigravity CLI（Claude + agy 协作模式）技术设计

> 一句话：复用 `workMode = "lead"` 与独立 git worktree 基座，通过补齐执行方派工守卫、`AcpTurnTranslator` 的 `agy` 工具字段/退出码适配、以及 `DelegationService` 后台唤醒回合等待状态机，完整打通 `Claude + agy`（及 `Claude + agy + Codex`）协作链路 ｜ 最后更新: 2026-11-27
>
> **无独立 status** —— 跟随 `requirement_id` 指向的[需求文档](../02_需求设计/主理与执行支持Antigravity-CLI协作-需求.md)。

---

## 一、设计概述

**目标对齐**：在不新增数据库表、不增加多余前端预设控件的前提下，让用户在「主理 + 执行」下勾选 `Antigravity CLI`（单勾或与 `Codex` 同勾）即可获得完整的派工、独立目录隔离、零点击目录内改文件、准确测试退出码核实、内部子 Agent 完整等待、只读交叉评审与按模型画像沉淀能力。

| 项 | 说明 |
|----|------|
| 名称 | 主理与执行支持 Antigravity CLI（`Claude + agy` 协作模式） |
| 核心职责 | 会话级执行方范围约束、`agy` 命令/路径/退出码精准翻译、委派等待子会话后台子 Agent 收口、模型与 `off` 推理档位透传、`agy` 沙箱权限写实说明 |
| 设计原则 | 复用统一委派模型（ADR-0029）；正常路径零点击（ADR-0030）；人作仲裁不拦手动操作（ADR-0004） |
| 需求来源 | [主理与执行支持Antigravity-CLI协作-需求.md](../02_需求设计/主理与执行支持Antigravity-CLI协作-需求.md) |
| 覆盖范围 | `client/contracts`、`client/server`、`client/web` |
| 不覆盖 | `cloud/` 服务端（全部逻辑在本机客户端完成）；房间共享 Agent 白名单 |

---

## 二、方案与架构

```
┌────────────────────── 主会话（如 Claude Code，workMode = "lead"）──────────────────────┐
│  workerAgentIds: ["agy"] 或 ["agy", "codex"]                                         │
│    ├── suduo_agent_list      ──► 区分本会话选定执行方与其他可用方 + 附可选模型列表 │
│    ├── suduo_delegate_start  ──► 支持 off 推理强度；越出选定执行方附非阻塞提醒     │
│    └── suduo_review_request  ──► 可选任意 readOnlyCapable Agent（含 agy research 模式）│
└──────────────────────────────────────────┬───────────────────────────────────────────┘
                                           │ 派工（默认建独立 git worktree）
                                           ▼
┌────────────────────── 子会话（AcpRuntime · agentId = "agy"）──────────────────────────┐
│  启动：agy acp --sandbox（cwd = <dataDir>/worktrees/<proj>/delegations/<id>）        │
│    ├── requestPermission     ──► editPaths 识别 input.Path → auto 档目录内编辑直接放行│
│    ├── run_command           ──► commandOf 识别 CommandLine + 解析真实退出码          │
│    ├── invoke_subagent(内部) ──► 发出 background.tasks-updated + 响应式唤醒回合       │
│    └── suduo_delegate_submit ──► 写入结构化交回单                                    │
└──────────────────────────────────────────┬───────────────────────────────────────────┘
                                           │
                                           ▼
┌────────────────────── DelegationService 收口与核实状态机 ────────────────────────────┐
│  onChildEvent 监听子会话账本：                                                        │
│    1. 初始回合 turn.completed 时，若 childBackgroundOpen === true → 保持 running     │
│    2. 后续 turn.started(trigger="agent") 自动挂入当前委派追踪列表                     │
│    3. 所有追踪回合结束 且 childBackgroundOpen === false → finish() → measureNow()    │
│    4. 唤醒主理会话 → 验收结论 → 补丁合回 + 写入 ("agy", modelKey) 委派记录与画像      │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

| 关键原则 | 说明 |
|----------|------|
| 分组引导 + 非阻塞提醒（ADR-0004） | `workerAgentIds` 是用户给主理划定的本会话执行方名单：`suduo_agent_list` 显式分组展示，若主理调用 `suduo_delegate_start` 指向名单外的 Agent（如用户口头临时点名）则放行并附 `[注：...]` 非阻塞提醒，不做硬拦截。 |
| 翻译层抹平 `agy` 工具契约差异 | 在 `acp-translator.ts` 与 `acp-runtime.ts` 一次性把 `CommandLine`、`Path`、文本退出码和 `fileChange` diff 归一化成标准条目，上层 `measureFacts` 零特判。 |
| 委派收口对齐会话真实空闲态 | 只要子会话还有内部后台子 Agent、等待唤醒窗口（`awaitingFollowup`）或正在跑自动汇总回合（`trigger: "agent"`），委派就不算完，避免提前截断。 |

**与现有系统的关系 / 边界**：

| 涉及模块 | 本设计如何动它 | 保留 / 不动什么 |
|----------|----------------|------------------|
| `delegation-tools.ts` | `agentList` 按会话 `workMode / workerAgentIds` 分组并附缓存模型；`start` 增加 `lead` 会话执行方守卫与 `"off"` 档位支持 | 不改 `solo` 会话委派、手动 `@Agent` 委派与画像读写逻辑 |
| `acp-translator.ts` | 扩展 `commandOf`、`editPaths`、`where` 与 `execute` 退出码解析以兼容 `agy` | 不影响 Gemini / OpenCode / Qwen / Kimi 等其他 ACP Agent |
| `delegation-service.ts` | `onChildEvent` 增加 `background.tasks-updated` 与 `trigger: "agent"` 唤醒回合跟踪；`cancel` 支持停后台任务 | 不改独立 worktree 快照、补丁合回与撤回逻辑（`delegation-workspaces.ts`） |
| `WorkModeChoice.tsx` | 保持现有复选框多选不变 | 不新增多余预设胶囊栏 |
| `agent-permissions.ts` | `DETAILED_PROFILES` 新增 `"agy"`，补齐中英沙箱权限写实字典 | 不动 `codex / claude / opencode` 现有说明 |

---

## 三、关键决策与取舍

- **`agy` 命令退出码如何获取**：选 **优先读 `rawOutput` 中的数值 `exitCode` / `exit_code`，次选匹配 `agy` 标准输出头 `^Command exited with code (\d+)\.`（允许前置 `Created At / Completed At` 元信息行），最后回退 `status === "failed" ? 1 : 0`**；因为 `agy` 的 `run_command` 在业务命令返回非 0（如单测失败 `exit 1`）时，工具调用本身是正常执行完的（`status: "completed"`），不解析输出文本会导致所有失败单测被误判为 `exitCode: 0`。
- **子会话后台任务等待如何实现**：选 **在 `DelegationService` 内部按子会话事件流维护 `childBackgroundOpen: Map<delegationId, boolean>`（消费 `background.tasks-updated`），并在 `childBackgroundOpen`（或刚触发唤醒）期间将子会话 `turn.started (trigger === "agent")` 自动绑定为该委派的延续回合**；没选轮询 `Runtime.backgroundOnlySessions()`，因为账本事件流已经具备严格的先后顺序且天然覆盖 Claude、Codex、`agy` 三通道。
- **主理怎么知道 `agy` 有哪些模型可选**：选 **在 `suduo_agent_list` 回包中为每个执行 Agent 附上一行 `可选模型：...`（取自 `AgentModelCache` / `agentModelList`）**；不新增单独的 `suduo_agent_models` 工具，减少主理派工前的工具调用轮数。

---

## 四、核心流程 / 逻辑

### 4.1 `AcpTurnTranslator` 对 `agy` 工具的归一化规则

1. **路径提取（`editPaths` 与 `toolItem.where`）**：
   - 键名查找顺序：`["filePath", "file_path", "path", "Path", "TargetFile", "DirectoryPath"]`；
   - 相对路径统一按 `session.cwd`（独立 worktree 路径或主项目路径）`path.resolve`，使 `AcpRuntime.requestPermission` 在 `auto` 档下准确判定 `insideCwd === true` 并静默放行。
2. **命令与退出码提取（`commandOf` 与 `toolItem(case "execute")`）**：
   - `commandOf(tool)`：按 `input["command"]` → `input["CommandLine"]` → `input["cmd"]` → `tool.title` 顺序取值；
   - `parsedExitCode(tool, output, failed)`：
     1. 若 `failed === true` 且无明确数值退出码，返回 `1`；
     2. 若 `rawOutput` 对象含有限整数 `exitCode` 或 `exit_code`，取该整数；
     3. 若 `context.agentId === "agy"`（或输出匹配 `agy` 格式），在 `output` 前 400 字符内匹配 `/^Command exited with code (\d+)\.\s*$/m`，命中则返回 `Number(match[1])`；
     4. 未命中返回 `failed ? 1 : 0`。
   - 当解析出的 `exitCode !== 0` 时，`commandExecution.status` 同步记为 `"failed"`，确保时间线命令卡与 `measureFacts` 一致显示未通过。

### 4.2 `DelegationService` 等待子会话后台任务与响应式回合状态机

```
dispatch(委派 D, 子会话 S) -> pending[D] = [Tracked(T_init)]
  │
  ├─ 收到 background.tasks-updated { tasks, awaitingFollowup }：
  │    open = tasks.length > 0 || awaitingFollowup === true
  │    bgOpen.set(D, open)
  │    若 !open 且 pending[D] 已全部结束 且 outcomes[D] 非空 -> 触发 finish(D)
  │
  ├─ 收到 turn.started { turn: { id: T_wake, trigger: "agent" } }：
  │    若 D 仍在 watching 中（说明本轮委派尚未 finish）：
  │      向 pending[D] 追加 Tracked(turnId = T_wake, confirmed = true, openedTurnId = T_wake)
  │      bgOpen.set(D, false) // 前台唤醒回合已接棒
  │
  └─ 收到 turn.completed / turn.interrupted (T_x)：
       从 pending[D] 移除 T_x 并记录 outcome
       若 pending[D] 为空：
         ├─ 若 bgOpen.get(D) === true -> 暂不 finish，继续等待唤醒回合或后台清零事件！
         └─ 若 bgOpen.get(D) !== true -> 立即汇总 outcomes 并调用 finish(D) -> measureNow()
```

**模拟示例（`Claude` 委派给 `agy`，`agy` 内部派生子 Agent）**：
1. `Claude` 在会话 `P`（`workMode: "lead"`, `workerAgentIds: ["agy"]`）调 `suduo_delegate_start(agentId: "agy", verify: ["pnpm test"])`。
2. 子会话 `S` 启动 `agy acp --sandbox`，首轮 `T_1` 中 `agy` 调用 `invoke_subagent` 并先结束 `T_1`：在 `T_1` 结束前 `AcpRuntime` 已发出 `background.tasks-updated (tasks: [sub1])`，因此 `bgOpen.get(D) === true`，`T_1` 完成时 `DelegationService` 保持 `D.status = "running"`。
3. 内部子代理完成后唤醒 `agy`，`AcpRuntime` 开启 `T_2 (trigger: "agent")`，`DelegationService` 自动将 `T_2` 纳入 `pending[D]`；`agy` 在 `T_2` 中修改文件、执行 `run_command({ CommandLine: "pnpm test" })`（退出码 `0`）、调用 `suduo_delegate_submit` 后结束 `T_2`，同时 `tasks` 已为空。
4. `T_2` 收到 `turn.completed` 且 `bgOpen.get(D) === false` → `DelegationService` 执行 `finish(D)`，量出 git diff 与 `pnpm test: passed`，唤醒 `Claude` 完成验收。

| 处理规则 | 说明 |
|----------|------|
| 取消委派同步停后台 | `DelegationService.cancel(id)` 中，若 `bgOpen.get(D) === true`，额外调用 `interrupt(childSessionId, "")`（复用前置需求中 `InterruptService` 的空串哨兵停后台能力），立即终止子会话后台任务并收口为 `cancelled`。 |
| ACP 子代理状态与唤醒窗口衔接 | `AcpRuntime.onSubagentUpdate` 兼容 ACP 标准对象结构 `state: { state: "running" \| "idle" \| "requires_action" \| "unknown" }`、空值清除与子会话 `state_update` 通知；最后一个后台子代理结束时启动 `followupTimer`（默认 5s）并发出 `awaitingFollowup: true`（含 `finishTurn` 收尾前预发，消除 `setImmediate` 竞态），响应式唤醒到达或超时后自动清零。 |
| 执行方分组引导与非阻塞提醒 | `DelegationTools.agentList` 在 `lead` 会话中区分本会话选定的执行 Agent 与其他只读评审可用 Agent 并展示缓存模型；`DelegationTools.start` 指向未勾选的 `agentId` 时遵循 ADR-0004 不做硬拒绝，在回包末尾追加非阻塞提醒。 |

---

## 五、测试策略

- [x] **单元测试（`client/server/test/acp-runtime.test.ts`）**：
  - `agy` 的 `run_command`（`rawInput: { CommandLine: "pnpm test export", toolSummary: "Unit test execution" }`）正确翻译为 `command: "pnpm test export"`，且 `describeAcpPermission` 审批卡同样提取真实命令；
  - 输出含 `Command exited with code 2.`（即使 ACP `status: "completed"`）时，翻译为 `exitCode: 2, status: "failed"`；
  - `edit_file / write_file` 仅带 `rawInput: { Path, Target, Replacement }` 或 `{ Path, Content }` 时，正确合成 `fileChange` diff 且 `editPaths` 解析完整路径供 `auto` 档目录内自动放行；
  - 假 ACP 进程下 `subagent_update`（`{ state: "running" }` → `{ state: "idle" }`）正确发出 `awaitingFollowup: true`、衔接 `trigger: "agent"` 唤醒回合并在超时无唤醒时自动清零。
- [x] **单元测试（`client/server/test/delegation-acceptance.test.ts`）**：
  - `workMode = "lead"` 会话只选 `["agy"]` 时：`suduo_agent_list` 正确分组并附可选模型，调 `suduo_delegate_start` 支持 `reasoningEffort: "off"`，派给未选 `codex` 时按 ADR-0004 放行并附非阻塞提醒；
  - 子会话首轮结束后有 `background.tasks-updated` 活跃任务与 `awaitingFollowup`、随后经 `turn.started(trigger: "agent")` 提交 `suduo_delegate_submit` 并跑核实命令时，委派等唤醒回合结束后才完成且完整拿到交回单与核实结果；中途 `cancel` 发出 `turnId: ""` 终止后台任务。
- [x] **前端单测（`client/web/test/settings-agents.test.tsx` & `settings-agent-i18n.test.tsx`）**：
  - 设置页权限对照表与 `Antigravity CLI` 详情页正确展示中英双语 `agy` 四档沙箱写实说明（无未翻译残留）。
- [ ] **真实链路端到端验证**：
  - 待用户在实际需求会话中开启 `Claude Code 主理 + Antigravity CLI 执行` 做日常实机体验核验。

---

## 六、数据设计

无数据库 DDL 变更。契约常量小幅扩充：

| 位置 | 字段 / 类型 | 变更说明 |
|------|----------|------|
| `client/contracts/src/runtime.ts`（或模型推理档位校验） | `isReasoningEffort` | 确保 `"off"` 合法通过会话与委派的 `reasoningEffort` 校验 |
| `client/web/src/features/settings/agent-permissions.ts` | `DetailedProfile` | `"codex" \| "claude" \| "agy" \| "opencode"` |

---

## 七、接口设计

无外部 REST 接口变更；仅更新本机 MCP 工具回包文本与入参校验：

1. **`suduo_agent_list`**：
   - 若调用会话为 `workMode === "lead"`，优先列出 `workerAgentIds` 中的 Agent（标明「本会话执行 Agent」），附可选模型 ID 列表（如 `可选模型：gemini-2.5-pro、claude-sonnet-4-5…`）及画像摘要；其余已就绪且 `readOnlyCapable` 的 Agent 单独归入「可用于只读交叉评审（suduo_review_request）」小节，避免误导主理派工。
2. **`suduo_delegate_start`**：
   - `reasoningEffort` 描述更新为 `off / low / medium / high / xhigh / max`；
   - `lead` 模式下若 `agentId ∉ workerAgentIds`，按 ADR-0004 放行并在回包末尾追加 `[注：...]` 非阻塞提醒。

---

## 八、文件结构 / 变更清单

- `[MODIFY] client/contracts/src/codex.ts`（或定义 `REASONING_EFFORTS` / `isReasoningEffort` 处）：确认包含 `"off"` 档位。
- `[MODIFY] client/server/src/infrastructure/runtime/acp/acp-translator.ts`：
  - `commandOf()` 支持 `CommandLine` / `cmd`；
  - `toolItem()` 的 `execute` 分支增加 `agy` 输出退出码解析与非 0 状态同步；
  - `editPaths()` 与 `where` 路径提取补上大写 `Path`。
- `[MODIFY] client/server/src/application/collab/delegation-service.ts`：
  - `onChildEvent()` 监听 `background.tasks-updated` 与 `turn.started (trigger: "agent")`，延后结算直至子会话后台任务与唤醒回合全部完成；
  - `cancel()` 在无前台回合但有后台任务时触发后台中断。
- `[MODIFY] client/server/src/application/collab/delegation-tools.ts`：
  - 注入会话分工查询与模型列表查询；`agentList()` 按 `workerAgentIds` 分组并展示缓存的可选模型；
  - `start()` 对越出 `workerAgentIds` 的委派追加非阻塞提醒（遵循 ADR-0004）。
- `[MODIFY] client/server/src/i18n/messages/zh-CN/acceptance.ts` & `en/acceptance.ts`：补充未勾选执行 Agent 的提示文案、可选模型行文案及 `off` 推理强度说明。
- `[MODIFY] client/server/src/i18n/messages/zh-CN/review.ts` & `en/review.ts`：只读评审示例补上 `agy`。
- `[MODIFY] client/web/src/features/settings/agent-permissions.ts` 及 `client/web/src/i18n/messages/*/settingsAgent.ts`：新增 `agy` 四档模式（文件、命令沙箱、网络）写实权限说明。
- `[MODIFY] client/server/test/acp-runtime.test.ts` & `client/server/test/delegation-acceptance.test.ts`：补充对应回归单测。

---

## 九、依赖与配置

- **依赖前置**：本地未提交的「支持 Google Antigravity CLI（`agy`）」与「全通道后台子 Agent 状态治理」先行合入。
- 无新增第三方依赖，无新增环境变量。

---

## 十、迁移影响与风险

- **受影响**：ACP 工具事件翻译、委派完成收口时机、`lead` 会话的 `suduo_agent_list / suduo_delegate_start` 工具表现、设置页权限说明表。
- **打法**：等当前主工作区进行中的改动提交清场后，拉独立分支按「后端翻译与委派状态机 → 工具守卫与权限文案 → 真实链路 E2E」两步完成。
- **回滚 / 恢复**：纯应用层逻辑且免数据库迁移，如有异常可直接 `git revert`。

| 风险 | 概率 | 影响 | 缓解 |
|------|------|------|------|
| 其他 ACP Agent 输出碰巧包含 `Command exited with code` 字样 | 极低 | 低 | 仅在 `context.agentId === "agy"` 时启用该文本退出码提取，严格隔离不影响其他 ACP Agent。 |
| 用户在会话中途改了「分工」勾选的 Agent | 低 | 低 | `DelegationTools` 每次实时读取会话最新的 `workerAgentIds`，改完下一轮立即按新勾选生效，进行中的旧委派不受影响（遵循 R26）。 |

---

## 变更记录

| 日期 | 版本 | 变更 |
|------|------|------|
| 2026-11-27 | v1.0 | 初版：整理记录 `Claude + agy`（及多执行方组合）完整设计方案 |
| 2026-11-27 | v1.1 | 落地交付：按 ADR-0004 将 `suduo_delegate_start` 未勾选 Agent 改为分组引导 + 非阻塞提醒；补齐 ACP `subagent_update` 状态对象（`{ state: "idle" }`）与 `followupTimer` 唤醒衔接、`describeAcpPermission` 命令提取、`fileChanges` diff 合成及中英权限写实表，通过客户端类型检查、lint 与单测 |
