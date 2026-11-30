---
id: suduo-tech-design-agent-integration-capability-001
title: Agent 接入整合与能力层 技术设计
doc_type: technical_design
requirement_id: suduo-requirement-agent-integration-001, suduo-requirement-capability-layer-001
expression_spec: v1
updated: 2026-10-13
---

# Agent 接入整合与能力层 技术设计

> 一句话：在 0.11.0 多 Agent 架构上，按 Agent 加「接入方式 + 本机 Key」，会话启动时按各家的会话级通道注入，不再写 Agent 的配置文件；设置与首启改成以 Agent 为中心；再以本机工具服务为骨架做能力层一期（个人 MCP 转发、Skills 按会话挂载、写操作调用前确认）。尽量复用已有状态、端点与存储。｜最后更新：2026-10-13（能力层一期交付，随 0.13.0 发布）
>
> 需求：[Agent 接入与设置整合](../02_需求设计/Agent接入与设置整合-需求.md)、[能力层（Skills、MCP 与插件）](../02_需求设计/能力层与插件-需求.md)。决策：[ADR-0018](../06_决策记录/ADR-0018-凭据边界修订-用户交给SuDuo的密钥本机代管且只注入SuDuo会话.md)、[ADR-0019](../06_决策记录/ADR-0019-能力层归属与按会话挂载-SuDuo托管的能力不写入Agent全局配置.md)、[ADR-0020](../06_决策记录/ADR-0020-工具写操作确认前移到调用之前.md)（均 accepted，2026-10-11）；前序 [多 Agent 接入与协作-技术设计](多Agent接入与协作-技术设计.md)。

---

## 一、设计概述

**目标对齐**：
- 0.11.0 的问题不在运行时（三条通道都跑通了），而在「配置从哪来、注入到哪去」：Codex 的接入写进用户的 `~/.codex`，Claude 的接入完全靠用户自己，Skills / MCP 只进 Codex。本设计把「SuDuo 里配的东西」收归 SuDuo（按 Agent 存、Key 本机保管），在会话启动时按各家的会话级通道注入，不再写 Agent 的配置文件。
- 用户得到：一处配置每家 Agent 的接入与模型；没订阅也能用自己的 API Key（可带自定义 API 地址）跑 Claude；未就绪有唯一动作、登录后自动刷新、不拒绝开工；一处添加的 MCP / Skills 对所有 Agent 自动生效；写操作在调用之前确认。
- 交付：**0.11.1** 缺陷修复（S0）→ **0.12.0** Agent 接入整合（A1–A5）→ **0.13.0** 能力层一期（C1）→ 二期插件与团队目录（C2）→ 三期（C3）。
- 原则：复用已有的状态枚举、端点、设置文件；不为本设计新增数据库迁移（能力层一期的能力库表除外）。

| 项 | 说明 |
|----|------|
| 名称 | Agent 接入整合与能力层 |
| 核心职责 | 按 Agent 的接入方式与本机 Key；会话启动注入；就绪与登录；模型来源；设置与首启重排；能力层一期 |
| 设计原则 | SuDuo 自身不写 Agent 配置文件（R1 / ADR-0019）；只注入 SuDuo 启动的进程（ADR-0018）；订阅凭据不碰（ADR-0016）；检测与告知、不拒绝（ADR-0004）；复用优先 |
| 覆盖范围 | client（server / web / contracts / desktop）；二期起涉及 cloud |
| 不覆盖 | 内嵌终端、跨协议转换网关、ACP 的 Key 保管、插件与团队目录（二期）、自带配置读取与导入（三期）、hooks、B 层系统互通 |

---

## 二、方案与架构

```
 web：设置（AI Agent 总览 / 详情 · 执行权限 · 出网代理 · 能力）· 首启 · 开工对话框 · 未就绪提示卡 · 确认卡
        │  /api/v1/agents/*  /api/v1/settings/agents*  /api/v1/codex/account/*  /api/v1/capabilities/*（C1）
 ┌──────▼─────────────────────────── 本机服务 client/server ───────────────────────────────┐
 │ Agent 描述表(catalog) → 状态检测(agent-catalog-service) ← 登录发起(terminal-login / Codex 账号) │
 │ Agent 设置(agent-settings.json，按 Agent 加字段) + 本机 Key(secrets/access.json, 600)          │
 │        │                                                                                │
 │        ▼  会话启动 / 续接时组装（launch-options）：接入 env / Codex 线程覆盖 · 模型 · 权限 · 能力   │
 │  CodexRuntime            ClaudeRuntime                AcpRuntime                         │
 │  thread/start|resume     query({env, model, effort,   session/new|load                   │
 │  {modelProvider, config}   settingSources, plugins,      {mcpServers} + 子进程 env          │
 │                            mcpServers})                                                  │
 │        └───────────── 本机工具服务（ADR-0015）◀───────────┘                                 │
 │          工具注册表：SuDuo 自带 + 我的 MCP（C1，命名空间）· 只读 / 写                         │
 │          令牌 → 可见工具（会话类型 × 项目启用 × 房间）· 调用前确认 + 兜底 · 凭据注入 · 上游转发     │
 └────────────────────────────────────────────────────────────────────────────────────────┘
```

| 关键原则 | 说明 |
|----------|------|
| 一处组装、三处翻译 | 「用哪个 Key、哪个模型、挂哪些能力」在启动组装函数里决定；三个运行时只把结果翻译成各家参数；续接与重建线程同样经过组装（拿当时的配置） |
| Key 只在注入时取明文 | 本机 Key 只在组装时读出，经子进程环境变量（或实测确认不落盘的线程配置）交给 SuDuo 启动的进程；日志、诊断、DTO 一律掩码 |
| 不写 Agent 配置文件 | 不再调用会写用户配置的操作（`codex login --with-api-key`、Codex 配置写入接口）；例外只有用户点「还原」，以及能力层一期上线前沿用的 0.11.0 Skills / MCP 页 |
| 状态只来自官方 | Codex `account/read`；Claude `claude auth status`；ACP 以 `session/new` 结果为准；SuDuo 保管 Key 时加一次最小请求检测 |

**与现有系统的关系 / 边界**：

| 涉及模块 | 本设计如何动它 | 保留 / 不动什么 |
|----------|----------------|------------------|
| `application/agents/*` | 描述表加 2 个字段；检测结果加「生效来源」；设置按 Agent 加字段；模型来源改为会话中拿到的列表 | 已有 7 种状态、检测缓存、终端登录方式、`binOverride` / 启用（已有，补界面） |
| `application/model-provider-service.ts` + `/api/v1/settings/model-provider` | A2 起不再写 `~/.codex`：只用于读取 0.11.0 写入的项（迁移提示）与「还原」 | Codex `config/read` 读默认模型 |
| `application/codex-account-service.ts` + `/api/v1/codex/account/*` | 归入 Codex 详情页的「自己的登录」 | 每次单独起 app-server 的做法、网页版已可用 |
| `infrastructure/runtime/{codex,claude,acp}` | 改为接收组装结果；Claude 只读档加载用户级配置；C1：三家走调用前确认 | 事件翻译、审批坞、回合管理 |
| `infrastructure/mcp/*` + `application/session-tools/*` | C1：注册表接「我的 MCP」、可见工具裁剪、调用前确认与兜底、上游转发 | 令牌即身份、会话上下文、SuDuo 自带写工具的草稿语义 |
| `application/skill-admin-service.ts`、MCP 设置 | 保留为「能力 › Codex 自带」 | 不搬动用户文件 |
| web 设置、首启、开工、会话模型菜单 | 重排与新页面 | 外观、通知、账号、团队服务、代码目录、桌面应用 |
| cloud | 只在二期（团队目录）新增 | 其余不动 |

---

## 三、关键决策与取舍

- **D-T1 Codex 用 SuDuo 保管的 Key 时，按线程覆盖服务商，不写 `~/.codex`**：`thread/start` / `thread/resume` 支持 `modelProvider` 与 `config`（0.159.2 `ThreadStartParams` / `ThreadResumeParams` 已核对）。在 `config` 里放 `model_providers.suduo_key`（`base_url`、`wire_api = "responses"`、`env_key`），`modelProvider = "suduo_key"`；模型名与上下文窗口（0.11.0 模型服务的字段）同样放进线程覆盖。**Key 默认走 `env_key`**：指向一个不以 `SUDUO_` 开头的环境变量，在启动共享 app-server 时注入；换 Key 时重启 app-server（会话已有重连与重放）。把令牌直接放进线程配置的写法，只有在实测确认不会落进 Codex 的会话记录（`~/.codex/sessions`、状态库）后才用。没选「每个会话一个 CODEX_HOME」（Tutti 的做法）：SuDuo 共用一个 app-server，按会话拆主目录要改成每会话一个进程，且 ChatGPT 登录要软链 `auth.json`。
- **D-T2 Codex 就绪 = `account/read` 或 SuDuo 保管了 Key**（A3，与「仍然开工」同时上线）：用 `account/read` 的 `requiresOpenaiAuth` 与账号信息判断；不读凭据文件。S0 不改（前端 `isUsable` 只认 `ready` / `installed`，提前改会让部分用户选不到 Codex）。
- **D-T3 Claude 用 SuDuo 保管的 Key 时走 `query()` 的 `env`**：SDK 的 `env` 整体替换子进程环境，组装时在继承环境上叠加——填了地址：`ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`；没填：`ANTHROPIC_API_KEY`；并清掉另一组，避免优先级歧义。所有 Claude 会话加 `CLAUDE_AGENT_SDK_CLIENT_APP=suduo/<版本>`（ADR-0016 第 5 条如实标识，S0）。
- **D-T4 Claude 只读档（S0）**：`settingSources: ["user"]`（拿到用户级配置里的 Key / 网关 / apiKeyHelper），`settings: { disableAllHooks: true }`，`disallowedTools` 保留全部写工具，`strictMcpConfig: true`，环境加 `ENABLE_CLAUDEAI_MCP_SERVERS=false`（房间与只读会话）。不加载 `project`：项目的 `.claude/settings.json` 可带 `env` / `apiKeyHelper` 改变请求去向或执行命令，而只读档也用于别人触发的房间任务。S0 实测：用户级配置放行 `Bash(*)`、`Write` 时只读档仍拒绝；hooks 不执行；claude.ai 连接器不出现。
- **D-T5 Claude 模型列表**：会话启动后调用 `supportedModels()`（返回模型与 `supportedEffortLevels`），按 Agent 缓存「上一次拿到的列表」；开工对话框用缓存，没有缓存用别名兜底并标注。不另起探测进程。
- **D-T6 ACP 模型**：`session/new` 回包 `configOptions` 中 category 为 `model`、`thought_level` 的项，经 `session/set_config_option` 切换；同样按 Agent 缓存，开工对话框没有缓存时显示「开工后可选」。
- **D-T7 本机 Key**：`<数据目录>/secrets/access.json`（数据目录已有 `secrets/`），600，暂存文件 + 改名原子写；DTO 只回掩码（后 4 位）；日志与诊断的脱敏清单加上这些字段。桌面版改系统钥匙串（Electron `safeStorage`）在 A5 评估，不阻塞。
- **D-T8 未就绪不拒绝**：`startThread` 只在「未安装」时抛 `AGENT_NOT_READY`（沿用）；「需要登录」不拒绝。前端提示卡 + 「仍然开工」。认证失败在翻译层映射为各家自己的原因码与文案。
- **D-T9 登录与自动检测**：Codex 走已有的 `/api/v1/codex/account/login`；其他走已有的 `/api/v1/agents/:id/login`（打开终端）。前端在提示卡或设置页停留期间每 5 秒调用已有的 `/recheck`，最多 3 分钟。
- **D-T10 工具注册表与命名（C1）**：所有对 Agent 暴露的工具都经 SuDuo 的同一个 MCP 端点；「我的 MCP」的工具名为 `<短名>__<工具名>`，超过 64 字符截断加 6 位哈希；短名在添加时定、冲突时加序号。
- **D-T11 只读 / 写（C1）**：MCP 工具 `readOnlyHint = true` → 只读；其余 → 写。SuDuo 自带工具按现有清单。转发给 Agent 的工具清单里，SuDuo 按自己的判定重写 `readOnlyHint`。
- **D-T12 调用前确认（C1，ADR-0020）**：
  - Codex：SuDuo 工具服务的 `default_tools_approval_mode` 由 `approve` 改为 `writes`（10-08 实测：只读不问、写弹征求同意），配合 D-T11 重写的标注；完整处理 `mcpServer/elicitation/request`（不再一律拒绝）→ 确认卡。
  - Claude：`allowedTools` 不再整体放行 `mcp__suduo`（现 `claude-permissions.ts:33、37`），改由 `canUseTool` 判断：只读直接放行，写 → 确认卡。
  - ACP：`session/request_permission` 识别为 SuDuo 工具时，只读回「允许一次」，写 → 确认卡 → 「允许一次」。顺带修掉询问档下 SuDuo 写工具的两次确认，以及只读档拒掉 Gemini / Kimi 的 SuDuo 读工具。
  - 兜底（按会话档位静态决定，不做参数哈希）：会话处于 Agent 不会来问的档位（例如 Claude 完全访问）时，工具服务对「我的 MCP」的写调用直接挂起并弹确认卡，等待超时或回合中断按「未同意」返回；SuDuo 自带的需求写工具沿用 ADR-0015 的挂起 + 草稿。
  - 确认卡提供「同意 / 完全同意 / 拒绝」（用户 2026-10-11）：「完全同意」由 SuDuo 按会话记住（用户 2026-10-12 定：本会话全部写操作），之后这个会话的写调用直接放行并在时间线标注；新会话重新询问。
- **D-T13 上游 MCP 连接池（C1）**：命令行方式每台机器每个服务一个进程、多会话共用，按需启动、空闲 10 分钟停（按 PID 管理）；凭据在启动时以环境变量注入（命令行）或在转发时加请求头（HTTP）。一期只转发 `tools/list` 与 `tools/call`。
- **D-T14 Skills 挂载（C1）**：能力库目录 `<数据目录>/capabilities/skills/<名>/`。Codex：`skills/extraRoots/set` 是连接级，登记所有 SuDuo 托管的 Skill 根目录，再按线程用 `config` 覆盖关掉本项目未启用的（实测；不行则 Codex 上按全部项目启用并如实标注）。Claude：按「启用集合」生成只含 `skills/`（软链到能力库）的本地插件目录，经 `plugins: [{type: "local", path}]` 传入。ACP：`skill_list` / `skill_read` 两个 SuDuo 只读工具 + 开场说明里的目录。

---

## 四、核心流程 / 逻辑

### 4.1 会话启动组装

```
startThread / resumeThread(sessionId)
  → 读会话：agentId、项目、角色（主会话 / 评审 / 房间 / 只读）、档位
  → Agent 设置[agentId]：接入方式、地址、默认模型 / 强度、路径
  → 接入方式 = suduo_key → 本机 Key
  → （C1）能力：本项目启用的我的 MCP 与 Skills；房间会话为空
  → 签发工具令牌（上下文含可见工具清单）
  → 翻译：
       Codex  : thread/start|resume { modelProvider?, config: { model_providers.suduo_key?, mcp_servers.suduo, skills…? }, model?, effort? }
       Claude : query({ env: 继承 + 接入 + 开关, model?, effort?, settingSources, settings?, plugins?, mcpServers: { suduo }, 权限… })
       ACP    : session/new|load { mcpServers: [suduo http] } + 子进程 env（描述表开关）+ set_config_option(model)?
```

| 处理规则 | 说明 |
|----------|------|
| 续接重放 | 每次 `thread/resume`、Claude 重新 `query`、ACP `session/load` 都重新组装（新令牌、当时的接入）；Codex 续接必须重传 MCP 配置（10-08 实测） |
| 进行中的回合 | 改接入方式不打断进行中的回合（界面告知） |
| 失败处理 | 选了 SuDuo 保管的 Key 但 Key 缺失 → 返回原因码，前端显示「配置 Key」；能力挂载单项失败不阻断开会话，会话信息里标出 |
| 可观测性 | 日志 `launch.assembled`（agent、接入方式、能力数、降级数），不含 Key 与参数 |

### 4.2 就绪检测与登录

```
GET /api/v1/agents → 每家：路径 → 版本 → 登录状态（官方命令 / 接口）→ 状态（已有 7 种）+ 生效来源
点「登录」→ Codex：POST /api/v1/codex/account/login → authUrl（桌面经外壳打开浏览器 / 网页 window.open）
         其他 ：POST /api/v1/agents/:id/login → 打开系统终端跑官方命令
停留在提示卡或设置页：每 5 秒 POST /recheck，≤ 3 分钟；ready 即刷新
```

| 处理规则 | 说明 |
|----------|------|
| 缓存 | 就绪 10 分钟、未就绪 1 分钟（沿用）；`/recheck` 绕过 |
| Codex（A3） | `account/read` 的结果 + SuDuo 保管的 Key |
| Claude | `claude auth status` 的 `loggedIn` 与 `authMethod`（只取枚举值）；SuDuo 保管 Key 时以「检测」的最小请求为准 |
| Gemini | 额外查目录信任，未信任给提示（不自动信任） |

### 4.3 工具调用（C1）

```
Agent 想调用 X（经 SuDuo MCP 端点）
  ├─ Codex : X 只读 → 直接 tools/call；X 写 → mcpServer/elicitation/request → 确认卡
  ├─ Claude: canUseTool(mcp__suduo__X) → 只读放行 / 写 → 确认卡
  └─ ACP   : request_permission（识别为 SuDuo 工具）→ 只读「允许一次」/ 写 → 确认卡 →「允许一次」
同意 → Agent 调用 tools/call → 端点注入凭据 → 上游转发 → 结果（来源标「我的 MCP 名」）
兜底：会话处于 Agent 不会来问的档位 → 端点对写调用挂起 + 确认卡；超时 / 中断 → 返回「未同意」
```

**模拟示例**：Budi 在「商城」项目用 Claude Code 开工，他添加过 `jira` MCP（HTTP，令牌存本机）与 Skill `commit-style`。组装：接入 = Agent 自己的（订阅）；模型取设置里的默认；能力 = SuDuo 自带工具 + `jira__*` 8 个工具 + `commit-style`（Claude 原生：生成本地插件目录 `<数据目录>/capabilities/claude-plugins/<启用集合哈希>/skills/commit-style → 能力库`）。`query()` 带 `plugins` 与 `mcpServers.suduo`。Claude 调 `mcp__suduo__jira__create_issue` → `canUseTool` → SuDuo 判定为写 → 审批坞弹确认卡 → Budi 同意 → Claude 调用 → 端点从本机 Key 取 Jira 令牌、经上游连接池转发 → 结果回到时间线，来源标「我的 MCP jira」。

---

## 五、测试策略

- [ ] 单元：启动组装各分支（接入方式 × 角色 × 房间）；三运行时的翻译（快照）；本机 Key 的脱敏与文件权限；就绪与生效来源判定；只读 / 写判定与标注重写；兜底挂起与超时；工具名截断与命名空间；Claude 插件目录结构。
- [ ] 集成：假 ACP Agent（`fake-script-agent.mjs` 已有）+ 假上游 MCP（命令行与 HTTP 各一）+ 假 Anthropic 兼容服务（12.2 同款）跑通组装 → 调用 → 确认 → 转发；Codex 用真实 app-server + 假上游 MCP。
- [ ] 真实端到端（每片在 18788 + 19091 分支栈上）：Codex 用 SuDuo 保管的 Key（用户自己的 API 地址，Key 从钥匙串取、不落文件）跑真实回合，前后对比 `~/.codex/config.toml` 与 `auth.json` 的哈希不变；Claude 订阅（本机已登录）与 SuDuo 保管 Key（假服务）两路；OpenCode；网关配置在用户级 Claude 配置时的只读评审会话可用；房间任务看不到我的 MCP 与 claude.ai 连接器。
- [ ] gate-c：`settings-codex` 改为 Codex 详情页；`mcp-settings` 改为能力页（C1）；`settings-shell` 导航断言；英文冒烟的设置页文案；C1 新增一步「能力挂载」（假 Agent + 假上游 MCP，验证调用前确认）。
- [ ] 迁移演练：临时 HOME 下放一份 0.11.0 写过 `model_provider = "suduo"` 的 `config.toml`，升级后看到提示；「还原」后只少了 `model_provider` 与 `[model_providers.suduo]`，其余项按用户选择处理。

---

## 六、数据设计

| 实体 / 文件 | 关键字段 | 说明 |
|------|----------|------|
| `agent-settings.json`（已有，与 `settings.json` 同目录） | 已有：`defaultAgentId`、并发、各家 `enabled`、`binOverride`；新增各家 `access: "agent" \| "suduo_key"`、`baseUrl?`、Codex 的 `model?` / `contextWindow?`、`defaults: { model?, effort? }` | 现有读取能容忍新增字段（`agent-settings-store.ts:81-93`），不升版本、不改已有字段名，可回滚到 0.11 |
| `secrets/access.json`（新，600） | `entries[ref]: { value, updatedAt }`；ref = `agent:<id>` / `capability:<id>:<字段>` | 明文只在这里 |
| SQLite `capabilities`（C1，迁移 027） | `id, kind(mcp/skill), name, short_name, config_json, install_dir, created_at` | 我的能力库 |
| SQLite `capability_projects`（C1） | `capability_id, project_id, enabled` | 无行 = 全部项目启用 |
| cloud 插件包 / 版本 / 项目推荐（二期） | 发布人、sha256、变化说明、存储键 | 团队目录 |

**状态 / 枚举**：

| 字段 | 值 | 说明 |
|------|----|------|
| `AgentStatus` | 沿用 `checking / ready / installed / not_installed / auth_required / version_unsupported / error` | 不新增 |
| `access` | `agent / suduo_key` | 用户配置 |
| `effectiveSource`（只展示） | `subscription / agent_key / suduo_key / unknown` | 来自检测（Claude `authMethod`、Codex `account/read`） |
| `support`（C1） | `native / degraded` | 能力对某家 Agent 的支持 |
| `risk`（C1） | `read / write` | 工具风险 |

---

## 七、接口设计

| 端点 | 方法 | 作用 | 状态 |
|------|------|------|------|
| `/api/v1/agents` | GET | 总览；返回加 `effectiveSource` | 已有，扩展 |
| `/api/v1/agents/:id/recheck` | POST | 重新检测（自动检测也用它） | 已有 |
| `/api/v1/agents/:id/login` | POST | 打开终端跑官方登录命令 | 已有 |
| `/api/v1/agents/:id/models` | GET | 模型列表；返回加来源（agent / cached / fallback） | 已有，扩展 |
| `/api/v1/settings/agents` | GET / PUT | 默认 Agent、并发、各家启用 / 路径 / 接入方式 / 地址 / 默认模型；Key 只回掩码 | 已有，扩展 |
| `/api/v1/settings/agents/:id/key` | PUT / DELETE | 保存 / 删除 SuDuo 保管的 Key | 新增 |
| `/api/v1/settings/agents/:id/check` | POST | 用当前接入检测（状态检查 + 最小请求） | 新增 |
| `/api/v1/codex/account/*` | GET / POST | ChatGPT 登录、退出 | 已有 |
| `/api/v1/settings/model-provider` | GET | 读出 0.11.0 写入 `~/.codex` 的项（迁移提示） | 已有，改用途 |
| `/api/v1/settings/model-provider/restore` | POST | 删除 `model_provider = "suduo"` 与 `[model_providers.suduo]`，可选删同期写入的模型项 | 新增 |
| `/api/v1/capabilities` 及子路径（C1） | 见能力层需求第十节 | 我的能力、测试、按项目启用 | 新增 |

契约放 `client/contracts`（`agents.ts` 扩展；新增 `capabilities.ts`）；二期的放 `cloud/contracts`，两端都跑质量门。

---

## 八、文件结构 / 变更清单

路径相对 `client/`。

**S0（0.11.1）**——只修缺陷，不改现有行为
- `[MODIFY] server/src/infrastructure/runtime/claude/claude-permissions.ts`：只读档 `settingSources: ["user"]` + `disableAllHooks` + `ENABLE_CLAUDEAI_MCP_SERVERS=false`（D-T4，先实测）
- `[MODIFY] server/src/infrastructure/runtime/claude/claude-runtime.ts`：`CLAUDE_AGENT_SDK_CLIENT_APP`；续接找不到原记录时发告知事件
- `[MODIFY] web/src/features/settings/sections/ModelSection.tsx`、`web/src/features/settings/health.ts`、`web/src/app/pages/doctor-summary.ts`：「已配置」= Codex 已登录（`/api/v1/codex/account`）或配了服务商；默认 Agent 不是 Codex 时降为提示
- `[MODIFY] web/src/i18n/messages/{zh-CN,en}/settingsAgent.ts`、`settingsConnection.ts`、`workbench.ts`、`settings.ts`、`setup.ts`、`conversation.ts`，`server/src/i18n/messages/{zh-CN,en}/workspace.ts`、`session.ts`：去掉写死的 Codex；权限说明按 Agent；「填写路径」改为指向安装说明
- `[MODIFY] web/src/features/settings/sections/ProxySection.tsx`：确认只计 Codex 会话，其他「下次生效」
- `[MODIFY] web/src/features/sessions/SessionModelSwitcher.tsx`、`web/src/app/SessionRuntime.tsx`：非 Codex 会话不显示 Codex 默认值与「模型服务」链接
- `[MODIFY] web/src/event-projection/shared.ts`、`web/src/i18n/messages/{zh-CN,en}/timeline.ts`：Claude 认证失败用自己的文案与「去 AI Agent 设置」
- `[MODIFY] web/src/features/settings/sections.ts`：设置搜索收录 AI Agent、桌面应用
- `[MODIFY] server/src/infrastructure/runtime/acp/acp-profiles.ts`：Kimi 设 `KIMI_MCP_TOOL_TIMEOUT_MS`
- 不在 S0：Codex 真实就绪（A3）、默认 Agent 规则（待用户确认，A3）、ACP 只读档放行 SuDuo 读工具（随 C1 统一处理；S0 先核对 0.11.0 现状，确有拒绝再单独修）

**A1 设置中枢**
- `[MODIFY] web/src/features/settings/sections.ts`、`web/src/features/settings/SettingsPage.tsx`：新分组与旧地址跳转
- `[NEW] web/src/features/settings/sections/agents/AgentsOverview.tsx`、`AgentDetail.tsx`、`AgentPermissionTable.tsx`
- `[MODIFY] web/src/features/settings/sections/AgentsSection.tsx`（拆分）、`ExecutionSection.tsx`、`ProxySection.tsx`（挪段）、`AboutSection.tsx`、`SkillsSection.tsx` / `McpSection.tsx`（页头说明「只对 Codex 生效」）
- `[MODIFY] server/src/application/agents/agent-settings-store.ts`（新增字段）、`server/src/infrastructure/http/routes/agents-routes.ts`；`contracts/src/agents.ts`

**A2 接入与本机 Key**
- `[NEW] server/src/application/secrets/local-secret-store.ts`
- `[NEW] server/src/application/agents/launch-options.ts`（启动组装）
- `[MODIFY] server/src/application/model-provider-service.ts`：不再写 `~/.codex`；读取与还原
- `[MODIFY] server/src/infrastructure/runtime/codex/codex-runtime.ts`（线程级服务商、`env_key`）、`claude/claude-runtime.ts`（`env`）、`acp/acp-runtime.ts`（接收组装结果）
- `[NEW] web/src/features/settings/sections/agents/AccessPanel.tsx`；`ChatGptAccount.tsx` 挪到 Codex 详情；迁移提示与还原对话框

**A3 就绪与登录、首启**
- `[MODIFY] server/src/application/agents/agent-catalog-service.ts`（Codex `account/read`、生效来源、Gemini 信任提示）
- `[NEW] web/src/features/agents/ReadinessCard.tsx`；`[MODIFY] web/src/features/requirements/components/StartSessionDialog.tsx`、`web/src/features/agents/StartOptions.tsx`、`web/src/features/agents/queries.ts`（`isUsable`、默认 Agent 规则——待确认）、会话输入框
- `[MODIFY] web/src/app/pages/SetupPage.tsx`（步骤重排）、`web/src/app/pages/setup-pending.ts`、`web/src/features/my-work/MyWorkPage.tsx`（待办实时）

**A4 模型**
- `[MODIFY] server/src/application/agents/agent-models.ts`：Claude 与 ACP 用缓存列表 + 兜底
- `[MODIFY] server/src/infrastructure/runtime/claude/claude-runtime.ts`（会话启动后 `supportedModels()` 写缓存）、`acp/acp-runtime.ts`（`configOptions` 的 model / thought_level、`set_config_option`）
- `[MODIFY] web/src/features/agents/StartOptions.tsx`、`web/src/features/sessions/SessionModelSwitcher.tsx`：按 Agent 的默认与档位、芯片显示实际模型

**A5 收尾**
- 诊断（`server/src/infrastructure/doctor/doctor-service.ts` 带生效来源）、gate-c（`server/test/gate-c/steps/settings-codex.ts`、`settings-shell.ts`、`english-smoke.ts`）、README / 总览 / CHANGELOG、桌面版 Key 改系统钥匙串评估

**C1 能力层一期**
- `[MODIFY] server/src/application/session-tools/catalog.ts`：注册表接「我的 MCP」、命名空间、只读 / 写
- `[MODIFY] server/src/infrastructure/mcp/mcp-endpoint.ts`、`tool-tokens.ts`：可见工具 = 会话类型 × 项目 × 房间；标注重写；兜底挂起
- `[MODIFY] server/src/infrastructure/runtime/codex/codex-runtime.ts`：`default_tools_approval_mode = "writes"`、处理 `mcpServer/elicitation/request`、Skill 根目录登记
- `[MODIFY] server/src/infrastructure/runtime/claude/claude-permissions.ts`、`claude-runtime.ts`：`allowedTools` 不再整体放行 `mcp__suduo`、`canUseTool` 按只读 / 写、`plugins`
- `[MODIFY] server/src/infrastructure/runtime/acp/acp-runtime.ts`：识别 SuDuo 工具、只读放行、写走确认卡、`skill_list` / `skill_read`
- `[NEW] server/src/application/capabilities/{capability-store,upstream-mcp-pool,skill-mount}.ts`、`server/src/infrastructure/http/routes/capabilities-routes.ts`；迁移 `027_capabilities`
- `[NEW] web/src/features/settings/sections/capabilities/*`；`[NEW] contracts/src/capabilities.ts`

**C2 插件与团队目录（二期）**：`server/src/application/capabilities/plugin-package.ts`（Agent Plugins 1.0 + `dev.suduo`、sha256、安装前清单）；`cloud/server/src/…/plugins/*`、迁移、`cloud/contracts/src/plugins.ts`。

---

## 九、依赖与配置

**Agent 描述表新增字段**（`application/agents/catalog.ts`；已有的 `auth`、`loginCommand`、`minVersion`、`channel` 等不重复加）：

| 字段 | 说明 |
|------|------|
| `requiredEnv` | 必须设的环境开关，例如 Kimi `KIMI_MCP_TOOL_TIMEOUT_MS`；Claude 在房间 / 只读会话设 `ENABLE_CLAUDEAI_MCP_SERVERS=false` |
| `trustCheck` | Gemini 目录信任检查 |

| 依赖 | 调用方式 | 说明 |
|------|----------|------|
| Codex app-server 0.159.2 | `thread/start|resume`（`modelProvider`、`config`）、`account/*`、`skills/extraRoots/set`、`mcpServer/elicitation/request` | 锁定版本，升级时按 ADR-0007 比对 |
| `@anthropic-ai/claude-agent-sdk` 0.3.293 | `query()` 的 `env`、`settingSources`、`settings.disableAllHooks`、`plugins`、`mcpServers`、`canUseTool`、`supportedModels()` | 驱动用户本机 `claude`（SDK 期望 CLI 2.1.293，实测 2.1.284 可用） |
| `@agentclientprotocol/sdk` | `session/new|load`、`configOptions`、`set_config_option`、`request_permission` | — |

| 配置 | 默认值 | 说明 |
|----------|--------|------|
| 登录后自动检测 | 5 秒 / 3 分钟 | 前端常量 |
| 上游 MCP 空闲停止（C1） | 10 分钟 | 命令行方式 |
| 工具名上限（C1） | 64 字符 | 超出截断加哈希 |

---

## 十、迁移影响与风险

- **受影响**：设置路由与 gate-c 设置步骤；Codex 接入路径（不再写 `~/.codex`）；Claude 只读档参数；本机工具服务与三家审批处理（C1）。
- **打法**：S0 只做局部修正、不改现有行为，单独发 0.11.1；A1–A5 在一个功能分支上分片提交、每片过质量门与真实端到端，合并后发 0.12.0；C1 发 0.13.0。
- **兼容**：0.11.0 已有会话续接时按新组装；用户 `~/.codex` 里 0.11.0 写入的服务商项保留不动，直到用户点「还原」；0.11.0 经 SuDuo 装到 `~/.codex/skills` 的 Skills 与写进 Codex 配置的 MCP 照常对 Codex 生效（「Codex 自带」）。
- **回滚 / 恢复**：设置文件只加字段，0.11 能读；删 `secrets/access.json` 即回到「用 Agent 自己的」；C1 的迁移只加表；能力挂载可整体关闭（调试开关）。

| 风险 | 概率 | 影响 | 缓解 |
|------|------|------|------|
| Codex 换 Key 要重启 app-server | 中 | 进行中的 Codex 会话短暂重连 | 换 Key 时提示「正在重新连接 Codex」；只在空闲时重启或等回合结束 |
| `settings.disableAllHooks` 在只读档不生效 | 低 | 用户级 hooks 在只读会话执行 | S0 实测；不生效则只读档退回 `settingSources: []`，并在只读会话注入 SuDuo 保管的 Key（A2）作为替代 |
| Codex 线程覆盖不能按线程关 Skill | 中 | Codex 上不能按项目启用 Skills | 按全部项目启用并如实标注 |
| Codex 在完全访问档不发征求同意 | 中 | 写调用不经确认 | 兜底挂起（D-T12）；C1 实测各档 |
| 上游 MCP 进程泄漏 | 低 | 资源占用 | 连接池按 PID 管理、空闲停止、服务退出时按 PID 清理 |
| 用户误以为在用订阅 | 中 | 产生 API 费用 | 详情页与开工对话框显示生效来源 |

---

## 十一、分片与交付

| 片 | 内容 | 依赖 | 验收 | 发布 |
|----|------|------|------|------|
| **S0** | 第八节 S0 清单 | — | 两端质量门；真实端到端（网关配置在用户级 Claude 配置时的只读评审；房间任务的工具清单）；gate-c 中文全量 + 英文冒烟 | **0.11.1** |
| **A1** | 设置中枢：信息架构、AI Agent 总览 / 详情、启用与路径、执行权限 / 出网代理挪段、设置搜索、旧地址跳转 | S0 | gate-c 设置步骤更新后通过 | 0.12.0 |
| **A2** | 接入与本机 Key：启动组装、Codex 线程级服务商、Claude `env`、ChatGPT 登录挪位、迁移与还原 | A1 | Codex 用 SuDuo 保管的 Key 跑真实回合，`~/.codex/config.toml` 与 `auth.json` 哈希不变；Claude 两路；还原演练 | 0.12.0 |
| **A3** | 提示卡与「仍然开工」、Codex 真实就绪、登录后自动检测、首启向导重排、待办实时、Gemini 提示、默认 Agent 规则（如用户确认） | A2 | 首启三种路径（Codex ChatGPT 登录、Claude 用 SuDuo 保管的 Key、只装 OpenCode）走通 | 0.12.0 |
| **A4** | 模型：Claude `supportedModels()` 缓存、ACP 配置项、每家默认、芯片显示实际模型 | A2 | 三家模型切换真实回合 | 0.12.0 |
| **A5** | 收尾：诊断、gate-c、文档、桌面版钥匙串评估 | A1–A4 | 发版流程（CI、gate-c 中英、升级演练） | **0.12.0** |
| **C1** | 能力层一期：注册表与命名空间、可见工具裁剪、调用前确认（三家）与兜底、我的 MCP（命令行 / HTTP）、Skills 三种挂载、能力页 | A2 | 五家 Agent 对写工具调用前确认（挂 180 秒）；ACP 询问档不再两次确认；同一 MCP 与 Skill 在 Codex / Claude / OpenCode 会话可用；`~/.codex`、`~/.claude` 的配置文件无改动 | **0.13.0** |
| **C2** | 二期：插件（Agent Plugins 1.0 + `dev.suduo`）、安装前清单、团队目录（cloud）、推荐与一键装齐、更新提示、插件 MCP 的 OAuth | C1 | 两成员两 Agent 端到端 | 0.14.0 |
| **C3** | 三期：自带配置读取与导入、「直接交给 Agent」例外、改档界面、命令行转接（按需）、说明片段与模板、终端里的 Agent 接 SuDuo 工具服务 | C2 | 另定 | 之后 |

每片按既有流程：实施 → 两端质量门按退出码 → 分支栈真实端到端 → gate-c（虚拟机）→ 独立 subagent 复核 → 修正 → 实施记录写入第十三节 → 本地提交；推送、合并、发版前问用户。用户未确认的决策（需求文档「歧义点」所列）不进实施。

---

## 十二、实测记录与证据

### 12.1 2026-10-10 设置与接入审查（代码证据，路径相对 `client/`；独立复核抽查 15 处属实）

| # | 现象 | 证据 |
|---|---|---|
| 1 | 模型服务「已配置」= 地址 + Key | `web/src/features/settings/sections/ModelSection.tsx:327`；`web/src/features/settings/health.ts:130` |
| 2 | Codex 无条件 ready | `server/src/application/agents/agent-catalog-service.ts:342-343` |
| 3 | 默认 CODEX_HOME = `~/.codex`；模型服务写入服务商、模型、推理强度、上下文窗口，并 `codex login --with-api-key` | `server/src/infrastructure/platform/host-platform.ts:61-82`；`server/src/application/model-provider-service.ts:193-245、419` |
| 4 | Claude 只读档 `settingSources: []` | `server/src/infrastructure/runtime/claude/claude-permissions.ts:26-34` |
| 5 | Claude 开会话只查可执行文件 | `server/src/infrastructure/runtime/claude/claude-runtime.ts:130-133` |
| 6 | Claude 模型写死三个别名；ACP 返回空 | `server/src/application/agents/agent-models.ts:7-11、17-28` |
| 7 | 推理强度「跟随默认」取 Codex 设置；菜单跳 `/settings/model` | `web/src/features/sessions/SessionModelSwitcher.tsx:202-205`；`web/src/app/SessionRuntime.tsx:321` |
| 8 | MCP 只写 Codex；Claude / ACP 只拿 SuDuo 工具 | `server/src/server-application.ts:337`；`claude-runtime.ts:469-480`；`acp-runtime.ts:484-486` |
| 9 | Skills 装到 `~/.codex/skills`；Claude 只收到「读这个路径」 | `server/src/application/skill-admin-service.ts:14-16`；`claude-runtime.ts:667-669` |
| 10 | Codex 征求同意请求一律拒绝 | `server/src/infrastructure/runtime/codex/codex-runtime.ts:1235` |
| 11 | 启用 / 路径覆盖只有接口 | `server/src/application/agents/agent-settings-store.ts:8、20-25`；`agents-routes.ts:43-50` |
| 12 | 默认 Agent 被上次用的盖过 | `web/src/features/agents/queries.ts:52-54` |
| 13 | Claude 整体放行 SuDuo 工具（`canUseTool` 不触发） | `claude-permissions.ts:33、37` |
| 14 | 前端只把 `ready` / `installed` 当可用 | `web/src/features/agents/queries.ts:26-30` |

### 12.2 2026-10-10 只读档实测

隔离 `CLAUDE_CONFIG_DIR` / `HOME`，`settings.json` 的 `env` 指向本机假服务，出网代理指向不存在的端口（真实请求发不出去）；经 SDK 0.3.293 + CLI 2.1.284：

| `settingSources` | 结果 |
|---|---|
| `[]`（只读档） | 「Not logged in · Please run /login」，假服务 0 次请求 |
| `["user"]`（其他档） | 假服务收到 `POST /v1/messages`，返回 500 后 SDK 报「API Error: 500 fake relay」 |

### 12.3 2026-10-08 五家 Agent 实测（插件机制讨论）

- 工具调用在 MCP 里挂起：Codex 300 秒（`tool_timeout_sec` 可调）、Claude 60 秒（可调）、Kimi 60 秒（`KIMI_MCP_TOOL_TIMEOUT_MS`）、Qwen / Gemini 600 秒对传入服务不可调；Codex 等待期间每 20 秒轮询，5 分钟 13 次请求、14.5 万 token。
- 调用前确认：Codex `mcpServer/elicitation/request`、Claude `canUseTool`、ACP `session/request_permission` 挂 180 秒均不超时、无额外模型请求；同场景 Codex 3 次请求、3.4 万 token；拒绝时工具不被调用，Qwen 结束回合，其余把拒绝交回模型。
- Codex `default_tools_approval_mode`：`prompt` 只读也问；`writes` 只问写；不配时写问、读放行（推测，未单独测）。
- Codex 按线程注入 MCP 可行，换进程续接必须重传配置；查询 MCP 状态会多建连接。
- Claude：本地插件只认 `skills/`（根 `plugin.json` / `mcp.json` 被忽略）；插件 `.mcp.json` 的工具也进 `canUseTool`；claude.ai 连接器在 `settingSources: []` 下仍进入工具，需 `ENABLE_CLAUDEAI_MCP_SERVERS=false`；启动会更新 `~/.claude.json` 的使用统计。
- ACP：三家都不能由客户端指定 Skill 目录；Gemini 目录未信任时不连传入的 MCP（`GEMINI_CLI_TRUST_WORKSPACE`）；Qwen「总是允许」写 `<cwd>/.qwen/settings.json`。

### 12.4 2026-10-10 官方规范核对（Claude Code / Agent SDK）

- 认证优先级：云厂商开关 → `ANTHROPIC_AUTH_TOKEN` → `ANTHROPIC_API_KEY` → apiKeyHelper → `CLAUDE_CODE_OAUTH_TOKEN` → 订阅登录（[Authentication](https://code.claude.com/docs/en/authentication)）；对包装 CLI 的 Agent SDK 同样适用；网关见 [LLM gateway](https://code.claude.com/docs/en/llm-gateway)。
- Agent SDK overview：「Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK. Use the API key authentication methods described in the Quickstart instead.」——SuDuo 的订阅接入属用户已接受的风险（ADR-0016 第 10 条）；本设计补齐的 API Key 路径是官方推荐路径。
- `settingSources` 省略时等同 CLI（user / project / local）；`[]` 关闭全部；加载 CLAUDE.md 须含 `project`。TS 的 `env` 整体替换子进程环境。`supportedModels()`（含 `supportedEffortLevels`）、`setModel()`、`effort`、`settings.disableAllHooks`、`plugins` 为 0.3.293 类型中已有的接口。`claude auth status` 输出 JSON，`authMethod` 取值 `none / claude.ai / oauth_token / api_key / api_key_helper / third_party`。

### 12.5 2026-10-10 Tutti 桌面版 0.2.33 实测（隔离 HOME）

- 未就绪 Agent 的输入框换成提示页、只给一个主按钮；登录在内嵌终端跑官方命令，前端每 5 秒检测、最多 3 分钟。
- 就绪五态（其「可连接」实为未安装）；环境向导逐步检查并给修复按钮。
- 「模型方案」（协议 + 地址 + Key + 模型）只能挂在「自定义 Agent」上；Claude 用 `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` 环境变量注入，Codex 每会话一个 CODEX_HOME（软链 `auth.json`、复制 `config.toml`）+ 本机转换网关。
- 审批档位由各 Agent 声明、按会话存；「替我审批」= Codex 原生自动审查。
- 不照搬：读钥匙串里的 Claude OAuth 令牌并调 Anthropic 用量接口；自家 CDN 分发 Claude 二进制且优先于用户自装版本；默认 AI 审批；Key 以主机名推导的密钥「加密」。

### 12.6 2026-10-10 独立复核（规划文档）

结论：方向对、事实基础扎实（抽查 15 处代码证据属实，SDK / Codex / ACP 接口用法与类型定义相符），但过度设计与几处回归需修订。已按复核修订：能力层一期收窄（插件与团队目录放二期，自带配置读取、导入、同名检测、改档界面、命令行转接、一次性许可放三期或按需）；沿用已有 7 种状态与已有端点；接入方式 2 种；不新增设置版本与会话迁移；S0 移出「Codex 真实就绪」与「默认 Agent 规则」；只读档只加载用户级配置；Codex Key 默认走 `env_key`；迁移「还原」范围写实；Codex 接入保留模型名与上下文窗口；写操作每次单独确认、插件写调用超时按未同意；Codex 确认只留「标注 + `writes`」一套；界面不用「中转站」一词；列出待用户确认项。

---

## 十三、实施记录

### S0（0.11.1）——2026-10-12，分支 `fix/0.11.1-agent-integration-s0`

**实施要点**
- Claude 只读档（评审、讨论、房间任务）：`settingSources: ["user"]`、`settings: { disableAllHooks: true }`、`tools` 限定为只读内置工具（Read、Grep、Glob、LS、WebSearch、WebFetch、TodoWrite、ToolSearch）、`disallowedTools` 补全（PowerShell、Monitor、EnterWorktree、ExitWorktree、CronCreate、CronDelete、Workflow、Agent、Task、Skill）、环境 `ENABLE_CLAUDEAI_MCP_SERVERS=false`；所有 Claude 会话加 `CLAUDE_AGENT_SDK_CLIENT_APP=suduo`。
- 续接找不到 Claude 自己的会话记录：新提示 code `agent-history-missing`（契约 + 前端渲染 + 中英文案）。判定「记录应当还在」：续接时监督器按会话有没有过消息传 `hasHistory`（`SessionRecord.lastMessageSeq`）；同一进程内收到过回合结果或确认过记录存在。
- 契约 `RuntimeToolServer.tools`：令牌授予的工具（MCP 名），监督器签发时填上；ACP 只读档据此放行这个会话有权用的 SuDuo 工具（Gemini 把它们报成 `other`）。识别从严：工具类型为 `other` 或没报，标题正好是 `<工具> (suduo MCP Server)` 或 `mcp__suduo__<工具>`，且在授予清单里。
- 「模型服务」判定 `codexAccessState`（ready / checking / missing / notNeeded），分组红点、诊断、模型服务页三处共用：配了服务地址或 Codex 已登录 = ready；都没有时只有默认 Agent 是 Codex 才标红。
- 时间线新原因 `notLoggedIn`（Not logged in、Please run /login、登录过期、OAuth 令牌过期 / 吊销、authentication_failed），401 文案改为同时指向 Codex 的模型服务与其他 Agent 的 AI Agent 设置；不收「Invalid API key」（Codex 经网关 401 也这么说）。
- 文案：执行权限（标题、权限表注明在 Codex 上的效果与其他 Agent 的差别）、出网代理（对所有 Agent 生效，其他 Agent 下次启动时生效；确认只计 Codex 会话）、关于、崩溃页、房间任务空态、会话审批档说明、未安装报错、MCP / Skills 页注明只对 Codex 生效。
- 非 Codex 会话的模型菜单不显示 Codex 的全局默认强度，设置入口去 `/settings/agents`；设置搜索收录 AI Agent 与桌面应用（桌面应用只在安装版里搜得到）；Kimi Code 设 `KIMI_MCP_TOOL_TIMEOUT_MS=600000`。
- CHANGELOG「未发布」一节（中英）。

**实测**
- 隔离实验（临时 `CLAUDE_CONFIG_DIR` / `HOME` + 本机假 Anthropic 服务，出网代理指向不存在的端口；SDK 0.3.293 + CLI 2.1.284）：用户设置放行 `Bash(*)`、`Write`、`PowerShell(*)`、`Monitor`、`CronCreate`、`Agent`，并配 SessionStart / PreToolUse hooks。只读档参数下网关生效、Bash 与 Write 未执行、hooks 未执行；初始化报告的内置工具只剩 Glob、Grep、Read、WebFetch、WebSearch。对照组不限定 `tools` 时内置工具含 Task、CronCreate、EnterWorktree、ExitWorktree、Skill、Workflow 等（独立复核指出的越权口子）；不关 hooks 时 hooks 会执行。
- 真实端到端（分支栈 18788 + 19091，本机 Claude 订阅）：Claude 自动档写文件 → Claude 只读评审（`read_only=1`）经 SuDuo 工具交回 4 条意见 → 交回 1 条后修改通过；限定 `tools` 之后重跑同样通过（ToolSearch 加载 SuDuo 工具正常）。
- 界面截图核对：执行权限的说明与标题、出网代理文案、诊断里的模型服务、Claude 会话的模型菜单（「AI Agent 设置…」）。
- 质量门：client typecheck / lint / test（server 893、web 968、desktop 47、contracts 12）。gate-c：修正前中文全量 20 步、英文冒烟 8 步通过（首轮两次失败为虚拟机连中转站超时，重跑通过）；按复核修正后重跑，中文全量 20 步、英文冒烟 8 步通过。

**独立复核（1 轮）与修正**
- 【高】只读档加载用户设置后，`disallowedTools` 漏了 PowerShell、Monitor、Worktree、Cron、Workflow、Agent 等 → 加 `tools` 限定内置工具集合 + 补全拒绝清单（实测见上）。
- 【高】ACP 只读档识别 SuDuo 工具只看标题、正则宽，标题伪造或撞名可放行写操作 → 改为类型 + 严格标题 + 授予清单三重条件，补 8 个正反例测试。
- 【中】续接提示误报（建好线程没发过消息就重启、启动失败或开跑前中断）→ 改用 `hasHistory` 与「收到回合结果」判定。
- 【中】模型服务三处判定不一致 → 抽 `codexAccessState` 共用。
- 【中】「Invalid API key」会把 Codex 经网关的 401 改指向 AI Agent → 从 `notLoggedIn` 去掉。
- 【低】代理文案「下一个回合起」不准（Claude 查询、ACP 进程沿用旧环境到下次启动）→ 改为「下次启动时」；权限表说明里 Claude 的「越界时确认」写准（acceptEdits：项目目录内改文件与常见文件命令不问）；补非 Codex 模型菜单的组件测试。
- ADR-0004：无新增拒绝式守卫（代理确认收窄范围，ACP 是放宽）。

**偏差**
- `CLAUDE_AGENT_SDK_CLIENT_APP` 只写 `suduo`、不带版本（本机服务拿不到自己的版本号；D-T3 原写 `suduo/<版本>`），A 段有了版本来源再补。
- ACP 只读档放行只按 Gemini 的标题写法与 `mcp__suduo__` 前缀实现；Kimi Code 的标题写法没有实测记录、本机未装，暂不覆盖（CHANGELOG 只写 Gemini）。
- Codex「没配地址但已用 ChatGPT 登录」「默认 Agent 不是 Codex」两条判定只有单测，验证栈的 Codex 配了服务地址，未端到端。

### A1 设置中枢——2026-10-12，分支 `feat/a1-settings-hub`（基于 S0 `0e7db12`）

**实施要点**（路径相对 `client/`）
- 信息架构（`web/src/features/settings/sections.ts`）：通用（外观、通知、账号、需求服务、代码目录、AI Agent、执行与安全、网络代理）· 能力（Skills、MCP 服务）· 其他（桌面应用、诊断、关于）；去掉「Codex」段与「模型服务」导航项；字典 `settings.bands` 改为 `general / capabilities / other`。「模型服务」的异常提示点改亮在「AI Agent」上（同一判定 `codexAccessState`）。
- 路由（`web/src/app/router.tsx`）：新增 `/settings/agents/$agentId`，`SettingsPage` 收 `agentId`，导航仍落在「AI Agent」；不认识的 agentId 回总览。旧地址：`/settings/model`（行锚点照带，如 `#api-key`）、`/settings#model`、本机记下的上次分组 `model` 都落到 Codex 详情页（没带行锚点时落到「接入」块，复核后补）；`/settings/execution`、`/settings/proxy` 地址不变。
- 总览（`sections/agents/AgentsOverview.tsx`）：保留「新会话默认用」「同时运行」；「本机的 Agent」每家一行——名称、版本、状态与原因（沿用 7 种状态）、启用开关、默认标记，停用的另注「已停用」；整行是进详情的链接，开关单独可点。启用开关走已有 `PUT /api/v1/settings/agents` 的 `agents[{id, enabled}]`，先改界面、失败回滚（`useToggleAgentEnabled`）。原各行的安装 / 登录 / 设为默认等按钮挪进详情页；首启向导仍用 `AgentsSection.tsx` 里的 `AgentRow`（该文件只留共用部件）。
- 详情（`sections/agents/AgentDetail.tsx`），分块用新的 `SettingsBlock`（h3 小标题）：
  - 状态与安装：状态与原因；未安装 / 版本过低时显示官方安装命令 + 复制（用 `AgentDto.actions` 里已有的 `copy_install_command`）；启用开关（停用默认 Agent 时提示开工会换一家）；可执行文件路径——非捆绑的走保存条存 `binOverride`（留空 = 自动查找，可一键恢复），填的路径找不到时状态说明写「按你填的路径没有找到可执行文件」，Codex 显示捆绑的路径；版本、最低版本、已验证 / 未验证版本提示。
  - 接入：Codex = 原 `ModelSection` 整块（改为「接入」块，表单、ChatGPT 账号、测试连接、保存行为不变）；其他 = 登录命令、在终端中登录、重新检测。
  - 权限：本家四档效果表。诊断：Codex 是「Codex 命令行」「模型服务」两项，其他是自检里这家的一项（停用或没装且非默认时说明为何没有）；「去诊断」入口。Codex 另有「高级 › 直接编辑 Codex 配置文件」（从「关于」挪来）。
- 权限数据：结构在 `web/src/features/settings/agent-permissions.ts`，文字在字典 `settingsAgent.permissions`——Codex（`RUNTIME_APPROVAL_MODE_POLICIES`）、Claude Code（`claude-permissions.ts`：只读只留看文件 / 搜索 / 联网，每步确认 = default，越界时确认 = acceptEdits，完全访问 = 跳过权限检查）、OpenCode（`acp-profiles.ts` 的 edit / bash / webfetch 规则）按文件 / 命令 / 联网逐项写；其他 ACP Agent 写 SuDuo 为它选的模式（plan / default / auto-edit / yolo 一类）与「以该 Agent 为准」。详情页 `AgentPermissionTable` 与「执行与安全」的 `PermissionMatrix`（列：Codex / Claude Code / OpenCode，表下「其他 Agent」说明）共用这一份；去掉 S0 的 `execution.matrix`（含 `otherAgents`）。
- 设置搜索：原「模型服务」各行（另补「ChatGPT 账号」一行）与「直接编辑 Codex 配置文件」指向 Codex 详情页对应行（索引项带 `agentId` + 行锚点），结果副标题写「AI Agent › Codex」；每家 Agent 一条详情（标题是 Agent 名，只在搜到名字时出现，免得搜「登录」「路径」列出八家；这类词落到总览「本机的 Agent」）。前端 Agent 名单 `web/src/features/agents/known-agents.ts`，`server/test/agents-catalog.test.ts` 核对与配置表一致。
- 其他链接与文案：诊断的修复入口可去某家详情页（模型服务 → Codex，各家 Agent 项 → 自己）；会话模型菜单的设置入口改去这家 Agent 的详情页；「设置 › 模型服务」的说法改为「设置 › AI Agent › Codex」（首启 Agent 步骤说明、两处 401 报错、代理测试建议）；`doctor-summary` 的 `settingsSection` 改为 `settingsPath`（只有测试在读；复核后删掉）。
- gate-c（只改，未跑）：`settings-shell`（导航顺序与三段、无「Codex」段 / 「模型服务」、两种旧地址跳转、总览点行进详情且导航停在 AI Agent、执行与安全按 Agent 分列）；`settings-codex`（`/settings/model` 跳 Codex 详情、「接入」里的配置提醒与 API Key 脱敏、「AI Agent」提示点、Codex 权限表 / 诊断项 / 配置文件入口在）；`english-smoke`（英文 settings-model 改开 Codex 详情页，漏翻检查覆盖详情页与执行与安全的分列表）；`ui-text`（`sections.agents`、`agentAccessTitle`）；`visual-baseline`（英文 settings-model 指向 Codex 详情页，名字沿用）。testid 基线重生成（静态 476 对，动态仍 15 处）。
- 后端与契约未改。

**偏差**
- 需求 4.2 的「当前生效的接入来源」与 4.3 的「模型」块、「复制诊断信息」不在 A1：生效来源依赖 A3 的 `effectiveSource`；Codex 的默认模型 / 推理强度暂在「接入」（原模型服务）里，独立的「模型」块随 A4；诊断只给「去诊断」入口。
- 导航名沿用现有的「需求服务」「执行与安全」「网络代理」（需求 4.1 写作「团队服务」「执行权限」「出网代理」），未改名，待用户定。
- 详情页的登录按钮对就绪的 Agent 也显示（可换账号）；登录命令只在检测给出 `open_terminal_login` 时显示文字（与 0.11 相同的数据）。

**实测与复核**：待主线程补（分支栈界面走查、gate-c 设置三步、独立复核）。
- 质量门（worktree `client/`）：typecheck、lint 通过；test 通过（contracts 12、desktop 47、server 894、web 982）。本机本轮 shell 的 `TMPDIR` 在 `/var → /private/var` 软链下时 `git-service` 6 例因路径比对失败、换成不过长的非软链临时目录后全过，与本片无关。

**独立复核与修正**（2026-10-12，同分支追加一个提交）
- 【中】「AI Agent」导航提示点来自「模型服务」判定，总览里 Codex 一行却只有检测状态 → 判定抽成 `health.ts` 的 `codexAccessAlert`（读不到配置 / 没配好且默认是 Codex / 模型清单失败 = 危险，Codex 配置提醒 = 警告），查询抽成 `DiagnosticsSection.tsx` 的 `useCodexAccessAlert`（与 `useCodexModelHealth` 共用 `useCodexAccessProbes`）；导航提示点与总览 Codex 一行的提示胶囊（`agent-access-alert`）都用它，点胶囊到 Codex 详情页的「接入」块。
- 【中】进模型服务的入口只到 Codex 详情页顶部 → `MODEL_SERVICE_TARGET` 带锚点 `codex-access`（`SettingsTarget` 加 `anchor`；`ModelSection` 三种状态的块都挂这个锚点，`settingAnchorId` 能找到）。`/settings/model` 不带锚点、`/settings#model`、上次分组 `model`（`readLastSection` 改为 `readLastTarget`，返回带详情页与锚点的位置）、诊断的「去配置 / 去检查 / 查看」（`HealthFix` 的 Agent 入口可带 `anchor`）、会话模型菜单的「全局默认与模型服务设置…」（`settingsHref(agentSettingsTarget(id))`）都落到接入块；落到整块时从块标题开始显示（`flashRow` 对块用 `block: "start"`）。修正 `ModelSection` 里与实现不符的注释。
- 【低】前端 Agent 名字三份 → 设置搜索与「执行与安全」列头都改用 `knownAgentName`（`PROFILE_NAMES` 换成 `profileName`）；删掉没人读的 `doctor-summary` 的 `settingsPath`（界面不读，测试只断言它自身，一并删）；`AgentAction`、`CODEX_ACCESS_ANCHOR`、`AGENT_DETAIL_ANCHOR` 改为不导出；删掉从不显示的字典项 `settings.search.agentDetail.title`（中英）；更新 `testid-baseline.test.ts` 里过时的注释（动态仍 15 处）。
- 【低】详情页返回链接被前缀匹配标成当前页（`aria-current="page"`）→ 加 `activeOptions={{ exact: true }}`。
- 【低】启用开关失败时用整张列表的快照回滚，连续切两家会把后一家也改回去 → 只回退这一家的 `enabled`。
- 【低】可执行文件路径 → 保存前去掉首尾空白与一对首尾引号（Windows「复制为路径」）；`~` 不展开，说明里提示从根目录或盘符写起；不拦截。
- 【低】文案（中英）：「启用」说明补「已共享到讨论里的这家不再执行讨论里的任务」（核对 `roomAgentProblem`：停用后不再登记，房间任务开跑前判为失败并说明原因）；「执行与安全」分列表的「只读」一行注明「用于评审、讨论、房间任务；新会话默认不能选」；「越界时确认」的通用说明改为不偏向某一家（原说法与 OpenCode 一列相反）。
- ADR-0004：无新增拒绝式守卫（路径输入只做整理不拦，开关回滚范围收窄）。
- 质量门（`client/`）：typecheck、lint 通过；test 通过（contracts 12、desktop 47、server 894、web 989，新增 7 例：接入提示与导航同一判定、连续切两家的回滚、执行与安全列头与只读注、入口目标、名字来源、`codexAccessAlert`、路径整理）；testid 基线重生成（静态 478 对，动态 15 处）。gate-c 未跑（只看路径名，带锚点不影响）。

### A2 接入与本机 Key——2026-10-12，分支 `feat/a2-access`（基于 A1 `48ad431`）

**实施要点**（路径相对 `client/`）
- 本机 Key（D-T7）：`server/src/application/secrets/local-secret-store.ts`，`<数据目录>/secrets/access.json`（`main.ts` 传 `secretsFile`，没传时在数据库所在目录），写用 `writePrivateJson`（暂存文件 + fsync + 改名，文件 600、目录 700，Windows 改 ACL）；读每次读文件（不顺手改权限），手动删掉文件即回到「用 Agent 自己的」。`entries[ref] = { value, updatedAt }`，ref = `agent:<id>`。文件坏了读作空、写之前挪到 `access.json.unreadable-<时间>`（不覆盖读不懂的字节）。启动时与每次写之前清掉自己崩溃残留的 `*.json.<uuid>.tmp`。**日志一律不记**（取代 D-T7 的「脱敏清单」）：凡是碰 Key 的地方都不往日志里写参数，只记事件名（`launch.assembled` 只有 agent / access / sessionId）。
- 设置字段（`agent-settings-store.ts`，不升 schemaVersion）：每家 `access`（默认 agent）、`baseUrl`；Codex 另有 `model`、`contextWindow`。契约 `AgentSettingDto` 加 `access / baseUrl / keyMasked（••••+后 4 位）/ model / contextWindow`，`UpdateAgentSettingsRequest.agents[]` 加四项（Key 不走它）；`AgentDto.effectiveSource`；新 `SetAgentKeyRequest`、`AgentAccessCheckDto`、`SUDUO_KEY_AGENT_IDS`（codex、claude-code）。只有这两家能选 suduo_key、模型名与上下文上限只对 Codex（输入校验，不是守卫）。
- 接口（`agents-routes.ts`）：`PUT / DELETE /api/v1/settings/agents/:id/key`（回 `AgentSettingsDto`，只有掩码）；`POST /api/v1/settings/agents/:id/check`（`agent-access-check.ts`）：SuDuo 保管 Key 时只 GET 模型列表——Codex `{地址或 https://api.openai.com/v1}/models` + Bearer；Claude 有地址 `{地址}/v1/models` + Bearer、没地址 `https://api.anthropic.com/v1/models` + `x-api-key`，都带 `anthropic-version: 2023-06-01`——200 / 401·403 / 其他 / 连不上 → ok / unauthorized / error / unreachable，没填 Key → no_key；用 Agent 自己的 = 重新检测。请求经已保存的出网代理（`proxy-connectivity-service.ts` 的 `httpGetStatus`，与试连同一套直连 / HTTP 隧道 / SOCKS 代码，加了请求头参数并挡换行）。
- 启动注入（`server/src/application/agents/launch-access.ts`，技术设计第八节原名 launch-options.ts）：`codexAccess()` = `{ modelProvider: "suduo_key", config: { "model_providers.suduo_key": { name, base_url, wire_api: "responses", experimental_bearer_token }, model_context_window? }, model? }`；`claudeLaunch(readonly)` 写 flag 层设置文件 `<数据目录>/secrets/claude-launch-<接入指纹短哈希>.json`（只读档另一份 `…-readonly.json`，多 `disableAllHooks: true`；600、原子写；第二轮复核起按指纹命名，见下）并返回路径：`env` 有地址 = `{ ANTHROPIC_BASE_URL: 地址, ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_API_KEY: "" }`，没地址 = `{ ANTHROPIC_BASE_URL: https://api.anthropic.com, ANTHROPIC_API_KEY: key, ANTHROPIC_AUTH_TOKEN: "" }`，两种都把 `ANTHROPIC_CUSTOM_HEADERS` 与 `CLAUDE_CODE_USE_BEDROCK / VERTEX / FOUNDRY / ANTHROPIC_AWS / ANTHROPIC_GOOGLE_CLOUD / MANTLE / GATEWAY`（SDK 0.3.293 / CLI 2.1.284 代码里认的名字）设成空串（第一轮曾加 `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`，第二轮去掉，见下）；选「Agent 自己的」时不生成、删掉两份文件。选了 suduo_key 却没 Key → null（退回 Agent 自己的，不拒绝）。`server-application.ts` 以回调交给 `CodexRuntime({ access })`、`ClaudeRuntime({ launch, protectedDirs })`，每次建线程 / 续接 / 启动查询时取当时的值；接入或 Key 变了（设置监听）同步换掉或删掉 Claude 的设置文件。
  - Codex（`codex-runtime.ts`）：`thread/start|resume` 带 `modelProvider`、`model` 与配置覆盖（与房间档、工具服务的覆盖合并）；**续接一律显式传服务商**——用 SuDuo 保管的 Key 时 `suduo_key`，否则 `config/read` 的 `model_provider`（没写为 `openai`，读不到才不传）。接入（方式、Key、地址、模型名）变了：由 `CodexRuntime` 自己换 app-server（第二轮复核起，见下）；同一个 app-server 里「先 unsubscribe 再 resume」换不掉服务商与令牌（实测见下）。用 SuDuo 保管 Key 且设了模型名时，会话「跟随默认」回到这个模型名（不是 Codex 配置里的全局默认）。
  - Claude（`claude-runtime.ts`）：`query()` 传 `settings: <设置文件路径>`（flag 层，压过用户 `~/.claude/settings.json` 的 env），Key 不进进程环境、也不在命令行参数里；只读档用只读那份，其余只读参数不变（R11）；查询记下接入（env 的 JSON，只在内存里），开回合时变了就关掉查询、下一条续接（resume）。**所有档位**的 `disallowedTools` 都加 `Read(//<密钥目录绝对路径>/**)`（`claudeAbsolutePathRule`：绝对路径要 `//` 开头，Windows 盘符写成 `//c/...`）。
- 生效来源（`agent-catalog-service.ts`）：选了 suduo_key 且 Key 在 → suduo_key（Claude 这时直接就绪，不跑 `claude auth status`）；Claude 按 `authMethod`（claude.ai / oauth_token → subscription；api_key / api_key_helper / third_party → agent_key）；Codex 按 `CodexAccountService` 最近一次读到的登录方式（`lastKnownMode()`，/api/v1/codex/account 读过才有，不为显示来源另起 app-server；登录、退出后作废；chatgpt → subscription，apiKey / other → agent_key，没读过 → unknown）；生效来源在回给界面时定（不进检测缓存）。接入块里 Codex 用自己的登录时按刚读到的账号直接显示。改接入、存删 Key 都丢掉这家的检测缓存。
- 不再写 `~/.codex`（R1）：`model-provider-service.ts` 去掉保存（写 config.toml、`codex login --with-api-key`）与回滚；`GET /api/v1/settings/model-provider` 回 `CodexLegacyProviderDto { legacyProviderPresent, baseUrl, model, reasoningEffort, contextWindow, userLayer, legacyProviderTable }`（经 `config/read`：遗留看用户层的 `model_provider = "suduo"` 或 `[model_providers.suduo]`；顶层模型三项给生效值，`userLayer` 给用户层原值，`legacyProviderTable` 是用户层那整张表、像凭据的值以「••••」代替；还原的确认框据此列出将删除的全部项）；新 `POST .../restore { removeModelKeys }`：用 `config/batchWrite` 写 null 删 `model_provider`（仅当等于 suduo）与 `model_providers.suduo`，可选删用户层里有的 `model / model_reasoning_effort / model_context_window`，不带 expectedVersion（成员自己点的，ADR-0004），没有可删的不写。旧 PUT 删除。网络检查的试连目标：Codex 用 SuDuo 保管的 Key 时是它的地址（没填为 OpenAI 官方），否则是 Codex 自己配置里的服务商。
- 前端：新组件 `web/src/features/settings/sections/agents/AccessPanel.tsx`（Codex 与 Claude Code 的「接入」块；ACP 各家仍是 AgentDetail 的 AccessBlock，登录一行抽成共用的 `AgentLoginRow`）：二选一单选卡（即点即存，切到 suduo_key 且没 Key 时直接展开填写）；Key 只写、显示掩码、更换 / 删除即点即存；自定义 API 地址（LLM 网关，可选）、Codex 的模型名与上下文上限走保存条；「检测」（有未保存更改时不可点）；「当前生效」；「只在 SuDuo 启动的会话里使用，不改你终端里的配置」与条款提示（Key 必须是你自己的，用量适用你与厂商之间的条款）。Codex：「自己的登录」下是 ChatGPT 账号；Codex 的配置提醒横幅留在块顶；0.11.0 遗留提示（重新填到 SuDuo：切到 suduo_key 并带入地址 / 模型名 / 上下文上限、Key 重填；还原：确认框列出两项与可选的模型项、勾选才删、说明要重新做 ChatGPT 登录；不处理：本机记住不再提示）。原 `ModelSection.tsx` 删除（默认模型 / 默认推理强度不再写进 Codex 配置，随 A4 的每家默认补回）。界面不出现「中转站」。
- 判定一致（`health.ts`）：`codexAccessState(setting, account, isDefault)`——ready = 选了 SuDuo 保管的 Key 且 Key 在，或 Codex 自己已登录（含 0.11.0 留下的 API Key 登录）；导航提示点、总览胶囊、诊断「Codex 接入」（原「模型服务」）与接入块的状态胶囊同一判定；`codexAccessAlert` 的「读不到」改看各家设置。会话模型菜单的 Codex 全局默认：用 SuDuo 保管 Key 且设了模型名时是它（`codexDefaults`）。
- 搜索与入口：「接入方式 / Key（SuDuo 保管）/ 自定义 API 地址 / 检测接入」Codex 与 Claude Code 各一条，模型名、上下文上限、ChatGPT 账号只 Codex；去掉「默认推理强度」。眼下不显示的行（没选到的那种方式下的）搜到时落到「接入方式」一行（`SettingsRow` 的 `aliases` → `data-setting-aliases`，`flashRow` 找不到行时按它找）。首启 Agent 步骤说明、环境检查「Codex 还没登录」、两处 401、会话模型菜单、代理测试「没有可测地址」的文案指向「接入」。
- gate-c（只改，未跑）：`settings-codex` 第 2 步改为看接入两种方式（不切换）、Key 只显示掩码、无「中转站」、有使用范围说明、有遗留提示时三个按钮都在；`english-smoke` 的 settings-model 改看 `access-mode` / `access-notes`。testid 基线重生成（静态 486 对，动态仍 15 处）。

**测试**：server 新增 `agent-access.test.ts`（Key 存储的权限 / 原子写 / 坏文件挪开 / 掩码、设置字段与旧文件兼容、设置接口不回明文、生效来源、Codex 线程参数与续接重新注入与模型默认、日志不出现 Key、Claude 环境两种与重启查询、检测分类用本机假 HTTP 服务、经 createSuDuoApplication 的 Key / 检测接口），重写 `model-provider.test.ts`（遗留检测与只删 SuDuo 写的项），`config-i18n-en.test.ts` 改测接入校验的中英文案，`http.test.ts` 断言旧 PUT 已删；web 新增 `settings-access-panel.test.tsx`（切换、Key 存删、保存条、检测、遗留三选一、Claude 两种方式），改 `settings-logic` / `settings-agents` / `settings-connection-en` / `agent-integration-s0` 等。

**偏差**
- D-T1 原定 Key 走 `env_key`；按主线程实验改为线程配置里的 `experimental_bearer_token`（令牌不落 CODEX_HOME 的会话记录、状态库、日志）。换 Key / 换接入时重连 app-server（与 D-T1 原定一致；首版以为卸载续接就够，复核实测不行）。
- 本机 Key 路径是 `<SUDUO_DATA_DIR>/secrets/access.json`；`dev-local.sh` 的 `$SUDUO_DEV_DATA/secrets/`（需求服务签名密钥）是数据目录（`app/`）的上一级，两者不是同一个目录。
- Codex 的「默认模型 / 默认推理强度」表单随原模型服务一起移除（不再写 `~/.codex`）；用 Codex 自己的登录时，默认值只能在 Codex 自己的配置里改（「高级 › 直接编辑 Codex 配置文件」），每家默认在 A4 补。
- Claude 的 Key 放进 flag 层设置文件（路径传给 `--settings`，命令行里只有路径、没有 Key）：首版只放进程环境，复核实测会被用户设置的 env 盖过（见下）。
- 0.11.0 用户没选「SuDuo 保管的 Key」、也没还原时，Codex 继续用旧的 `model_provider = "suduo"` 与 auth.json 里的 Key（预期，遗留提示说明）。

**实测与复核**：待主线程补（分支栈：Codex 用 SuDuo 保管的 Key 跑真实回合并对比 `~/.codex/config.toml` 与 `auth.json` 哈希；Claude 两路；还原演练；SuDuo 自己的数据库与日志里搜不到 Key；独立复核；gate-c 设置三步）。
- 质量门（worktree `client/`）：typecheck、lint 通过；test 通过（contracts 12、desktop 47、server 908、web 991）。

**独立复核与修正**（2026-10-12，同分支追加一个提交）
- 实测（隔离 `CLAUDE_CONFIG_DIR` / `HOME` / `CODEX_HOME`，出网代理指向不存在的端口，本机假网关 A = 用户自己配的、B = SuDuo 里配的）：
  - Claude 只把 Key 放进程环境：用户 `settings.json` 的 env 盖过 SuDuo 的，请求去了 A；「没填地址 + 官方 Key」时 **SuDuo 的 Key 作为 `x-api-key` 发到了用户的网关 A**（复核【高】属实）。改走 flag 层设置文件后：有地址时请求到 B、Bearer 正确；没填地址时显式设官方地址 + `ANTHROPIC_API_KEY` + `ANTHROPIC_AUTH_TOKEN=""`，完全不碰 A；flag 层 env 里设空串有效。
  - 子进程：不加 `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` 时 Bash 看得到 Key，加了看不到。
  - 拒读密钥目录：`Read(//<绝对路径>/**)` 挡得住 Read；同一条规则也挡住了 Grep（目录本身与上一级目录、输出内容模式）与 Glob（列不出文件名），不用另加 Grep / Glob 规则；单斜杠绝对路径写法不生效；完全访问档（bypassPermissions）下拒绝规则照样生效。
  - Codex 切回自己的：同一个 app-server 里 `thread/unsubscribe` 后 `thread/resume` 显式传 `modelProvider` 也被忽略（续接回报的仍是 `suduo_key`），下一回合带着旧令牌打到旧地址；重连 app-server 后续接**不传**服务商会报「Model provider `suduo_key` not found」，**传**配置里的服务商则请求去用户自己的地址、带用户自己的 Key，不再碰旧地址与旧令牌（真实 codex 0.159.2 app-server）。
- 修正：上面的 Claude flag 层设置文件、所有档位拒读密钥目录、Codex 续接显式传服务商 + 接入变了重连；还原的确认框列出用户层原值与 `[model_providers.suduo]` 整张表；崩溃残留的暂存文件清理；用 SuDuo 保管的 Key 时 Codex「接入」的状态胶囊按「检测」结果（`agentAccessCheckQuery`，手动检测也写进同一份缓存），不看 Codex 自己的模型清单；去冗余（`CodexThreadAccess` 一份、`ClaudeLaunch` 一份，指纹直接比 JSON，删没调用方的 `LocalSecretStore.masked()`，前端「用不用 SuDuo 保管的 Key」统一为 `features/agents/access.ts` 的 `usesSuDuoKey`，生效来源不再为显示另起 app-server）。
- 已知风险与限制：
  - Codex 与 ACP 各家的只读沙箱能读整盘，读得到 `secrets/access.json` 与 Claude 的启动设置文件（与它们读得到 `~/.codex/auth.json` 同类），本片不解决。
  - 删掉 Key 或切回后，app-server 内存里可能留着旧令牌直到重连；有进行中的 Codex 回合时，重连等它们结束，这期间新开的回合仍用旧接入。
  - Claude 的 Key 在本机有两处明文：`secrets/access.json` 与 `secrets/claude-launch*.json`（同目录、同为 600，切回或删 Key 时删掉后者）。
- ADR-0004：无新增拒绝式守卫（重连等 Codex 回合结束，不拒绝；拒读规则是凭据保护，不是并发守卫）。
- 质量门（主仓库 `client/`）：typecheck、lint 通过；test 通过（contracts 12、desktop 47、server 914、web 993）；testid 基线重生成（静态 487 对，动态 15 处）。

**第二轮复核与修正**（2026-10-12，审 `afade06`；同分支再追加一个提交）
- 【高 1】`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` 会把权限档位强制成 default（CLI 2.1.284 代码：「Permission mode forced to default … allowed_non_write_users hardening」；复核用假 Key 实测完全访问档与 dontAsk 都变 default，`scratchpad/review2/probe.mjs`；第一轮 M2-scrub 的初始化记录里同样是 default，Bash 跑通只因探针的用户设置放行了 `Bash(*)`）→ 去掉这个变量。补单测：用 SuDuo 保管的 Key 时四个档位的 `permissionMode` 不变（只读 dontAsk、每步确认 default、越界时确认 acceptEdits、完全访问 bypassPermissions），设置文件里没有这个开关。
- 【高 2】首版接入一变就异步 `restartConnection`，与紧接着的下一条消息抢跑（主线程 e2e：存 Key 后第一条消息 409「启动 turn 的结果不确定」；孤儿事件 `runtime.error "codex access changed"`；随后 restoreAttachedThreads 把所有已关联会话逐个续接约 2.5 分钟）→ 换 app-server 挪进 `CodexRuntime`：建连接时记下当时的接入（JSON）；`ensureConnection` 发现接入不一样且没有回合在跑（当前连接上开回合通知与结束通知之间的回合 + 已发出 turn/start 还没回包的）时，在同一个调用里串行换：关旧连接（记为主动关掉，消息流结束不算断线、不发错误、不触发监督器的全量恢复）→ 起新连接 → 原来加载着的线程记进 `resumeOnUse`，**这个线程下一次开回合时**带新接入续接（只续接用到的，不全量）。开回合（`startTurn`）遇到有回合在跑时排队等它们结束再换（不拒绝，ADR-0004）；读配置、模型清单等调用不等、照用当前连接。删掉 `server-application.ts` 的异步监听与那条孤儿错误。订阅不断：`subscribe` 读完被主动关掉的连接后接着读新连接。真实 codex 0.159.2 app-server + 源码里的 `CodexRuntime` 复测：第一回合 OLD（SuDuo 网关、旧令牌），切回后第二回合 MINE（用户配置的服务商、用户自己的 Key），没有「codex access changed」错误、没有恢复事件（`scratchpad/a2fix2/runtime-swap-probe.mts`）。
- 【中 3】首版的重连只在回合 completed / interrupted 时重检，回合一直有时可能永远等不到 → 由高 2 的「开回合排队等它们结束」解决：排队的那个回合本身就是触发点。代价：排队期间这次发消息的请求一直挂着（直到别的 Codex 回合结束）。
- 【中 4】已知风险补充：拒读规则只管 Claude 的内置读文件工具（Read / Grep / Glob），非只读档里 Claude 跑的 Bash 照样能 `cat secrets/access.json`。
- 【低 5】拒读规则的路径：Claude 的权限规则按 glob 匹配，路径含 `[1]` 时规则失效（复核实测读到了密钥）；反斜杠转义也不可靠（`\?` 失效；`\[1\]` 与 `\*` 混在一起时失效）。改为把 `[ ] { } ( ) * ? ! #` 各换成单字符通配 `?`：`data [1]`、`x{1,2}`、`!x #y`、`data [1] (x86) a*b`、普通路径都挡住（2026-10-12 实测，`scratchpad/a2fix2/probe3〜5.mjs`）；代价是同位置换了别的字符的兄弟目录也一并拒读（只多挡）。空格、括号原样写也有效。Windows 盘符写法、`\\?\` 长路径前缀与 UNC 路径未实测。
- 【低 6】续接读用户配置里的服务商（`config/read`）失败时重试一次；仍失败不传服务商（退回 Codex 按线程记录来）——已知限制：此时若线程记着 `suduo_key`、而 SuDuo 已切回，续接会报找不到服务商或用到内存里的旧令牌。
- 【低 7】Claude 设置文件按接入指纹命名（`claude-launch-<12 位哈希>.json`、`…-readonly.json`）：写好新文件后再清掉别的接入留下的，设置监听只清不是当前接入的文件，不会「刚生成就被删」；删文件包 try/catch（Windows 上文件被占用会抛错，不能打断设置监听里的其他事）。暂存文件清理的匹配同步按新名字。
- 【低 8】flag 层 env 加 `ANTHROPIC_CUSTOM_HEADERS: ""`（用户自己网关的请求头不带去 SuDuo 的网关）；遗留表的遮挡补 `query_params` 里的 key / token 与地址里的账号密码、可疑查询参数（迁移提示里的地址同样遮挡）。
- 已知风险与限制（第二轮补充，取代上面的同名一条中与之冲突的说法）：
  - 非只读档里 Claude 跑的 Bash、hooks、MCP 子进程能看到 Key（环境变量里有），也能 `cat secrets/access.json`；只读档不能跑命令、拒读规则挡住内置读文件工具。
  - 接入改了以后，有 Codex 回合在跑时新回合排队等；某个 Codex 回合一直不结束，排队的就一直等（可中断那个回合）。
  - 已关联但没用到的 Codex 会话不再被批量续接；监督器的全量恢复（restoreAttachedThreads）只在连接真断开时发生，本片没改它「全部续接一遍」的做法——之后可以评估改成用到时再续接。
- ADR-0004：无新增拒绝式守卫（换 app-server 时新回合排队，不拒绝）。
- 质量门（主仓库 `client/`）：typecheck、lint 通过；test 通过（contracts 12、desktop 47、server 916、web 993）；testid 无变化。

**主线程实测与第三处修正**（2026-10-12，审 `8f5e415`；同分支再追加一个提交）
- 分支栈（18788 + 19091，假服务 18871 / 18872，假 Key）重跑 `e2e-access.mjs`：Codex 存 Key 后第一条消息不再 409，回合打到假服务、Bearer 是新 Key；Claude 网关两路、只读评审、切回自己的登录（下一回合 0 次打到假服务）都通过；`CODEX_HOME` 的 config.toml / auth.json 哈希不变；SuDuo 的数据目录、CODEX_HOME 与本机服务日志里（`secrets/` 除外）搜不到两个 Key。
- `e2e-switchback.mjs` 仍 409：**新建会话、还没跑过回合就换了接入**，第一条消息在 `startTurn` 里换 app-server 后续接失败。真实 codex 0.159.2 实测：从没跑过回合的线程不写会话记录，在另一个 app-server 上 `thread/resume` 报「no rollout found for thread id …」（`scratchpad/a2fix3/resume-probe.mjs`）。监督器本来有「续接失败就重建线程并改绑」（`ensureReadyOrRebuild`），但线程已记为就绪时直接跳过，换连接又发生在它之后的 `startTurn` 里。
- 修法：契约 `AgentRuntime` 加两个可选方法——`prepareTurn(threadRef)`（发消息时、就绪检查之前调用；Codex 在这里按需换 app-server，有回合在跑先排队）与 `isThreadLoaded(threadRef)`（Codex：不在 `resumeOnUse` 里）；监督器 `ensureReadyOrRebuild` 先 `prepareTurn`，`ensureReady` 遇到「记为就绪但运行时说没加载」就丢掉记号重新续接，续接失败按既有规则重建（这种线程没有历史可丢）。`startTurn` 里的 `resumeOnUse` 续接保留为兜底（监督器检查之后、开回合之前接入又变了，或在本机队列里等过）。复测：新会话换接入后第一条消息 resume 失败 → create → 回合打到假服务；切回后第二回合正常完成；全程无 409。
- 网页端 `codexSignedIn` 补「不要 OpenAI 登录的自定义服务商（`requiresOpenaiAuth = false`）也算能用」，与服务端就绪判断一致（之前这类用户会被标成「没接入」）。gate-c `settings-codex` 的「AI Agent」提示点改为等它亮（最多 30 秒）：提示点要等 Codex 的登录状态读回来（每次起一个临时 app-server），横幅可能先到，中文全量一轮因此失败。
- 已知限制：在本机队列里排队期间接入变了、且这个会话从没跑过回合时，开回合里的兜底续接仍会失败（报「启动 turn 的结果不确定」，再发一次即走重建）。

**第三轮独立复核与修正**（2026-10-12，审 `8f5e415`；结论「不能合入」，3 高 3 中；同分支再追加一个提交）
- 【高 1】「忙」按回合 id 记：同一会话回合进行中再发一条，Codex 把它并进进行中的回合，turn/start 回包给的 id 之后不会再出现 → 这个 id 永远删不掉、永远「不空闲」，之后改接入所有新回合都永远排队。
- 【高 2】从没跑过回合的线程换 app-server 后续接报 no rollout found，每条消息 409 直到重启（上面「第三处修正」已解决：监督器先 `prepareTurn` 再查就绪，续接失败就重建）。
- 【高 3】全局等空闲：Codex 父回合调委派工具、子 Agent 也是 Codex 时，子回合等父回合结束、父回合等工具返回，互等到 MCP 超时；某个会话的审批挂着时，别的会话发消息的请求一直挂住、界面没有提示。
- 【中】turn/start 抛错时排队者不被唤醒；开回合在 `ensureConnection` 之后、计数之前还有多次 await，建线程全程不计数，这时别处换连接会关掉正在用的连接；重启连接与断线路径唤醒排队者但没把线程转进 `resumeOnUse`。
- 修法（取代第二轮的「开回合排队等」）：
  - **不等、不挂起**：只在 `prepareTurn`（发消息时、就绪检查之前）与建线程 / 续接之前、**空闲时**换 app-server；忙时什么也不做，这一回合照旧用旧接入，下次空闲时再换（ADR-0004：不拒绝也不挂起）。开回合本身不换。删掉 `idleWaiters`。
  - **「忙」按线程记**：开回合通知与开回合回包记上，这个线程的结束通知（任何回合 id）或 `thread/status/changed` 不是 active 时清掉；并入进行中回合的回包 id 不再单独记账。
  - **正在用连接的调用计数**：建线程、续接、开回合从进来起计数（等正在换的连接换完再记，记数同步），计数不为 0 不换。
  - **忙时按新接入建 / 续接过线程**：把当前连接的接入记为 MIXED，之后接入改回原样也照样换一次（那些线程带着中间那份接入）。
  - 重启连接、断线、关机路径不再有排队者，不受影响。
- 遮挡补全：键名加 credential(s)、`api_key` 任意位置（含驼峰 `openaiApiKey`）、`accessKey` / `access_key_id`、`privateKey`；字符串形式的 `auth` 整个遮住（表照旧逐项看）；查询参数加 `sig`、`code`；片段里的令牌（`#access_token=…`）整段遮住；`decodeURI` 遇到不合规的百分号转义（`%ZZ`）退回编码写法，不再让读接口抛 URIError。
- 已知风险与限制（第三轮补充，取代第二轮「接入改了以后……新回合排队等」一条）：
  - 接入改了以后，只要还有 Codex 回合在跑，新回合就继续用旧接入，直到某次发消息时恰好空闲才换；一直有回合在跑（多会话轮流）时可能拖得较久。
  - 查询刚启动、Claude CLI 还没读到设置文件时改了接入，旧的设置文件会被删掉；CLI 是报错还是退回成员自己的登录，未实测。
  - macOS / Windows 不区分大小写：只读档里换个大小写的路径能否绕过拒读规则，未实测。
- **告知**（ADR-0004）：开回合时这个线程还用着之前的接入（`loadedThreads` 记下建线程 / 续接时的接入），在会话里发 `runtime.warning`（新 code `access-change-pending`，前端中英文案：接入改动还没生效、这一回合仍用之前的接入、它们都结束后再发的消息才用新的）。
- 测试：并入回合不卡「忙」、状态通知清「忙」、忙时不等不换（委派不互等）并发提示、空闲后下一次发消息再换、MIXED 改回原样照样换、遮挡补全与畸形转义。
- 分支栈复测（18788 重启、等启动时的全量恢复跑完约 85 秒后）：`e2e-busy.mjs`——A 会话的 Codex 回合挂在审批上时改接入，B 会话发消息 1.9 秒返回（不挂起），这一回合用旧接入完成、时间线有 1 条 `access-change-pending`；A 结束后 B 的下一回合换到新接入（打到假服务）；`e2e-switchback.mjs`——新会话换接入后第一条消息续接失败即重建、打到假服务，切回后第二回合正常完成；`e2e-access.mjs` 全部通过（Key 不出 `secrets/`、CODEX_HOME 不变）；全程无 409。启动恢复期间（逐个续接已关联会话，每个都算「正在用连接」）改接入，要等恢复跑完后的下一条消息才换。

**第四轮独立复核与修正**（2026-10-12，审 `aeb8f21` + `2c87fd6`；结论「高级问题为 0，可以合入」，建议先修中 1、中 2）
- 【中 1】换了连接后每个会话的下一条消息都要先续接，而续接报任何错都会重建：新 app-server 冷启动超时、切回时读配置失败都会新开线程、丢掉 Codex 的上下文，用户撤不回。→ 监督器对「运行时换连接换下来的线程」只在 Agent 那边确实没有记录（错误链里有 no rollout found）或会话从没发过消息时重建；其他失败照实报出、保留原绑定，下一条消息再续接（既有的重建规则对其他情况不变）。从没发过消息的会话重建时不再提示「之前的上下文无法恢复」（没有可丢的）。
- 【中 2】`thread/closed` 没清「忙」，开回合回包不看状态就记忙 → 线程关闭也清；回包里回合已是终态（completed / interrupted / failed）的不记。
- 【低，顺手改】接入指纹改存 sha256（内存里不留令牌明文）；遗留表遮挡对 `env_` 开头的键（值是环境变量名，如 `env_http_headers`）不遮。
- 记为已知限制、本片不改：就绪检查到开回合之间（含本机队列里等）不计入「正在用连接」，这期间别的会话换了连接，从没跑过回合的线程在开回合的兜底续接里失败一次（下一条走重建）；「忙」只靠本地记账，误判成空闲时换连接会打断回合（换之前未向 Codex 核实 active 线程）；提示要等订阅收到下一条消息才发出，换连接时不清、消费方中途退出会丢；同一会话两条消息同时到且续接失败会各自重建（既有问题）；遮挡漏了 `auth.args` 数组、地址路径里的令牌。
- 测试：换连接后续接一时失败不重建、no rollout found 或没历史才重建；没历史的会话重建不发提示；`thread/closed` 清忙、终态回包不记忙；`env_` 键不遮。
- 复测：质量门全过（contracts 12、desktop 47、server 924、web 993）；18788 重启等恢复跑完后 `e2e-busy`（B 发消息 2.4 秒返回、1 条提示、A 结束后 B 换到新接入）、`e2e-switchback`（新会话换接入后第一条消息重建、打到假服务；切回正常）、`e2e-access`（全部通过、Key 不出 `secrets/`、CODEX_HOME 不变）都通过，无 409。

### A4 模型——2026-10-12，分支 `feat/a4-models`（基于 main `c234f4f`，含 S0 与 A1）

**实施要点**（路径相对 `client/`）
- 缓存（`server/src/application/agents/agent-model-cache.ts`，新）：每家 Agent「上一次报的模型列表」，内存一份 + 与 `settings.json` 同目录的 `agent-models.json`（600，暂存文件 + 改名）。格式 `{ schemaVersion: 1, agents: { <agentId>: { updatedAt, items: CodexModelOptionDto[] } } }`；`items` 为空 = 这家报过「没有模型可选」（与「还不知道」区分）。列表没变只刷新内存时间、不重写文件；读坏、写不进都当没有（不影响开工）。
- 来源（`server/src/application/agents/agent-models.ts`）：Codex 仍是 `model/list`（`agent`）；Claude / ACP 有缓存时用缓存（本次运行里报的为 `agent`，读自文件的为 `cached`），没有时 Claude 给 opus / sonnet / haiku 兜底（`fallback`），ACP 为 `none`。`GET /api/v1/agents/:id/models` 返回加 `source`、`updatedAt`（契约 `AgentModelsResponse`，旧字段不变）。
- Claude（D-T5）：`claude-runtime.ts` 每次启动查询后调 `supportedModels()`（初始化回包里带，不另起进程；SDK 没有这个方法时跳过），经 `onSupportedModels` 记进缓存。映射 `claudeModelOptions`：`default` 一行不单列（选择器已有「跟随默认」），它的 `resolvedModel` 对上的那一项标默认（这一行是账号推荐的默认，不管 Claude Code 设置里的 `model`；2026-11-30 起列表接口再按 Claude Code 实际会用的改标：`ClaudeRuntime.defaultModel()` 用 SDK `resolveSettings` 读用户级设置的 `model` 与 `ANTHROPIC_MODEL`，不起进程，`withClaudeDefault` 只标那一项，列表里没有的补一项放最前）；`supportedEffortLevels` 只留 low / medium / high / xhigh / max（与 SuDuo 同名），`supportsEffort: false` 给空；名字不合规则的丢掉。
- ACP（D-T6）：`acp-runtime.ts` 解析 `session/new`、`session/load`、`set_config_option` 回包与 `config_option_update` 通知里 category 为 `model`、`thought_level` 的下拉（展开分组）；新建会话时经 `onModelConfig` 记进缓存（`thought_level` 的取值当作每个模型都支持的推理强度，建会话时的当前值即默认）。回合开始前、切模式之后按会话选的值 `session/set_config_option`（先模型后档位）；跟随默认（null）不切（ACP 没有「恢复默认」）；值不在 Agent 列出的里、或切换失败：照常开跑，只记日志（ADR-0004）。没有这类配置项的 Agent 维持现状。
- 实际模型：Claude 翻译器记 init 的模型，之后以非子 Agent 回复里的 `message.model` 为准（`<synthetic>` 与报错消息不算），变了发 `thread.settings-updated`（`{ threadId, threadSettings: { model } }`，与 Codex 同形）；ACP 配置项当前值变了发同一事件（带 `effort`）。前端 `projectEvents` 取最新一条为 `threadSettings`。
- 每家默认（需求 4.3）：`agent-settings.json` 各家加 `defaults: { model?, effort? }`（只存设了的，null 清掉），经 `PUT /api/v1/settings/agents` 的 `agents[].defaults` 读写（`AgentSettingDto.defaults`）；格式不合规 400（与会话级同一规则）。会话级模型名规则抽成 `isModelName`，加收 `[ ] @`（Claude 的 `sonnet[1m]`、云厂商的 `@版本`），中英报错文案同步。
- 前端：开工对话框（`StartOptions.tsx`）Codex 以外按这家的默认预选（没动过才用；默认模型不在这次列表里照样列出并带上），兜底列表在「模型」旁标「兜底」，ACP 还不知道时写「模型：开工后可选」；推理强度只列所选模型支持的，跟随默认时用它报的默认模型的，对不上时列它报过的全部（与详情页同一函数 `menuEfforts`）。详情页新增「模型」块（`sections/agents/AgentModelBlock.tsx`，各家含 Codex，见下方「变基到 A2 后的调整」）：默认模型、默认推理强度，选了就存；块标题旁标「兜底」或「开工后可选」，行下写列表来源；新模型不支持已设的推理强度时一起清掉。会话模型芯片（`SessionModelSwitcher.tsx`）非 Codex 跟随默认时显示 Agent 报的实际模型（`claude-opus-4-5-20251101` → Opus 4.5，提示里带全名），推理强度只列该模型支持的（可以没有，菜单里说明）；ACP 会话报了模型配置项才出现芯片。Codex 的芯片与菜单不变。
- 「换一个模型」：Claude 翻译器原本就把 `model_not_found` 作为 `runtime.error` 的 `code` 带出；时间线认它，错误说成「所选模型不可用…」并在收口时保留，错误卡给「换一个模型」（打开输入框底栏的模型菜单，`SessionModelSwitcher` 支持外部打开）。Codex 与 ACP 没有可靠的错误码，不认（不按文字猜）。
- testid 基线重生成（静态 488 对，动态仍 15 处）。

**偏差与决定**
- 【已定（2026-10-12，主线程在用户全权授权下决定）】「跟随默认」= SuDuo 里给这家设的默认：会话模型为跟随默认（`session.model` 为 null）时，Claude Code 与 ACP 各家在回合开始时先用 Agent 设置里的 `defaults`，没设才交给 Agent 自己的默认；推理强度同理；会话里显式选了的照旧；Codex 不变（跟随默认 = Codex 配置里的默认）。只在一处解析：`MessageService.send` 开回合时经 `turnModelResolver`（`agent-models.ts` 的 `resolveTurnModel`）——开工、委派、评审、房间任务、试做都从这里开回合，不在各条开会话的路径上分别处理。默认推理强度是配着默认模型设的：会话显式换了别的模型时，只在选的就是默认模型、或这家报过该模型支持这一档时才套用。改了默认，跟随默认的会话下一个回合就用新的。前端模型菜单里「跟随默认」旁写实际会用的值：设了 SuDuo 默认写它，没设写「跟随 <Agent> 自己的默认」（推理强度同理）；芯片在 Agent 报实际模型前也按它显示。开工对话框仍按默认预选（显式写进会话）。
- ACP 切回「跟随默认」：设了 SuDuo 默认时经 `session/set_config_option` 切到它；没设则不会恢复建会话时的值（协议没有「恢复默认」），保持上次切到的，芯片如实显示。
- 「换一个模型」只覆盖 Claude（`model_not_found`）。
- 设置搜索没有收录「默认模型」行（八家共用同名行，搜到也不知道去哪家）。

**实测与复核**：待主线程补（Claude 订阅下 `supportedModels()` 的真实返回与 `resolvedModel`、init / 回复里的模型名；OpenCode 等 ACP Agent 的 `configOptions` 与切换；分支栈界面走查；独立复核）。
- 质量门（worktree `client/`）：typecheck、lint 通过；test 通过（contracts 12、desktop 47、server 906、web 1003）。

**变基到 A2 后的调整**（2026-10-12，主线程）
- A4 原本基于 A1，那时 Codex 的默认模型 / 推理强度在「模型服务」表单里（写 `~/.codex`）；A2 删掉了这张表单（SuDuo 不再写 `~/.codex`），并约定每家默认由 A4 补。变基后 Codex 也纳入：详情页显示「模型」块；`resolveTurnModel` 去掉 Codex 例外——跟随默认先用 SuDuo 里给 Codex 设的默认，没设交给 Codex 自己（它配置里的默认，或「接入」里给 SuDuo 保管的 Key 设的模型名）；会话模型菜单「跟随默认」旁的说明同样先认 SuDuo 默认。依据需求 4.3（每家详情页都有「模型」块）。
- 冲突合并：契约 `AgentSettingDto` 同时有接入字段（A2）与 `defaults`（A4）；`agents-routes` 同时注册检测与模型来源；`SessionModelSwitcher` 的 `provider` 用 A2 的 `CodexDefaults`。

**主线程实测、独立复核与修正**（2026-10-12）
- 分支栈（18788，从 wt-a4 构建起；OpenCode 用 `OPENCODE_CONFIG` 指向测试配置，中转站 Key 经环境变量传入不落盘）：`e2e-models.mjs`——Claude 回合后模型来源 `agent`、11 个模型（SDK `supportedModels()`），芯片实际模型 `claude-opus-5-5`；OpenCode 来源 `agent`、13 个，切到另一个模型后第二回合 `thread.settings-updated` 报新模型；Codex 设 SuDuo 默认 `gpt-5.6-sol` 后「跟随默认」的会话回合按它下发（线程设置报 `gpt-5.6-sol`）。界面走查：Codex 与 Claude 详情页都有「模型」块（Codex 的模型清单约 1.7 秒到）。
- 走查顺带发现（早已存在，非本片引入，归 A5）：服务进程里用 `spawnSync` 同步跑 `codex doctor`，`GET /api/v1/doctor` 期间整个事件循环卡住 13–18 秒，其他请求全部挂起（设置页、首启向导都会触发）。
- 独立复核（审 `a4a3cd4..0bfcb46`）：高级问题 0；修了中 1–3 与低 2、3：
  - 【中 1】会话模型芯片在打开菜单前不知道 SuDuo 默认（只在打开时取）→ 挂载时就取。
  - 【中 2】服务端判断「默认推理强度配不配得上所选模型」用的模型缓存里没有 Codex 的清单，前后端判断不一致 → 每次取到 Codex 的 model/list 就记进模型缓存（`ModelProviderService.onModelOptions`）。
  - 【中 3】只设默认推理强度、模型跟随 Agent 自己的默认时不做检查 → 确知 Agent 自己的默认模型（清单里标默认的那个）不支持这一档就不套用，不知道照设的给。Codex 的实际默认可能是 config.toml 或「接入」里的模型名，与 model/list 标默认的不一定一致（已知限制）。
  - 【低 2、3】ACP 切模型 / 推理强度：`set_config_option` 加超时（与建会话同一超时），选的值它没列出或切换失败时在会话里提示（新 code `model-switch-failed`，中英文案）。
  - 记为已知限制：ACP 改回跟随默认且没设 SuDuo 默认时不切回 Agent 原来的模型；Codex 有两处「模型」（接入里的模型名与「模型」块的默认），后者优先，界面未并列说明；开工对话框把预选值写进会话，之后改 SuDuo 默认对这些会话不生效（与委派、评审的跟随默认语义不同）。
- 质量门（worktree `client/`）：typecheck、lint 通过；test 通过（contracts 12、desktop 47、server 945、web 1011）；testid 基线 499 对。
- 「跟随默认」解析追加提交后：typecheck、lint、test 通过（contracts 12、desktop 47、server 913、web 1006；testid 基线静态 490 对、动态 15 处）；新增 `server/test/turn-model-defaults.test.ts`（规则单测 + 真的消息服务接真的委派、评审服务，证明走同一处解析）与前端「跟随默认」说明的用例。

### A3 就绪与登录、首启——2026-10-12，分支 `feat/a3-readiness`（基于 A2 `6ea9f33`）

**实施要点**（路径相对 `client/`）
- Codex 真实就绪（D-T2，`server/src/application/agents/agent-catalog-service.ts`）：选了 SuDuo 保管的 Key 且 Key 在 → 就绪（不读 Codex 账号）；否则读一次 `account/read`（选项 `codexAccount` 取代 A2 的 `codexAccountMode`，`server-application.ts` 接 `CodexAccountService.account()`）：要 OpenAI 登录却没登录 → `auth_required` + `not_logged_in`；ChatGPT → 就绪 · 订阅；API Key / 其他 → 就绪 · Codex 自己的 Key；不要 OpenAI 登录的自定义服务商（0.11.0 遗留的 suduo 或用户自己的）→ 就绪 · Codex 自己的 Key 或网关；读失败或 12 秒没回 → `installed` + `auth_check_failed`（不挡人）。只在检测时读，结果随检测缓存（就绪 10 分钟、未就绪 1 分钟），列表请求不另起 app-server；ChatGPT 登录成功、退出登录时（`onAccountChanged`）丢掉 Codex 的检测缓存（新方法 `forget`）。
- Claude 状态解析：`parseClaudeLoggedIn` / `parseClaudeAuthMethod` 取输出里第一个 `{` 到最后一个 `}` 再解析（前后夹着别的输出也能读）。
- 未就绪不拒绝（D4 / R6 / D-T8）：服务端建会话、建线程本来就不看检测状态；`AGENT_NOT_READY` 只在真跑不起来时出现——找不到可执行文件（Claude、ACP 的 `not_installed`），或 ACP Agent 自己拒绝 `session/new`（没登录时它建不了会话，没有线程可绑，见偏差）；评审 / 试做 / 委派的 `AGENT_NOT_READY` 是「接不上、停用、做不到只读」，与检测状态无关，不动。前端 `isUsable` 改为「能开工」：没装、版本过低、还在检测、停用、接不上之外都能开工（`queries.ts`，另加 `needsAttention`、`canStartAnyway`、`putLocalAgent`）；委派、评审、试做、共享到讨论的选择里「需要登录」的能选并写明状态。开工对话框遇到 `AGENT_NOT_READY` 不再停在失败页，回到选 Agent 这一步（仍选刚才那家）并说「这家 Agent 没能开工：原因」，提示卡按最新状态给下一步。
- 未就绪提示卡（`web/src/features/agents/ReadinessCard.tsx`，不依赖 QueryClient 与路由）：没装 → 复制安装命令（没有核实过的命令时去详情页填路径）/ 填写可执行文件路径；版本过低 → 复制升级命令；需要登录 → 登录（Codex 应用内发起 ChatGPT 登录并打开授权页，其他家 `/api/v1/agents/:id/login` 打开终端）+ Codex、Claude Code 的「使用 SuDuo 保管的 Key」（去详情页接入块）；检测出错 → 重新检测 / 查看原因；显示 `effectiveSource`；「仍然开工」只在需要登录、检测出错时有。开工对话框（`StartOptions` 选中的 Agent 下面）与会话输入框（`SessionRuntime`：所属 Agent 没就绪时输入框的位置换成提示卡，「仍然开工」后本次进会话期间不再挡；进会话时取一次状态，回合因登录或 Key 失败后再取）共用。提示卡出现时 `StartOptions` 不回报选项（对话框的「开工」不可点），「仍然开工」带着选项直接开工（`onStartAnyway`）；没装、版本过低的也能在下拉里选上看提示卡，停用、还在检测的不能选。
- 登录后自动检测（R7 / D-T9，`web/src/features/agents/use-login-watch.ts`）：发起登录后每 5 秒 `POST /recheck`、最多 3 分钟；不用再提示了（就绪，或 ACP 这类开工前只知道「已安装」的）就停并刷新，超时停在「等待登录完成」、保留「重新检测」；卸载、换一家就停。提示卡与详情页的「在终端中登录」（`AccessPanel.tsx` 的 `AgentLoginRow`，Claude 与 ACP 各家）共用；Codex 详情页的 ChatGPT 登录沿用 A2 自己的登录状态轮询。
- 第一个回合认证失败：时间线错误（`timeline.ts`）认出没登录、凭据失效、401（`shared.ts` 的 `turnErrorNeedsAccess`，Codex 看 `codexErrorInfo`）时带 `access`，错误卡旁「去接入」到这家详情页的接入块（`sections.ts` 的 `agentAccessTarget`：Codex `codex-access`，其他 `agent-access`）。
- 默认 Agent（R10）：`preferredAgent` = 设置里的默认（需要登录也选它）→ 它没装 / 版本过低 / 停用时第一家就绪的 → 第一家能开工的；默认的那家还在检测时先等；删掉 `lastAgentId` / `rememberAgent`（开工对话框、接着做对话框）。`needsAgentChoice`：能开工（或还在检测）的不止一家、或只有一家却要提示、或一家都开不了工时停在选 Agent 这一步；只有一家且就绪才直接开工。设置里「新会话默认用」的说明同步改。
- 首启向导（D7 / 4.9，`web/src/app/pages/SetupPage.tsx`）：连接团队服务（含登录：没连上填地址；连上了显示地址可更换，没登录就在这一步登录）→ 选择 AI Agent（检测本机已装的、可多选，默认勾装好了的；选了不止一家可改「新会话默认用」，改了才保存；没装的给复制安装命令）→ 完成接入（Codex、Claude Code 内嵌 A2 的接入面板，其他家要提示时是提示卡、否则是在终端中登录那一行，没装 / 版本过低给安装命令；就绪的收起；可「先跳过」）→ 关联项目代码（沿用）→ 完成（至少一家就绪时列出，没有就明确说「还差一个能用的 Agent」并给「去设置 AI Agent」；本机环境一行汇总 Node、Git、本机服务）。共 5 步（原 6 步），`?step=` 校验 1–5，未登录只能在第 1 步。原「检查本机环境」里只针对 Codex 的 Codex 命令行、模型服务、网络、沙箱几项不再出现在向导里（诊断里照旧）。
- 「我的工作」首启待办实时（`setup-pending.ts`、`MyWorkPage.tsx`）：只记要盯的事（`runtime` / `agent:<id>` / `mapping`），不存当时的结论；本机环境看诊断、Agent 看检测状态（就绪即消失，「去接入」到接入块）、代码目录看实际关联。旧版存的 codex / model / network / sandbox 读的时候丢掉，旧版 runtime 按新方式实时检查。
- Gemini 目录信任（需求 4.5 额外检查）：照 Gemini CLI 0.63 源码（`packages/core/src/utils/trust.js`）在 `server/src/application/agents/folder-trust.ts` 实现判定——环境变量 `GEMINI_RESTRICTED_MODE` / `GEMINI_CLI_TRUST_WORKSPACE` 优先；否则按 `~/.gemini/trustedFolders.json`（`GEMINI_CLI_HOME`、`GEMINI_CLI_TRUSTED_FOLDERS_PATH` 可改位置）最长匹配，`TRUST_PARENT` 指规则的上一级，macOS / Windows 不分大小写，没匹配为不信任（folder trust 默认开，没信任的目录里 Gemini 不连 MCP，SuDuo 工具用不上）。只在有把握时下结论：清单不存在、读不懂（带注释）、有系统级设置文件时为 unknown。不读 Gemini 的 settings.json（可能有 MCP 令牌，ADR-0016），不替用户信任。描述表加 `trustCheck: "gemini"`；新接口 `GET /api/v1/agents/:id/folder-trust?path=`（契约 `AgentFolderTrustDto`，别家 `not_applicable`）。提示卡按项目目录查：没信任 → 「这个项目目录还没被 Gemini 信任，SuDuo 的工具会连不上」+ 在 Gemini 里信任的方法（终端里进目录运行 gemini 选信任，或 `/permissions trust`）；unknown → 静态说明；Gemini 详情页的接入块只给静态说明（不针对某个项目）。
- gate-c（只改，未跑）：`steps/helpers.ts` 的开工对话框——选 Agent 这一步出提示卡时点「仍然开工」，被 Agent 拒绝回到这一步时直接报错（`ui-text.ts` 加 `startSession.refused`）。gate-c 不走首启向导（`v2-user-path` 从登录页进），向导没有要改的步骤。testid 基线重生成（静态 511 对，动态仍 15 处）。

**测试**：server 新增 `agent-readiness.test.ts`（Codex 就绪各分支、账号随检测缓存与 `forget`、Claude 带噪输出解析、Gemini 信任判定各分支与接口、需要登录照常建会话、没装照旧 400），`agent-access.test.ts` 跟着改选项名；web 新增 `agent-readiness.test.tsx`（提示卡各状态的主动作与「仍然开工」、Gemini 信任三种、自动检测的节奏 / 超时 / 卸载即停、认证失败的「去接入」），改 `multi-agent-ui`（能开工、要提示、默认规则、要不要先选）、`start-options`（R10 与「仍然开工」）、`app-shell`（不记上次用的；默认需要登录时的提示卡与「仍然开工」）、`i18n-setup`（新五步）、`my-work-page` / `my-work-i18n-en`（待办实时）、`room-share-panel`（需要登录的能共享）。

**偏差**
- ACP Agent 没登录时自己拒绝 `session/new`：没有线程可建，仍返回 `AGENT_NOT_READY`（reason `auth_required`）。这是 Agent 自己的拒绝、不是 SuDuo 的守卫；要「不拒绝」只能把 ACP 建会话推迟到第一个回合（线程 id 与 ACP 会话 id 要分开存、重启后续接要记映射），改动面大且与 A4 的 ACP 会话配置项交叠，没做。前端回到选 Agent 这一步、提示卡给登录。
- 首启向导保留「关联项目代码」一步（需求 4.9 的流程里没写它）：没拿掉现有的引导，步数 6 → 5；要不要去掉请用户定。
- 「版本过低」服务端没有检测前置拦截（所有 Agent 的 `minVersion` 都是 null，加了也是死代码）；前端按「跑不起来」处理（不能「仍然开工」）。
- （原记的两条——还原后 Codex 检测缓存不作废、Codex 自动检测每 5 秒起临时 app-server——已在下面的复核修正里处理。）
- 登录后自动检测对 ACP 各家不轮询（复核修正 1）：它们开工前只知道「已安装」，轮询看不出登录、还会把运行中记下的「需要登录」清掉；登录后提示「登录好后点重新检测」。R7 的自动检测实际覆盖 Claude Code（`claude auth status`）与 Codex（ChatGPT 登录状态）。


**主线程实测**（2026-10-12，全新数据目录 + 空 CODEX_HOME + 空 CLAUDE_CONFIG_DIR，从 wt-a3 构建起 18789，团队服务 19091）
- 首启向导五步走通：连接服务（测试连接 → 登录）→ 选择 AI Agent（Codex、Claude 显示「需要登录」并默认勾上，其余「未安装」给安装命令）→ 完成接入（两家各一个就地接入面板：两种方式、终端登录 / ChatGPT 登录、检测）→ 关联项目代码（可稍后）→ 完成（「还差一个能用的 Agent」+ 去设置 + 本机环境一行）。
- 发现并修复：登录身份变化时 router 用 `removeQueries` 删掉正在显示的查询，向导登录后紧接着挂载的「选择 AI Agent」一直停在加载中（早就存在，A3 把登录挪进向导后暴露）→ 改 `resetQueries`。
- 未登录的 Codex / Claude 开工不拒绝（建会话 201、发消息 202）；第一回合认证失败（Codex 401 重试后 failed，Claude「Not logged in」）后错误卡有「去接入」，点了到 `/settings/agents/codex#codex-access`、`/settings/agents/claude-code#agent-access`；会话输入框处出提示卡（原因、登录、使用 SuDuo 保管的 Key、仍然开工）。
- 实测 Codex 只设 `OPENAI_API_KEY` 环境变量、没登录时 `account/read` 返回 `account: null, requiresOpenaiAuth: true`（与没设一样），会被判「需要登录」；回合里会不会用这个环境变量没测成（`OPENAI_BASE_URL` 指本机假服务没生效）→ 已知限制：这种用法会多一张提示卡（不挡开工）。

**独立复核与修正**（2026-10-12，变基到 main `a4a3cd4` 后同分支追加；高 0，下列中、低都修）
- 【中】ACP 自动检测误报就绪：没登录 → 开工被拒（记下需要登录）→ 卡上点「登录」→ 5 秒后自动 `recheck` 清掉记录 → 回「已安装」→ 弹「已就绪」、卡消失 → 再开工又被拒。→ 自动检测分三种（`use-login-watch.ts` 的 `LoginWatchHow`）：Claude 每 5 秒强制重测；Codex 见下；ACP 不轮询、不清记录，停在「登录好后点重新检测」（`manual`）。只有 `ready` 才说「已就绪」（ACP 的「已安装」不算登录成功）。
- 【中】Codex 自动检测每 5 秒 `recheck` 都起临时 app-server → 改为每 5 秒问这次 ChatGPT 登录在服务端内存里的状态（`/api/v1/codex/account/login/:id`，不起进程）；成功时服务端已作废缓存，再取一次非强制状态（新接口 `GET /api/v1/agents/:id`，有缓存用缓存）；取消、失败停在「等待登录完成」。
- 【中】0.11.0 遗留「还原」后 Codex 检测缓存不作废（A3 把生效来源改成随检测缓存后的回归）→ `ModelProviderService` 加 `onConfigChanged`，真删了东西才调，`server-application.ts` 接 `agentCatalog.forget("codex")`。
- 【中】会话页提示卡整块替换输入框：回合因没登录失败后取回「需要登录」，正在写的草稿、已上传的附件丢了；有长回合在跑时看不到「停止」和排队 → 卡放在输入框上方、不替换；「仍然开工」只收起这张卡（按会话 + Agent + 状态 + 原因记，状态变了再出）。
- 【低】`useLoginWatch.start()` 没有挂载与代次保护 → 加挂载标记与代次计数：登录请求在途时卸载、或同一张卡换了 Agent，回来的 `start` 什么也不做，上一家在途的检测结果不再回报、不动新一家的定时器。
- 【低】超时后状态残留 → 卡的说法以 Agent 现在的状态为准：不用提示了就收起等待（`ReadinessCard` 与 `AgentLoginRow` 都是）。
- 【低】`forget` 不管在途检测 → 每家一个代次（`epochs`）：作废缓存（`forget`、改接入、改设置、`markAuthOk` / `markAuthRequired`）与强制重新检测时加一；之前开始的检测回来时照样回给等它的人，但不写缓存、也不再被复用。
- 【低】「接着做」对话框：`AGENT_NOT_READY` 时重取 Agent 列表让提示卡按最新状态说；「仍然开工」在建会话期间不可点（`StartOptions` 的 `starting` → 卡的 `proceedDisabled`），同步标记防连点建两个；Gemini 信任按项目目录查（普通会话的 `workspacePath` 是 null，`SessionRuntime` 传项目目录）。会话页的部分外壳不包 QueryClientProvider，对话框改用 `useContext(QueryClientContext)`，没有就不刷新。
- 【低】`auth_check_failed` 按就绪缓存 10 分钟 → 按 1 分钟。
- 字典删掉没用到的 `agents.readiness.startDisabled`（中英），加 `loginOpenedManual`、`manual`。
- ADR-0004：无新增拒绝式守卫（「仍然开工」防连点只是同一次点击不重复提交）。
- 测试：server `agent-readiness.test.ts` +5（forget 与在途检测竞态、强制重测不复用旧在途、`auth_check_failed` 1 分钟、`GET /api/v1/agents/:id`、还原后通知）；web `agent-readiness.test.tsx` +6（Codex 轮询登录状态与成功后取状态、ACP 不轮询不误报、超时后变就绪、在途卸载、换 Agent、「仍然开工」不可点），`session-runtime-cards.test.tsx` +1（卡在输入框上方，草稿与「停止」还在，收起后状态变了再出），`session-links.test.tsx` +2（接着做被拒重取列表与项目目录、连点只建一个）。
- 质量门（worktree `client/`）：typecheck、lint 通过；test 通过（contracts 12、desktop 47、server 943、web 1022）；testid 基线不变（静态 512 对，动态 15 处）。

**实测与复核**：待主线程补（分支栈：Codex 没登录 / ChatGPT / 自定义服务商 / SuDuo 保管 Key 四种状态；Claude 未登录时提示卡登录与自动检测；首启三种路径——Codex ChatGPT 登录、Claude 用 SuDuo 保管的 Key、只装 OpenCode；Gemini 未信任目录的提示；独立复核；gate-c）。
- 质量门（worktree `client/`）：typecheck、lint 通过；test 通过（contracts 12、desktop 47、server 922、web 1011）。


### A5 收尾——2026-10-12，分支 `feat/a5-doctor-async`（基于 main，含 A2–A4）

**诊断不再卡住本机服务**（A4 走查发现，早已存在）：服务进程里用 `spawnSync` 同步跑 `codex doctor`、Git 与命令版本检查，`GET /api/v1/doctor` 期间整个事件循环卡住 13–18 秒，同时的所有请求（设置页、首启向导、会话事件流）挂起。改为异步子进程（`execFile` + 超时、`windowsHide`、`maxBuffer`），`codex doctor` 加 60 秒超时（超时记失败并说明）；pnpm、Codex 诊断、Linux 沙箱、Git、端口、SQLite 并行跑、结果按原顺序拼。实测（全新数据目录、空 CODEX_HOME）：诊断进行中调度接口约 300 毫秒返回，诊断本身约 9 秒（原 13–18 秒）。

**诊断带生效来源**（D-T7、需求 4.3「诊断」）：各家 Agent 的诊断项加一句「生效接入：订阅登录 / 它自己的 Key 或网关 / SuDuo 保管的 Key」（看不出来时不写）；Codex 的检查项来自 codex doctor，另补一项「Codex 接入」。只说来源，不含任何凭据（Key、地址里的账号密码都不进诊断信息）。

**gate-c**：`settings-codex` 的「处理建议条数」断言改为对照界面这次加载诊断页时拿到的那份自检结果（原来另发一次自检，虚拟机连中转站时通时不通，两次结果不同，2026-10-12 误报一次）。

**桌面版 Key 改存系统钥匙串的评估（D-T7，A5）——结论：0.12.0 不改，仍存数据目录（600）**
- 结构：桌面版的本机服务是 Electron 主进程拉起的独立 Node 子进程（`desktop/src/main/server-process.ts`），读写 Key 的是这个子进程；Electron `safeStorage` 只在主进程可用。改用它要么让服务进程每次存取都经主进程中转（新增一条进程间通道，Key 在两个进程间传递），要么在服务进程里接各平台的钥匙串（macOS `security`、Windows 凭据管理器、Linux libsecret，后者在无桌面会话的机器上常不可用）。浏览器形态（不装桌面应用、直接跑本机服务）仍只能落文件，两套存法并存。
- 收益有限：Claude Code 只能从 flag 层设置文件（`--settings <路径>`）或环境变量拿到 Key，启动时 Key 必须以明文落在 `secrets/claude-launch-*.json`（600）里；Codex 的令牌经 stdio 走线程配置、只在内存里。即使 `access.json` 改进钥匙串，同一台机器上仍有一份明文（Claude 的启动设置文件）。威胁面与各家 CLI 自己在 Linux 上存凭据（`~/.codex/auth.json`、`~/.claude/.credentials.json`，均 600）同级。
- 何时再议：Claude 提供不落盘的注入方式（如从标准输入或钥匙串读设置）；或出现多人共用一台电脑、需要按操作系统账户隔离 Key 的场景；或安全审计要求。届时优先「主进程 safeStorage 加密、服务进程只拿密文 + 启动时由主进程解密注入内存」的方案。



### 0.12.0 交付总结（2026-10-12）

**交付**：S0 随 v0.11.1 发布（#46、#47）；A1 #48、A2 #49、A4 #50、A3 #51、A5 #52 依次合入，随 0.12.0 发布（发版 PR #53）。每片合入前：两端质量门（按退出码）、分支栈真实端到端（假服务 + 假 Key，或本机中转站 Key 只经环境变量传入）、独立复核（A2 四轮，其余各一轮，高级问题全部修完）、gate-c 中文全量 20 步 + 英文冒烟 8 步（虚拟机）。发版前：CI（含三平台桌面构建与 upgrade-from-release）、客户端本地数据升级演练（v0.11.1 → 0.12.0，临时数据目录：服务连接与登录、Agent 设置、会话、目录关联保留，已配置的用户不回首启向导）。

**主线程在用户全权授权（2026-10-12）下做的决定**（用户醒来后知悉，可推翻）：
- 「跟随默认」：会话模型 / 推理强度为跟随默认时，开回合在一处（`MessageService.send`）解析为 SuDuo 里给这家设的默认，没设交给 Agent 自己；各家含 Codex（A2 删掉了 Codex 的默认模型表单，按需求 4.3 由「模型」块补）。默认推理强度只在确知所用模型支持时套用。
- 接入变了：Codex 只在发消息前、没有回合在跑时换 app-server；忙时不等不换，这一回合照旧用旧接入并在会话里提示（`access-change-pending`）——三轮复核后从「排队等」改成这样（排队会让 Codex 委派给 Codex 互等、审批挂着时拖住别的会话）。换下来的线程续接失败时，只在 Agent 确实没有记录或会话没历史时重建，其他错误保留原绑定下次再续（不为一次失败丢上下文）。
- 首启向导保留「关联项目代码」一步（需求 4.9 的流程没写它），共 5 步。
- ACP 各家（OpenCode、Gemini 等）开工前看不出登录状态，不做自动检测，只提示登录好后手动「重新检测」（自动检测会误报就绪）。
- 桌面版 Key 改存系统钥匙串：0.12.0 不改（理由见 A5 记录）。
- 发现并顺手修了三个早已存在的问题：诊断同步卡住本机服务 13–18 秒（A5）、登录身份变化时 `removeQueries` 让向导卡在加载中（A3）、gate-c 诊断断言另发一次自检导致误报（A5）。

**已知限制**（详见各片记录）：非只读档里 Claude 跑的命令看得到 SuDuo 保管的 Key；接入改了以后有 Codex 回合在跑时新回合继续用旧接入，直到某次空闲（启动恢复期间同样）；Codex 只靠 `OPENAI_API_KEY` 环境变量时多一张「需要登录」提示卡（不挡开工）；ACP 没登录时 Agent 自己拒绝建会话；MCP、Skills 仍只对 Codex 生效（C1）。

**后续候选**（未排期，按需进 C1 或单独修）：
- 监督器全量恢复（`restoreAttachedThreads`）启动时逐个续接全部已关联会话（实测约 85 秒、48 个），可改为用到时再续接。
- 未实测待补：只读档换大小写路径能否绕过拒读规则（macOS / Windows）；Claude 查询刚启动时改接入、设置文件被删后 CLI 的行为；Codex 是否真用 `OPENAI_API_KEY` 环境变量跑回合（若是，就绪判断补这一条）。
- Codex 两处「模型」（接入里的模型名与「模型」块的默认）界面上并列说明；开工对话框把预选值写进会话、之后改 SuDuo 默认对这些会话不生效（与委派、评审的跟随默认语义不同）；ACP 改回跟随默认且没设 SuDuo 默认时不切回 Agent 原来的模型。
- 遗留表遮挡漏 `auth.args` 数组、地址路径里的令牌。

**等用户定的事**：
1. ~~C1 开工前：写操作确认卡「完全同意」的范围~~——**已定（2026-10-12）：按会话里所有写操作**（ADR-0020 第 3 条已改）。
2. Tutti 调研留下的东西（隔离沙箱实例、真实 HOME 里的残留，它还把自己挪进了「应用程序」）是否清理。
3. Windows 11 实机验收（客户端源码运行需求 §十四、桌面版）。
4. 官网更新说明与下载页是否同步到 0.12.0（上线前先问）。

### C1-1 能力库（后端基础）——2026-10-12，分支 `feat/c1-capability-store`（基于 main `a60afae`）【草稿；主线程实测与独立复核修正见本节末】

只做后端基础：契约、迁移、存储、上游连接池、纯规则、Skill 安装、接口。不接运行时、不做确认、不做界面（C1-2 / C1-3 / C1-4）。

**实施要点**（路径相对 `client/`）
- 契约 `contracts/src/capabilities.ts`：`CapabilityDto`（id、kind、name、shortName、来源、按项目启用、每家 Agent 的 `native / degraded`、MCP 详情或 Skill 详情）、`CapabilityFieldDto`（密钥字段只有 `filled` 与掩码，`value` 恒为 null）、`McpCapabilityConfigInput`（命令行：command / args / env；HTTP：url / headers）、`McpCapabilityTestDto`（工具清单：上游名、交给 Agent 的名字、`risk`、参数摘要）、`InstallSkillCapabilityRequest`（folder / zip / git）、`UpstreamMcpErrorCode`、常量 `CAPABILITY_TOOL_NAME_MAX = 64`、`UPSTREAM_MCP_IDLE_MS = 10 分钟`。
- 迁移 `027_capabilities.sql`：`capabilities(id, kind, name, short_name UNIQUE, config_json, install_dir, created_at, updated_at)`；`capability_projects(capability_id → capabilities ON DELETE CASCADE, project_id → projects ON DELETE CASCADE, enabled)`，没有行 = 这个项目启用（R9），`enabled = 0` 是在这个项目关掉。仓库层 `infrastructure/db/repositories/capability-repository.ts`。
- 存储 `server/src/application/capabilities/capability-store.ts`：增删改查；短名添加时由名称生成、之后不变；密钥字段的值进 `LocalSecretStore`（ref = `capability:<id>:env.<变量名>` / `capability:<id>:header.<小写请求头名>`），`config_json` 里只留 `{ name, secret: true }`；修改时密钥字段不带值 = 保留、空串 = 清掉，去掉的字段与换了传输方式留下的凭据一并删（`LocalSecretStore` 新增 `deleteByPrefix`）；删除时清掉这项能力的全部凭据，Skill 连安装目录一起删；按项目启用整组替换；`upstreamTarget(id)` 只在连上游时取出明文；`enabledFor(projectId)` 给 C1-2 组装用。最近一次测试的工具统计记在 `config_json.tools`，连接方式变了就作废。
- 纯规则 `capability-rules.ts`（供 C1-2 复用）：`toolRisk`（只有 `annotations.readOnlyHint === true` 才是 read）；`namespacedToolName` / `exposedToolNames`（`<短名>__<工具名>`，不安全字符换下划线，超过 64 截断加 `_` + 6 位哈希，同一服务里撞名的改用带哈希的写法）；`uniqueShortName`（小写、`[a-z0-9_]`、连续下划线并一个、最长 32、生成不出来用 mcp / skill、冲突加 `_2`、不占 `suduo`）；`capabilitySupport`；`toolParams`（inputSchema 顶层摘要）。
- 上游连接池 `upstream-mcp-pool.ts`（D-T13）：没有 MCP SDK 直接依赖（`@modelcontextprotocol/sdk` 只是 Claude Agent SDK 的传递依赖），照 `mcp-endpoint.ts` 手写最小 JSON-RPC 客户端，没新增依赖。命令行：每个能力一个子进程、多会话共用，按需启动，空闲 10 分钟停；POSIX 下自成进程组、按组停（npx 拉起的子进程一起停），Windows 用 `taskkill /T`，`.cmd` 经 `cmd.exe`（同 ACP 运行时）；命令不是路径时用 `resolveExecutable` 找（桌面版 PATH 不全）；环境 = 交给 Agent 的那份（去掉 SUDUO_*、带出网代理、NO_PROXY 补本机）+ 能力自己的环境变量；工作目录为用户主目录；SuDuo 关闭时 `close()` 等进程退完，兜底在 `process` 的 exit 事件里 SIGKILL 还活着的 PID。HTTP（Streamable HTTP）：每个请求带上配置的请求头（密钥在这里注入），记 `Mcp-Session-Id` 与协议版本，回包 JSON 或 SSE 都认，对方 404（会话没了）时重新 initialize 一次，关闭时 DELETE 会话。只做 `initialize`、`tools/list`（翻页）、`tools/call`；对方发来的请求只回 ping，其余回「不支持」。配置变了（连接方式加密钥的指纹不同）旧连接退役：手上的调用做完再停。错误如实分 8 类（`spawn_failed / exited / timeout / aborted / http_status / unreachable / protocol / rpc_error`），给人看的说明按请求语言生成，密钥值换成掩码（`scrubSecrets`）。日志只记事件名、能力编号与 PID。
- Skill 安装 `skill-installer.ts`（4.3、D-T14）：先在 `<数据目录>/capabilities/staging/<uuid>/` 备好、校验 SKILL.md 的 frontmatter（用 `yaml` 解析，要 name 与 description），再整个改名进 `capabilities/skills/<名>/`——失败不留半成品，启动时清掉残留的暂存目录。本地目录必须是绝对路径；zip 沿用 0.11.0 的规则与上限（30 MiB、解压后 50 MiB、2000 个文件、防目录穿越）（解压的记账方式复核后改了，见本节末第 1 条）；git：`git -c protocol.ext.allow=never clone --depth 1 [--branch <ref>] -- <地址> <暂存目录>`，`GIT_TERMINAL_PROMPT=0`（ssh 不交互的做法复核后改了，见本节末第 10 条），2 分钟超时；地址只认 https / http / ssh / git / file、`user@host:path`、本机绝对路径，不能以 `-` 开头；可选子目录（不能有 `..`；实际路径必须在仓库里，指向仓库外的符号链接不认，免得把本机别处的文件抄进能力库）。复制时跳过 `.git`、符号链接与特殊文件，文件数与总大小同样有上限。显示的 git 地址与 git 报错去掉地址里的用户名密码。同名时目录名加序号（`commit-style-2`），能力名 = 目录名；返回正文前 20 行（≤ 2000 字）做预览。
- 接口 `server/src/infrastructure/http/routes/capabilities-routes.ts`：`GET /api/v1/capabilities`（`items` + 支持矩阵的列 `agents` = 这个版本能驱动的 Agent）；`POST /api/v1/capabilities/mcp`（201）、`PUT /mcp/:id`（带 config 时让旧连接退役）、`DELETE /mcp/:id`（204）；`POST /mcp/:id/test`（连上游列工具与只读 / 写判定，成功记工具统计；连不上不是接口错误：200 + `ok: false` + 原因）；`POST /skills`（201，请求体上限 42 MiB，容得下 30 MiB zip 的 base64）、`DELETE /skills/:id`（204）；`PUT /:id/projects`。类型对不上（拿 Skill 的编号删 MCP）按 404。请求体不进日志，报错只带字段名。`server-application.ts` 装配（`capabilitiesDir` 选项，默认数据库所在目录的 `capabilities/`；`main.ts` 传 `<数据目录>/capabilities`），`close()` 时停连接池。
- 文案：服务端字典新增 `capability` 分区（中英）。HTTP 依赖的 `logger` 允许传日志流（测试核对密钥不进日志）。

**与派工 / 设计的偏差**
- 凭据 ref 细化为 `capability:<id>:env.<名>` / `header.<小写名>`（同一能力换传输方式时不会撞名；请求头名不分大小写）。
- 按项目启用的表多了外键（项目、能力删了行跟着删）；PUT 是整组替换「单独设置」，不是增量。
- Skill 同名只给目录名与能力名加序号，不改 SKILL.md 的 name：两个 frontmatter 同名的 Skill 在 Codex / Claude 里怎么显示留给 C1-3 实测。
- ~~删除 Skill 时安装目录不在能力库里拒删并报错~~——复核指出这是新增的拒绝式守卫（红线只够「不删库外的文件」，不够「拒删记录」），已改，见本节末第 4 条。本片没有其他拒绝式守卫：短名、目录名冲突都加序号，不 409。
- HTTP 方式的上游 MCP 不走出网代理（Node 的 fetch 不认 HTTP_PROXY）；命令行方式的子进程继承代理环境变量。需要时再接 `proxy-connectivity-service` 的隧道。

**发现（早已存在，未修）**：0.11.0 的 `POST /api/v1/skills/install` 用 Fastify 默认的 1 MiB 请求体上限，zip 大于约 750 KB 就会被拒（413），与它声称的 30 MiB 上限不符（按代码判断，未实测）——复核时一并修了，见本节末第 1、9 条。

**测试**：`server/test/capabilities.test.ts`（19 个：纯规则、存储、Skill 三种来源与校验失败、接口全流程含日志与控制台无密钥、应用装配与关闭停进程）、`server/test/upstream-mcp-pool.test.ts`（12 个：按需启动、复用、空闲停、有调用不算空闲、退出后重启、超时、取消、启动失败、配置变了退役、关闭；HTTP 请求头注入、会话编号、SSE、404 重连、401、连不上、关闭发 DELETE）；假上游 `server/test/fixtures/fake-upstream-mcp.mjs`（一个只读、一个写工具）。迁移版本断言（storage、session-migrations）加 27。

**待主线程实测**
- 真实命令行 MCP（npx / uvx 的包）：第一次 npx 下载是否在 60 秒启动上限内；停的时候 npx 拉起的子进程是否一并退出；桌面版从图形界面启动时 `npx` / `uvx` 找不找得到。
- 真实 Streamable HTTP MCP（带令牌）：SSE 回包、会话编号、关闭时 DELETE；需要出网代理的网络里连不连得上。
- Windows：`.cmd` 经 `cmd.exe`、`taskkill /T` 停进程树；git 在 PATH 里找不到时的提示。
- SuDuo 被强杀（SIGKILL）时上游进程：多数 stdio 服务读到 stdin 关闭会自己退，不退的会留下（下次启动不清理）。
- 真实私有 git 地址：要凭据时直接失败、不卡住（BatchMode / GIT_TERMINAL_PROMPT）。

**主线程实测（2026-10-12，wt-c1a 构建起 18790，临时数据目录 stack-c1，带出网代理）**
- 命令行假上游（`FAKE_MCP_TOKEN` 作密钥）：创建、测试正常，lookup 只读、create_item 写；回包与服务日志里搜不到密钥；上游进程的命令行参数里没有密钥。
- 真实 npx 上游 `@modelcontextprotocol/server-everything`（命令行）：首次下载 + 启动 + 列工具 41.9 秒（在 60 秒启动上限内），13 个工具（9 读 4 写）；删除能力后 npm exec 与它的 node 子进程都退出（进程组停干净）。
- 真实 Streamable HTTP 上游（server-everything streamableHttp，本机 3001）：带密钥请求头 Authorization，测试两次都 ok、13 个工具；列表里请求头只回已填 + 掩码；日志无密钥。
- Skill 安装：本地目录、zip（同名自动加序号 demo-style-2）、git（`https://github.com/anthropics/skills` 子目录 `skills/pdf`，经代理约 75 秒）都成功；删除 Skill、删除 MCP 都是 204。
- 按项目启用：不存在的项目编号回 400（输入校验）。

**独立复核与修正（2026-10-12，追加在同一分支上）**——复核结论 1 高 4 中，另有几条低；全部修了：
1. **【高】zip 炸弹防护可绕过**：原来按 zip 登记的「解压后大小」记账，而 fflate 解 stored 条目按登记的「压缩后大小」复制——2000 个 stored 目录项登记 0、都指向同一段约 29 MiB 的数据，不到 30 MiB 的 zip 能让它分配约 58 GiB；登记偏小的 deflate 条目它也照样解到底（CPU 照烧）。改为新模块 `server/src/application/safe-unzip.ts`：自己读中央目录（含 ZIP64），每一项在分配之前按真正要分配的字节数记账——stored 按登记的压缩后大小（照它切片、越界算坏文件），deflate 用 zlib 的 `maxOutputLength` 解到剩余额度为止、超出立刻停；路径检查也在分配之前。（这一版只管住了内存，CPU 并没有上限——第二轮复核指出，见下。）能力库与 0.11.0 的 Skills 页（`SkillAdminService`）都改用它；0.11.0 的 `/api/v1/skills/install` 请求体上限对齐为 42 MiB（原来是 Fastify 默认的 1 MiB）。
2. **【中】HTTP 方式跟随重定向**：跨源 3xx 会把密钥请求头（如 X-API-Key）与工具参数带过去，降级到 http 时还是明文。POST 与关闭时的 DELETE 都改 `redirect: "manual"`，3xx 按 `http_status` 返回（说明里带 Location）。
3. **【中】关闭 SuDuo 时正在启动的命令行服务留孤儿**：PID 原来要等 initialize 成功才登记，关闭时先等启动（最长 60 秒），而 `main.ts` 兜底 10 秒就退出，子进程又自成进程组。改为子进程一起来就登记 PID；还没就绪的连接关闭时不等，直接按进程组停（SIGTERM，3 秒后还活着 SIGKILL）；`close()` 最多再等 5 秒让进程退完。顺带（低 7）：进程退出原来只认 close 事件、等待没有上限——孙进程占着输出管道时 close 可能一直不来；改为 exit 之后最多再等 1 秒，停进程的等待有上限。
4. **【中】Skill 安装目录存绝对路径**：数据目录搬家或经符号链接路径启动后，删除一直 400，记录永远删不掉——这是新增的拒绝式守卫。改为库里只存 `skills/` 下的目录名、绝对路径按当前能力库目录算（首版存的、形如 `…/capabilities/skills/<名>` 的绝对路径按目录名认）；记录指向能力库外（被改过）时不碰那些文件、照删记录，删不掉目录（被占用、没权限）时也照删记录，两种情况都回 200 + `CapabilityRemoveResultDto.keptInstallDir` 告知留下的目录（都删掉了照旧 204）。
5. **【中】参数和地址里的凭据没法标密钥**（R6）：如 server-postgres 的连接串是位置参数、托管 MCP 的令牌在地址路径里。新增「密钥变量」`secretVars`（契约 `McpCapabilityConfigInput` 两种传输方式都可带，读回 `McpCapabilityDto.secretVars`）：一律当密钥，值存本机密钥文件（ref = `capability:<id>:var.<名>`），在 args 与 url 里写 `${名}` 引用；落盘与读回只有 `${名}` 与掩码，启动进程 / 发请求时（`upstreamTarget`）才替换，没定义或没填的引用原样留着；值不能有换行。**已知限制**：替换进命令行参数的值在子进程的命令行里看得见（同一台机器上 `ps` 可见）——只能缓解，界面上应建议能用环境变量的用环境变量。
6. （低）`scrubSecrets` 原来只按整个值替换：请求头 `Bearer sk-x` 时上游回 `invalid sk-x` 会原样出现。改为值里按空白分开、至少 8 个字符的每一段，以及地址里的密码，也一并换成掩码。
7. （低）见第 3 条。
8. （低）测试途中改配置 / 删除：删了照常 404；连接方式被改了时结果照给，但不记成新配置的工具统计。
9. （低）请求体超上限原来被全局错误处理变成 500：改为 413 + `VALIDATION_ERROR` 与明确说明（服务端字典 `http.bodyTooLarge`）。
10. （低）原来的 `GIT_SSH_COMMAND=ssh -o BatchMode=yes` 会盖掉成员自己配的 `core.sshCommand`：不再设它；改为 POSIX 上让 git 自成会话（没有控制终端，ssh 要密码 / 确认主机指纹时直接失败，不在启动 SuDuo 的终端里卡住），超时按进程组停。
11. （低）HTTP 方式几个请求同时撞上 404（对方丢了会话）会各建一个会话：改为只重新 initialize 一次，其余等它再重发。

**对已有导出的改动**（C1-2 / C1-3 已基于 `f7963e5` 并行开发）：`CapabilityStore.remove` 返回 `Promise<CapabilityRemoveResultDto>`（原 `Promise<void>`）；`McpServerConfig` 两种传输方式加可选 `vars`；`McpCapabilityDto` 加 `secretVars`、`McpCapabilityConfigInput` 加可选 `secretVars`；新增 `CapabilityRemoveResultDto`；`capabilities.install_dir` 列改存目录名（`CapabilityRecord.installDir` 仍是绝对路径，由存储按当前能力库目录算）。连接池、纯规则、`SkillInstaller` 的签名不变。

**复核后补的测试**：zip 炸弹（重叠 stored 条目、登记偏小的 deflate 条目，能力库与 0.11.0 两边都拦、5 秒内）、0.11.0 Skills 页收得下 1 MiB 以上的 zip、超上限回 413；启动途中关闭（进程被停、不留孤儿）；HTTP 3xx 不跟随、并发 404 只重连一次；密钥变量（落盘与回包无明文、启动时替换、上游的报错里遮掉）；片段遮掉；数据目录搬家后删除 Skill、首版绝对路径、库外目录与删不掉时照删记录；测试途中改配置不记统计；git 不改 `GIT_SSH_COMMAND`。

**第二轮复核与修正（2026-10-12）**——结论高 0、可合入，合入前再修四条：
1. **【中】safe-unzip 的 CPU 上限不成立**：一条约 29 MiB、全是空块（解出 0 字节）的 deflate 流，中央目录登记上千项都指向同一段，每项都要重解一遍、产出 0 不占额度——2000 项约 210 秒同步卡住本机服务（0.11.0 的 Skills 页现在收 42 MiB，同样能触发）。改为：各项压缩后大小的合计超过 zip 本身算坏文件，且各项的数据区间不许与解过的重叠（两样都做）。每个输入字节最多解一次，解压工作量不超过「zip 大小 + 50 MiB 解出额度」。复核的攻击脚本复测：29 MiB 空块流单项约 0.1 秒解完，20 / 200 项立刻按坏文件拒收；重叠 stored、ZIP64 各种造假、越界、加密、未知压缩方式都是坏文件或超额，没有原生异常。
2. **【低】进程组孤儿**：组长收 SIGTERM 就退、组里的子进程忽略 SIGTERM 还占着管道时，exit 后 1 秒就算退完、不再记着这个 PID，3 秒时的 SIGKILL 被跳过。改为：宽限期一到不管组长退没退，对整组 SIGKILL；组长自己退了（崩溃、空闲停）之后也在宽限期后对整组 SIGKILL；SuDuo 关闭与进程退出的兜底对还记着的组一律 SIGKILL。按组发信号失败（组已经没了）不再退回按单个 PID 发（那个 PID 可能已被别的进程复用）。Windows 上 `taskkill /T` 在组长已退时找不到孤儿子进程——已知限制。
3. **【低】报错遮挡漏半截密钥**：原来先截断（错误输出取最后 1000 字、HTTP 回包取前 500 字）后遮挡，截断点落在密钥中间时半截露出；测试接口出错时才去取密钥，测试途中换了密钥旧的不会被遮。改为：`describeUpstreamError` 新增可选的第三个参数 `secrets`，先对原文遮挡再截断；测试接口在调用上游之前取好密钥；错误输出的尾巴从完整的一行开始存（不留被截断的半行），HTTP 错误回包存前 64 KiB、说明里再给前 500 字。
4. **【低】（0.11.0 老问题）**：zip 里的路径含 NUL、或同时有 `a` 与 `a/b` 时抛原生异常（500），0.11.0 那条路还会在 `~/.codex/skills` 留下写了一半的目录。改为：两边的路径检查都拒收 NUL；写文件出错按「zip 含非法路径」回 400；0.11.0 改为先写到全局 skills 目录旁边的暂存目录（`.suduo-skill-staging-<uuid>`），写好再整个改名进去，失败时暂存目录删掉。

**第二轮补的测试**：重叠条目（stored 照抄、deflate 空块重解）按坏文件拒收且 3 秒内，登记偏小的 deflate 仍按超额拒收（能力库与 0.11.0 两边）；组长收 SIGTERM 就退、子进程忽略 SIGTERM 还占着管道时，停用与关闭两条路都把整组停掉（假上游 `FAKE_MCP_STUBBORN_CHILD`；这个测试在第一轮修正后的代码上确实失败）；先遮挡再截断（错误输出与 HTTP 回包）；NUL 与冲突路径两边都回 400、全局目录与暂存目录不留东西。导出签名不变（`describeUpstreamError` 只加了可选参数）。

### C1-2 工具转发与调用前确认——2026-10-12，分支 `feat/c1-tool-confirm`（变基到 main `0ca9d55` 后为 `a3ad3e7`，复核修正另提交）【主线程已实测；独立复核两轮已修】

做「我的 MCP」经 SuDuo 工具服务转发、三条通道的调用前确认、工具服务兜底、「完全同意」。不做能力页（C1-4）与 Skills（C1-3）。

**实施要点**（路径相对 `client/`）
- 契约 `contracts/src/session-tools.ts`：`ToolCallConfirmationDto`（工具、上游原名、来源 SuDuo / 我的 MCP、风险 write、参数、Agent、通道 agent / fallback、兜底截止时刻）放在审批载荷顶层的 `toolCall`；`TOOL_CALL_CONFIRM_OPTIONS`（accept / acceptForSession / decline，界面写「同意 / 完全同意 / 拒绝」）；兜底卡的原生方法 `suduo/tool-confirm` 与连接 id `suduo-tool-confirm`；账本里 SuDuo 工具条目的附加字段 `source`、`consent: "full"`；`toolCallConfirmationOf` / `toolCallSourceOf` / `toolCallArguments`（参数超 16 000 字符存截断文本）。
- 令牌（`tool-tokens.ts`）：授予里加 `capabilityIds`（这个会话挂的我的 MCP）与 `grantFor(sessionId)`。监督器（`runtime-supervisor.ts`）建线程 / 续接 / 重建签令牌时按当时的能力库算：`server-application.ts` 给的规则是房间会话（`kind = room_task`）为空（ADR-0009、R7），其余 = 本项目启用的 MCP（R9），并在后台预热上游。没有 SuDuo 工具（本机项目会话）但挂了我的 MCP 时也签令牌（工具清单为空，线程照样记下工具通道，续接时重签）。能力库读不出来不阻断开会话。
- 工具表 `application/capabilities/capability-tools.ts`：挂的能力逐个经 C1-1 连接池列工具（并行；一个上游最多等 10 秒，等不到先用上次的、后台列完——Codex 连 SuDuo 工具服务的启动时限是 20 秒，不能让一个启动慢的 MCP 拖垮整个工具服务）；按 C1-1 的命名函数加命名空间、按自报标注判只读 / 写；按能力缓存（`updated_at` 变了作废），供调用前确认同步查（名字大小写对不上再按不分大小写找一次：ACP 的权限请求标题会被转成小写）。转发调用结果原样返回；上游失败给按会话语言的说明（密钥遮掉）作为 isError 文字结果。
- 工具服务（`session-tool-service.ts`）：`tools/list` 改为异步，SuDuo 自带工具按固定清单（`catalog.ts` 的 `suDuoToolRisk`：只有发评论是写）、我的 MCP 按自报标注，**一律重写 `annotations.readOnlyHint`**（只读 true、写 false），其余上游标注、标题、输出 schema 原样。`tools/call`：令牌里的 SuDuo 工具走原路径；其余按挂的能力找工具转发，写调用先看「调用前确认」：有通行票（Agent 调用前问过、用户同意）或本会话已完全同意 → 直接转发；都没有 = Agent 没来问（例如 Codex 完全访问档）→ **兜底**挂起并弹确认卡（`channel: fallback`），同意才转发；拒绝、等到 Agent 工具超时前 30 秒（与发评论草稿同一时限）、回合结束（`turn.completed` / `turn.interrupted`）、Agent 断开都按「未同意」返回，卡片作废，不转草稿（R10）。发评论：有通行票或完全同意时直接发出（修掉 ACP 询问档的两次确认），否则照旧 ADR-0015 的挂起 + 草稿。日志 `suduo.tool.forwarded` 只记能力编号、上游工具名、只读 / 写、放行方式与结果，不记参数与结果内容。
- 调用前确认的会话状态 `application/session-tools/tool-consent.ts`（`ToolConsentService`，实现运行时用的 `infrastructure/mcp/tool-gate.ts` 闸门接口）：判定（令牌授予 + 工具表）、**完全同意**按会话记在 SuDuo（来源就是审批表里被点了「完全同意」的工具确认卡——本机服务重启后从审批表认回来，新会话没有；不交给 Agent 写盘）、通行票与标注（按（会话, 工具名）计数，不做参数哈希；工具服务收到调用一进来就取票（不论之后是否执行），回合结束清掉本会话剩下的票，决定没交到 Agent 时撤票，10 分钟过期兜底；认不出工具名时不发票，交给兜底再问）。没接闸门时（测试）SuDuo 自带工具按契约里的固定写工具清单 `SUDUO_WRITE_TOOL_NAMES` 判定。审批服务（`approval-service.ts`）决定工具确认卡时先记下（同意 → 通行票；完全同意 → 会话不再询问），再把决定交给 Agent——Agent 收到同意马上调用，工具服务那时已认得这张票。入账前（`runtime-consumer.ts` → `decorate`）给 SuDuo 工具条目补 `source` 与 `consent: "full"`；给 Agent 来问的发评论卡补 `toolCall.comment`（发到哪条需求、本会话发过 / 还有一张相同内容——与原来的发评论卡一样只告知，ADR-0004「检测全留」；调用前确认后直接发出的评论记在内存里供比对）。
- Codex（`codex-runtime.ts`、`codex-approval-mapper.ts`）：SuDuo 工具服务的 `default_tools_approval_mode` 由 `approve` 改为 `writes`。跟踪进行中的 `mcpToolCall`（服务 suduo）条目；`mcpServer/elicitation/request` 按 `serverName = suduo` + `_meta.codex_approval_kind = mcp_tool_call` 认出，用同线程同回合进行中、还没对上的调用按参数（键排序后比较）找工具，对不上时从英文说明里取工具名；问闸门：只读或已完全同意直接回 `{action: "accept"}`，其余出卡，决定后回 `accept` / `decline`（不回 `persist`）。收到 `serverRequest/resolved` 时撤卡（`approval.withdrawn`）；回包前先摘掉挂着的请求。别家 MCP 的征求同意维持现状（回「不支持」）。
- Claude（`claude-permissions.ts`、`claude-runtime.ts`）：询问 / 自动 / 完全访问档的 `allowedTools` 不再含 `mcp__suduo`；`canUseTool` 以 `opts.mcpServer.name === "suduo"`（老 CLI 不带时看 `mcp__suduo__` 前缀）认出 SuDuo 工具，问闸门：只读与已完全同意的写直接 allow，其余出卡，同意 / 完全同意只回 `allow`（**不回 `updatedPermissions`**）。SDK 的 PreToolUse 钩子（matcher `^mcp__suduo__`）对写工具在完全访问档回 `ask`（转进 canUseTool）、在只读档回 `deny`；只读工具不表态。只读档仍整体放行 SuDuo 工具（只读工具不问），写的由钩子拦。
- ACP（`acp-runtime.ts`、`acp-translator.ts`）：`session/request_permission` 识别为 SuDuo 工具（类型 other、标题是 SuDuo 的写法、在授予的工具里，或是挂的我的 MCP 工具；名字规则放宽到数字与连字符）时：只读回「允许一次」；写在只读档拒绝，其余档（含完全访问档）出卡，同意 / 完全同意都回「允许一次」，拒绝回「拒绝一次」。Agent 没给「允许一次」选项时按取消回（不回「总是允许」）；只读档拒写只回「拒绝一次」（不回「总是拒绝」）。
- 前端：审批坞新增工具调用前确认卡（`ApprovalDock.tsx`：「Claude Code 想调用 我的 MCP jira · create_issue」、写操作 · 来源、参数、兜底说明，按钮「拒绝 / 完全同意 / 同意」，出现 400 毫秒后才可点，回车不代为同意、Esc 拒绝）；时间线上我的 MCP 的工具调用写「调用 我的 MCP <名> · <工具>」（旧事件没有来源时用短名），按完全同意放行的步骤旁标「已按完全同意放行」，确认步骤的「完全同意」写成「本会话之后的写操作不再询问」。文案进中英字典；testid 基线更新（新增 7 个）。

**与派工 / 设计的偏差**
- **兜底的判定**：设计写「按会话档位静态决定（例如 Codex 完全访问）」，实现改为「这次写调用之前 Agent 问过没有」——通行票按（会话, 工具名）计数，不做参数哈希。效果覆盖设计的情形（Codex 完全访问档不发征求同意 → 没票 → 兜底），另外也兜住各家某个档位意外不来问的情况（例如 Claude 只读档钩子没拦住、ACP 某家 yolo 模式不发权限请求），不必为每家每档维护「会不会问」的表。独立复核指出「问过却没调用」的残票可能让之后一次没问的写调用直接执行，已改为：入口即取票、回合结束清票、交付失败撤票、不发通配票；残留窗口只剩「同一回合里同意过一次、Agent 没调用、又换成不来问的方式调用同名工具」。
- **SuDuo 自带工具的写**：按固定清单只有发评论是写；结论笔记、委派、评审、交接包草稿仍按只读（与 C1-2 之前一样直接执行）。Codex 只读档因此会自动拒掉发评论（`writes` 下写工具在 never 档自动拒），Claude 只读档由钩子拒——三家只读档一致「不写」；之前 Codex / Claude 只读档调发评论会弹 SuDuo 的发评论卡。
- **完全同意的记法**：没加表，直接从审批表里「被点了完全同意的工具确认卡」认回（重启后仍有效）；一个会话点过一次，之后全部写操作（含发评论）都不再问。
- **本机项目会话**（没关联 SuDuo 项目、原来没有工具服务）也签令牌挂我的 MCP；C1-2 之前建的、没有工具通道记号的老线程续接时不会补挂（要新开会话）。
- **已定（主线程在用户全权授权下决定，2026-10-12）**：
  1. Agent 来问的发评论卡还没决定就作废（Agent 撤回、回合中断、连接断开、本机服务重启）时，评论保留成待发出草稿（与 ADR-0015 挂起 + 草稿一致），用户之后在审批坞发出或不发；我的 MCP 的卡不转草稿（R10）。
  2. 只读档里发评论直接拒（用户选的只读档，不弹卡）；我的 MCP 的写同样直接拒；只读档里「完全同意」不越过档位。
  3. 委派 / 评审 / 试做会话照挂我的 MCP（只排除房间会话，R7），写仍逐次确认（或按本会话完全同意）。
- 兜底卡的 `turnRef` 为空（工具服务不知道是哪个回合），时间线把它放在没有回合归属的位置，与发评论的草稿卡相同。
- 会话信息里列出本会话挂了哪些 MCP（需求 4.4 的前半句）没做，留给 C1-4（能力页 / 会话信息）。

**测试**：新增 `server/test/tool-confirm.test.ts`（16 个：经 MCP 端点的工具清单与只读标注重写、只读转发且凭据注入（假上游回显环境变量）、令牌外不执行、通行票直接转发、兜底同意 / 拒绝 / 超时 / 回合中断 / Agent 断开、完全同意之后不再问且入账标注、重启后从审批表认回、新会话照样问、发评论预先同意直接发出、审批服务记票与完全同意、房间会话不挂 / 本机会话也签令牌 / 续接重算 / 能力库出错不阻断、上游列得慢不拖垮与只列一次、上游报错遮密钥、残票三条、发评论卡的需求与重复提示）；`codex-runtime.test.ts` +4（按参数对上调用出卡、三种决定的回包、只读与完全同意直接 accept 并留票、撤卡与别家 MCP、没接闸门按固定清单）；`claude-runtime.test.ts` +4（canUseTool 只读放行 / 写出卡 / 三种决定 / 完全同意后不问、撤回、钩子三档、服务名识别）；`acp-runtime.test.ts` +2（用 `fake-acp-agent.mjs`：询问档只读放行、写一张卡、同意 / 拒绝 / 完全同意后不问、只回「允许一次」；只读档拒写、完全访问档照样问）；web `approval-dock.test.tsx` +4、`timeline.test.ts` +2。改了既有断言：Codex 线程配置 `approve → writes`、Claude 询问档 `allowedTools` 不再含 `mcp__suduo`、工具清单改为异步。

**独立复核**（subagent，只读）：必须修 2 条（残票可致之后一次写调用不经确认执行；Agent 通道的发评论卡丢了需求上下文与重复提示）、建议修 3 条（ACP 退路可能回「总是允许」；静态退路把发评论当只读；委派等会话挂我的 MCP）——前 4 条已修（见上），第 5 条与发评论撤回不留草稿列为待用户定。未修（复核列为可以不修）：完全同意在交付失败时仍记在内存、参数对不上且只剩一个调用时可能对错工具（工具服务兜住）、会话中途停用的 MCP 到续接前仍可调用、兜底卡 `executed` 在转发前记下、不分大小写的查找。

**质量门**（client，按退出码）：`pnpm typecheck` 0、`pnpm lint` 0、`pnpm test` 0（server 116 个文件 / 1026 个测试，web 112 / 1046）、`pnpm testid:check` 通过（新增 7 个 testid，基线已更新）。

**主线程实测**（2026-10-12，真实 Codex / Claude / OpenCode）：三家只读工具不问、写弹卡、完全同意后不再问；Codex 完全访问档走兜底卡；只读档交叉评审（Claude、Codex）正常交回。

**独立复核第二轮与修正**（高 0，可合入；以下按复核编号）
- 中 1 只读档叠加完全同意仍放行写：闸门 `preCall` 加只读档参数，写（与认不出的）先判档位、直接拒（verdict `deny`，不记票），再看完全同意；三家运行时把这一回合是否只读传进去（ACP 回「拒绝一次」、Claude 回 deny、Codex 回 decline）；工具服务对只读档里的写调用（我的 MCP 与发评论）一律不执行、不出卡、不按完全同意放行，回「只读档不执行写操作」。
- 中 2 写工具原样保留上游 `destructiveHint` / `openWorldHint`：写工具一律重写为 `readOnlyHint:false, destructiveHint:true, openWorldHint:true`（SuDuo 的发评论同样）；只读工具保留上游其余标注。补测 Codex 0.159.2（`scratchpad/c1/probe/codex-hints-probe.mjs`，隔离 CODEX_HOME、假模型与假 MCP）：`writes` 下只看 `readOnlyHint`——写工具不论标「不破坏、封闭世界」还是强制 true，询问档都来问、只读档都自动拒、完全访问档都不问；只读工具标封闭世界照常直接调。强制 true 是防它以后看别的标注。
- 低 3 残票跨回合：通行票只在发出它的回合里有效——回合开始、结束、Agent 连接关闭（`runtime.connection-closed`）、要恢复（`runtime.recovery-required`）都清本会话的票，整个运行时的消费循环结束时清这个运行时上会话的票（没有给票记回合编号：工具服务收到调用时不知道是哪个回合，按回合边界清票等效）。
- 低 4 预先同意的发评论不看是否已取消：准备评论之后先判调用是否已取消，再看通行票 / 完全同意。
- 低 5a ACP 没给「允许一次」：SuDuo 只读工具退回「总是允许」（只在 Agent 没给「允许一次」时才会走到；Qwen 的「总是允许」会写进 `.qwen/settings.json`，只读工具可接受）；写工具从不回「总是允许 / 总是拒绝」（没有「允许一次」就按取消回）。
- 低 5b Claude 只读档钩子把还没列出的我的 MCP 只读工具当写拒：闸门加 `describeAsync`（缓存里没有就去上游列一遍，最多等 10 秒），钩子与 canUseTool、ACP 的权限请求判定前先用它，仍不知道再按写处理。
- 主线程定的撤回留草稿：审批服务作废卡片（撤回、连接关闭、断开 / 重启）时通知工具服务，Agent 来问、还没决定的发评论卡重新准备成原来的发评论草稿卡（`SUDUO_MCP_CONNECTION_ID`，重启不作废）。
- 测试 +8：`tool-confirm.test.ts` +5（只读档叠加完全同意、写工具标注重写、各种回合边界与断开清票、准备期间取消不发出、撤回 / 断开留草稿且之后能发出、我的 MCP 卡不转草稿）、Codex / Claude / ACP 各 +1（只读档叠加完全同意；Claude 钩子先列工具；ACP 没有「允许一次」时只读回「总是允许」、写按取消）；`fake-acp-agent.mjs` 加只给「总是」选项的剧本。质量门：typecheck / lint / test 0（server 116 / 1046，web 112 / 1046），testid 检查通过。

**仍待实测**
- Claude 只读档（dontAsk + 整体放行 SuDuo 工具）里钩子回 deny 是否拦得住写工具（第二道是工具服务的只读档拒绝）；同意后项目 `.claude/settings.local.json` 没有新增规则。
- ACP 其他家（Gemini / Qwen）：我的 MCP 工具在权限请求里的标题写法；yolo 档是否还发权限请求（不发则走兜底）。
- 真实命令行 MCP（npx）第一次启动超过 10 秒：第一次 tools/list 不含它的工具，后台列完后是否可用（要不要重连）。
- 三家挂 180 秒确认不超时；兜底时限 = Agent 工具超时前 30 秒（570 秒）。
- 撤回的发评论卡转草稿：真实回合中断后草稿卡出现、发出成功。

### C1-3 Skills 挂载——2026-10-12，分支 `feat/c1-skills-mount`（基于 C1-1 `f7963e5`，已变基到 main `17fec1c`，含 C1-1、C1-2；合入 #57 → `298f34f`）【主线程已实测；独立复核与聚焦复核已修】

按 D-T14 与 2026-10-12 实测把能力库里的 Skill 按会话挂到三条通道。只动 Skills 相关部分；工具转发与调用前确认是 C1-2，会话信息的界面是 C1-4。

**实施要点**（路径相对 `client/`）
- 契约：`StartThreadBase.skills?: RuntimeSkillMount`（`root` + 本会话 `enabled` / 能力库里没启用的 `disabled`，每项带能力编号、目录名、SKILL.md 的 name、用途、安装目录）；`SessionDto.capabilities?: SessionCapabilitiesDto`（只有单个会话的详情带：`skills[]` 每项带 `support: native / degraded`，`skillsNote: room / readonly / null`；MCP 部分留给 C1-2 / C1-4）。
- 组装 `server/src/application/capabilities/skill-mount.ts`：启用集合 = 能力库里对会话所在项目启用的 Skill（没单独设置的启用，R9），安装目录里没有 SKILL.md 的跳过；房间会话不挂（R7：启用为空，能力库里的全部算「没启用」）；只读档也挂。支持程度按 Agent 通道（`capabilitySupport`）。读不了能力库返回 null，不拦开会话。监督器（`runtime-supervisor.ts`）在建线程、重建、续接三处组装（续接每次重组，期间改的启用续接时跟上），记下每个会话最近一次挂了什么给会话详情用（`SessionService.setCapabilities`）。日志 `skills.mounted`（Agent、方式、启用数、关掉数）。
- Codex（原生，`codex-runtime.ts` + `codex-skills.ts`）：第一次有线程带着能力库的 Skill 建 / 续接时用 `skills/extraRoots/set` 登记 `<数据目录>/capabilities/skills`，与成员个人的 Skill 根整组下发、重连后重放（目录不在了就不带）；登记失败只记日志、下次再试。每个线程 start / resume 的 `config` 里按 **SKILL.md 路径**关掉本会话没启用的（`{"skills":{"config":[{"path":".../SKILL.md","enabled":false}]}}`），全部启用时不下发。`listSkills`（「Codex 自带」页与输入框的 Skill 选择）不列能力库里的。
- Claude（原生，`claude-skill-plugins.ts` + `claude-runtime.ts`）：按启用集合（能力编号 + 目录名 + 安装目录的哈希）生成 `<数据目录>/capabilities/claude-plugins/<哈希>/`：`.claude-plugin/plugin.json`（name = `suduo`）、`skills/<目录名>` 软链到能力库（Windows 用目录联接，建不了时复制并记日志）；先在暂存目录建好再改名，同一集合的会话共用；查询结束（关掉、进程退出、本机服务退出）时释放，没人用就删（只删链接）；本机服务启动时清掉上次留下的。`query()` 传 `plugins: [{type:"local", path, skipMcpDiscovery:true}]`；读 Skill 的附属文件由 canUseTool 放行（见下方复核修正，原先放进 `additionalDirectories` 的做法已撤）。续接后集合变了，下个回合重启查询（续接不丢历史）。目录建不起来只记日志、这次不挂 Skill。各档位都拒写能力库的 `skills/` 与 `claude-plugins/`（用户 2026-10-12 定）：`disallowedTools` 加 `Edit / Write / MultiEdit / NotebookEdit(//<绝对路径>/**)`，原路径与真实路径都加，glob 特殊字符按拒读密钥目录的做法换成 `?`（`claudeWriteProtectRules`）；读照常。**已知限制**：完全访问档里 Bash 仍能改这些文件（拒绝规则只管文件工具）。
- ACP（降级，`skill-tools.ts`）：会话走降级且确有启用的 Skill 时，监督器把 `suduo_skill_list` / `suduo_skill_read` 加进这个会话的工具清单（令牌授予；续接时按当时的启用换上或拿掉），开场说明后接 Skill 目录与「用到时用 skill_read 读全文」。两个工具包在会话工具服务外面（`withSkillTools`，`server-application.ts` 交给 MCP 端点），标 `readOnlyHint: true`：`skill_list` 列名称、用途、附属文件数；`skill_read` 读 SKILL.md 全文与附属文件清单，带 `file` 读附属文件或列子目录，长文分段（8000 字符，按 `offset` 接着读），二进制与超过 1MB 的不读。只读能力库里本会话启用的 Skill 的目录：拒绝绝对路径与 `..`，真实路径必须在这个 Skill 的目录里（符号链接指出去的不读），没启用的 Skill、房间会话一律不给。启用按调用时算。
- 文案：服务端字典新增 `skillMount` 分区（中英）。

**与派工 / 设计的偏差**
- Codex 的 `skills.config` 只带 SuDuo 的关闭项：实测成员 `config.toml` 里的 `[[skills.config]]`（按 name 停用的）不会被线程覆盖冲掉，不必先读成员配置再合并。
- 降级工具只在「ACP 且确有启用的 Skill」时挂（没 Skill 的会话不多两个空工具）；建线程时一个都没有、之后才装的，要到下次续接才出现。
- Codex 的 `skills/list` 结果去掉能力库里的 Skill（不然「Codex 自带」页会把 SuDuo 托管的列成 Codex 自带的，按 name 停用还会写进 `config.toml`）。

**自测（隔离环境，真实 CLI，假模型服务；脚本在会话草稿目录 `c1/c13/`）**
- Codex 0.159.2 经本分支 `CodexRuntime`：只启用 alpha 的线程看到 alpha、看不到 SuDuo 的 beta，成员自己的同名 beta 照常可见，成员在 `config.toml` 停用的 gamma 仍停用；另一线程两个都启用都看得到；续接时改成全不启用后都看不到；`listSkills` 只列成员自己的。
- 拒写（同一环境，数据目录路径里带空格与 `[1]`）：自动档、完全访问档用 Edit / Write 改 Skill 文件（经插件路径与真实路径、在 Skill 目录里新建）都报「denied by your permission settings」、不来问、文件没变；询问档 Read 照常；项目目录里写照常。
- Claude 2.1.284 + SDK 0.3.293 经本分支 `ClaudeRuntime`：Skill 列为 `suduo:alpha`、`suduo:alpha-2`（SKILL.md 都叫 alpha，Claude 按目录名区分、不冲突）；调用后「Launching skill: suduo:alpha」、正文进了上下文；询问档下经插件路径与真实路径读 `reference.md` 都不来问；没启用的 beta 不出现；只读档不列 Skill（Skill 工具禁用）；关掉后集合目录全部释放。

**测试**：`server/test/skill-mount.test.ts`（35 个，含聚焦复核新增的序列①②、没开过口直接重建、花括号 `..`、库外 Skill 不挂；变基后新增的闸门只读判定；含复核新增：Codex 复核的两条序列（真实能力库 + 监督器 + 假连接）、刷新与忙时不重载、没跑过回合跳过、嵌套 SKILL.md 关闭项、并发登记、读不了能力库的兜底、canUseTool 放行范围、插件目录清理时机、skill_read 超 1MB / 中间一级软链 / Skill 目录整个指向库外；以及：拒写规则的生成与 glob 转义、各档位查询都带规则（含真实路径）；组装的项目启用 / 房间 / 只读 / 最近一次挂载 / 读不了能力库；监督器对 Codex、ACP、房间会话的组装与续接重组、会话详情；Codex 的 skills.config 按路径关闭、extraRoots 与个人根并存与重放、登记失败不拦、skills/list 过滤；Claude 插件目录结构、哈希复用、释放与清理、复制退路、query 参数与集合变了重启查询；ACP 两个工具的列出、读取、分段、二进制、越界与软链拒读、没启用与房间不给、未授予时交还会话工具服务）。

**独立复核与修正（2026-10-12）**
- 高 1（Claude 自动档可经工作目录不问就改、删能力库）：插件目录与 Skill 目录不再放进 `additionalDirectories`；改在 canUseTool 开头对 Read / Glob / Grep 放行（`claude-skill-access.ts`：目标与 blockedPath 解析软链后须落在插件目录或本会话启用的 Skill 目录里，不存在的不放行，Glob / Grep 的匹配式不能带 `..` 或绝对路径）；拒写规则保留。真实 CLI：询问档经插件路径、真实路径读附属文件都不来问；自动档 Bash `rm` 能力库文件、`rm -rf` 插件目录里的文件都被直接拒（「Permission to use Bash … has been denied」，Claude 按 Edit 拒绝规则检查 Bash 的写路径），文件还在。
- 中 2（连接级根目录 + 按线程关闭清单 → 之后新装的 Skill 漏进房间线程）：能力库指纹（Skill 增删、安装目录、按项目启用、SKILL.md 在不在）在发消息前（监督器 `ensureReadyOrRebuild`，以及在本机队列里等过的回合开之前）比一次，变了就让各运行时 `refreshSkills`：Codex 把挂载变了的已加载线程标为待重载，空闲时 `isThreadLoaded` 报 false，由监督器重新组装后续接（卸载再续接，同跨只读的做法）；有回合在跑时不动；开回合时没赶上监督器的也在开回合前续接（还没跑过回合的线程 Codex 没有会话记录、续接不上，跳过）。Claude 换上新挂载，下个回合重启查询。真实 Codex（复核的两条序列）：能力库空着时建的房间线程、装了 X 并有别的会话登记根目录后，下一回合看不到 X；装了 Y（含嵌套）并强制重载后，房间线程看不到 X、Y，普通线程看得到 X、Y、看不到嵌套的；对照组（不刷新）房间线程看得到 X、Y 与嵌套的。
- 中 3（嵌套 SKILL.md 关不掉）：关闭项枚举 Skill 目录里所有 SKILL.md（跳过点开头的目录与软链，`infrastructure/runtime/skill-manifests.ts`）；启用的 Skill 也关掉非根的嵌套 SKILL.md（与 Claude、ACP 只认根上的一致）。安装时记下嵌套的，`SkillCapabilityDto.nestedSkillFiles` 给界面提示「嵌套的不生效」。
- 低 4：读不了能力库时用上一次读到的兜底（房间线程照样全部关掉）。低 6：Claude 插件集合目录的清理挪到拿到端口之后（`onListen`），正在用的不清。低 7：首次登记根目录存成 Promise，并发建线程的等它登记完。
- 另核实（隔离 HOME / CLAUDE_CONFIG_DIR，挂与不挂插件对比）：`plugins` / `--plugin-dir` 不在 `~/.claude` 里留插件目录或设置；只多出 `~/.claude.json` 的使用统计 `pluginUsage["suduo@inline"]`（CLI 自己写的，同 12.3 的使用统计），会话记录里有 Skill 清单与插件路径（会话内容本身）。

**变基到 C1-2 之后（2026-10-12）**
- `skill_list` / `skill_read` 在令牌授予清单里、不在 SuDuo 写工具清单里，调用前确认的闸门（`tool-consent.ts` 与静态判定）把它们判为只读：Codex 收到 `readOnlyHint: true`，Claude / ACP 询问档直接放行、只读档也放行（测试覆盖）。
- MCP 端点的工具宿主改成异步（C1-2 要去上游列「我的 MCP」）：`withSkillTools` 跟着改为异步，仍包在会话工具服务外面。
- Claude canUseTool：Skill 目录的只读放行在开头，只认 Read / Glob / Grep，与 C1-2 对 `mcp__suduo__*` 的风险判断互不吞掉；PreToolUse 钩子不变（插件目录里没有钩子）。
- Codex：skills.config 与 extraRoots 照旧在线程配置里，与 `default_tools_approval_mode = "writes"` 并存；「能力库变了 → 线程重载」只在没回合在跑时卸载再续接，不发回合开始 / 结束 / 断开事件，不影响 C1-2 按这些事件清通行票。
- 真实 CLI 复测（变基后）：Codex 的两条序列与嵌套同前；Claude 询问档读附属文件不问、自动档 Bash `rm` 被拒；MCP 端点（真实 Fastify + 令牌）上 `tools/list` 两个工具标只读、`skill_list` / `skill_read` 正常、`..` 越界被拒。

**聚焦复核与修正（2026-10-12，主线程实测已过：Codex / Claude / OpenCode 都按能力库里的 Skill 写出带前缀的提交信息，全程无确认卡）**
- 中 1（全局水位只检测一次、Codex 只标当前连接上已加载的线程）：撤掉能力库指纹的全局水位。改为发消息前（以及在本机队列里等过的回合开之前）按**这个会话**现在该挂的与它的线程现有的逐个比对（`RuntimeSupervisor.refreshSkills(session)` → 运行时 `refreshSkills` 只认这个会话）；Codex 的比对覆盖已加载、卸载后没续上（`unloadedThreads`）与换连接后待续接（`resumeOnUse`）的线程，开回合的兜底续接用待重载的新清单（`staleSkills.get(id) ?? reload.skills`），不再用记下的旧清单。测试覆盖「装 N 时房间线程还在建、别的会话先发了消息」与「上次续接失败卸载着」两条序列。
- 低 1（没跑过回合的线程被标待重载 → 只续接的路径一直失败）：Codex 只对有会话记录的线程（续接来的、本运行时里开过回合的）报待重载；还没开过口的会话发消息时，监督器发现它的线程挂的 Skill 变了就直接重建（建不起来照旧用原线程），恢复归档等只走 `ensureReady` 的路径不受影响。
- 低 2：Glob / Grep 的匹配式里只要带 `..`（含 `{..,x}` 花括号写法）就不放行。
- 低 3：Claude 插件只挂、只放行真实路径在能力库根目录里的 Skill（同 `skill_read`）。
- 低 4：删插件集合目录（释放、启动清理、半成品）先把 `skills/` 下的链接逐个只删链接本身（`unlink`，Windows 目录联接退到不递归的 `rmdir`），再递归删剩下的。**Windows 上联接的删除行为待实机验证。**

**已知限制**
- 完全访问档里 Bash 仍能改能力库（实测 `rm`、`sed -i` 成功，`>` 重定向被拒）；自动档里 Bash 的 `rm` 被拒。
- 成员在「Codex 自带」页按 name 停用某个 Skill，会连带关掉能力库里的同名 Skill（Codex 的 name 选择器，成员自己的操作）。
- `skill_read` 先校验真实路径再读，之间有极短的窗口（前提是攻击方能写能力库）。
- 在本机队列里等的期间能力库变了，且这个 Codex 线程还没跑过回合：这一回合用原来的清单。
- Claude 会在 `~/.claude.json` 记插件使用统计（见上）。

**待主线程实测**
- 真实会话（18788 + 19091 分支栈）：Codex、Claude 会话里 Skill 是否被看到、会不会主动用；OpenCode 等 ACP 会话开场目录、`skill_list` / `skill_read` 实际调用（以及 C1-2 合入后询问档不再为这两个只读工具弹卡，需把它们列进 SuDuo 只读工具清单）。
- Codex 线程运行中新装 Skill（根目录已登记）会不会被已在跑的线程看到；房间线程建于能力库为空时、之后装了 Skill 的情况同理。
- Windows：目录联接、`rmSync` 删联接不碰能力库、复制退路；路径大小写不同时 `skills/list` 过滤。

### C1-4 能力页——2026-10-12，分支 `feat/c1-capability-page`（基于 main `0ca9d55`，含 C1-1；变基到 `298f34f` 后合入 #58 → `f6afec3`）【主线程已走查；独立复核已修】

只做设置页：「我的能力」页与两个旧页面（Codex 自带）的页头。用 C1-1 的接口，后端与契约未改。不碰审批坞与会话页（C1-2 / C1-3）。

**实施要点**（路径相对 `client/`）
- 导航（`web/src/features/settings/sections.ts`）：「能力」组三项——「我的能力」（新，`/settings/capabilities`，排第一）、「Skills（Codex 自带）」、「MCP（Codex 自带）」；后两项是 0.11.0 的旧页面，路由不变（`/settings/skills`、`/settings/mcp`）。改的是字典里的分组名（`settings.sections`），旧地址 `/settings#capability` 仍落到 Skills（旧链接指的就是旧页）。设置搜索新增三条：「我的能力」（整页）、「我的 MCP」「我的 Skills」（落到对应视图，页面按锚点 `#capability-mcp` / `#capability-skills` 切换视图）；旧页面的四条关键词补「Codex 自带」，所在分组随分组名显示「…（Codex 自带）」。
- 旧页面页头（`sections/capabilities/CodexOnlyNote.tsx`，D10）：Skills、MCP 两页顶部一条说明——「写入 Codex 的配置，只对 Codex 生效；想让各家 Agent 都能用，在『我的能力』里添加」+「去我的能力」跳转。原功能不动。
- 我的能力页（`sections/capabilities/CapabilitiesSection.tsx`，需求 4.1 与第十一节布局）：页头「添加 MCP / 添加 Skill」（跟当前视图走）；分段切换「MCP n」「Skills n」（视图记在本机，`usePersistentState`）。每项一行：名称、类型（MCP · 命令行 / HTTP、Skill）、启用的项目（「全部项目」/「部分项目（n 个关掉）」，点开按项目启用）、来源（手动添加 / 本地目录 / zip / git，带地址、分支、子目录；MCP 显示命令与参数或地址，`${名}` 原样）、对每家 Agent 的支持（来自接口的 `agents` 列与 `support`：原生 ✓、降级 ◐ 并写「降级」，列表下一行图例说明）。MCP 另有工具统计（「工具 6 个（全部只读）」「2 个（1 个只读、1 个会写）」，没测过提示去测试）与凭据（当前连接方式下标为密钥的环境变量 / 请求头 + 密钥变量，只有「已填掩码 / 未填」）；Skill 另有说明与「看正文预览」。空状态：「还没有添加 MCP / Skill」+「装一次，所有 Agent 自动挂上…」+ 添加入口。
- 测试（需求 4.2）：MCP 行上的「测试」按钮（`POST /mcp/:id/test`），结果在行下展开：连上了（服务名与版本、用时、工具数与只读 / 写统计、逐个工具的名字、只读 / 写徽标、说明、参数摘要与「必填」，以及「只读直接调用、写在调用前确认、没标只读的按写处理」一句）；连不上（`ok: false`）显示「没有连上」+ 服务端给的原因（已遮密钥，`data-code` 带错误类别），不当成接口失败；接口本身失败才是错误提示。测试后用回包里的 `capability` 更新列表（工具统计）。
- 添加 / 修改 MCP（`McpCapabilityDialog.tsx`，需求 4.2）：名称（修改时提示工具名前缀 `<短名>__` 不随名称变）、连接方式（命令行：命令、参数一行文本——复用 `mcp-edit.ts` 的 `formatArgs` / `parseArgs` 无损往返；HTTP：地址）、环境变量 / 请求头编辑行（名字、值、「密钥」勾选、删除；密钥用密码框）、「密钥变量」编辑行（一律是密钥；说明写「在参数或地址里写 `${名}` 引用……参数里的值在本机进程列表里看得见，能用环境变量的尽量用环境变量」）；参数 / 地址里引用了没定义的 `${名}` 时提醒一句（服务端原样传，不拦）；底部两句：密钥只存本机（修改时留空 = 保留）、OAuth 的远程 MCP 暂不支持。修改时：已保存的密钥值框留空、提示里显示掩码，名字没改、值留空、仍标密钥 = 不发值（服务端保留）；只改名称只发 `name`（不让 SuDuo 停掉在跑的连接），什么都没改直接关；换了连接方式提示原来那种方式的字段（含已存密钥）保存后不再保留（告知，不拦）。前端校验与服务端同一套规则（名称、命令、地址、变量名 / 请求头名、重名、请求头与密钥变量的值不能换行），只为早点告诉用户；服务端报错照样显示在表单里。
- 添加 Skill（`SkillInstallDialog.tsx`，需求 4.3）：来源三选一——本地目录（复用 `DirectoryPicker`，新增 `purpose="read"`：只判断能不能读、不提 Git 与「也关联给了」，手动输入的标签改为「文件夹的绝对路径」）、zip（选文件，超过 30 MiB 当场说明不上传，读成 base64 随请求发）、git（地址必填，分支 / 标签、子目录可选，说明只取最新一版、最长 2 分钟、要密码的直接失败）。装好后对话框里显示「已安装」、名称、说明、正文预览；能力名与 SKILL.md 的 name 不同（同名加了序号）时说一句。
- 按项目启用（`CapabilityProjectsDialog.tsx`，R9、D9）：项目来自已有查询（关联了代码目录的项目 `workspaceMappingsQuery`，同一个本机项目只列一次；名字用需求服务上的项目名 `projectsQuery`，拿不到用本机名）。每个项目一个开关，即时保存（`PUT /:id/projects` 整组替换：关掉 = 记 `enabled: false`，打开 = 去掉这条单独设置；别的项目——包括列表里没有的——原样带上）；「全部项目启用」= 清空单独设置。先改界面，失败回滚并提示「没能保存 · 重试」；连着切两个时只有最后一次写缓存（同 `useUpdateLocalSettings` 的做法）。列表外还有单独关掉的项目时说一句。没有关联目录时给「去关联代码目录」。
- 删除：确认对话框（`confirm-policy` 新增 `delete-capability`）说明后果（MCP：凭据一并删除；Skill：能力库里的那份删除、原文件夹或仓库不受影响）。Skill 删除回 200 + `keptInstallDir` 时用提示（warning，不是错误）告诉「安装目录没有删掉：<目录>，需要的话请自己处理」。
- 数据层：`api/client.ts` 加 8 个方法（列表、MCP 增改删与测试、Skill 安装与删除、按项目启用）；`queries.ts` 加 `capabilitiesQuery`（键 `["settings","capabilities"]`）。纯逻辑在 `sections/capabilities/capability-logic.ts`（草稿与校验、「留空 = 保留」、只发改了的部分、展示摘要、按项目启用的整组计算）。
- 文案：新字典分区 `settingsCapabilities`（中英）；`settings.sections` / `settings.search` 增改；`requirements.directoryPicker` 加 `manualLabelFolder`、`verdict.readable / noRead`。英文字典无中文。
- gate-c（只改，未跑）：新增一步 `capabilities-page`（`server/test/gate-c/steps/capabilities-page.ts`，排在 `mcp-settings` 之后，前置 `v2-user-path`）：打开 `/settings/capabilities`、导航停在「我的能力」且能力组是三项 → 添加命令行 MCP（`node` + `server/test/fixtures/fake-upstream-mcp.mjs`，环境变量 `FAKE_MCP_TOKEN` 标为密钥）→ 列表里凭据只有掩码 → 测试列出 2 个工具、`lookup` 只读、`create_item` 写，工具统计更新 → 页面源码、所有输入框的值、修改对话框（值留空、提示里是掩码）、`GET /api/v1/capabilities` 回包里都没有密钥明文 → 删除（确认后）行消失；中途失败时 `finally` 经接口删掉这一项。`settings-shell`：导航顺序加 `capabilities`；原来点「Skills」改为点「Skills（Codex 自带）」并核对页头说明，再到「MCP（Codex 自带）」点「去我的能力」跳到 `/settings/capabilities`。`mcp-settings`：导航链接名改为「MCP（Codex 自带）」。英文冒烟 `en-settings`：加开「My capabilities」页做漏翻检查（`ui-text` 的 `settings.sections` 加 `capabilities`）。testid 基线重生成（静态 580 对，新增 56 个都是静态的；动态仍 15 处）。

**与派工 / 设计的偏差**
- 「嵌套 SKILL.md 若接口返回提示就显示一句」：C1-1 的安装接口不返回这类提示（只回 `CapabilityDto`），没做；接口加了再接。
- 需求第十一节草图里「我的能力 │ Codex 自带」是页内两栏；按派工做成导航三项（Codex 自带两页仍是独立分组）。
- 本地目录选择复用了需求页的 `DirectoryPicker`（加 `purpose` 参数），没有另做一个。
- 「测试」不在保存时自动跑（会启动用户填的命令）：保存后行上有「测试」按钮，没测过时工具统计一栏提示去测试。

**ADR-0004 自查**：没有新增拒绝式守卫。前端校验都是服务端已有规则的提前告知（服务端照样校验）；zip 30 MiB 是服务端与 0.11.0 已有的上限，前端只是不白传；引用了没定义的 `${名}`、换连接方式丢字段、列表外的关掉项都只告知不拦；删除只做一次确认（与旧页一致），留下的目录如实告知。

**测试**：`web/test/settings-capabilities.test.tsx`（21 个：MCP 行的各项显示与凭据只有掩码、Skills 视图与降级标注与预览、锚点切视图、空状态；添加 MCP 的必填 / 密钥密码框 / 带值发出 / 密钥变量与未定义引用提醒、变量名不合法指出那一行、HTTP 地址校验与请求头密钥、修改时密钥留空 = 不发值且只改名称只发 name、换连接方式的告知、没改不发请求；测试成功列工具与只读 / 写、连不上如实说明且不当接口错误；按项目启用的整组替换（保留列表外的关掉项）与「全部项目启用」、失败回滚；删除 MCP、删除 Skill 留下目录时提示、都删掉不打扰；添加 Skill 的 git 与改名说明、本地目录只要求能读、zip 超限不上传、zip 读成 base64；两个旧页面的页头与跳转）、`web/test/capability-logic.test.ts`（10 个纯逻辑）、`web/test/settings-logic.test.ts`（导航三项、搜索收录我的能力与两个视图）、`settings-i18n-en.test.tsx`（英文导航名）。
- 质量门（worktree `client/`，`TMPDIR=/private/tmp/claude-501/c1dt`）：typecheck、lint 通过；test 通过（contracts 12、desktop 47、server 1012、web 1072）；`testid:check` 通过。gate-c 未跑。

**独立复核与修正（2026-10-12，同分支追加提交）**——复核结论高 1、中 2、低 4，全部修了：
1. 【高】gate-c `settings-codex` 还在点「Skills」「MCP 服务」两个旧导航名（改名后必定超时）→ 改为「Skills（Codex 自带）」「MCP（Codex 自带）」；全仓再搜旧名：gate-c 其余步骤、web 测试、英文冒烟里没有别的按导航名定位的地方（「MCP 服务」只剩旧页面自己的正文与诊断项标题，不是导航名）。
2. 【中】修改 MCP 时已存密钥被悄悄清掉（取消「密钥」、改名、清空名字后整行被当空行丢掉、删掉整行）→ 逻辑 `clearsStoredSecret` / `removedStoredSecrets`，在原处说明「保存后会清掉 TOKEN 已存的值（••••abcd）」、删掉的行在这一组下面说明；仍是密钥、名字没改、填了新值 = 换新值，不提示。只告知、不拦（ADR-0004）。
3. 【中】密钥框用 `type=password` + `autocomplete=off`：Chrome 对密码框忽略 off，同源登录表单存的密码可能被填进来覆盖已存密钥，提交后还会提示把第三方密钥存进浏览器 → 新组件 `web/src/features/settings/components/SecretInput.tsx`：支持 `-webkit-text-security` 时（Chromium、Safari、桌面版）用普通文本框 + 圆点遮挡（不是密码框，浏览器不填、不提示保存）；不支持时退回密码框 + `autocomplete="new-password"`；都带 `data-1p-ignore`、`data-lpignore="true"` 等让密码管理器忽略。能力页的密钥字段与 A2 的 `AccessPanel`（SuDuo 保管的 Key）一并换用。
4. 【低】环境变量的值是单行框，粘贴 PEM 私钥换行被静默删 → 环境变量的值改多行框（`MultilineValue`，密钥时同样遮挡）；浏览器遮不了多行、退回单行密码框时，粘贴内容有换行就说一句「换行被去掉了，多行的值请在桌面版或 Chrome 里填」。
5. 【低】测试结果竞态 → 每次测试带令牌，收起 / 改了连接方式 / 删除 / 再测一次都让旧令牌作废，回来时不是这次就丢掉（不显示、不写列表）；列表缓存的 `withCapability` 另按 `updatedAt` 丢弃比缓存旧的回包（服务端每次改动都让它变大），免得晚到的旧回包盖掉新的。
6. 【低】按项目启用重试用旧整组、并行整组替换会乱序 → 变量改为「哪个项目开 / 关」或「全部项目启用」；mutation 加 `scope` 串行，每次发出前在最新缓存上重算整组；失败只把那一个项目退回（「全部项目启用」失败则重读），重试同样在最新状态上重算。
7. 【低】每行的「密钥」复选框读屏只念「密钥」→ `aria-label` 带上组名、第几项与字段名（「环境变量第 1 项（TOKEN）标为密钥」）。
- gate-c `capabilities-page`：密钥框的断言从「是密码框」改为「遮成圆点」（`data-secret-mask=css` 且计算样式 `-webkit-text-security: disc`，或退回的 `new-password` 密码框）。构建产物里 `[-webkit-text-security:disc]`、`[field-sizing:content]` 两个任意属性类都生成了（vite build 到临时目录核对）。
- 补的测试：已存密钥被清掉的四种情形与换新值不提示、照样能保存；复选框的读屏名与退回密码框时的属性；支持遮挡时密钥是文本框 / 多行框且多行值原样发出；退回单行时粘贴换行的提示；测试进行中改连接方式后旧结果丢弃、两次并发晚回的旧结果不盖新的；连着切两个项目串行发出、失败只退回那一个、重试在最新状态上重算；A2 的 Key 输入框属性（`settings-access-panel.test.tsx`）。测试 5、6 两条在去掉令牌 / `scope` 时确实失败。
- 质量门（`client/`）：typecheck、lint 通过；test 通过（contracts 12、desktop 47、server 1012、web 1079）；`testid:check` 通过（静态 583 对，动态仍 15 处）。第一次全量里 `server/test/trial-service.test.ts` 的「发起」一例等待超时失败过一次（本分支没改 `server/src`，单独重跑 3 次 2 次过，全量重跑通过），属已有的时序不稳，未处理。

**待主线程走查**
- 分支栈上看一遍布局：行内信息较多（名称、两枚徽标、来源、支持、工具与凭据），八家 Agent 时支持一行会换行；测试结果展开、对话框里的编辑行在窄窗口下的样子；深色主题下降级的警告色。
- 真实假上游（gate-c 同款）走一遍：添加 → 测试 → 修改（只改名 / 改命令 / 密钥留空保留）→ 按项目启用 → 删除；HTTP 方式带 `Authorization` 密钥；三种 Skill 来源各装一个（git 经代理时的「仍在安装…」）。
- gate-c 新步骤与 `settings-shell` 改动在虚拟机上真跑一遍（中文全量 + 英文冒烟）。

**主线程走查与 gate-c**（2026-10-13）
- 分支栈截图走查（MCP 与测试结果、Skills、添加 MCP 对话框、Codex 自带页说明、深色、760 宽无横向滚动、console 无报错）：修了两处——MCP 视图下不再显示 Skill 的「原生 / 降级」说明（只 Skill 有降级，`capability-support-legend` 只在 Skills 视图）；来源与命令改为一行（来源不收缩、命令截断）。修改 MCP 只改参数、密钥留空 = 保留（掩码不变）、改了连接方式上次测试作废，在分支栈上实测过。
- gate-c 第一次真跑 `capabilities-page`：从「⋯」菜单点「修改」后马上按 Esc，被正在关闭的菜单（关闭动画约 150 毫秒，`[role=menu]` 还在 DOM）接走、对话框不关。全应用「菜单 → 对话框」都这样，人手碰不到，产品不改；gate-c 等菜单离开页面再按。
- CI 单测时序：删除 Skill 的用例带 `#capability-skills` 进入，设置页每 100 毫秒找一次锚点、找到后把焦点挪进列表，慢机器上正好关掉刚打开的非模态菜单 → 用例改为打开后点「Skills」分段；另加等行与菜单项出现的轮询辅助。
- gate-c：中文全量 21 步（含 `capabilities-page`）、英文冒烟 8 步通过（中文前两次卡在中转站可达性自检，环境波动）。

### C1-5a 会话信息里的能力与 gate-c 能力挂载——2026-10-13，分支 `feat/c1-session-capabilities`（变基到 main `f6afec3`，含 C1-1 至 C1-4）【主线程已实测；独立复核已修，见本节末】

补需求 4.4 的前半句（会话信息里列出本会话挂了哪些能力），并按第五节给 gate-c 加「能力挂载」一步。不改挂载、转发与确认的逻辑。

**实施要点**（路径相对 `client/`）
- 契约 `contracts/src/capabilities.ts`：`SessionCapabilitiesDto` 加 `mcp: SessionMcpCapabilityDto[]`（`capabilityId / name / shortName / toolCount / readCount / writeCount`）与 `mcpNote: "room" | null`。只有名称、短名与统计，不含命令、环境变量与任何凭据（R6）。
- 服务端 `server/src/application/capabilities/session-capabilities.ts`：`sessionMcpCapabilities` 取本会话最近一次建线程 / 续接时实际挂上的我的 MCP（监督器记的 `RuntimeSupervisor.mountedMcpFor`，复核后改；草稿用的是令牌授予）；这次本机服务运行里还没接上过（会话没开过回合、重启后还没续接）时按现在的项目启用算（`CapabilityToolRegistry.forProject`，= 下次开回合续接时会挂的）并标 `mcpPending`。房间会话为空并标 `room`（R7）。令牌签过之后删掉的能力不列。工具数优先用这次运行里去上游列过的（`CapabilityToolRegistry.listedStats`，新增：只认配置没变的缓存），否则用最近一次「测试」记下的统计，都没有给 null。按名称排序。读能力库出错只记日志 `session.capabilities_failed`、这一节为空，不拦会话详情。`sessionCapabilitiesProvider` 把 Skills（C1-3，`SkillMountService.sessionCapabilities` 返回类型收窄为 Skills 那一半）与我的 MCP 合成会话详情的 `capabilities`，`server-application.ts` 用它装配。
- 前端 `web/src/features/sessions/SessionInfo.tsx`：会话头原来只有运行提示时才出现的提示图标，改为常驻的「会话信息」按钮（`session-info-button`；有运行提示时按钮带一个小点、可访问名写条数；旧服务端没有 `capabilities` 又没有提示时不显示）。面板（`session-info-panel`）打开时重取一次会话详情（挂载在开回合 / 续接时才定、工具数在 Agent 连上来列过之后才知道），取不到用打开前的那份。「能力」一节（`session-capabilities`）：我的 MCP 每项写名称与「n 个工具：a 个只读 / b 个写」（不知道时如实说），下面一句「写操作在调用之前会请你确认」（只读会话写「写操作不执行」）；Skills 每项写名称、说明与「原生 / 降级」，有降级时写明「这家 Agent 通过 SuDuo 的 skill_list / skill_read 读取 Skill」；`skillsNote = readonly` 说明 Claude 只读档用不了 Skill；房间会话一句说明、不给添加入口；什么都没挂时空状态加「去「设置 › 我的能力」添加」（链接 `/settings/capabilities`，C1-4 的页面；C1-4 合入前这个地址会落回默认分组）。运行提示挪到同一个面板下半部分。文案进中英字典（`conversation.sessionInfo`）。testid 基线更新（新增 12 个；变基到含 C1-4 的 main 后静态 603 对）。
- gate-c 新步骤 `server/test/gate-c/steps/capability-mount.ts`（登记在 `mcp-settings` 之后，前置 `v2-user-path`；C1-4 的 `capabilities-page` 合入后排它后面）：经 `/api/v1/capabilities/mcp` 加命令行 MCP（假上游 `fake-upstream-mcp.mjs`，`FAKE_MCP_TOKEN` 标为密钥）→ 经 `/api/v2/projects/:id/sessions` 开 Codex 会话（每步确认档）→ 发消息要求依次调 `<短名>__lookup` 与 `<短名>__create_item` → 审批坞里的工具调用前确认卡只为 `create_item` 弹出（`data-tool`），标题与来源写「我的 MCP gate-c-mount」，点「同意」→ 回合完成，时间线上两次调用都写「调用 我的 MCP gate-c-mount · …」→ 会话信息面板「能力」里这个 MCP 显示「2 个工具：1 个只读 / 1 个写」→ 确认卡、面板与会话详情接口里都没有密钥 → 删掉能力（中途失败也删）。模型没调用时（回合结束还没见到卡）换一句更直接的话再发一次；之后若又为 `create_item` 弹卡照样同意，为只读工具弹卡、或没调 `lookup` 都判失败。截图 20–22。
- 英文冒烟 `en-session-turn` 末尾打开会话信息面板查漏翻（英文冒烟没加我的能力，查的是空状态与添加入口）。

**与派工 / 设计的偏差**
- `toolCount / readCount / writeCount` 可为 null（没测过、也还没连上过时不编数字）。
- 会话信息没有现成的面板：派工说的「右上角的信息按钮」原来只在有运行提示时出现、内容只有提示，这次改成常驻的「会话信息」并把提示收进去。
- 「写操作调用前会确认」在只读会话（评审等）里改写成「写操作不执行」（C1-2 已定只读档直接拒写）。没有区分本会话是否已点过「完全同意」（之后的写不再询问），界面暂不提示。

**测试**：`server/test/session-capabilities.test.ts`（6 个：普通会话按令牌列出、工具数从未知到测试统计再到列出的、详情里无密钥 / 命令 / 环境变量、改连接方式回到未知；房间会话；没有我的 MCP 与项目里关掉；签令牌后关掉仍列、没有令牌按现在的启用；删掉的不列与读库出错不拦；`listedStats` 只认配置没变的）；`skill-mount.test.ts` 改用合成的 provider（断言补 `mcp`、`mcpNote`）。web `session-info.test.tsx`（9 个：MCP 与 Skills 正常、工具数未知与只读会话、降级与 Claude 只读档、房间、空状态与入口地址、英文各分支无中文、没有能力数据时不显示按钮、打开时重取与运行提示、重取失败用原来的）；`conversation-i18n-en.test.tsx` 改按钮名断言。

**质量门**（client，按退出码；草稿时在 `298f34f` 上跑）：`pnpm typecheck` 0、`pnpm lint` 0、`pnpm test` 0（contracts 12、desktop 47、server 118 个文件 / 1087、web 113 / 1055）、`pnpm testid:check` 通过。变基与复核修正后的结果见本节末。

**待主线程实测**
- gate-c 中文全量的 `capability-mount`（虚拟机、真实 Codex）：模型是否稳定按顺序调两个工具、确认卡是否只为写工具弹出、面板里的工具数是否为 2；英文冒烟 `en-session-turn` 新加的面板漏翻检查。
- 分支栈上 Claude / OpenCode 会话的会话信息（原生 / 降级、Claude 只读档说明）、房间任务会话的说明。
- 与 C1-4 合并：`registry.ts` 的顺序（放到 `capabilities-page` 之后）、testid 基线重生成。


**主线程实测**（2026-10-13）
- 变基：先叠到 C1-4 分支上解决冲突（`registry.ts` 两步都留、`capabilities-page` 在前；testid 基线重生成；技术设计的变更记录与小节顺序），C1-4 squash 合入后 `--onto` 挪到 main `f6afec3`，与变基前内容一致。
- 分支栈（18788，真实 Codex / Claude / OpenCode 会话）：Codex 与 Claude 询问档列出 fake jira「2 个工具：1 个只读 / 1 个写」与 Skill「原生」；OpenCode 的 Skill 标「降级」并写明经 skill_list / skill_read 读取；Claude 只读档写「写操作不执行」并说明用不了 Skill；深色、760 宽正常；Esc 关闭、焦点回到按钮；无 console 报错。
- gate-c（虚拟机）：`capability-mount` 通过（第一次卡在中转站可达性自检，环境波动，重跑通过）；英文冒烟 8 步通过（含会话信息面板漏翻检查）。

**独立复核与修正**（subagent，只读）——高 1、中 1、低 4，全部修了：
1. 【高】gate-c 展开步骤组的循环先数好次数、再点「第一个收着的按钮」，而组里有输出的工具行也带 `aria-expanded`：两个以上步骤组时第二次点到工具行上，后面的组一直收着、`create_item` 的工具卡不渲染（模型在两次调用之间插话、或走重试那条路时必现）→ 新 `helpers.ts` 的 `expandStepGroups`：只点步骤组自己的标题按钮（`:scope > button`），每点一次重新数，直到没有收着的；`capability-mount` 与英文冒烟（同样写法，10-04 起就有，只需一张工具卡所以没出过事）都改用它。
2. 【中】没签过令牌就按「下次会挂的」显示成已挂：监督器在既没有 SuDuo 工具也没有我的 MCP 时不签令牌（运行时不支持工具服务、工具服务没在监听时同样），之后添加的 MCP（默认全部项目启用）会被列成已挂，可续接之前 Agent 看不到。→ 监督器在建线程 / 续接 / 重建时记下实际挂上的（`mountedMcp`，没挂为空数组），会话详情据此显示；只有这次运行里还没接上过的才按项目启用算，并在契约里标 `mcpPending`，面板写「SuDuo 这次启动后，这个会话还没接上：下面是下次开回合时会挂上的」（这时线程没就绪，下次开回合必定续接，说法成立）。顺带确认的已知限制：建线程时没走工具通道的线程（本机项目会话、当时也没有我的 MCP）续接也不补通道，之后添加的我的 MCP 要到新会话才有——面板如实显示「没挂」。
3. 【低】每步确认档里模型去跑命令、改文件时弹普通审批卡，步骤白等 180 秒且报错误导 → 见到非工具调用前确认卡就拒掉并直接判失败，写明是什么卡。
4. 【低】读能力记录的任何错误都当「已删除」、悄悄少一项 → 只有 404 算已删除，其余交给外层记日志、这一节为空。
5. 【低】面板（Radix Popover，role=dialog）没有可访问名 → `aria-labelledby` 指向标题。
6. 【低】本节草稿的基线、基于的提交与「待合并」说法过时 → 已更新。
- 核过没问题的：房间为空并标 room、删掉的不列、工具数不编、凭据不出现在 DTO / 日志 / 界面、英文字典无中文、testid 静态、面板 Esc 不会拒掉审批卡、审批档只作用于本会话、清理在 finally 且删除会停上游进程、没有新增拒绝式守卫（ADR-0004）。
- 测试：`session-capabilities.test.ts` 改按监督器的记录（+2：建线程时什么都没挂之后添加的不当成已挂、读库失败整节为空并记日志；「还没接上过」改为直接测 `mcpPending`）；`skill-mount.test.ts` 断言补 `mcpPending`；web `session-info.test.tsx` +1（还没接上过的提示）并断言面板的可访问名、英文分支覆盖新提示。
- 修正后质量门（client，按退出码）：typecheck 0、lint 0、test 0（contracts 12、desktop 47、server 1088、web 1095）、testid 基线 603 对、build 0；gate-c 复跑见 PR。


### C1-5 收尾与 0.13.0 交付总结（2026-10-13）

**C1-5 收尾**（分支 `feat/c1-wrapup`，叠在 C1-5a 上）
- 嵌套 SKILL.md 提示：C1-3 起安装时记下 `nestedSkillFiles`，能力页的 Skill 行如实提示「目录里还有 N 个嵌套的 SKILL.md（最多列 3 个）……嵌套的不会作为 Skill 生效，要用请分别添加」（`capability-nested-skills`，悬停看全部路径），补上 C1-4 记录里「接口加了再接」的那一项。
- 文档：CHANGELOG 0.13.0（中英）、README（功能列表加「我的能力」、状态、FAQ 版本）、客户端指南新增「我的 MCP 与 Skills」一节与升级用的版本、部署文档的版本、项目总览的当前版本与需求进度；`client/package.json`、`cloud/package.json` 改为 0.13.0（服务端代码与 0.12.0 相同）。

**交付**：C1-1 #55、C1-2 #56、C1-3 #57、C1-4 #58、C1-5a #59 依次合入，随 0.13.0 发布（发版 PR #60）。每片合入前：client 质量门（按退出码）、分支栈真实端到端（Codex / Claude Code / OpenCode，本机中转站 Key 只经环境变量传入）、独立复核（高、中全部修完）、gate-c 在虚拟机上真跑（C1-4 起中文全量 + 英文冒烟）。发版前：client 与 cloud 质量门（按退出码；client server 1088、web 1096，testid 604 对；cloud contracts 24、server 203）、CI（含三平台桌面构建与 upgrade-from-release）、gate-c 中文全量 + 英文冒烟（发版树，虚拟机）、本机数据库升级演练（v0.12.0 构建在临时数据目录里连服务、登录、关联目录、改默认档、建会话 → 停、等数据库释放 → 新构建打开：迁移 027 执行，旧数据都在，会话详情带 `capabilities`，能力能加、能测、能删）。升级演练里启动时全量恢复续接一个从没跑过回合的线程，记了一条「恢复 runtime thread 失败」的后台日志；v0.12.0 同样复现，属既有的后续候选（启动时逐个续接），发消息时监督器照常重建。

**主线程在用户全权授权下做的决定**（用户知悉，可推翻）：
- 能力页做成导航三项（我的能力、Skills（Codex 自带）、MCP（Codex 自带）），没做成需求草图里的页内两栏；「测试」不在保存时自动跑（会启动用户填的命令），保存后行上点「测试」。
- 会话头的提示图标改为常驻的「会话信息」按钮，运行提示收进同一个面板。
- 会话信息按监督器记下的「实际挂上的」显示；这次运行里还没接上过的按项目启用算，并写明「下次开回合时挂上」。
- 建线程时没走工具通道的线程（本机项目会话、当时也没有我的 MCP），续接也不补通道：发版前不改运行时行为，面板如实显示「没挂」，CHANGELOG 写「新加的 MCP 没出现就开新会话」。
- 从下拉菜单打开对话框后约 150 毫秒内按 Esc 会被正在关闭的菜单接走（全应用「菜单 → 对话框」都这样）：人手碰不到，产品不改，只让 gate-c 等菜单离开页面再按。

**已知限制**（详见各片记录与 CHANGELOG）：需要 OAuth 登录的远程 MCP 不支持；写进命令行参数的密钥变量在本机进程列表里看得见；添加 / 按项目开关我的 MCP 要等会话重新接上才生效（上一条的线程永远不补）；Claude 只读档挂了 Skill 但用不了；完全访问档里 Claude 跑的命令仍能改能力库；在「Skills（Codex 自带）」按名字停用会连带关掉能力库里的同名 Skill（Codex 会话）；Windows 上 Claude 的 Skill 目录联接未实机测过。

**后续候选**（未排期）：
- 续接时给没走工具通道的线程补上工具通道（让中途添加的我的 MCP 不必开新会话）。
- 「菜单 → 对话框」的 Esc 时序（统一在菜单关闭动画结束后再打开对话框，或对话框先接管 Esc）。
- ACP 其他家（Gemini、Qwen、Kimi）我的 MCP 工具在权限请求里的标题写法实测；没认出时走兜底卡，写操作照样确认。
- Windows：Skill 目录联接、删联接不碰能力库、复制退路。
- 能力层二期：插件与团队目录（需求第二期）。

**等用户定的事**：
1. 主栈（18787 / 19090）自 10-12 本机重启后一直没起，是否由我重启。
2. Tutti 调研留下的东西是否清理。
3. Windows 11 实机验收（客户端源码运行需求 §十四、桌面版）。
4. 官网更新说明与下载页是否同步到 0.13.0（上线前先问）。

---

## 变更记录

| 日期 | 版本 | 变更 |
|------|------|------|
| 2026-10-10 | v1.0 | 初版 |
| 2026-10-10 | v1.1 | 按独立复核修订（见 12.6） |
| 2026-10-11 | v1.2 | 用户确认；写操作确认卡改为提供「完全同意」（ADR-0020 第 3 条）；开始实施 S0 |
| 2026-10-12 | v1.3 | S0 实施记录（第十三节） |
| 2026-10-12 | v1.4 | A1 实施记录草稿（第十三节） |
| 2026-10-12 | v1.5 | A1 独立复核与修正（第十三节） |
| 2026-10-12 | v1.6 | A2 实施记录草稿（第十三节） |
| 2026-10-12 | v1.7 | A2 独立复核与实测后的修正（第十三节） |
| 2026-10-12 | v1.8 | A2 第二轮复核与修正（第十三节） |
| 2026-10-12 | v1.9 | A2 主线程实测、第三轮复核与修正（第十三节） |
| 2026-10-12 | v1.10 | A2 第四轮复核与修正（第十三节） |
| 2026-10-12 | v2.0 | A4 实施记录、变基到 A2 后的调整、实测与独立复核修正（第十三节） |
| 2026-10-12 | v2.1 | A3 实施记录、主线程实测、独立复核与修正（第十三节） |
| 2026-10-12 | v2.2 | A5 诊断异步、带生效来源、桌面版钥匙串评估（第十三节） |
| 2026-10-12 | v2.3 | 0.12.0 交付总结：授权下的决定、已知限制、后续候选、等用户定的事（第十三节） |
| 2026-10-12 | v2.4 | 「完全同意」范围定为本会话全部写操作（D-T 调用前确认、第十三节待定事项） |
| 2026-10-12 | v2.5 | C1-1 能力库（后端基础）实施记录草稿（第十三节） |
| 2026-10-12 | v2.6 | C1-1 主线程实测、独立复核与修正（第十三节） |
| 2026-10-12 | v2.7 | C1-1 第二轮复核与修正（第十三节） |
| 2026-10-12 | v2.8 | C1-2 工具转发与调用前确认实施记录草稿（第十三节） |
| 2026-10-12 | v2.9 | C1-2 主线程实测、独立复核第二轮与修正、三项已定（第十三节） |
| 2026-10-12 | v2.10 | C1-3 Skills 挂载实施记录草稿（第十三节） |
| 2026-10-12 | v2.11 | C1-3 独立复核与修正（第十三节） |
| 2026-10-12 | v2.12 | C1-3 聚焦复核与修正（第十三节） |
| 2026-10-12 | v2.13 | C1-4 能力页实施记录草稿（第十三节） |
| 2026-10-12 | v2.14 | C1-4 独立复核与修正（第十三节） |
| 2026-10-13 | v2.15 | C1-5a 会话信息里的能力与 gate-c 能力挂载实施记录草稿（第十三节） |
| 2026-10-13 | v2.16 | C1-5a 主线程实测、独立复核与修正（第十三节） |
| 2026-10-13 | v2.17 | C1-4 主线程走查与 gate-c；C1-5 收尾与 0.13.0 交付总结（第十三节） |
