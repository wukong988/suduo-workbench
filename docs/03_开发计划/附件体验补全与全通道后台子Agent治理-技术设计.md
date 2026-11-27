---
id: suduo-tech-design-attachments-and-subagents-001
title: 对话与讨论附件体验补全及全通道后台子 Agent 状态治理 技术设计
doc_type: technical_design
requirement_id: suduo-requirement-attachments-and-subagents-001
expression_spec: v1
updated: 2026-11-27
---

# 对话与讨论附件体验补全及全通道后台子 Agent 状态治理 技术设计

> 一句话：复用现有同源安全流与右侧 Drawer 预览器打通图片灯箱及多类型附件分层投递，并通过统一的 `background.tasks-updated` 快照事件与 `session_threads` 子线程绑定实现三通道后台子 Agent 全链路治理 ｜ 最后更新: 2026-11-27
>
> **无独立 status** —— 跟随 `requirement_id` 指向的需求。

---

## 一、设计概述

**目标对齐**：在不新增数据库迁移、不破坏历史事件与附件兼容性的前提下，分三片完成交付：① 抽离群聊已验证的大图灯箱组件复用于会话气泡与草稿；② 引入运行时中立的 `background.tasks-updated` 账本事件、打通 `InterruptService` 后台停止、在 `session_threads` 注册 Codex 子线程修复审批死锁与串流、在 `AcpRuntime` 精准隔离历史回放以放行响应式唤醒回合；③ 将会话附件升级为保留原文件名的 50 MB 二进制/表单上传，按 Claude / Codex / ACP 原生协议分层映射 `local-file`，并同步扩充云端 `file-types.ts` 与房间在线预览。

| 项 | 说明 |
|----|------|
| 名称 | 对话与讨论附件体验补全及全通道后台子 Agent 状态治理 |
| 核心职责 | 个人对话图片灯箱与多文件上传/投递/预览；群聊研发文件格式扩充与在线预览；Claude / Codex / `agy` 子 Agent 与后台任务状态、审批、唤醒统一治理 |
| 设计原则 | 原生协议优先 + 统一账本模型（ADR-0014）；先落账本后投影；同源预览零脚本执行（ADR-0026）；人作仲裁、停止幂等不拒绝（ADR-0004） |
| 需求来源 | [附件体验补全与全通道后台子Agent治理-需求.md](../02_需求设计/附件体验补全与全通道后台子Agent治理-需求.md) |
| 覆盖范围 | `client/contracts`、`client/server`、`client/web`、`cloud/server`（及 `cloud/contracts` 如需同步常量） |
| 不覆盖 | 服务端 `.docx/.pptx` 转码；将 CLI 内部子线程拆成左栏独立会话 |

---

## 二、方案与架构

```
┌────────────────────────────── 1. 附件与预览链路 ──────────────────────────────┐
│  Composer (拖拽/粘贴/选文件 ≤50MB)                                             │
│     │ POST /api/v1/projects/:id/attachments (二进制流 + X-File-Name，兼容JSON) │
│     ▼                                                                        │
│  attachment-store: .suduo/attachments/<uuid>/<safeFileName> (兼容旧平铺文件)   │
│     ├── 前端渲染：UserBubble / Composer ──► 图片弹 Lightbox / 文档开右栏 Drawer │
│     └── MessageService.mapContent (local-file)                               │
│            ├── ClaudeRuntime : ≤20MB PDF -> document块; ≤32KB文本内联; 其余路径 │
│            ├── CodexRuntime  : { type: "mention", name, path } (+小文本内联)   │
│            └── AcpRuntime    : { type: "resource_link", uri } (+小文本内联)    │
└──────────────────────────────────────────────────────────────────────────────┘

┌──────────────────────── 2. 全通道子 Agent 与后台任务链路 ──────────────────────┐
│  ClaudeRuntime                 CodexRuntime                  AcpRuntime(agy) │
│  - liveTasks / task_progress   - thread/started(parentId)    - replaying标志 │
│  - reserveAgentTurn 衔接保活    - 注册 session_threads 子线程  - 唤醒开agent轮 │
│  - run_in_background 步骤跟踪   - 子线程审批入账 & 原路回包    - subagent路由  │
│            │                             │                         │         │
│            └─────────────────────────────┼─────────────────────────┘         │
│                                          ▼                                   │
│                 EventLedger: background.tasks-updated (快照事件)              │
│                                          │                                   │
│       ┌──────────────────────────────────┼────────────────────────────────┐  │
│       ▼                                  ▼                                ▼  │
│  服务端运行态归约                   前端会话投影 & 状态栏            Interrupt │
│  - session-run-status-reducer     - headStatus: 后台运行中(N)       - 无前台轮 │
│  - SessionList / MyWorkbench      - attention通知 & queue防抢跑      时停后台  │
└──────────────────────────────────────────────────────────────────────────────┘
```

| 关键原则 | 说明 |
|----------|------|
| 快照覆盖而非逐条配对 | 后台任务采用完整快照事件 `background.tasks-updated`（入 `BACKFILL_LATEST_ONLY_EVENT_TYPES`），历史回填只取最后一条，彻底避免漏配 `started/ended` 导致算错数量。 |
| 零 DDL 迁移复用 `session_threads` | `session_threads` 表已有 `role`、`ordinal`、`is_primary`，且唯一索引仅约束 `WHERE is_primary = 1 AND state = 'attached'`；Codex 子线程以 `is_primary = 0, role = 'subagent', ordinal = nextOrdinal` 挂入即可原生打通 `RuntimeEventIngestor` 与 `ApprovalService`。 |
| 附件新旧路径双兼容 | 新附件存 `<uuid>/<safeFileName>`（`attachmentId = "<uuid>/<safeFileName>"`），旧附件 `<uuid>.<ext>` 原样保留；路径校验允许最多两段安全文件名、严禁 `..` 与符号链接越界。 |

**与现有系统的关系 / 边界**：

| 涉及模块 | 本设计如何动它 | 保留 / 不动什么 |
|----------|----------------|------------------|
| `client/web` 灯箱与文件卡片 | 从 `RoomFile.tsx` 抽离公共 `ImageLightbox` 供 `RoomFile`、`UserBubble`、`Composer` 共用；会话非图片附件点击调既有 `openPreview` | 不重写 `Drawer.tsx` 已有的 PDF/Sheet/CSV/Markdown/Monaco 预览器 |
| `client/server` 附件存储与 HTTP | 扩展 `attachment-store.ts` 支持常见文件集、50 MB 上限与二进制流上传，保留旧 JSON Base64 兼容 | 不改 `/files/raw` 的安全响应头与 `path-guard` 越界守卫 |
| `client/server` 三大 Runtime | 补齐 `background.tasks-updated` 发射、`stopBackgroundTasks`、Codex 子线程映射、ACP 唤醒回合与子会话权限代理 | 不改主线程同步回合的既有事件格式与模型配置逻辑 |
| `cloud/server` 房间文件类型 | 扩充 `file-types.ts` 的 `EXTENSION_CONTENT_TYPES` 并确保新增代码/配置 `inline` 返回 `text/plain` | 不动云端存储卷结构、鉴权与分片下载逻辑 |

---

## 三、关键决策与取舍

- **附件上传传输格式**：选 **原始二进制流请求体（`application/octet-stream` + 请求头带 URL 编码文件名与真实 MIME）并向后兼容旧 JSON Base64**，因为 50 MB 文件若走 JSON Base64 会膨胀至 ~67 MB 字符串并在前后端产生双倍内存拷贝；不选引入 `@fastify/multipart` 新第三方包，因为单文件流式读取 + 请求头元信息零依赖、代码极简且天然适配现有幂等包装（以请求头 `Idempotency-Key` 标识）。
- **Codex 子线程内部消息呈现**：选 **子线程审批入主会话审批坞、子线程运行态汇入 `background.tasks-updated` 与 `collabAgentToolCall` 步骤摘要，过滤子线程内部零散 `message.delta` / `turn.*` 不入主会话顶层气泡**；没选把子线程所有 `turn.*` 直接灌入主会话账本，因为并行 3 个子 Agent 同时吐字会把主会话对话流搅成乱序碎片，且会让 `uniqueRunningTurn` 误报多活跃回合冲突。
- **ACP 历史回放与响应式唤醒区分**：选 **在 `AcpSession` 上维护显式的 `replayingHistory: boolean`（仅在 `connection.loadSession` 调用期间为 `true`）**；淘汰原来 `if (this.turnId === null) return []` 的粗暴守卫——当非回放期收到 `session/update` 且 `turnId === null` 时，自动开启一轮 `trigger: "agent"` 回合，并在静默稳定（或进程进入下一状态）时收口（若 `agy` 在后续更新流结束，配合成对收口定时器或进程事件确保回合必有终态）。

---

## 四、核心流程 / 逻辑

### 4.1 全通道后台子 Agent 状态与中断收口流程

```
[Claude / Codex / agy 运行时]
  ├─ 子 Agent / 后台任务启动或进度变化
  │    └─► 发出 RuntimeEventDraft { type: "background.tasks-updated", payload: { tasks: [...] } }
  ├─ Claude 进入 reserveAgentTurn 等待汇总首字
  │    └─► payload.awaitingFollowup = true（填平最后一个子任务结束到 message_start 之间的空窗）
  ├─ 汇总回合 message_start / turn.started(trigger="agent") 发出
  │    └─► 若无剩余后台任务，发出 { tasks: [], awaitingFollowup: false }，由前台回合接棒 running=true
  └─ 用户在「后台运行中（无前台回合）」点击「停止」
       └─► POST /api/v1/sessions/:id/interrupt
             ├─ InterruptService 查无前台 runningTurn，但查到账本最新 backgroundTasks 非空
             ├─ 调用 runtime.stopBackgroundTasks({ sessionId, threadRef })
             │    ├─ Claude : 对每个 liveTask 调 query.stopTask?.(id) 并 closeQuery
             │    ├─ Codex  : 对该会话活跃子线程发 turn/interrupt + thread/backgroundTerminals/clean
             │    └─ ACP    : 终止当前等待后台任务的进程并清理子会话表
             └─ 账本追加 background.tasks-updated { tasks: [], awaitingFollowup: false }（幂等兜底）
```

### 4.2 Codex `CollabAgent` 子线程绑定与审批链路

```
Codex app-server 发出 thread/started { thread: { id: C, parentThreadId: P, agentNickname, agentRole } }
  1. CodexRuntime 查 threadSessions.get(P) -> 得到所属 sessionId（递归支持孙线程）
  2. 记录 childThreads.set(C, { parentThreadId: P, sessionId, nickname, role })，threadSessions.set(C, sessionId)
  3. 发出内部事件 thread.subagent-attached { parentThreadId: P, agentNickname, agentRole } (threadRef = C)
  4. RuntimeEventIngestor 收到 thread.subagent-attached：
     在 session_threads 表幂等插入 (sessionId, threadId=C, role="subagent", is_primary=0, ordinal=nextOrdinal)
  5. 子线程 C 发起命令/文件审批或 SuDuo MCP 写工具确认：
     ├─ RuntimeEventIngestor 按 C 查到刚绑定的 subagent session_thread -> 正常写入 approvals 表并推送前端
     └─ 用户点「允许」-> ApprovalService 取出 subagent binding (threadRef.threadId === C)
          -> 调 CodexRuntime.approve({ threadRef: C, ... }) -> 精确匹配 pendingApprovals，原路回包给 Codex！
```

**模拟示例（Codex 非阻塞子线程 + 审批）**：
1. 用户在会话 `S1`（主线程 `T_main`）让 Codex 并行检查前后端目录并修复一处配置。
2. Codex 调用 `spawnAgent` 创建子线程 `T_sub1`：收到 `thread/started (parentThreadId: T_main)` 后，`CodexRuntime` 将 `T_sub1` 关联到 `S1`，`RuntimeEventIngestor` 在 `session_threads` 写入 `ordinal = 1, is_primary = 0, role = "subagent"`。
3. 若主线程 `T_main` 先结束当前回合而 `T_sub1` 仍在运行，`CodexRuntime` 根据 `busyThreads.has(T_sub1)` 发出 `background.tasks-updated`（`tasks: [{ taskId: T_sub1, kind: "agent", title: "子 Agent · Explorer" }]`），界面顶栏与状态行保持「后台运行中（1）」。
4. `T_sub1` 请求修改受保护文件，`approval.requested` 落入 `S1` 审批坞，用户点击「允许」，`ApprovalService` 将决策回传给 `T_sub1`，`T_sub1` 完成后 `busyThreads` 清空，发出 `background.tasks-updated: { tasks: [] }`，会话平滑变为「已完成」。

| 处理规则 | 说明 |
|----------|------|
| 严禁未知 `threadId` 跨会话兜底 | `CodexRuntime.sessionHintFor(threadId)` 改为：**只有 `threadId === undefined` 且允许兜底时**才回退到 `pendingSessionId ?? onlyValue`；凡带具体 `threadId` 但不在映射表中的事件一律不串挂到其他会话。 |
| 防僵尸后台状态三重收口 | ① 运行时 `closeQuery` / `onExit` / 连接断开必发 `{ tasks: [] }`；② 服务启动 `closeRunningTurnsAfterRestart` 扫描最后一条 `background.tasks-updated` 非空的会话补发清零事件；③ `InterruptService` 支持无前台回合时强制清零。 |
| ACP 唤醒回合自动收口 | `AcpRuntime` 在 `turnId === null` 且 `replayingHistory === false` 时收到 `agy` 响应式更新，自动开启 `trigger: "agent"` 回合；通过去抖收口器（如流式块与工具全部闭环后静默 1.5s，或新 `session/prompt` 到来 / 进程退出前）自动调用 `finishTurn("end_turn")` 收口，保证回合不悬空。 |

---

## 五、测试策略

- [ ] **单元测试（`client/server/test`）**：
  - `attachment-store.test.ts`：覆盖常见扩展名校验、50 MB 边界、文件名清洗与 `<uuid>/<safeFileName>` 落盘、旧 `<uuid>.png` 兼容读取、符号链接越界拦截。
  - `message-service.test.ts`：`local-file` 到 `RuntimeInput` 映射及三通道（Claude PDF `document` / 文本内联 / 路径降级、Codex `mention`、ACP `resource_link`）转换断言。
  - `claude-runtime.test.ts`：`background_tasks_changed` + `task_progress` 发出 `background.tasks-updated`、`reserveAgentTurn` 空窗保活、`run_in_background: true` 步骤不秒完成、`stopBackgroundTasks` 停止并清零。
  - `codex-runtime.test.ts`：`thread/started (parentThreadId)` 子线程注册、子线程触发审批入账与 `approve()` 成功回包、多会话下未知子线程不串台、后台子线程运行态更新。
  - `acp-runtime.test.ts`：`loadSession` 历史回放严格忽略 vs 回合外 `agy` 响应式唤醒自动开 `trigger: "agent"` 回合、`subagent_update` 子 `sessionId` 权限代理、后台任务存在时闲置定时器延展至 `backgroundIdleMaxMs`。
  - `session-run-status-reducer.test.ts` & `interrupt-service.test.ts`：无前台回合但有后台任务时 `running === true`、重启恢复自动清零、点击停止不抛 409 并成功收口。
- [ ] **单元测试（`client/web/src`）**：
  - `reducer.test.ts` / `timeline.test.ts`：`image-url` 与 `local-file` 气泡投影、`background.tasks-updated` 驱动 `headStatus` 与状态行、`attention` 不提前通知、`queue` 不提前抢跑。
- [ ] **单元测试（`cloud/server/test`）**：
  - `file-types.test.ts`：新增 `.ts/.py/.go/.rs/.sql/.sh/.patch/.toml/.jsonl/.mp3` 等扩展名通过校验，且代码/HTML/SVG 在 `inline` 下返回 `text/plain; charset=utf-8`。
- [ ] **质量门**：`client/` 与 `cloud/` 分别全量通过 `pnpm typecheck`、`pnpm lint`、`pnpm test`，并由独立 subagent 完成代码审查（含 ADR-0004 守卫检查）。

---

## 六、数据设计

| 实体 / 事件 / 表 | 关键字段 | 说明 |
|------|----------|------|
| `AttachmentDto`（`client/contracts`） | `id`, `projectId`, `relativePath`, `fileName`, `mediaType`, `size`, `kind: "image" \| "file"` | `id` 为相对 `.suduo/attachments/` 的安全子路径（如 `<uuid>/spec.pdf`）；旧记录无 `fileName` 时取 `basename(id)` |
| `MessageContent` / `RuntimeInput` | 新增 `{ type: "local-file", attachmentId, fileName, mediaType, size }`（`RuntimeInput` 另带解析后的绝对 `path`） | 向后兼容已有 `local-image` / `image-url` / `text` / `skill` |
| `KnownEventType` | 新增 `"background.tasks-updated"`、`"thread.subagent-attached"` | `"background.tasks-updated"` 列入 `BACKFILL_LATEST_ONLY_EVENT_TYPES` |
| `BackgroundTasksUpdatedPayload` | `tasks: Array<{ taskId: string; kind: "agent" \| "command" \| "other"; title: string; detail?: string; startedAt?: number }>`, `awaitingFollowup?: boolean` | 完整快照；`tasks.length === 0 && !awaitingFollowup` 表示后台空闲 |
| `session_threads`（现有 SQLite 表，免迁移） | `role = "subagent"`, `is_primary = 0`, `ordinal = nextOrdinal(sessionId)` | `SessionThreadRepository` 新增 `attachSubagentIfAbsent(...)` 计算该会话 `COALESCE(MAX(ordinal), -1) + 1` 插入，避开 `UNIQUE(session_id, ordinal)` 冲突 |

---

## 七、接口设计

| 端点 | 方法 | 作用 | 认证 |
|------|------|------|------|
| `/api/v1/projects/:projectId/attachments` | `POST` | 支持两种请求体：① `Content-Type: application/octet-stream`（`bodyLimit: 52_428_800`），通过 `X-SuDuo-File-Name`（URL 编码）与 `X-SuDuo-Media-Type` 传元数据；② 兼容旧 `application/json`（`{ fileName?, mediaType, dataBase64 }`） | 本机口令 / Cookie |
| `/api/v1/sessions/:sessionId/interrupt` | `POST` | `InterruptAccepted.turnId` 允许后台停止时返回 `""`（或 `"background"` 哨兵值，前端不依赖该返回值做归属）；同时清理前台回合或后台任务 | 本机口令 / Cookie |
| `/api/v1/sessions` & `/api/v1/projects/:id/sessions/run-status` | `GET` | `SessionRunStatusDto` 新增可选字段 `backgroundTaskCount?: number`（`running` 在前台或后台忙碌时均为 `true`，`activity` 优先取前台步骤，无前台步骤时取后台任务标题） | 本机口令 / Cookie |

---

## 八、文件结构 / 变更清单（按三片交付顺序组织）

### 分片 1：个人对话图片缩略图与点击大图灯箱预览
- `[NEW] client/web/src/components/ImageLightbox.tsx`：从 `RoomFile.tsx` 抽离通用高清图片灯箱与缩略图组件（支持缩放适应、`Esc` 关闭、下载、可选「在文件管理器中定位」动作）。
- `[MODIFY] client/web/src/features/rooms/components/RoomFile.tsx`：改为复用 `ImageLightbox`，并在 `RoomFiles` 开启文档/代码/音频在线预览入口。
- `[MODIFY] client/web/src/features/sessions/stream/UserBubble.tsx`：将静态「图片附件」芯片替换为缩略图陈列，点击打开 `ImageLightbox`（按主项目 `projectId` 拼接 `/files/raw` 地址，兼容试做 worktree 会话）。
- `[MODIFY] client/web/src/components/Composer.tsx`：草稿区与待发队列芯片支持本地 `URL.createObjectURL` / `/files/raw` 缩略图预览与点击打开灯箱。
- `[MODIFY] client/web/src/event-projection/reducer.ts`：补齐用户消息中 `image-url` 附件的投影保留。

### 分片 2：全通道（Claude / Codex / `agy`）子 Agent 与后台任务统一治理
- `[MODIFY] client/contracts/src/events.ts`：新增 `"background.tasks-updated"`、`"thread.subagent-attached"` 与 `BackgroundTasksUpdatedPayload`，纳入 `BACKFILL_LATEST_ONLY_EVENT_TYPES`。
- `[MODIFY] client/contracts/src/runtime.ts` & `api.ts`：`AgentRuntime` 新增可选 `stopBackgroundTasks?`；`SessionRunStatusDto` 补充可选 `backgroundTaskCount`。
- `[MODIFY] client/server/src/infrastructure/db/repositories/session-thread-repository.ts`：新增 `attachSubagent`（自动分配递增 `ordinal` 并幂等处理 `UNIQUE(runtime_id, thread_id)`）。
- `[MODIFY] client/server/src/infrastructure/db/repositories/event-repository.ts`：`listRunStatusEventsForSessions`、`listRunningTurnRefs` / 新增 `activeBackgroundTasks(sessionId)` 与重启扫描方法 `listSessionsWithOpenBackgroundTasksThrough(throughSeq)`。
- `[MODIFY] client/server/src/application/session-run-status-reducer.ts`、`session-run-status-service.ts`、`session-list-service.ts`、`my-workbench-service.ts`：消费 `background.tasks-updated`，输出 `running`、`backgroundTaskCount` 与后台任务 `activity`。
- `[MODIFY] client/server/src/application/runtime-event-ingestor.ts`：处理 `thread.subagent-attached` 自动绑定 `session_threads`，使子线程 `approval.requested` 顺畅入账。
- `[MODIFY] client/server/src/application/interrupt-service.ts` & `message-service.ts`：无前台回合但有后台任务时支持一键停止收口；`closeRunningTurnsAfterRestart` 同步补发后台清零事件。
- `[MODIFY] client/server/src/infrastructure/runtime/claude/claude-runtime.ts` & `claude-translator.ts`：发射 `background.tasks-updated`（含 `task_progress` 与 `reserveAgentTurn` 衔接）、实现 `stopBackgroundTasks`、跟踪 `run_in_background: true` 步骤直至 `task_notification` 才标完成。
- `[MODIFY] client/server/src/infrastructure/runtime/codex/codex-runtime.ts` & `codex-event-normalizer.ts`：跟踪 `parentThreadId` 子线程、禁止未知 `threadId` 串会话兜底、过滤子线程内部流式气泡以免污染主时间线、发射 `background.tasks-updated`、丰富 `collabAgentToolCall` 展示、实现 `stopBackgroundTasks`。
- `[MODIFY] client/server/src/infrastructure/runtime/acp/acp-runtime.ts` & `acp-translator.ts`：用 `replayingHistory` 精准隔离 `loadSession` 回放、非回放期回合外更新自动开启 `trigger: "agent"` 回合、`subagent_update` 子会话权限代理与后台保活（6 小时上限 + `backgroundOnlySessions`）、`invoke_subagent` / `task` 映射为子 Agent 步骤卡。
- `[MODIFY] client/web/src/event-projection/reducer.ts`、`timeline.ts`、`session/run-state.ts`、`session/queue.ts`、`features/sessions/attention.ts`、`SessionHeader.tsx`、`SessionRuntime.tsx`、`i18n`：前端投影消费 `backgroundTasks`，展示「后台运行中（N）」与停止按钮，修正通知与队列时机，丰富子 Agent 步骤展示。

### 分片 3：个人对话与群聊常见文件类型全面支持与在线预览
- `[MODIFY] cloud/server/src/application/rooms/file-types.ts`（及对应测试）：扩充全部常见源码、脚本、SQL、补丁、配置、数据与音频扩展名，确保代码/配置 `inline` 响应为 `text/plain; charset=utf-8`。
- `[MODIFY] client/server/src/application/session-tools/room-tools.ts`：同步扩充 `TEXT_EXTENSIONS` 使房间共享 `@Agent` 可直接读取新增文本格式。
- `[MODIFY] client/contracts/src/api.ts` & `runtime.ts`：扩展 `AttachmentDto`、`MessageContent`、`RuntimeInput`（新增 `local-file`）。
- `[MODIFY] client/server/src/infrastructure/workspace/attachment-store.ts`、`workspace-service.ts`、`http-server.ts`：支持 50 MB 二进制流与常见文件扩展名校验，保存至 `.suduo/attachments/<uuid>/<safeFileName>`，兼容旧接口。
- `[MODIFY] client/server/src/application/message-service.ts` 及三通道输入映射（`codex-input-mapper.ts`、`claude-runtime.ts`、`acp-runtime.ts`）：校验 `local-file` 路径并按 Claude（原生 PDF `document` / 小文本内联 / 路径）、Codex（`mention` + 小文本内联）、ACP（`resource_link` + 小文本内联）分层投递。
- `[MODIFY] client/web/src/api/client.ts`、`Composer.tsx`、`UserBubble.tsx`、`features/rooms/components/RoomFile.tsx`：前端放开常见文件选择/拖拽/粘贴，气泡渲染文件卡片，会话内单击调用 `openPreview` 在右侧 `Drawer` 直接预览，群聊内支持文本/代码/PDF/音频在线预览弹窗。

---

## 九、依赖与配置

| 依赖 / 常量 | 默认值 | 说明 |
|----------|--------|------|
| `MAX_SESSION_ATTACHMENT_BYTES` | `50 * 1024 * 1024`（50 MiB） | 个人对话单文件上传上限（与云端房间单文件默认上限对齐） |
| `CLAUDE_INLINE_PDF_MAX_BYTES` | `20 * 1024 * 1024`（20 MiB） | Claude 原生多模态 PDF `document` 块直传上限；超出自动降级为路径引用 |
| `INLINE_TEXT_ATTACHMENT_MAX_BYTES` | `32 * 1024`（32 KiB） | UTF-8 文本/代码/补丁附件自动随消息内联的大小上限 |
| `ACP_BACKGROUND_IDLE_MAX_MS` | `6 * 60 * 60_000`（6 小时） | `AcpRuntime` 有活跃后台子 Agent 时的进程闲置保活上限（与 `ClaudeRuntime` 对齐） |

无新增第三方 npm 依赖，无新增环境变量。

---

## 十、迁移影响与风险

- **受影响**：会话附件上传与渲染、三通道 Runtime 事件流与运行态归约、云端房间/需求附件扩展名校验。
- **打法**：严格按 **分片 1 → 分片 2 → 分片 3** 渐进实施，每片独立跑通单测与类型检查，最终全量过 `client/` 与 `cloud/` 质量门并做独立 subagent 代码审查。
- **回滚 / 恢复**：无 SQLite / PostgreSQL 表结构迁移；新增事件类型与 DTO 字段均为加法式向后兼容，旧会话记录与旧附件文件无需迁移即可正常打开，必要时可直接 `git revert` 回退。

| 风险 | 概率 | 影响 | 缓解 |
|------|------|------|------|
| Codex 子线程 `ordinal` 并发插入撞 `UNIQUE(session_id, ordinal)` | 低 | 中 | 本机 SQLite 为单连接同步 `better-sqlite3`，在同一同步事务内读取 `MAX(ordinal) + 1` 并按 `(runtime_id, thread_id)` 先查后插，天然无竞态。 |
| 二进制伪装成 `.txt` / `.ts` 被当作 UTF-8 内联产生乱码 | 中 | 低 | 内联前做首 8 KB NUL 字节与 UTF-8 合法性检测（`TextDecoder("utf-8", { fatal: true })`），非纯文本一律只传路径不内联。 |

---

## 变更记录

| 日期 | 版本 | 变更 |
|------|------|------|
| 2026-11-27 | v1.0 | 初版：涵盖对话图片灯箱、全通道子 Agent 统一治理、对话与群聊多文件支持三片方案 |
