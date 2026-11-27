---
id: suduo-requirement-lead-worker-agy-001
title: 主理与执行支持 Antigravity CLI（Claude + agy 协作模式）
doc_type: requirement
status: delivered
created: 2026-11-27
---

# 主理与执行支持 Antigravity CLI（Claude + agy 协作模式）需求设计

> 一句话：在「主理 + 执行」体系下完整打通 `Claude + agy`（及 `Claude + agy + Codex` 多执行方）协作闭环，补齐执行方边界约束、`agy` 核实命令与改动量取、内部子 Agent 等待收口、模型透传与权限写实说明 ｜ 最后更新: 2026-11-27
>
> **状态(frontmatter `status`)**：`drafting` 起草 → `planning` 规划 → `delivering` 交付中 → `delivered` 已交付；另有 `deferred` 暂缓 / `cancelled` 取消。由 Claude 手动维护。
>
> 前置与关联：[支持 Google Antigravity CLI（agy）](支持Antigravity-CLI-需求.md)、[对话与讨论附件体验补全及全通道后台子 Agent 状态治理](附件体验补全与全通道后台子Agent治理-需求.md)、[主理与执行：委派验收闭环、Agent 画像与分工预设](主理与执行-委派验收与Agent画像-需求.md)（[ADR-0029](../06_决策记录/ADR-0029-委派要过验收-Agent画像存本机按模型分.md)、[ADR-0030](../06_决策记录/ADR-0030-主理Agent像管自己的子代理一样管执行方-写代码的委派进独立目录采用才合回.md)）。

---

## 需求描述

SuDuo 在 0.17.0 落地了「主理 + 执行」模式（`Claude Code 主理 · Codex 执行`），并于 2026-11-27 在本地接入了 Google **Antigravity CLI（`agy`）**。虽然底层会话分工结构（`workMode = "lead"` + `workerAgentIds: string[]`）已支持勾选多个执行 Agent，但将 `agy` 真正作为执行方与交叉评审方投入日常 `Claude + agy` 或 `Claude + agy + Codex` 协作时，仍存在五处链路缺口：

1. **会话选定的执行方边界未收口**：本机同时安装 `Codex` 与 `agy` 时，即便用户在当前会话只勾选了 `Antigravity CLI`（期望跑纯粹的 `Claude + agy`），主理调用 `suduo_agent_list` 仍会无差别看到未勾选的 `Codex`，可能违背用户选择把任务误派给 `Codex`。
2. **`agy` 命令核实与自动档编辑识别失真**：`agy` 原生工具使用 `CommandLine` 与首字母大写的 `Path`，且命令非 0 退出码体现在输出文本中；现有 ACP 翻译器未适配，导致派工单核实命令（`verify`）永远报「没看到跑过」或将失败命令误判为退出码 `0`，且自动档（`auto`）下可能对工作目录内合法编辑误弹人工确认卡。
3. **委派过早结算截断 `agy` 内部异步子 Agent**：`agy` 在子会话内派生自身 `invoke_subagent` 或后台任务时，首轮回合先结束、后续经响应式唤醒回合汇总交回；现有 `DelegationService` 在首轮回合结束时即立刻判定委派完成并量取 diff，导致拿到半截空结果。
4. **主理无法获知 `agy` 可选模型与 `off` 推理档位**：`suduo_agent_list` 未透传各执行 Agent 已缓存的可选模型 ID，且委派工具说明与校验未纳入 `agy` 的 `off`（「不推理」）档位。
5. **设置页权限表缺少 `agy` 沙箱写实说明**：`agy` 默认以 `agy acp --sandbox` 运行，但权限对照表仍将其归入笼统的通用 `acp` 说明，未体现其沙箱与只读 `research` 隔离的真实边界。

本需求在不新增冗余界面控件的前提下，保持现有复选框多选交互，完整打通 `Claude + agy` 一对一协作及 `Claude + agy + Codex` 多执行方混合调度与交叉互审闭环。

---

## 原话（verbatim）

> 第一轮：
> 梳理一下一个思路和方案：
> 现在 claude 支持了 claude + codex的模式，还需要支持 claude + agy的模式，梳理一下如何实现？
>
> 第二轮：
> 快捷组合预设是什么意思？你是想 我选claude 模型的时候选择 主理的时候 可以同时claude主+agy+codex这种多个组合？
>
> 第三轮：
> 看上去没毛病。方案先记录下来，晚点我们再推进

---

## 二、背景与目标

**目标对齐**：
- 开会话（或会话中途切换分工）选「主理 + 执行」时，直接沿用简洁的复选框：只勾 `Antigravity CLI` 就是纯粹的 **`Claude + agy`**；只勾 `Codex` 就是 **`Claude + Codex`**；两个都勾就是 **`Claude 主理 + agy + Codex`**（由 Claude 按任务类型与两家画像统筹派工、并行独立目录开发、交叉只读评审）。
- 只勾了 `agy` 时，Claude 自主派工严格只派给 `agy`，不乱派给没勾的 `Codex`（但人手动 `@Codex` 或发起只读交叉评审不受限）。
- `agy` 在独立 git worktree 与沙箱中改代码、跑测试、调 `suduo_delegate_submit` 全程顺畅，「自动档」下目录内改文件零点击打扰，即使 `agy` 内部起了子 Agent 也会等彻底跑完再核实交回，SuDuo 量出的文件改动与测试退出码真实准确，委派记录与画像按 `agy + 具体模型` 独立沉淀。

**模拟示例**：
1. **一对一 `Claude + agy`**：小苏新建需求会话，主会话选 `Claude Code`（权限选「越界时确认 / 自动」），分工选「主理 + 执行」并只勾 `Antigravity CLI` → Claude 定好方案后调用 `suduo_delegate_start(agentId: "agy")` 下发结构化派工单与 `verify: ["pnpm test"]` → `agy` 在独立 worktree 分支 `suduo/REQ-188-agy` 中修改文件（自动放行不弹卡）、跑单测（`agy` 内部还起了两个研究子代理，SuDuo 等唤醒汇总回合收口并收到 `suduo_delegate_submit` 后才结算）→ SuDuo 准确识别 `CommandLine` 与退出码 `0`、按 git 量出 diff → Claude 验收下结论 `adopt`，补丁自动合回主工作区，并在 `Antigravity CLI` 当前模型画像下留下一条委派记录。
2. **多执行方 `Claude + agy + Codex` 混合分工与互审**：小苏在项目上把默认分工设为「主理 + 执行：Codex、Antigravity CLI」→ Claude 调 `suduo_agent_list` 读取两家画像，把后端接口派给 `Codex`（worktree A）、前端组件派给 `agy`（worktree B）并行推进 → 后端核心逻辑改完后，Claude 调 `suduo_review_request(agentId: "agy", delegationId)` 让 `agy`（以 `--agent research` 纯只读隔离模式）做独立代码评审，评审意见自动交回 Claude 辅助验收。

- **背景**：团队主力工具已纳入 `Claude Code`、`Codex` 与 `Antigravity CLI（agy）`，需要让 `agy` 完整融入 SuDuo 的主理委派、核实验收、交叉评审与模型画像体系。
- **目标**：
  1. 复用现有复选框支持 `Claude + agy` 单选与 `Claude + agy + Codex` 多选组合，严格守住会话选定的执行方派工边界。
  2. 修正 ACP 翻译器对 `agy` 命令、退出码与文件路径的提取，保证核实结果准确且自动档目录内编辑零点击。
  3. 打通 `DelegationService` 与子会话后台子 Agent / 响应式唤醒回合的收口等待，消除提前结算。
  4. 打通 `agy` 可选模型列表透传、`off` 思考档位、交叉评审说明与设置页沙箱权限写实表。

---

## 三、讨论与决策

### 讨论 1：「分工」界面是否需要额外增加「快捷组合预设胶囊」？

- **备选 A**：在「主理 + 执行」的复选框上方再加一排预设胶囊按钮（如「Claude + Codex」「Claude + agy」「全部」）。缺点：本机常用执行 Agent 只有 2～3 个，多套一层按钮与下方复选框功能重复，增加视觉噪音。
- **最终决策 + 理由**：**不增加多余的预设按钮，直接沿用现有的执行 Agent 复选框多选 +「设为这个项目的默认分工」**。单勾即一对一（`Claude + agy` 或 `Claude + Codex`），全勾即多执行方团队模式（`Claude + agy + Codex`），交互最直观且零学习成本。

### 讨论 2：本机装了多个 Agent，但当前会话只勾了 `agy` 时，`suduo_agent_list` 与 `suduo_delegate_start` 怎么表现？

- **备选 A**：维持现状，`suduo_agent_list` 返回本机所有就绪 Agent，全靠开场主理说明里的一句文字约束。缺点：工具回包里照样平铺了 `Codex` 及其画像，主理模型容易忽略开场名单而把活误派给没勾选的 `Codex`。
- **备选 B**：`suduo_delegate_start` 对不在 `workerAgentIds` 内的 `agentId` 直接报错拒绝。缺点：用户在对话中口头对主理说「顺便让 Codex 试一下」时，底层同样表现为 `origin === "agent"`，硬拒绝会挡住人的明确意图，违反 ADR-0004（「仲裁者是人，不做非红线拒绝式守卫」）与 ADR-0029 R8。
- **最终决策 + 理由**：**用清晰分组引导主理默认遵守分工，越出选定范围时非阻塞提醒而不硬拦（严格遵循 ADR-0004）**：
  1. 当会话处于 `workMode === "lead"` 且配置了 `workerAgentIds` 时，`suduo_agent_list` 明确拆成两段：「本会话选定的执行 Agent（自主派工只从这里选）」（附完整画像与已缓存的可选模型）与「本机其他可用 Agent（未纳入本会话执行分工；仅用于 `suduo_review_request` 只读评审，或用户明确点名时调用）」；
  2. 主理调用 `suduo_delegate_start` 若指向不在 `workerAgentIds` 内的 Agent，照常放行以响应用户可能的口头指示，并在回包末尾附一行 `[注：... 不在本会话选定的执行 Agent 中；如非用户明确点名，后续请只派给本会话选定的执行 Agent]` 非阻塞纠偏提醒；
  3. 用户在输入框手动 `@Agent`、「单独做（`solo`）」会话临时委派，以及调用 `suduo_review_request` 请求独立只读评审，均完全畅通。

---

## 四、功能 / 范围

### 4.1 会话执行方范围守卫与多执行方列表透传

| 项 | 说明 |
|----|------|
| 做什么 | 在 `workMode = "lead"` 会话中约束主理自主派工只针对用户勾选的 `workerAgentIds`；同时在 `suduo_agent_list` 中透传各执行 Agent 已缓存的可选模型列表，支持 `reasoningEffort = "off"`。 |
| 谁用 | 主理 Agent（如 Claude Code）、选择分工的用户 |
| 怎么触发 | 开工或会话顶栏选择「主理 + 执行」并勾选 `Antigravity CLI`（或同时勾 `Codex`），主理调用 `suduo_agent_list` / `suduo_delegate_start` |
| 前置条件 | `agy` 已安装并启用 |
| 预期结果 | 只勾 `agy` 时主理只派给 `agy`；同时勾 `agy + Codex` 时主理可按各自模型画像与可选模型列表按需派工 |

### 4.2 `agy` 原生工具核实与自动档目录内免确认适配

| 项 | 说明 |
|----|------|
| 做什么 | 适配 `agy` 的 `CommandLine` 命令字段、输出文本退出码解析及大写 `Path` 文件路径提取，使 `measureFacts` 核实结果与 `AcpRuntime` 自动档（`auto`）目录内编辑放行准确生效。 |
| 谁用 | 执行委派子任务的 `agy`、验收委派的主理 Agent 與用户 |
| 怎么触发 | `agy` 在委派子会话中读写文件、运行测试/构建命令并交回 |
| 前置条件 | 委派子会话运行在 `AcpRuntime (agentId = "agy")` |
| 预期结果 | 目录内改文件在自动档下无需人工点确认；派工单 `verify` 命令准确识别通过/失败与真实退出码，自述与实测不符时自动标出 |

### 4.3 委派生命周期等待子会话内部后台子 Agent 收口

| 项 | 说明 |
|----|------|
| 做什么 | 当委派子会话（`agy` / Claude / Codex）在前台回合结束时仍有内部后台子 Agent 或后台命令运行，委派状态保持 `running`，将后续响应式唤醒汇总回合纳入同一轮委派，直至后台任务归零且唤醒回合完成后再结算核实与交回。 |
| 谁用 | 发起委派的主理 Agent、被委派的执行 Agent |
| 怎么触发 | 被委派的子会话内部调用 `invoke_subagent`、后台命令或异步子线程 |
| 前置条件 | 前置需求「全通道后台子 Agent 状态治理」已落地 `background.tasks-updated` 事件 |
| 预期结果 | 不会提前截断半截回答或漏收 `suduo_delegate_submit`；取消委派时一并终止子会话后台任务 |

### 4.4 `agy` 交叉评审提示与设置页沙箱权限写实说明

| 项 | 说明 |
|----|------|
| 做什么 | 更新 `suduo_review_request` 工具说明将 `agy` 列入只读评审可选示例；在设置页「执行与安全」及 Agent 详情权限表中为 `agy` 提供单独的写实说明（对应 `--sandbox` 与只读 `--agent research`）。 |
| 谁用 | 主理 Agent、查看权限说明的成员 |
| 怎么触发 | 主理对某次委派发起只读复核；用户打开设置页「AI Agent → Antigravity CLI」或「执行与安全」 |
| 前置条件 | 无 |
| 预期结果 | 主理清楚知道可请 `agy` 做独立只读评审；用户清楚看到 `agy` 四档模式在文件、命令、网络三方面的实际行为 |

---

## 五、业务规则

| 编号 | 规则 | 说明 |
|------|------|------|
| R1 | 保持复选框多选，不增冗余预设控件 | 「主理 + 执行」下直接勾选一个或多个执行 Agent（如单勾 `agy`、单勾 `Codex`、同勾 `Codex + agy`），配合项目默认分工记忆。 |
| R2 | 按 `workerAgentIds` 分组引导与非阻塞提醒 | `workMode === "lead"` 会话中，`suduo_agent_list` 单独列出本会话选定的执行 Agent（附画像与可选模型）并将其他 Agent 归入只读评审区；`suduo_delegate_start` 派给未勾选 Agent 时不硬拒绝（ADR-0004），附非阻塞提醒说明当前选定的执行方。 |
| R3 | 核实命令与退出码以实测为准 | `agy` 执行命令须提取真实命令串（`CommandLine`）与真实退出码（含工具输出中的非 0 退出码），不得将摘要标题当命令，也不得将非 0 退出码记为通过。 |
| R4 | 自动档目录内改文件零点击 | `agy` 在独立 worktree 或项目目录内修改文件时，`auto` 档自动放行；越出子会话工作目录或沙箱越界命令照常弹确认卡（遵循 ADR-0030）。 |
| R5 | 子会话后台任务未清零前委派不收口 | 委派子会话存在活跃 `background.tasks-updated`（或 `awaitingFollowup`）及关联 `trigger: "agent"` 唤醒回合时，委派不得提前 `finish`；取消委派同步终止后台任务。 |
| R6 | 画像按 `agy + 实际模型` 独立积累 | `agy` 委派记录、监督档位与派工须知按 `("agy", modelKey)` 独立存储与继承，不内置预设评价（遵循 ADR-0029）。 |

---

## 六、边界 / 不做项

- **不在界面新增单独的「预设组合下拉/胶囊栏」**：直接用现有复选框表达单执行方或多执行方组合。
- **不内置对 `agy` 任何模型的预设画像评价或固定角色**：由日常委派记录、主理总结与用户编辑自然沉淀。
- **不放开房间（群聊）共享白名单**：`agy` 仅用于个人本机会话的主理/执行/试做/评审，`ROOM_SHAREABLE_AGENT_IDS` 不变（ADR-0026）。
- **不新增数据库表迁移**：完全复用 036～038 已建好的委派、独立分支与画像表结构。

---

## 七、开放问题 / 假设

| 问题 / 假设 | 当前倾向 / 结论 |
|------|----------|
| 分工交互采用多选复选框还是单选预设 | 已闭环：用户已确认保留现有复选框多选（同时支持 `Claude + agy` 与 `Claude + agy + Codex`）。 |
| 独立 git worktree 下 `agy acp --sandbox` 对 `.git` 指针文件的访问表现 | 移交实施实测：在真实 macOS Seatbelt 沙箱下验证 `agy` 在 `<dataDir>/worktrees/...` 子目录内的读写与单测执行；快照与合回均由宿主机 SuDuo 完成，不依赖子会话执行 `git commit`。 |

---

## 八、拆分预览

- **前置收口**：完成并提交当前本地未入库的「支持 `agy`」与「全通道后台子 Agent 状态治理」
- **分片 1（后端执行与核实闭环）**：`acp-translator.ts`（`CommandLine` / 真实退出码 / 大写 `Path`）+ `delegation-service.ts`（等待子会话后台任务与唤醒回合收口）+ 会话 `workerAgentIds` 派工守卫与模型列表透传
- **分片 2（界面权限说明与真实链路验收）**：`agent-permissions.ts` 补齐 `agy` 四档沙箱写实说明 + `review.ts` 提示词更新 + 单测与 `Claude ↔ agy` 真实链路端到端验证

---

## 九、数据(草案)

- **免数据库迁移**：直接复用 `sessions.work_mode`、`sessions.worker_agents_json`、`project_work_modes`、`delegations`、`delegation_records`、`agent_profiles`（`agent_id = "agy"`）。
- **推理强度取值**：委派与模型配置打通 `"off" | "low" | "medium" | "high" | "xhigh" | "max"`。

---

## 十、接口(草案)

无新增 HTTP 端点；调整内部 MCP 会话工具行为：

| 工具 | 作用变更 |
|------|------|
| `suduo_agent_list` | 在 `lead` 会话中按 `workerAgentIds` 分组列出「本会话选定的执行 Agent」与其他只读评审可用 Agent，并附带各执行 Agent 已缓存的可选模型 ID 清单 |
| `suduo_delegate_start` | 在 `lead` 会话下指向未勾选的 `agentId` 时附加非阻塞提醒（不硬拒绝，遵循 ADR-0004）；`reasoningEffort` 支持 `"off"` |
| `suduo_review_request` | 工具描述补入 `agy` 作为只读交叉评审可选 Agent |

---

## 十一、界面 / 页面布局

```
┌─ 开始会话 / 会话顶栏分工弹窗 ─────────────────────────────────────┐
│ AI Agent: [ Claude Code                                      ▾ ]  │
│ 权限:     [ 越界时确认（自动）                                ▾ ]  │
│                                                                   │
│ 分工                                                              │
│ ┌───────────────────────────┐  ┌───────────────────────────────┐  │
│ │ ○ 单独做                   │  │ ● 主理 + 执行                  │  │
│ │   这个会话的 Agent 自己做完 │  │   Claude Code 负责方案与验收…  │  │
│ └───────────────────────────┘  └───────────────────────────────┘  │
│ ┌─ 执行 Agent ──────────────────────────────────────────────────┐ │
│ │ [✓] Antigravity CLI      （只勾它 = Claude + agy）             │ │
│ │ [✓] Codex                （都勾上 = Claude 统筹 agy + Codex）  │ │
│ └───────────────────────────────────────────────────────────────┘ │
│ [ ] 设为这个项目的默认分工                                        │
└───────────────────────────────────────────────────────────────────┘
```

---

## 十二、交互 / 流程

```
用户选 Claude Code +「主理 + 执行」（勾 agy，或勾 agy + Codex）
  │
  ▼
Claude 调 suduo_agent_list（拿到本会话选定的执行方、可选模型、各模型画像与派工须知）
  │
  ├─► 派工 suduo_delegate_start(agentId: "agy", scope, acceptance, verify)
  │     └─► SuDuo 建独立 git worktree → 启动 agy acp --sandbox
  │           ├─ 目录内 edit_file/write_file(Path) 自动放行（零点击）
  │           ├─ 若 agy 派生内部 invoke_subagent，DelegationService 等唤醒汇总回合收口
  │           └─ agy 跑测试 run_command(CommandLine) 并调 suduo_delegate_submit
  │
  ├─► SuDuo 结算核实（git diff 改动 + 超范围检查 + 真实退出码对账）
  │
  ├─► （可选）Claude 调 suduo_review_request(agentId: "codex" 或 "agy", delegationId) 只读互审
  │
  └─► Claude 调 suduo_delegate_verdict(adopt / rework / takeover / discard)
        └─► 自动打补丁合回主目录 + 收起 worktree 留分支 + 写入 agy 对应模型的委派记录与画像
```

---

## 十三、风险

| 风险 | 概率 | 影响 | 缓解 |
|------|------|------|------|
| `agy` 命令输出格式在不同版本间微调导致退出码正则未命中 | 低 | 中 | 优先读取结构化字段（`rawOutput.exitCode` / `status === "failed"`），输出文本 `Command exited with code N.` 作为针对 `agy` 的补充解析，未命中时回退既有布尔逻辑。 |
| 独立 worktree 的 `.git` 指向外部主仓库目录，触发 `agy --sandbox` 写 `.git` 拦截 | 中 | 低 | 派工说明已明确禁止子会话提交或切分支，git 快照与补丁全部由宿主机 `DelegationWorkspaces` 执行；实施时做真实链路验证。 |
| 子会话后台唤醒回合异常挂起导致委派一直处于运行中 | 低 | 中 | 复用 `AcpRuntime` 已有的 `reactiveIdleMs` 自动收口与进程退出清零兜底，且委派卡「停止」可一键中断前台与后台任务。 |

---

## Claude 解读

这项需求的核心不是重做一套「Claude + agy 专用模式」，而是把现有「主理 + 执行」在接入第 2 个主力执行引擎（`agy`）后暴露出来的**派工范围守卫、工具字段翻译、异步子代理收口等待、模型与沙箱权限透明度**一次性补齐，从而让 `Claude + agy` 和 `Claude + agy + Codex` 都达到生产可用的零摩擦体验。

---

## 歧义点

无遗留待用户拍板项（多选复选框交互方式与整体方案已获用户确认，待当前工作区改动收尾后推进实施）。

---

## 保真差异

- **相对原话的归纳与扩展**：
  1. 用户提出支持 `Claude + agy` 模式并确认多执行方组合方式；整理时结合代码实查，补充了 `suduo_agent_list` / `suduo_delegate_start` 按 `workerAgentIds` 收口自主派工边界、`acp-translator` 适配 `CommandLine` / `exitCode` / `Path`、以及 `DelegationService` 等待子会话内部后台任务收口三项底层闭环条件。
  2. 严格遵循 ADR-0004、ADR-0029、ADR-0030：不引入额外人工确认弹窗，不限制人手动 `@Agent` 与只读交叉评审。
