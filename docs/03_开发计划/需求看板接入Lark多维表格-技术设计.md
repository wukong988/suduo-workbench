---
id: suduo-tech-design-external-board-lark-001
title: 需求看板接入 Lark 多维表格 技术设计
doc_type: technical_design
requirement_id: suduo-requirement-source-lark-001
expression_spec: v1
updated: 2026-10-17
---

# 需求看板接入 Lark 多维表格 技术设计

> 一句话：云端新增「项目的外部看板」与「外部条目（锚点）」，讨论、共享对象、协作记录改为可以挂在需求或外部条目上；本机服务新增 Lark 登录（成员本人账号、设备授权码、自动续期）与 Lark 客户端，负责看板读取、会话需求卡、SuDuo 自带的 Lark 工具和改动提案的执行；本机会话绑定为外部条目单独建表；前端在需求页加看板切换与只读的 Lark 看板，讨论里加改动提案卡。｜最后更新：2026-10-17
>
> 需求：[需求看板接入 Lark 多维表格](../02_需求设计/需求看板接入Lark多维表格-需求.md)。决策：[ADR-0021](../06_决策记录/ADR-0021-需求看板可接外部来源-两看板共存-外部行以锚点挂载.md)、[ADR-0022](../06_决策记录/ADR-0022-讨论里的Agent以改动提案写外部看板-由点按者用自己的凭据执行.md)、[ADR-0023](../06_决策记录/ADR-0023-Lark访问用成员本人账号授权-设备授权码登录.md)（均 accepted）；沿用 [ADR-0004](../06_决策记录/ADR-0004-人机协作系统的一致性边界.md)、[ADR-0009](../06_决策记录/ADR-0009-房间共享Agent的数据边界.md)、[ADR-0018](../06_决策记录/ADR-0018-凭据边界修订-用户交给SuDuo的密钥本机代管且只注入SuDuo会话.md)、[ADR-0020](../06_决策记录/ADR-0020-工具写操作确认前移到调用之前.md)。
>
> 术语：需求文档里的「锚点」在代码里叫 **外部条目**（external item），避免和本机已有的「审计水位线」（`audit_anchor_*`）混名。路径默认相对 `client/` 或 `cloud/`。
>
> **用户 2026-10-17 确认**：K3（会话里的 Lark 工具由 SuDuo 自带）、K11（删除每次询问、不受「完全同意」覆盖）、K12（讨论里的 Agent 可读这一行链接的 Lark 文档）。凭据方式：**成员本人登录**（用户 2026-10-17 选定；登录用设备授权码，见 K15–K22，ADR-0023）。

---

## 一、设计概述

**目标对齐**：
- 现在 SuDuo 的会话、讨论、交接包、协作记录都只能挂在 SuDuo 自己的需求上。本设计加一种挂载目标「外部条目」，让它们也能挂在 Lark 多维表格的一行上；Lark 的内容不进 SuDuo，每次由本机服务用成员本机的凭据实时读。
- 用户得到：项目设置里接一张 Lark 表 → 需求页切到 Lark 看板 → 从某一行开会话、建讨论；会话里的 Agent 能读这一行和它链接的 Lark 文档，写和删在确认后执行；讨论里的 Agent 给出改动提案，人确认后写入。
- 方向：云端只存配置与锚点；Lark 的所有网络请求都在本机服务里（凭据只在本机）；**云端和本机都不把外部条目塞进现有的需求列**，外部条目一律走新列、新表（K1、K9），现有按需求走的代码路径一个都不会拿到外部条目的 id。

| 项 | 说明 |
|----|------|
| 名称 | 需求看板接入 Lark 多维表格（外部看板一期） |
| 核心职责 | 外部看板配置与外部条目；挂载目标泛化；Lark 客户端；Lark 看板（只读）；从 Lark 行开会话；SuDuo 的 Lark 工具；讨论挂外部条目；改动提案 |
| 设计原则 | 外部内容不落 SuDuo（只存锚点与标题快照）；凭据与外部请求只在本机（ADR-0018）；合并不拒绝、检测并告知（ADR-0004）；外部条目不复用需求列；老客户端看不到新东西也不出错；复用现有房间、确认卡、密钥存储、工具服务 |
| 需求来源 | [需求看板接入 Lark 多维表格-需求](../02_需求设计/需求看板接入Lark多维表格-需求.md) |
| 覆盖范围 | Lark 国际版与飞书的多维表格；一个项目一张表；成员本人登录（user_access_token，设备授权码） |
| 不覆盖 | 应用身份（tenant_access_token）；账号对应；一个项目多张表；看板统计；Lark 事件推送；其他来源（Jira 等） |

---

## 二、方案与架构

```
浏览器（client/web）
  需求页 [SuDuo 看板 | Lark 看板]   讨论（改动提案卡）   设置 › Lark   项目设置 › Lark 看板
     │  只访问本机 /api/v1、/api/v2
     ▼
本机服务（client/server，只听 127.0.0.1）
  ├─ LarkAuth ──────── 应用设置 + 本人登录（设备授权码）+ 令牌续期 / 撤销（同一代理 dispatcher）──▶ accounts.larksuite.com / accounts.feishu.cn
  │                    App Secret 在本机密钥文件；登录会话（令牌 + 账号）在 secrets/lark-session.json
  ├─ LarkClient ─────── 以本人令牌请求（undici fetch + 代理 dispatcher）──▶ open.larksuite.com / open.feishu.cn
  ├─ LarkBoardService ─ 看板读取与缓存、字段对应猜测
  ├─ ExternalItemService ─ 建立 / 合并外部条目、更新标题快照 ──▶ 云端
  ├─ LarkChangeExecutor ─ 预览（读当前值）/ 执行（转换、追加、按表串行写）/ 写入记录
  ├─ 会话：v2_external_session_refs；外部条目需求卡；需求工具外部分支；suduo_lark_* 工具
  └─ 讨论任务（所有者本机）：外部需求卡；工具 = 房间工具 + 需求只读 + 读本行文档 + suduo_change_propose
     │
     ▼  /v2（经本机服务转发）
云端（cloud/server，PostgreSQL）
  ├─ project_external_boards  项目的外部看板（表地址、字段对应）
  ├─ external_items           外部条目（锚点）+ projects.next_external_item_number
  ├─ rooms / requirement_shared_items / requirement_ai_activity：requirement_id 或 external_item_id 二选一
  ├─ room_change_proposals + room_change_proposal_decisions  改动提案与决定记录
  └─ audit_logs.external_item_id  外部条目的 SuDuo 动态（含写入记录）
```

| 关键原则 | 说明 |
|----------|------|
| 外部条目不复用需求列 | 云端新列 `external_item_id`；本机新表 `v2_external_session_refs` 与新列 `external_item_id`。现有按需求 id 调 `/v2/requirements/:id` 的代码路径拿不到外部条目 id，漏改只会「功能缺失」，不会「调错接口」 |
| 外部请求只在本机 | 看板、需求卡、工具、改动提案执行都由本机服务用本机凭据请求 Lark；云端不认识 Lark |
| 老客户端零感知 | 云端列表接口默认只返回原来那些东西；外部条目相关的数据走新端点、新事件类型；新功能用 `external_board_v1` 功能开关告知 |
| 复用优先 | 讨论机制、确认卡（ADR-0020）、密钥存储（ADR-0018）、工具服务、房间任务运行器都复用，只加分支 |

**与现有系统的关系 / 边界**：

| 涉及模块 | 本设计如何动它 | 保留 / 不动什么 |
|----------|----------------|------------------|
| 云端需求（`requirements`） | 不动 | 表、编号、列表、统计、评论、附件、确认版、已读全部不变 |
| 云端房间 | 加 `external_item_id`、新房间类型 `external`；项目房间列表加 `targets` 参数（默认保持原行为） | 消息、话题、共享、任务、推送机制不变 |
| 云端协作（017） | 共享对象、协作记录可挂外部条目；外部条目的走新端点与新 DTO | 现有 DTO 不改（`requirementId` 仍是必填字符串）；项目 AI 规范不动 |
| 云端审计 | 加 `external_item_id` 列与三种资源类型 | 现有动作与需求时间线不变 |
| 本机会话绑定 | 新表 `v2_external_session_refs`；`room_task_sessions`、`trial_groups`、`shared_drafts` 加 `external_item_id` | 需求会话、项目会话的全部流程与表不变 |
| 本机工具服务 | 需求工具按目标分支；新增 `suduo_lark_*` 与 `suduo_change_propose`；确认卡加异步预览 | 确认流程、通行票、完全同意不变（删除例外见 K11） |
| 能力层 | 不动（Lark 工具是 SuDuo 自带工具，不是能力库条目） | 我的 MCP 照常；成员仍可自己在能力库里加官方 lark-mcp |
| 前端需求页 | 加看板切换与 Lark 看板组件；SuDuo 看板不动 | 现有看板、列表、详情、快捷键 |

---

## 三、关键决策与取舍

- **K1 云端锚点另建表，不放进 `requirements`**：选「外部条目表 + 挂载目标二选一」。放进 `requirements` 虽然所有外键直接可用，但要在列表、两处统计、按编号查四条读路径加 `source` 过滤，并拦住改需求、发评论、传附件、发确认版、传评论文件这几个写入口，`status`、`summary`、`version` 还要填假值；漏一处就是静默污染 SuDuo 看板和概览，老客户端还会把锚点当成需求。另建表只需改需求文档里要挂锚点的三处（讨论、共享对象、协作记录），漏改的后果只是功能不可用。
- **K2 Lark 请求只在本机服务**：看板读取需要结构化数据，所以本机服务直接调 OpenAPI，不经 MCP；云端不存凭据也不请求 Lark（ADR-0018）。
- **K3 会话里给 Agent 用 SuDuo 自带的 Lark 工具，不挂官方 lark-mcp**（用户 2026-10-17 确认；需求 D6）。2026-10-17 核实：
  - 官方 `@larksuiteoapi/lark-mcp` 最新是 0.5.1（2025-08-06），之后停更；飞书文档把这种本机调用方式列为「不推荐」，推荐的远程 MCP 目前没有多维表格工具；官方命令行 `@larksuite/cli` 活跃，但 Agent 通过命令行调用时，SuDuo 的写前确认管不到。
  - lark-mcp 的工具没有只读标注，确认卡上只能显示原始参数；它能动凭据可达的任何表；而且和改动提案是两条写入路径，Lark 同一张表不支持并发写，两边无法一起串行。
  - SuDuo 本来就要有 Lark 客户端（看板、需求卡、改动提案）。在它上面提供 7 个工具：只作用于项目接入的那张表，只读 / 写按固定清单，确认卡能显示当前值和新值，文字字段能追加，写入和改动提案共用一个按表串行的执行器。
  - 成员要用 Lark 的其他能力，仍可在「我的能力」里自己添加官方 lark-mcp（按能力层规则：没标只读就一律按写确认）。
- **K4 外部条目短代号**：`projects.next_external_item_number` 计数器，和需求编号同一种分配方式（`UPDATE … RETURNING`，事务内无空号），前缀按来源（Lark 为 `LK`）。本机目录、试做分支、工具文字里的「REQ-n」改为按目标格式化（`formatTargetCode`）。
- **K5 字段对应存字段 id，不存字段名**：Lark 字段改名后对应关系不坏；读取时发现字段 id 不存在了，就在设置里标出来让人重选（检测并告知）。
- **K6 看板刷新用轮询**：Lark 的行变更事件要按文件逐个订阅，长连接模式能否收到未经验证，而且长连接是「同一应用多个客户端只有一个收到」；一期用「打开时读 + 手动刷新 + 页面可见时每 60 秒」，本机缓存 30 秒。
- **K7 改动提案的并发与决定**：不加锁、不按状态拒绝。决定（确认写入 / 不用了 / 写入失败）一律**追加记录**到 `room_change_proposal_decisions`，提案的显示状态由记录推出：有一次「已写入」就是已写入（之后的「不用了」只记下、不改显示，界面告知「已由 X 写入」）；「失败」之后可以再确认。ADR-0004 三问：仲裁者是人（谁点谁写）；拿掉锁最坏是同一字段被追加两次、或同一行被删两次（第二次失败、无害）；人能在 Lark 里自己恢复。推送让别人很快看到结果，减少重复。
- **K8 外部条目的需求卡没有「上次会话以来的变化」**：Lark 没有正文版本，SuDuo 也不存内容；一期只给当前内容，也不打审计水位线。
- **K9 本机会话绑定为外部条目单独建表**：新表 `v2_external_session_refs`（与已有的 `v2_project_session_refs` 同一做法），`toolContext` 的查找顺序变为 房间任务 → 需求会话 → **外部条目会话** → 项目会话。`room_task_sessions`、`trial_groups`、`shared_drafts` 加 `external_item_id` 列，原需求列保持为空。不复用 `remote_requirement_id`：线程重建、试做、我的工作、交接包工具、房间任务、会话页的需求链接都按这一列去调 `/v2/requirements/:id` 或拼 SuDuo 需求链接，复用就会调错（复核 2026-10-17）。
- **K10 Lark 写工具的确认卡预览**：现有确认卡的补充信息（`decorate`）是同步的，读 Lark 当前值是网络请求。在生成确认卡的四条路径（Codex 征求同意、Claude `canUseTool`、ACP 权限请求、兜底 `confirmFallback`）里，对 `suduo_lark_*` 写工具先 `await LarkChangeExecutor.preview`（5 秒超时，读不到就在卡上写「读不到当前值」），结果放进 `ToolCallConfirmationDto.larkChange`。兜底超时或回合中断按「未同意」返回，**不转草稿**（同能力层 R10，避免 Agent 换路后重复写）。
- **K11 删除行每次都询问，不受「完全同意」覆盖**（用户 2026-10-17 确认）。Lark 删除记录后能否恢复，2026-10-17 未能从官方资料确认；在确认之前按 ADR-0004「不可逆对外副作用」处理。这不是拒绝：删除照样能做，只是每次都弹卡。「完全同意」的范围是用户 2026-10-12 定的（本会话全部写操作），这里是它的例外。
- **K12 讨论里的 Agent 可读这一行链接的 Lark 文档**（用户 2026-10-17 确认）。需求正文常在链接出去的 PRD 文档里；不给读，讨论里的 Agent 只能看到字段。所有者本机用所有者的凭据读，范围限于「这一行」和「这一行链接字段里的 Lark 文档」，读到的内容会进讨论、没有 Lark 权限的成员也能看到。这是能力层 D9 / R7「房间不借用所有者第三方凭据」的有限例外，写进 ADR-0022；写操作仍然不给。
- **K13 有 Lark 看板的项目里，所有会话都带 Lark 工具**（与登录状态无关：工具在开会话时就挂上，每次调用时再看登录状态，没设置或没登录就返回「需要先在 SuDuo 里设置 / 登录 Lark」并让会话顶部出现横幅，登录后接着用，不用重开会话）：外部条目会话、SuDuo 需求会话、项目会话都带 7 个工具，只作用于这个项目接入的表；外部条目会话里 `record_id` 缺省为当前行，其他会话必须给 `record_id`。并行试做的会话去掉 3 个写工具（多版并行不应同时写同一行）；评审会话本来就是只读档；委派的子会话保留（权限不高于发起会话，写照样确认）。
- **K14 站点随应用**：一个 Lark 应用只属于一个站点（Lark 国际版或飞书），站点和应用一起设置；接入表时链接的域名与站点对不上就说明（输入校验）。
- **K15 以成员本人身份访问 Lark，一期不做应用身份**（用户 2026-10-17 选定；ADR-0023）：所有 Lark 请求都带登录者的 user_access_token；能看什么、能改什么以 Lark 为准，改动记在本人名下；不需要把应用加为表的协作者。所有访问 Lark 的代码只依赖 `LarkAuth.accessToken()`，以后要加应用身份只换令牌来源。
- **K16 登录用设备授权码（RFC 8628）**：`POST {accounts}/oauth/v1/device_authorization`（Basic `app_id:app_secret`，表单 `client_id`、`scope`）拿到 `device_code`、`user_code`、`verification_uri_complete`、`expires_in`（实测 600）、`interval`（实测 5）；弹窗以「打开 Lark 授权页」按钮为主入口（用户点按时打开，不会被浏览器当成弹窗拦截；桌面应用经系统浏览器打开），链接 `verification_uri_complete` **原样使用，不改写**；弹窗显示 `user_code`、倒计时与提示「只授权你自己刚在 SuDuo 里发起的登录」；本机服务按 `interval` 轮询 `POST {accounts}/oauth/v3/token`（`grant_type=urn:ietf:params:oauth:grant-type:device_code`、`device_code`、`client_id`、`client_secret`）：`authorization_pending` 继续、`slow_down` 间隔加 5 秒、`access_denied` 结束为「拒绝」、`expired_token` / `invalid_grant` 结束为「已失效」。不登记回调地址、不开本机端口。前端沿用 ChatGPT 登录的做法：开始登录拿到 `loginId` 后每 2 秒查进度，可取消；已有进行中的登录时 `POST /login` 直接返回那一个（显式 `restart` 才重开），避免两个标签页互相取消。轮询遇到网络错误继续轮询直到授权码过期；本机服务重启后前端查进度得到 404，显示「登录中断，请重新登录」。日志与诊断一律脱敏 Basic 请求头、`client_secret`、`device_code`、access / refresh token（有测试）。**退路**：设备授权接口不可用时改为授权码 + PKCE + 回调地址。启用退路**要改用户可见的部分**：要在开发者后台登记回调地址（需求 R22、4.1、11.3 的「不需要登记回调地址」随之改写）；回调用固定一次性端口（暂定 8786，只听 127.0.0.1、带 `state`、收到一次回调或超时即关闭），这个端口可能被占用、桌面应用与源码运行也会争用，届时要给可改端口的设置；自建应用对 PKCE 的支持未核实。
- **K17 令牌存储与续期**：请求 `offline_access`。access token 与 refresh token 存本机密钥文件；refresh token **每次续期换新、旧的立即作废**，所以续期是单飞的（同一时间只有一个续期请求，其他调用等它），并且**先把新的 refresh token 写进密钥文件，再交出新的 access token**。按需续期（access token 剩不到 5 分钟时）；SuDuo 开着时每 6 小时检查一次，refresh token 剩不到 48 小时就主动续，让登录随使用一直滚动。**只有续期端点**返回 20037（过期）、20064（撤销）、20073（已用过）时才转「需要重新登录」（「授权满一年」以 Lark 返回的错误为准，不用本机时钟判断；若 Lark 为它给出单独的错误码，X2 实测后补进来）；20074 → 「应用没有开启刷新」；网络错误或未知错误 → 保留状态、下次再试。续期成功后业务接口仍失败，按原文说明，**不改登录状态**。多个本机服务共用同一数据目录时：收到 20073 先重读登录会话文件，里面的 refresh token 已经换过就改用新的、不判需要重新登录；业务接口返回令牌失效时，先看文件里是否已有更新的 access token，有就直接重试。到期时间按本机收到响应的时刻计算，只用于提示与续期时机。主动续期：本机服务启动时、每 6 小时、以及定时器明显迟到（视为电脑刚从睡眠唤醒）时检查；refresh token 续期后有效期是否重新计算，X2 实测（若不重新计算，需求里「至少每 7 天用一次就一直有效」要改写）。进程在「Lark 已换发新令牌、还没写盘」时崩溃，下次续期会得到 20073 → 需要重新登录，可接受；写盘失败（如磁盘满）时新令牌先留在内存继续用、反复重试写盘并告知用户。
- **K18 退出、换账号与改应用**：
  - **代次号**：LarkAuth 维护 `authGeneration`，退出、换应用、新登录成功时各加 1。续期或登录轮询的结果写盘前比对代次，不一致就丢弃，并尽力撤销拿到的新 refresh token（内部丢弃过期结果，不拒绝人的任何操作）。
  - **退出**：先等进行中的续期结束，再 `POST {accounts}/oauth/v1/revoke`（`client_id`、`client_secret`、`token`=最新的 refresh token、`token_type_hint=refresh_token`），无论撤销成功与否都删除本机登录会话；撤销失败时告知「已在本机退出，Lark 那边的授权可在 Lark 账号设置里移除」。
  - **换账号**：直接开始新登录，旧登录照常可用；新登录成功才替换并撤销旧的，失败或取消保留旧的。
  - **改应用**：只有 App ID 或站点变了才算换应用（先退出再保存）；只改 App Secret（如管理员重置后）保留登录并用新 Secret 重试续期。保存应用设置时取消进行中的登录（那个授权码属于旧设置）。删除应用设置时一并退出。
- **K19 权限与身份**：登录成功后用 `GET {open}/open-apis/authen/v1/user_info` 取名字、头像、`open_id`、`tenant_key`（不需要额外权限）；对照令牌返回的 `scope` 与 SuDuo 需要的权限算出缺失项（只告知）。需要的用户身份权限：`offline_access`、多维表格读写（`bitable:app`，或细分的 `base:record:*`、`base:field:read`、`base:view:read`，X2 实测取最小集合）、`docx:document:readonly`、`wiki:wiki:readonly`。SuDuo 以本人身份做的写入，写入记录与提案决定都带上 Lark 账号（名字、`open_id`）。若请求的权限里有应用没开通的、导致整个登录失败（X2 实测是否如此），就改为只请求已开通的权限重试，并在设置里列出缺的权限；管理员开通后，重新登录才能拿到新权限。
- **K20 登录会话单独成文件、整体原子写**：令牌、账号、授权时间、`scope`、需要重新登录的原因放在同一个 `secrets/lark-session.json`（与密钥文件同目录、同权限，临时文件 + fsync + 改名），由 LarkAuth 独占读写；不放进 `LocalSecretStore` 的共享文件（那是整文件读改写，多个进程会互相覆盖）。连接状态以这个文件为准推导。
- **K21 讨论任务里分开所有者与点按者**：所有者（被 @ 的 Agent 的主人）本机读这一行；没登录或读不到时，任务卡写「X 的 Lark 未登录，只读到标题」，并给所有者本机一个提醒（侧栏提醒点 +「有人在讨论里 @ 了你的 Agent，但你的 Lark 未登录」）。点按者能做的：「提醒 X 登录」（在话题里 @ X 发一条普通消息，X5 实现时定为普通消息、不另设机制）或用自己的 Agent 再问。所有者读不到字段时，`suduo_change_propose` 照样收下，按字段名保存并标为「未校验」，点按者预览时以自己的身份校验，对不上就在卡上说明。
- **K22 写工具先看登录状态再出确认卡**：没设置、没登录、需要重新登录时，写工具直接返回「需要登录」，不弹确认卡。

---

## 四、核心流程 / 逻辑

### 4.0 Lark 账号：登录、续期、退出

```
设置 › Lark：填站点、App ID、App Secret → PUT /api/v1/lark/app（Secret 只写不回显）
「用 Lark 登录」→ POST /api/v1/lark/login（已有进行中的登录就返回它）
  → LarkAuth：device_authorization → 记下 loginId、device_code、过期时间、当时的代次，后台开始轮询
  → 返回 { loginId, userCode, verificationUri, expiresAt } → 弹窗显示授权码、倒计时与「打开 Lark 授权页」按钮
  → 前端每 2 秒 GET /api/v1/lark/login/:loginId
  → 轮询拿到令牌 → 比对代次 → user_info → 算缺失权限 → 整体写入 lark-session.json → 代次 +1 → 状态 signed_in（如是换账号，撤销旧的 refresh token）→ 进度 succeeded
  → 前端失效 Lark 连接查询；触发登录的地方（设置 / 看板 / 开工 / 提案卡）继续原来的操作
取消：POST /api/v1/lark/login/:loginId/cancel（停止轮询）
访问 Lark：LarkClient → LarkAuth.accessToken()（快过期就单飞续期）→ 请求；Lark 返回令牌失效 → 先看文件里是否已有更新的令牌，没有就续期一次再试；续期端点返回 20037 / 20064 / 20073 才转 needs_relogin，其余失败只说明原因
退出：POST /api/v1/lark/logout → 等进行中的续期 → revoke → 删本机登录会话 → 代次 +1 → signed_out
```

本机连接状态（`GET /api/v1/lark/connection`，前端各处按它显示，见需求 11.2）：

| `kind` | 含义 | 附带 |
|---|---|---|
| `no_app` | 没设置应用 | — |
| `signed_out` | 应用已设置，没登录 | 应用（站点、App ID 掩码） |
| `signed_in` | 已登录 | 账号（名字、头像、`open_id`、`tenant_key`）、授权时间、令牌有效期、已授予 / 缺失的权限 |

另带 `pendingLogin`（`loginId`、`userCode`、`verificationUri`、`expiresAt`）表示有登录在进行，**不改变上面的登录态**：已登录的人「换个账号」时，旧登录在新登录成功前照常可用。
| `needs_relogin` | 需要重新登录 | 原因：`expired`（20037）/ `revoked`（20064）/ `reused`（20073）；上次的账号 |
| `app_error` | 应用有问题 | 原因：`invalid_secret`（20002）/ `app_not_found`（20048）/ `app_disabled`（20069）/ `not_available`（20010，不在可用范围）/ `refresh_disabled`（20074） |

Lark 业务接口的错误归类（具体错误码 X2 实测补齐）：令牌无效或过期 → 续期一次再试；用户没授予所需权限 → 「缺少权限：…」；对这张表 / 这一行没有权限 → 「你在 Lark 里没有……的权限」；限流 → 等待后重试；其余 → 原文说明。

### 4.1 接入与看板

```
前置：已登录 Lark（4.0）；没登录时就地登录
项目设置 › Lark 看板：粘贴链接
  → 本机解析链接：/base/<base>?table=&view= ；/wiki/<node> 先调 wiki get_node 换出 base；域名与凭据站点对不上就说明
  → 以本人身份读字段（fields）、视图（views）、表名 → 猜对应（见下）→ 前 3 行预览 → 人确认
  → PUT /v2/projects/:id/external-board（云端存配置，合并写）
需求页切到 Lark 看板
  → GET /api/v2/projects/:id/lark/board（本机：取云端配置 → records/search 分页取全 → 按字段对应整理）
  → GET /v2/projects/:id/external-items（云端：已有锚点 + 讨论数与我的未读）+ 本机外部条目会话数 → 卡片标记
```

字段对应猜测：标题 = 主字段；分列 = 名为「阶段 / 状态 / Stage / Status」的单选，没有就取第一个单选；优先级 = 名为「优先级 / Priority」的单选；负责人 = 第一个人员字段，没有就取名为「负责人 / Owner / Assignee」的文本；链接 = 超链接字段；分段文字 = 其余多行文本；模块 / 标签 = 其余单选、多选。

换表后，挂在旧表行上的外部条目：详情和需求卡按这一行自己的 base / table 去读，不套用新表的字段对应，按 Lark 原字段名逐个显示，并注明「这一行来自之前接的表」；读不到就只显示锚点标题与链接。

### 4.2 从 Lark 行开会话

```
详情「开工」→ POST /api/v2/projects/:projectId/lark/records/:recordId/sessions
  → ExternalItemService.ensure：POST /v2/projects/:id/external-items（按 base+table+record 合并，回 LK-n）
  → LarkBoardService.record：batch_get（with_shared_url）取这一行
  → SessionContext.externalSetup：规则 + 项目 AI 规范 + 外部条目需求卡
  → SessionService 建会话；写 v2_external_session_refs（外部条目 id、编号、标题快照、站点、base、table、record）
  → 工具：需求读工具（外部分支）+ suduo_lark_*（K13）+ 笔记 + 会话读取 + 委派 + 评审 + 交接
```

需求卡内容：标题、`LK-n`、Lark 位置（站点、base、table、record；告诉 Agent `suduo_lark_*` 工具缺省就是这一行）、分列值、优先级、负责人、标签、各分段文字（每段截 600 字，合计不超过 1200 字）、链接列表、本机笔记、交接包。包在证据区里，与现有需求卡同一写法。线程重建时按 `v2_external_session_refs` 重新组装（不走需求的 `rebuildSetup`）。

外部条目会话里的需求工具：`suduo_requirement_get` 不带编号时返回 Lark 这一行；带编号（如 `REQ-3`）时照旧查本项目 SuDuo 看板上的需求（两个看板共存，这是有意的）。`suduo_requirement_comments` / `_attachments` / `suduo_attachment_view` 不带编号时返回「这条需求在 Lark，评论与附件请在 Lark 里看」；`suduo_comment_submit` 不挂。

### 4.3 会话里写 Lark

```
Agent 调 suduo_lark_record_update { record_id?（外部条目会话缺省当前行）, fields: {"进展": {append: "…"}, "状态": "测试中"} }
  → 工具服务判定为写 → ADR-0020 调用前确认
     生成确认卡前 await LarkChangeExecutor.preview（5 秒）：字段 / 当前 / 写入后 → ToolCallConfirmationDto.larkChange
     删除（suduo_lark_record_delete）每次都弹卡，不看「完全同意」（K11）
  → 同意 → LarkChangeExecutor.apply：按表串行；文字追加 = 当前值 + 换行 + 新值；取值转换
  → 写入记录：POST /v2/external-items/:id/writes（审计 external_item.written；记录确认人、来自哪个会话、字段名与新值摘要，每字段截 1000 字）
  → 回 Agent：写入结果
兜底路径超时 / 回合中断 → 按「未同意」返回，不转草稿（K10）
```

写的目标行不是外部条目（例如在 SuDuo 需求会话里改了另一行）时，先按（base、table、record）合并出外部条目，再记写入记录。

### 4.4 讨论里的改动提案

```
成员 @所有者的 Agent（房间任务，所有者本机，只读档）
  → 需求卡：所有者本机用自己的凭据读这一行；读不到 → 只有标题与链接 + 说明
  → 可读这一行链接的 Lark 文档（suduo_lark_doc_read 限定本行链接，K12）
  → Agent 调 suduo_change_propose { operation: update|create|delete, record_id?, fields? }
     本机以所有者身份校验字段存在、类型支持、取值可转换（输入校验，不是守卫）；所有者读不到字段时按字段名收下、标为「未校验」（K21）
     → POST /v2/agent-runs/:runId/change-proposals → 云端存提案、推送 external_item.changed
  → 讨论里提案卡挂在这次任务的回答下面（run.replyMessageId；回答发出前挂在任务卡上）
任何人点「确认写入」
  → 展开时 GET /api/v2/change-proposals/:id/preview（点按者本机读当前值）
  → POST /api/v2/change-proposals/:id/apply（点按者本机）
       → LarkChangeExecutor.apply（点按者自己的凭据）
       → POST /v2/change-proposals/:id/decisions { decision: applied | failed, larkUser?, result? }
       → 云端：追加决定、发系统消息「X 确认写入了 Lark · 字段」、审计、推送
点「不用了」→ POST …/decisions { decision: dismissed }
```

**模拟示例**：小苏在「注册流程简化」（LK-12）的讨论里 @小苏的Claude。Claude 在小苏电脑上只读执行，需求卡来自 Lark，它还读了这一行链接的需求文档；然后调用 `suduo_change_propose`，给出「待决策 · 追加：注册是否强制验证手机号？A … / B …」。云端存提案并推送，提案卡出现在 Claude 回答下面。小苏点开，本机读到「待决策」当前内容并显示；点「确认写入」，本机用小苏的凭据把当前内容加换行加新内容写回，云端追加一条「已写入」决定、在讨论里发系统消息，LK-12 的 SuDuo 动态里多一条写入记录。

| 处理规则 | 说明 |
|----------|------|
| 外部条目合并 | 唯一键（项目、来源、base、table、record）；`INSERT … ON CONFLICT DO UPDATE` 更新标题快照，返回已有那一行 |
| 标题快照 | 本机每次读到这一行时，标题变了就 `PATCH /v2/external-items/:id`；后写生效，不写审计（避免噪音） |
| 按表串行写 | `LarkChangeExecutor` 对同一（base、table）的写请求排队；写冲突、数据未就绪、请求过快（1254291 / 1254607 / 1254290 / 99991400、HTTP 429）间隔 1 秒重试，最多 3 次，只在执行器这一层重试（LarkClient 对写请求不重试）；每次尝试都重读这一行再拼（追加按最新的原始值）。重复提交（1254608）只在直接设值的改字段时重试，新建、追加、删行如实说「结果未确认，请在 Lark 里核对」 |
| 令牌 | 一律用登录者的 user_access_token（`LarkAuth.accessToken()`，K15–K17）；令牌失效类错误续期一次再试，仍失败转「需要重新登录」 |
| 读取上限 | 看板 search 每页 500，最多取 5000 行，超出时界面提示「只显示前 5000 行」 |
| 取值转换（写） | 文本、数字、单选（按选项名）、多选、日期（ISO 或时间戳）、复选框、超链接；人员、附件、关联、公式等一期不支持，提案与工具直接说明 |
| 取值展示（读） | 各类型转成可读文字；人员显示名字；附件只显示文件名；日期按字段在 Lark 里设的显示格式（`property.date_formatter`，本机时区）；单选 / 多选的颜色序号映射到与 Lark 一致的颜色令牌（12.10） |
| 高级权限 | 以本人权限读，高级权限按本人生效；search 返回 0 行时，空态提示「表是空的，或按你在 Lark 里的权限看不到任何行」 |

---

## 五、测试策略

> 2026-10-17 X7 收尾时按各片的测试逐项核对，「覆盖」写的是测试文件（路径相对 `client/` 或 `cloud/`）；没勾的是还没做完的。

- [x] 单元（本机，Lark 账号）：设备授权轮询（`authorization_pending` / `slow_down` / `access_denied` / `expired_token`、网络错误继续轮询、取消、已有进行中的登录时返回同一个）；代次号（退出时进行中的续期结果被丢弃并撤销、换账号失败保留旧登录、取消后的轮询结果被丢弃）；两个进程共用数据目录时的 20073 与令牌重读；只改 Secret 不退出；日志脱敏；续期单飞（并发调用只发一次）与「先写盘再交出」；续期错误码到状态的映射（20037 / 20064 / 20073 / 20074 / 网络错误 / 未知错误；续期成功后业务接口仍失败不改状态）；主动续期的时机；退出时撤销失败也删本机令牌；缺失权限计算；连接状态各 `kind` 的推导。覆盖：`server/test/lark-auth.test.ts`、`server/test/lark-client.test.ts`（X2）。
- [x] 单元（本机）：链接解析（base / wiki / docx、Lark 与飞书域名、与站点不符）；字段对应猜测；取值读写转换（每种支持的类型，含追加）；令牌缓存与刷新；按表串行与写冲突重试；代理 dispatcher 选择（http / https / socks 不支持 / NO_PROXY）；只读 / 写清单（`suduo_lark_*`、`suduo_change_propose`）；删除不受完全同意覆盖；试做会话去掉写工具；`toolContext` 查找顺序。覆盖：`server/test/lark-url-values.test.ts`、`lark-board.test.ts`、`lark-client.test.ts`、`lark-session.test.ts`、`session-context.test.ts`、`room-tools.test.ts`（X2–X6）。
- [x] 集成（本机，假 Lark 服务）：测试里起一个本地 HTTP 假服务模拟 Lark 接口（`server/test/helpers/fake-lark.ts`：设备授权、令牌与续期、撤销、user_info、fields、views、search、batch_get、create / update / delete、raw_content、get_node、写冲突错误、令牌失效），走通：登录 → 续期 → 退出；接入 → 看板 → 开会话 → 需求卡 → 写工具确认卡（预览成功 / 超时）→ 写入 → 写入记录；线程重建；房间任务 → 读本行文档 → 提案 → 确认执行；换表后旧行的显示。覆盖：`lark-auth.test.ts`、`lark-board.test.ts`、`lark-session.test.ts`、`room-agent-runner.test.ts`。
- [x] 集成（云端）：外部看板配置合并写与审计；外部条目合并与编号；房间 `targets` 参数（缺省不含外部讨论）；共享对象、协作记录挂外部条目（含唯一键与两条 ON CONFLICT）；提案决定记录与显示状态推导（已写入后「不用了」不改显示）；系统消息与推送；迁移冻结测试补 018–020。覆盖：`server/test/external-boards.test.ts`、`external-targets.test.ts`、`change-proposals.test.ts`、`migration-files-frozen.test.ts`（X1、X5、X6）。
- [x] 前端：设置 › Lark 各状态与登录弹窗（授权码、倒计时、重新打开、取消、拒绝、超时）；就地登录后继续原操作；看板切换与记忆；Lark 看板只读（无拖拽、无改状态快捷键）；提案卡各状态；讨论 / 会话列表跟随当前看板与「全部」；侧栏讨论未读角标包含两个看板；设置 › Lark（同步改 `test/settings-logic.test.ts`）；英文界面渲染测试；`pnpm typecheck` 保证中英字典一致。覆盖：`web/test/lark-settings.test.tsx`、`lark-login.test.tsx`、`lark-board.test.tsx`、`lark-session-ui.test.tsx`、`lark-rooms-ui.test.tsx`、`change-proposals-ui.test.tsx`、`settings-logic.test.ts`。
- [x] 兼容（部分）：新客户端连老云端（没有 `external_board_v1` 时不显示任何 Lark 入口，前端测试按功能开关）；云端项目房间列表缺省（老客户端的请求）不含外部讨论（`external-targets.test.ts`）。**没有直接测**：老的所有者客户端收到外部讨论的任务时按项目讨论执行——老客户端的代码不在仓库里，按代码推断（老版本把 `requirement` 为空的房间当项目讨论）能执行、不报错。
- [x] 端到端：gate-c 不接真实 Lark，加一步用假 Lark 服务跑「接入 → 开会话 → 提案确认」。X7 已加步骤 `lark-board`（含登录，中文全量与英文冒烟共用，见 12.8）；2026-10-18 官方 gate-c 在虚拟机（Lima suduo-gate-c，Ubuntu 24.04 + systemd，总分支 24a0d8d）通过：中文全量 23 步（含 supervisor-recovery、lark-board）、英文冒烟 9 步（含 lark-board，无漏翻）。
- [ ] 实测（主线程，人工）：用用户的应用走一遍真实登录（授权页、授权码、续期、退出与撤销），并确定最小权限集合；**只读**部分用用户提供的真实 Lark 表验证（看板、详情、需求卡、读文档）；**写入**只在用户另建的测试表上验证，不碰团队正在用的表（写入团队的表属于对外改动，需用户另行同意）；顺带实测 Lark 删除记录后能否恢复（K11）。仍未核实的见 12.5–12.7 与 CHANGELOG「已知限制」：富文本追加的写回格式、删除后能否恢复。

---

## 六、数据设计

### 6.1 云端迁移

**018_external_boards.sql**（X1）

| 表 / 改动 | 关键字段 | 说明 |
|------|----------|------|
| `projects` 加列 | `next_external_item_number int NOT NULL DEFAULT 1` | 外部条目短代号计数器 |
| `project_external_boards` | `id`、`project_id`（FK，UNIQUE）、`source`（`lark`）、`site`（`lark` / `feishu`）、`base_token`、`table_id`、`view_id`（可空）、`url`、`table_name`、`field_mapping jsonb`、`created_by`、`updated_by`、`created_at`、`updated_at` | 一个项目一行；PUT 合并写；断开 = 删行 |
| `external_items` | `id`、`project_id`（FK）、`source`、`site`、`base_token`、`table_id`、`record_id`、`url`、`title_snapshot varchar(200)`、`number int`、`created_by`、`created_at`、`updated_at` | UNIQUE（`project_id, source, base_token, table_id, record_id`）合并用；UNIQUE（`project_id, number`） |
| `audit_logs` 加列 | `external_item_id uuid NULL`（不是外键，与 `requirement_id` 同样做法）+ 部分索引 | 外部条目的 SuDuo 动态 |
| `audit_logs` CHECK 重写 | `resource_type` 增加 `external_board`、`external_item`、`change_proposal`；`external_board` 要求 `requirement_id` 为空；`external_item`、`change_proposal` 要求 `external_item_id` 非空、`requirement_id` 为空，并从 017 里「其余类型要求 `requirement_id` 非空」那一支中排除 | 迁移内先 DROP 再 ADD |
| `audit_logs` 新约束 | `audit_logs_single_target`：一条审计至多挂一个目标（需求或外部条目） |

`field_mapping` 形状：`{ "title": "fld…", "column": "fld…", "priority": "fld…" | null, "assignee": "fld…" | null, "tags": ["fld…"], "links": ["fld…"], "sections": ["fld…"] }`。

**019_external_item_targets.sql**（X5）

| 表 | 改动 |
|------|------|
| `rooms` | 加 `external_item_id uuid NULL REFERENCES external_items(id) ON DELETE RESTRICT`；`rooms_kind_fixed` 增加 `external`；`rooms_kind_shape` 增加「`kind='external'` 时 `external_item_id`、`name` 非空、`requirement_id` 为空」；索引 `(external_item_id, created_at)` |
| `requirement_shared_items` | `requirement_id` 改可空；加 `external_item_id`；CHECK `num_nonnulls(requirement_id, external_item_id) = 1`；索引 |
| `requirement_ai_activity` | 同上；另建唯一索引（`external_item_id, member_id, kind, local_ref`）`WHERE external_item_id IS NOT NULL`，写入按目标走两条 `ON CONFLICT` |
| `audit_logs` CHECK | `shared_item` 允许 `requirement_id` 为空（此时 `external_item_id` 非空） |
| `agent_runs` 加列（X5 实现时补） | `context_code text NULL`、`context_params jsonb NULL`：外部讨论任务卡上的读取说明（K21「需求内容来自 X 的 Lark 权限」「X 的 Lark 未登录，只读到标题」），code + 参数，同 013 的进度与原因；重试时清掉 |

**020_change_proposals.sql**（X6）

| 表 | 关键字段 | 说明 |
|------|----------|------|
| `room_change_proposals` | `id`、`room_id`（FK）、`run_id`（FK agent_runs）、`external_item_id`（FK）、`proposed_by_agent_id`、`operation`（`update` / `create` / `delete`）、`record_id`（create 时为空）、`title`（提案时这一行的标题）、`payload jsonb`（字段数组 `{fieldId（读不到时为 null）, name（字段名快照）, mode: set \| append, value, text}`；服务端按 32KB 判断，库里兜底 64KB）、`validated boolean`（所有者读不到字段时为 false，点按者预览时再校验）、`created_at` | 提案本体，创建后不改 |
| `room_change_proposal_decisions` | `id`、`proposal_id`（FK）、`decision`（`applied` / `dismissed` / `failed`）、`decided_by`、`lark_user jsonb`（执行时的 Lark 账号：名字、`open_id`）、`result jsonb`（失败原因码 `code`、说明 `message`、字段 `field`、写入后的 `recordId`）、`created_at` | 只追加；显示状态由记录推出（K7） |
| `room_messages` 加列（X6 实现时补） | `system_kind`、`system_params jsonb` | 讨论里的系统消息存类型 + 参数（同 012 评论的做法），首个类型 `change_proposal_applied`（「X 确认写入了 Lark · 字段」）；`body` 存英文兜底给老客户端。系统消息不计未读 |

### 6.2 本机迁移

**028_external_targets.sql**（X4）

| 表 / 改动 | 说明 |
|---|---|
| `v2_external_session_refs`（新表） | `session_id`（PK，FK sessions）、`remote_project_id`、`external_item_id`、`external_item_number`、`title_snapshot`、`site`、`base_token`、`table_id`、`record_id`、`created_at` |
| `room_task_sessions` 加列 | `external_item_id TEXT NULL`（外部讨论时填，`requirement_id` 为空） |
| `trial_groups` 加列 | `external_item_id TEXT NULL`；`requirement_label` 存 `LK-n 标题` |
| `shared_drafts` 重建 | `remote_requirement_id` 改为可空，加 `external_item_id TEXT NULL`，CHECK 两者恰好一个非空（SQLite 改可空要重建表，做法同 015） |

### 6.3 本机密钥与设置

| 项 | 位置 | 说明 |
|---|---|---|
| App Secret | `LocalSecretStore`，ref `lark:app_secret` | 与 Agent Key 同一个文件（`secrets/access.json`，600 / Windows ACL）；只写不回显 |
| 登录会话 | `secrets/lark-session.json`（与密钥文件同目录、同权限）：access token、refresh token、两者的到期时间、授予的 `scope`、授权时间、账号（名字、头像、`open_id`、`tenant_key`）、需要重新登录的原因 | LarkAuth 独占，整体原子写（K20） |
| 站点、App ID | 设置文件 `lark`：`site`（`lark` / `feishu`）、`appId` | 非密钥；App ID 界面上掩码显示 |
| 登录进行中 | 内存（`loginId` → `device_code`、轮询状态、过期时间、代次） | 结束后保留 10 分钟供前端查进度；本机服务退出即作废（前端查进度得到 404 → 「登录中断，请重新登录」） |

### 6.4 枚举

| 字段 | 值 | 说明 |
|------|----|------|
| `external_items.source` | `lark` | 以后加 `jira` 等 |
| `site` | `lark`、`feishu` | 接口域名 |
| `rooms.kind` | 增加 `external` | 挂外部条目的讨论 |
| 提案 `operation` | `update`、`create`、`delete` | |
| 决定 `decision` | `applied`、`dismissed`、`failed` | 显示状态：有 `applied` → 已写入；否则取最新一条；没有记录 → 待确认 |
| 功能开关 | `external_board_v1` | 加进 `CLOUD_FEATURES` |
| 推送事件 | `external_board.changed`、`external_item.changed`（`{ externalItemId, what: rooms \| shared_items \| ai_activity \| activity \| proposals }`） | 新事件类型，老客户端忽略 |
| 审计动作 | `external_board.connected` / `updated` / `disconnected`、`external_item.created`、`external_item.written`、`change_proposal.created` / `applied` / `dismissed` / `failed` | |

---

## 七、接口设计

**云端（`/v2`，经本机服务转发）**

| 端点 | 方法 | 作用 |
|------|------|------|
| `/v2/projects/:id/external-board` | GET / PUT / DELETE | 读（`{ board: Dto \| null }`）/ 接入或修改（合并写，内容没变不写审计）/ 断开（`{ disconnected }`，没接过也成功） |
| `/v2/projects/:id/external-items` | GET / POST | 列出（可按 `baseToken`、`tableId` 筛；X5 起含每条的讨论数与我的未读）/ 建立或合并（新建 201、已有 200；标题为空串不覆盖已有快照） |
| `/v2/external-items/:id` | GET / PATCH | 读 / 更新标题快照 |
| `/v2/external-items/:id/activity` | GET | SuDuo 动态（审计 `external_item_id`） |
| `/v2/external-items/:id/writes` | POST | 记一条写入记录（每字段截 1000 字、至多 50 个字段；返回这条动态） |
| `/v2/external-items/:id/rooms` | GET / POST | 外部条目的讨论 / 新建 |
| `/v2/external-items/:id/shared-items`、`/ai-activity` | GET / POST | 共享对象、协作记录；返回新 DTO（`externalItemId`，不含 `requirementId`），现有 DTO 不改 |
| `/v2/projects/:id/rooms?targets=requirement\|external\|all` | GET | 缺省 `requirement`（项目讨论 + 需求讨论，与现在一致）；新客户端一律传 `all`，在前端按当前看板筛（侧栏角标因此包含两个看板） |
| `/v2/agent-runs/:runId/change-proposals` | POST | 房间任务提出提案（所有者本机调用） |
| `/v2/rooms/:id/change-proposals` | GET | 讨论里的提案（含决定记录与推出的显示状态） |
| `/v2/change-proposals/:id` | GET | 单条提案（X6 实现时补：点按者本机预览、执行时按 id 取） |
| `/v2/change-proposals/:id/decisions` | POST | 追加一条决定（从不按状态拒绝；applied 时在提案所在的话题里发系统消息）。推房间事件 `room.change_proposal`（带提案，老客户端忽略）与 `external_item.changed {what: proposals}` |

`RoomDto` 增加 `externalItem: { id, number, title, url, source, site, baseToken, tableId, recordId } | null`（X5 实现时补了这一行在外部的位置：前端据此链接到这一行的详情、读这一行；老云端没有这一项，类型上是可选）；`kind` 为 `external` 时 `requirement` 为空。外部讨论缺省名是英文兜底「<标题> room」（同需求讨论的「REQ-n room」，前端总会传按界面语言生成的「<标题> 讨论」）。

`AgentRunSummaryDto` 增加 `contextCode` / `contextParams`（可选，取值见 `AGENT_RUN_CONTEXT_CODES`）；所有者本机在进度、完成、收尾时带上（`AgentRunContextFields`），只在外部讨论的任务上带。外部条目列表的每一条另带 `roomCount`、`unreadCount`（可选）。按 id 读、撤回共享对象回 `SharedItemDetailDto | ExternalSharedItemDetailDto`（挂在哪就回哪种）。

**本机（`/api/v1`、`/api/v2`，只供本机前端）**

| 端点 | 方法 | 作用 |
|------|------|------|
| `/api/v1/lark/connection` | GET | 连接状态（4.0 的状态表） |
| `/api/v1/lark/app` | PUT / DELETE | 保存应用（站点、App ID、App Secret；Secret 留空表示不改；App ID 或站点变了先退出，只改 Secret 保留登录；都会取消进行中的登录）/ 删除应用设置（一并退出） |
| `/api/v1/lark/login` | POST | 开始登录，返回 `loginId`、`userCode`、`verificationUri`、`expiresAt`；已有进行中的登录就返回它（`restart: true` 才重开） |
| `/api/v1/lark/login/:loginId` | GET | 登录进度：`pending` / `succeeded` / `failed`（`denied` / `expired` / 应用错误）/ `cancelled` |
| `/api/v1/lark/login/:loginId/cancel` | POST | 取消 |
| `/api/v1/lark/logout` | POST | 退出（撤销 + 删本机令牌），返回撤销是否成功 |
| `/api/v2/lark/inspect` | POST | 解析链接，返回表名、字段、视图、猜测的对应 |
| `/api/v2/projects/:id/lark/board` | GET | 看板数据（`?refresh=1` 跳过缓存） |
| `/api/v2/projects/:id/lark/records/:recordId` | GET | 一行的详情（含 shared_url） |
| `/api/v2/projects/:id/lark/records/:recordId/sessions` | POST | 从这一行开会话 |
| `/api/v2/projects/:id/lark/records/:recordId/rooms` | POST | 建讨论（先合并外部条目） |
| `/api/v2/change-proposals/:id/preview` | GET | 读当前值 |
| `/api/v2/change-proposals/:id/apply` | POST | 用本机凭据执行（看的人的 Lark 用不了时报 `LARK_*` 错误码、不记决定；写成了另记写入记录，来源 `proposal`） |
| `/api/v2/rooms/:id/change-proposals`、`/api/v2/change-proposals/:id`、`/api/v2/change-proposals/:id/decisions` | GET / GET / POST | 一比一转发到云端（界面用后者记「不用了」） |
| 房间转发 `rooms-routes.ts` | — | 转发项目房间列表时带上查询参数（现在不带，`targets` 会被丢掉） |

本机会话列表 `SessionListItemDto` 增加 `externalItem: { externalItemId, number, title, recordId } | null`（`requirement` 保持只表示 SuDuo 需求）；会话头部、我的工作、会话列表按它显示 `LK-n` 并链接到 Lark 行的详情。

**SuDuo 工具（新增）**

| 工具 | 判定 | 作用 |
|------|------|------|
| `suduo_lark_record_get` | 只读 | 读本表某一行（外部条目会话缺省当前行），字段按对应与原名都给 |
| `suduo_lark_record_search` | 只读 | 在本表里按关键字或字段条件找行 |
| `suduo_lark_fields` | 只读 | 本表字段、类型、单选选项 |
| `suduo_lark_doc_read` | 只读 | 读 Lark 文档正文（docx 或 wiki 链接）；超长存到本机 materials 再给路径。讨论里只能读这一行链接字段里的文档（K12） |
| `suduo_lark_record_update` | 写 | 改本表某一行；文字可追加 |
| `suduo_lark_record_create` | 写 | 在本表新建一行 |
| `suduo_lark_record_delete` | 写（每次询问，K11） | 删除本表某一行 |
| `suduo_change_propose` | 只读（只写 SuDuo 自己的提案；房间任务固定只读档，标成写会被拒，先例 `suduo_handoff_submit` / `suduo_review_submit`） | 仅外部讨论的房间任务可用 |

`suduo_lark_*` 只作用于项目接入的那张表，`record_id` 不在这张表时返回「不在本项目的 Lark 表里」（输入校验）；项目没接 Lark 看板时不挂；接了就挂，调用时再看登录状态（K13、K22）。`catalog.ts` 里写工具的类型（现在写死只有发评论）放宽为写工具清单。

---

## 八、文件结构 / 变更清单

```
cloud/
  contracts/src/external-boards.ts          [NEW] 外部看板、外部条目、提案与决定 DTO 与 schema；formatTargetCode
  contracts/src/{rooms,ai-collab,collaboration,health,schemas,index}.ts  [MODIFY] RoomDto.externalItem、外部条目版共享对象与协作记录 DTO、新事件、功能开关
  server/migrations/018_external_boards.sql、019_external_item_targets.sql、020_change_proposals.sql  [NEW]
  server/src/infrastructure/external-board-repository.ts、external-item-repository.ts、change-proposal-repository.ts  [NEW]
  server/src/application/external-board-service.ts、change-proposal-service.ts  [NEW]
  server/src/http/routes/external-board-routes.ts  [NEW]
  server/src/application/rooms/room-service.ts、infrastructure/rooms/room-repository.ts、message-service.ts（外部讨论发言自动入群）、share-service.ts（审计）、events.ts  [MODIFY]
  server/src/infrastructure/ai-collab-repository.ts、http/routes/ai-collab-routes.ts  [MODIFY] 挂外部条目、两条 ON CONFLICT
client/
  contracts/src/{api,session-tools,collab,workbench,local,capabilities}.ts  [MODIFY] SessionListItemDto.externalItem、ToolCallConfirmationDto.larkChange、Lark 设置与看板 DTO、试做 / 共享草稿的外部条目字段
  server/src/infrastructure/lark/lark-client.ts、lark-oauth.ts（设备授权、令牌、续期、撤销、user_info）、lark-url.ts、lark-values.ts、proxy-dispatcher.ts  [NEW]
  server/src/application/lark/lark-auth.ts（连接状态、登录会话、令牌存取与单飞续期、主动续期、退出）、lark-board-service.ts、external-item-service.ts、lark-change-executor.ts  [NEW]
  server/src/application/session-tools/lark-tools.ts  [NEW]；catalog.ts、requirement-tools.ts、session-context.ts（externalSetup、外部线程重建、toolContext 顺序）、session-tool-service.ts（确认卡异步预览、兜底不转草稿）、tool-consent.ts（删除不受完全同意覆盖）、room-tools.ts、format.ts、requirement-dir.ts  [MODIFY]
  server/src/application/room-agent/runner.ts  [MODIFY] 外部讨论的需求卡与工具
  server/src/application/collab/trial-service.ts（硬编码 REQ- 改为 formatTargetCode）、trials-routes、shared-draft-service.ts、handoff-tools.ts、ai-activity-reporter.ts  [MODIFY]
  server/src/application/requirements-v2-service.ts、session-service.ts、my-workbench-service.ts  [MODIFY] 外部条目开会话、我的工作
  server/src/infrastructure/db/migrations/028_external_targets.sql  [NEW]；external-session-ref-repository.ts  [NEW]；session-list-repository.ts 等  [MODIFY]
  server/src/infrastructure/http/routes/lark-routes.ts  [NEW]；rooms-routes.ts（转发查询参数）、http-server.ts、server-application.ts  [MODIFY]
  web/src/features/lark/  [NEW] connection（连接查询、useLarkLogin：开始 / 每 2 秒查进度 / 取消）、LarkLoginDialog（授权码、倒计时、重新打开、取消；各处就地登录共用）、LarkGate（按连接状态显示空态与唯一主要动作，包住看板 / 开工 / 提案卡）、queries、keys、LarkBoardView、LarkCard、LarkPeek、LarkDetailPage、ConnectLarkBoardDialog、FieldMappingForm、LarkFieldValue
  web/src/features/settings/sections/LarkSection.tsx  [NEW]（应用表单、后台准备清单、账号与权限、退出、换账号）；sections.ts（「能力」分组加 Lark，需要动作时带提醒点）、SettingsPage.tsx、test/settings-logic.test.ts  [MODIFY]
  web/src/features/sessions/ApprovalDock.tsx  [MODIFY] Lark 写入预览（字段 / 当前 / 写入后、以谁的身份）；删除卡红色、不显示「完全同意」
  web/src/features/rooms/components/ChangeProposalCard.tsx  [NEW]；MessageItem、RoomList、RoomHeader、model、cache、realtime、RoomLauncher、window/RoomWindow  [MODIFY]
  web/src/features/requirements/RequirementsPage.tsx、sections/*（讨论、本机会话、AI 协作按目标）、realtime.tsx  [MODIFY]
  web/src/features/sessions/SessionsPage.tsx、SessionList.tsx、SessionRuntime.tsx、components/RequirementMaterials.tsx、my-work/*、app/shell/ProjectSettingsDialog.tsx、app/shell/Sidebar.tsx、app/router.tsx  [MODIFY]
  web/src/i18n/messages/{zh-CN,en}/lark.ts  [NEW]；其余字典  [MODIFY]
THIRD_PARTY_NOTICES.md  [MODIFY] 新增 undici
```

---

## 九、依赖与配置

| 依赖 | 调用方式 | 说明 |
|------|----------|------|
| Lark / 飞书 OpenAPI | 本机服务 HTTPS | 登录与令牌 `{accounts}/oauth/v1/device_authorization`、`{accounts}/oauth/v3/token`、`{accounts}/oauth/v1/revoke`、`authen/v1/user_info`；多维表格 `bitable/v1`（fields、views、records/search、records/batch_get、records、batch 系列）；`docx/v1/documents/:id/raw_content`；`wiki/v2/spaces/get_node` |
| `undici`（新增，MIT） | 用 undici 自带的 `fetch` 与 `ProxyAgent`（不把 npm 版 dispatcher 交给 Node 内置 fetch，避免版本不配） | 本机服务自己的 fetch 不走出网代理（现状）；Lark 请求按设置里的 http / https 代理建 dispatcher，遵守 NO_PROXY；SOCKS 一期不支持，设置 › Lark 里说明 |
| 应用权限 | Lark 开发者后台（管理员） | 为应用开通**用户身份**的 `offline_access`、多维表格读写（`bitable:app` 或细分的 `base:*`）、`docx:document:readonly`、`wiki:wiki:readonly`，并发布版本（可能要审批）；若续期报 20074 还要开启刷新。不需要把应用加为表的协作者（以本人权限访问），不需要登记回调地址 |

| 限频（官方） | 值 | 应对 |
|----------|--------|------|
| records/search、fields、views | 20 次 / 秒 | 看板缓存 30 秒；一次刷新串行翻页 |
| 写记录 | 50 次 / 秒；同一张表不支持并发写 | 按表串行 + 写冲突重试 |
| raw_content | 5 次 / 秒 | 工具调用自然稀疏；失败按「查不到」返回 |
| wiki get_node | 100 次 / 分钟 | 只在接入和读 wiki 链接时调用 |

| 配置 key | 默认值 | 说明 |
|----------|--------|------|
| `lark.site` | `lark` | 站点 |
| 登录轮询间隔 | Lark 给的 `interval`（实测 5 秒），`slow_down` 时加 5 秒 | 本机服务对 Lark |
| 前端查登录进度 | 2 秒 | 同 ChatGPT 登录 |
| 主动续期检查 | 每 6 小时；refresh token 剩不到 48 小时就续 | SuDuo 开着时 |
| 按需续期 | access token 剩不到 5 分钟 | |
| 看板缓存 | 30 秒 | 本机内存 |
| 前端轮询 | 60 秒 | 只在页面可见时 |
| 看板读取上限 | 5000 行 | 超出提示 |
| 确认卡预览超时 | 5 秒 | 超时卡上写「读不到当前值」 |

---

## 十、迁移影响与风险

- **受影响**：云端房间、协作、审计表结构；本机会话绑定（新表 + 三张表加列）；工具服务与房间任务；需求页、讨论、会话、我的工作、设置。
- **打法**：按 X1–X7 分片，每片可单独合并；SuDuo 看板与需求会话相关路径一律不改行为；云端接口新增参数默认值保持原行为、现有 DTO 不改；新功能挂 `external_board_v1` 开关。
- **回滚 / 恢复**：迁移只加列加表、放宽约束，不删数据；回退版本时外部条目相关数据留在库里不被读取。云端升级前 `suduo-cloud.sh` 自动备份。

| 风险 | 概率 | 影响 | 缓解 |
|------|------|------|------|
| 老客户端收到外部讨论的推送（`room.changed` 等）后把它放进房间列表 | 中 | 老界面多出一个看不懂的讨论 | 推送照旧发；老客户端重新拉列表时缺省 `targets=requirement` 不含外部讨论；兼容测试覆盖 |
| 老的所有者客户端把外部讨论的任务当项目讨论执行 | 中 | 回答缺少这一行的上下文 | 能执行、不报错；兼容测试覆盖；提示成员升级 |
| `num_nonnulls` 改造让协作记录的 `ON CONFLICT` 写错目标 | 中 | 协作记录重复或不更新 | 两条路径各自的唯一索引与测试 |
| 代理只支持 http / https | 中 | 只配了 SOCKS 的成员连不上 Lark | 设置 › Lark 里明确说明；后续再支持 |
| Lark 字段类型多，取值转换覆盖不全 | 中 | 部分字段读得到写不了 | 写入只支持列出的类型，其余直接说明 |
| 设备授权码接口没写进开放平台公开文档 | 中 | 登录不可用 | 官方 lark-cli 在用；保留授权码 + PKCE + 回调地址的退路（K16），只换 `LarkAuth` 的登录实现 |
| 超过约 7 天没用 SuDuo、或授权满一年 | 高 | 要重新登录 | 各处就地「重新登录」；SuDuo 开着时主动续期 |
| 续期换发新令牌后、写盘前进程崩溃 | 低 | 要重新登录 | 先写盘再交出；崩溃后提示重新登录 |
| 管理员没开通用户身份权限或没发布版本 | 中 | 登录后缺权限 | 设置里列出缺的权限与影响，清单可复制 |
| Lark 删除记录不可恢复 | 中 | 误删团队表的行 | K11：删除每次都询问；实测能否恢复 |
| 讨论里读到的 Lark 内容对没有 Lark 权限的成员可见 | 中 | 越权可见 | K12 限定本行与本行链接的文档；写进 ADR-0022；需求文档里写明 |
| 租户子域名（`*.<地区>.larksuite.com`）的接口走 `open.larksuite.com` | 低 | 连不上 | 2026-10-17 已用 `open.larksuite.com` 读通一个子域名租户的表（见十二） |
| 改动面大，分片多 | 中 | 排期 | X1–X3 先交付 Lark 账号与只读看板，用起来再推进后续 |

---

## 十一、分片与交付

目标版本 **0.14.0**。每片一个分支、各自过两端质量门；X2、X3、X4、X6 合并前独立复核。

| 分片 | 内容 | 依赖 |
|---|---|---|
| **X1 云端基础** | 018；外部看板配置与外部条目接口；功能开关；契约 | — |
| **X2 Lark 账号** | LarkAuth（设备授权登录、令牌存取、单飞续期、主动续期、撤销、user_info、缺失权限）；LarkClient 基础（以本人令牌请求、代理、错误归类）；本机登录接口；设置 › Lark 与登录弹窗、LarkGate；实测最小权限集合 | — |
| **X3 接入与只读看板** | 链接解析与 inspect；看板与详情接口；项目设置「Lark 看板」接入向导；需求页切换、Lark 看板 / 列表 / 预览 / 详情（只读、在 Lark 打开、各连接状态的空态） | X1、X2 |
| **X4 会话** | 028；从 Lark 行开会话；外部条目需求卡与线程重建；需求工具外部分支；`suduo_lark_*` 七个工具、确认卡预览（以谁的身份）、删除每次询问、未登录时的会话横幅；写入记录；目录与分支 `LK-n`；会话列表、会话头部、我的工作显示 | X3 |
| **X5 讨论与协作** | 019；外部讨论（建、列表、头部、悬浮窗、侧栏角标）；房间任务外部需求卡与读本行文档；交接包、评审、协作记录挂外部条目；讨论与会话列表跟随当前看板 | X4 |
| **X6 改动提案** | 020；`suduo_change_propose`；提案卡（含未登录时就地登录）、预览、以点按者身份确认执行、决定记录、系统消息、SuDuo 动态 | X5 |
| **X7 收尾** | gate-c 假 Lark 步骤（含登录）；中英文档与 README（含「在 Lark 开发者后台要做的事」）；CHANGELOG；THIRD_PARTY_NOTICES；发布 0.14.0（发布前请用户同意推送与发版） | X6 |

---

## 十二、实测记录与证据

### 12.1 2026-10-17 用户提供的真实 Lark 表（只读）

- 用户本机 Claude Code 里挂的官方 lark-mcp（`@larksuiteoapi/lark-mcp` 0.5.1，用应用身份、只开读工具）读通了一个 Lark 国际版租户（网页在租户子域名下）的多维表格，证明租户子域名的表，接口走 `open.larksuite.com`。
- lark-mcp 0.5.1 的 `dist` 里没有 `readOnlyHint` 等工具标注。

### 12.2 2026-10-17 官方资料核对

- lark-mcp 最新 0.5.1（2025-08-06），仓库最后提交 2025-08-14；飞书 MCP 概述页把本机调用列为「不推荐」，远程 MCP（`mcp.feishu.cn/mcp`）目前只有云文档与用户工具、没有多维表格。来源：open.feishu.cn「MCP 接入介绍」「开发者调用远程 MCP」。
- 官方命令行 `@larksuite/cli` 1.0.98（2026-10-13，MIT），覆盖 base / docs / wiki / event，没有 MCP 服务模式。
- 多维表格：records/search `page_size` ≤ 500，有筛选或排序时忽略 `view_id`；同一张表不支持并发写（1254291 / 1254607 / 1254608），官方建议串行；打开某一行的链接用 batch_get 的 `with_shared_url` 取 `shared_url`。
- 行变更事件 `drive.file.bitable_record_changed_v1` 需要按文件订阅，只有文档所有者或管理者能订阅；长连接模式下同一应用多个客户端只有一个收到；长连接能否收到这个事件未实测。
- 应用访问别人的表要先加为协作者（文档「…」→「添加文档应用」），表开了高级权限时要给「可管理」，否则 search 可能成功但返回空。（这是应用身份的限制；本人登录按本人权限访问，不需要。）
- **未核实**：删除记录后能否恢复（K11）。

### 12.3 2026-10-17 代码摸底（路径相对仓库根）

- 云端：外键指向 `requirements(id)` 的有 9 处（001:53、002:3、004:3、004:36、009:5、011:14、015:6、017:9、017:57），需求文档要求挂锚点的只有 `rooms`、`requirement_shared_items`、`requirement_ai_activity`；`audit_logs.requirement_id` 不是外键；编号用 `projects.next_requirement_number` 计数器（006）；列表、两处统计、按编号查四条读路径只按 `project_id` 过滤（`cloud/server/src/infrastructure/collaboration-repository.ts`）。
- 本机：密钥存在 `<数据目录>/secrets/access.json`（`client/server/src/application/secrets/local-secret-store.ts`），没有接系统钥匙串；本机服务自己的 fetch 不走出网代理（代理只注入子进程环境）；房间任务固定只读档，标成写的 SuDuo 工具会被拒，所以 `suduo_change_propose` 按只读判定；试做分支在 `trial-service.ts` 里硬编码 `REQ-`；确认卡的补充信息 `decorate` 是同步的；`remote_requirement_id` 被线程重建、试做、我的工作、交接包工具、房间任务、会话页需求链接直接用来调 `/v2/requirements/:id` 或拼链接（K9 的依据）。
- 前端：讨论入口、默认房间名与成员都要完整的需求 DTO；开会话的入口只认需求 id；提案卡放在 `MessageItem` 的文件列表之后；侧栏讨论未读角标由项目房间列表汇总。

### 12.4 2026-10-17 独立复核（规划文档）

抽查 15 处以上代码说法，属实的有：迁移号 018 / 028、`rooms_kind_*` 约束、审计列不是外键、编号计数器、密钥文件与权限、代理只注入子进程、房间任务只读档与写工具被拒、`suduo_handoff_submit` / `suduo_review_submit` 按只读判定、试做硬编码 `REQ-`、`CLOUD_FEATURES`、协作记录 `ON CONFLICT`。已按意见修正：本机不复用需求列（K9）、确认卡异步预览与兜底不转草稿（K10）、删除每次询问（K11）、讨论里读本行文档是凭据边界的有限例外（K12）、所有会话带 Lark 工具与试做去写工具（K13）、站点随凭据（K14）、提案决定只追加（K7）、换表后旧行的显示、侧栏角标与 `targets`、本机转发丢查询参数、现有 DTO 不改为可空、外键数 9 处、审计 CHECK 的排除写法、undici 用自带 fetch 并补第三方声明、去掉示例与证据里可能指向真实数据的细节。

### 12.5 2026-10-17 Lark 本人登录核实

- 设备授权实测：用用户现有的应用（Lark 国际版）、不做任何后台配置，`POST https://accounts.larksuite.com/oauth/v1/device_authorization`（Basic `app_id:app_secret`，`scope` 分别为 `offline_access` 与 `offline_access bitable:app docx:document:readonly wiki:wiki:readonly`）两次都返回 200：`verification_uri` / `verification_uri_complete` 在 `accounts.larksuite.com/oauth/v1/device/verify`，`user_code` 9 位，`expires_in` 600，`interval` 5，并要求「原样使用授权页链接」。两次申请的码都没人去授权，按时作废。所请求的权限是否已为应用开通，要到授权页或令牌返回的 `scope` 才看得出（X2 实测）。
- 官方命令行 `@larksuite/cli`（MIT，2026-10-13 版）源码：`auth login` 用设备授权码；端点 `{accounts}/oauth/v1/device_authorization`、`{accounts}/oauth/v3/token`（`grant_type=urn:ietf:params:oauth:grant-type:device_code`）、`{accounts}/oauth/v1/revoke`（`client_id`、`client_secret`、`token`、`token_type_hint`）、`{open}/open-apis/authen/v1/user_info`；Lark 国际版 `open.larksuite.com` / `accounts.larksuite.com`，飞书 `open.feishu.cn` / `accounts.feishu.cn`；续期加锁（同一时间只一个续期）；DPoP 可关（SuDuo 一期用普通 Bearer）。
- 飞书开放平台文档：令牌约 2 小时、refresh token 约 7 天（以返回值为准）、每次续期换新且旧的立即作废；需重新授权：20037（过期）、20064（撤销）、20073（已用过）；20074 应用未开启刷新；授权满 365 天须重新授权；授权码方式的回调地址须在安全设置逐个登记、不支持通配符（退路方案用）。`user_info` 的名字、头像、`open_id`、`union_id`、`tenant_key` 不需要额外权限。
- 未核实：令牌端点 v3 续期请求的具体字段（参照 lark-cli，X2 实测）；Lark 业务接口里「令牌失效」「缺少权限」的具体错误码（X2 实测补齐）；Lark 删除记录能否恢复（X4 在测试表上实测）。

### 12.6 2026-10-17 X3 多维表格接口与错误码核对（官方文档，未用真实的表实测）

- 接口字段名按飞书开放平台文档核对：`apps/:app_token`（`data.app.name`）、`tables` / `fields` / `views`（`page_size` ≤ 100；字段 `field_id`、`field_name`、`type`、`ui_type`、`is_primary`、`property.options[]{id,name,color}`，颜色序号 0–54）、`records/search`（`page_size` ≤ 500；体 `view_id`、`automatic_fields`；有 `filter` / `sort` 时 `view_id` 被忽略）、`records/batch_get`（体 `record_ids` ≤ 100、`with_shared_url`、`automatic_fields`；回 `records[].shared_url`、`absent_record_ids`、`forbidden_record_ids`）、`wiki/v2/spaces/get_node`（`data.node.obj_type` / `obj_token`）。行的 `fields` 以字段名为键。
- 取值格式：search 与 batch_get 的文本是分段数组 `[{type,text,link?}]`，人员 `[{id,name,…}]`，超链接 `{link,text}`，附件 `[{file_token,name,…}]`，关联 `{link_record_ids}`，公式 / 查找引用 `{type,value:[…]}`；旧版「列出记录」接口另有写法，读取侧两种都认（`lark-values.ts`）。
- 错误码归类（`lark-errors.ts`）：令牌失效 99991668 / 99991677；没有权限 99991672 / 99991679 / 99991676、1254302 / 1254303 / 1254304、131006、1770032；不存在 1254003–1254006 / 1254009、1254040–1254045、131005、1770002 / 1770003；稍后再试 99991400、1254290、1254607、1254036。X2 暂列的 91403（不属于多维表格 / 文档 / 知识库）已去掉。
- 未核实：真实接口的关联、公式字段返回是否与文档示例一致；各错误码的 HTTP 状态在不同文档里不一致（一律按错误码归类）。

### 12.7 2026-10-17 X4 写接口与文档接口核对（官方文档，假 Lark 上端到端走通，未用真实的表）

- 写接口按飞书开放平台文档核对：`PUT …/records/:record_id`（体 `{fields}`，只改给出的字段，null 清空）、`POST …/records`（体 `{fields}`）、`DELETE …/records/:record_id`（回 `{deleted, record_id}`）；取值写法：文本字符串、数字、单选选项名（不存在的选项 Lark 会新建，SuDuo 一期按输入校验要求用已有选项）、多选选项名数组、日期毫秒时间戳、复选框布尔、超链接 `{text, link}`。
- 同一张表不支持并发写：1254291（写冲突，HTTP 200）、1254607（数据未就绪）、1254608（重复提交）；`LarkChangeExecutor` 按表排队，重试规则见 4.4 节表格「按表串行写」一行（X4 独立复核后修订：重复提交对新建、追加、删行不重试）。
- 追加按单元格的原始值拼（X4 独立复核）：字符串接一行；纯文字分段合成整段字符串；带链接 / 提及的分段原样写回、末尾加一段 `{type: "text", text: "\n…"}`。**未核实**：真实接口是否接受这种分段数组写回、链接与提及是否原样保留（需用户的测试表）；不接受时写入失败、照实告知。
- 日期也接受秒级时间戳（小于 1e11 按秒；小于 1e9 的数不像时间戳，说明取值不对）。
- 文档：`GET /open-apis/docx/v1/documents/:id/raw_content` 回 `data.content`（纯文本）；标题另取 `GET …/documents/:id` 的 `data.document.title`；1770002 找不到、1770032 没有权限。
- 界面核对（假 Lark + 本机云端）：Codex 经征求同意弹出带「当前 → 写入后」的确认卡，同意后以本人身份写入并在 SuDuo 动态里记写入记录（Lark 账号、会话）；删除卡没有「完全同意」；没登录 Lark 时照样开工（需求卡只有标题与链接）。
- **未核实**：Lark 删除记录后能否恢复（K11 仍按不可逆处理）；真实接口的写入回包与错误码是否与文档一致（需用户的测试表）。

### 12.8 2026-10-17 X7 端到端：gate-c 的假 Lark 步骤（本机快速驱动，未用真实的 Lark）

- 步骤 `lark-board`（`client/server/test/gate-c/steps/lark-board.ts`，中文全量与英文冒烟都排在最后，`sh scripts/gate-c-vm.sh gate-c lark-board` 可单跑，前置只有 `v2-user-path`）：
  - gate-c 起一个假 Lark（`gate-c/lark-fixture.ts`，复用 `test/helpers/fake-lark.ts`；表的字段名、选项是英文，行的内容是中文，中文登记进英文漏翻检查的允许列表），本机服务经 `SUDUO_LARK_DEV_ENDPOINT` 指过去；gate-c 的服务环境另加 `NO_PROXY=127.0.0.1,localhost,::1`，免得继承的出网代理把本机请求绕走。
  - 假云端的讨论、Agent 登记 / 共享 / 任务、外部看板、外部条目、改动提案与决定、系统消息、房间事件推送拆到 `gate-c/collab-fixture.ts`（项目默认房间的行为与拆分前一致）。外部看板与 Agent 登记默认关着，这一步开头才打开，之前的步骤（视觉基线、无障碍、英文漏翻）看到的界面不变。
  - 走：设置 › Lark 填应用 → 保存后设备授权码登录（假 Lark 第一次轮询就发令牌）→ 项目设置接入（识别 → 自动猜的字段对应 → 接入，核对云端存下的配置与字段 id）→ 需求页切到 Lark 看板（卡片在对应的列）→ 速览 → 开工（会话头「LK-1 标题 · Lark」）→ 在这一行下建讨论 → 把本机 Codex 共享进讨论、在输入框里 @ 它 → 真实 Codex 在所有者本机只读执行，调 `suduo_change_propose` 提两条提案（追加 Progress、删除另一行），本机校验后存到假云端（没提全就在同一话题里再 @，最多共 3 次）→ 确认写入：卡片已写入（写明 Lark 账号）、话题里有系统消息、假 Lark 里那一行追加上了、这一行的 SuDuo 动态有「确认写入了 Lark · Progress」→ 删除提案点「删除这一行」先出二次确认（点取消，假 Lark 没收到删除请求）→ 在设置里退出 Lark 后，这张删除提案卡显示「登录 Lark 后写入」。
- 本机快速驱动（macOS，不经 systemd，直接起 `client/server/dist/main.js`，Codex 走中转站）：
  - `GATE_C_STEPS=lark-board` 中文与英文冒烟（`SUDUO_GATE_LOCALE=en`）各跑通；Codex 每次都在第一次 @ 后就提全了两条提案（35–45 秒）。英文冒烟这一步的 11 个页面漏翻检查都没有发现；第一轮发现演示数据里负责人的头像取名字的第一个字（「产」）被算作漏翻，负责人改成以拉丁字母开头。
  - 英文冒烟全组（9 步）一次跑通；中文全量除 supervisor-recovery（要 systemd）外分四段跑通。跑全量时发现 X2 加「设置 › Lark」后 `settings-shell`、`capabilities-page` 两步里写死的设置导航顺序没跟上（缺 `lark`），一并改了。
- 官方 gate-c（Lima 虚拟机、systemd 安装的服务）2026-10-18 主线程在总分支 24a0d8d 上跑通：中文全量 23 步、英文冒烟 9 步；lark-board 里真实 Codex 第一次 @ 后约 35 秒提出两条提案。真实 Lark 上的端到端仍按「五、测试策略」最后一项人工实测。


### 12.9 2026-10-18 整体复核后以代码为准的修正

整体复核（main..feat/lark-board）列出的文档与实现差异，按代码修正如下（需求文档相应条目已同步）：

- **K18 退出与换账号的实际做法**：退出时先等进行中的续期结束，删除本机登录会话后再撤销最新的 refresh token（撤销失败告知「已在本机退出」）；换账号只有换成**不同**账号时才撤销旧授权，同一账号重新登录不撤销（避免 Lark 按账号 + 应用把新授权一并作废）。
- **K19「只请求已开通的权限重试」未实现**：要先在真实 Lark 上确认「请求了未开通的权限」会不会让整个登录失败；X2 计划的实测（最小权限集合、续期后 refresh token 有效期是否重新计算）尚未做，需求 4.1「至少每 7 天用一次就一直有效」待证实。
- **K13 补充**：工具在开会话时定下，看板接入之前开的会话不带 Lark 工具；并行试做与评审会话不带三个写工具。
- **需求 11.2 站点 / 租户**：站点不一致给「去设置」；租户不一致不单独检测，按「没有这张表的权限」处理；「换个账号」只在设置 › Lark。
- **提醒点**：讨论里有人 @ 了你的 Agent 而你打不开那一行时也亮。
- **会话的入口**：会话头部「LK-n 标题 · Lark」打开右栏「需求」页签；会话列表、我的工作里点它进入会话（不直接跳行详情）。
- **DTO 补记**：`SessionListItemDto.externalItem` 另带 `baseToken`、`tableId`；`WorkbenchSessionDto.externalItem`（我的工作，用本机快照）；改动提案的决定请求体为 `{ decision, larkUser?, result? }`，创建与决定都推房间事件 `room.change_proposal`。
- **讨论任务的「提醒 X 登录」**：24 小时内的任务卡上，所有者以外的任何成员都能点。
- **概览**：没有新增统计，需求 4.10 改为「不变」。
- **线框**：「已挂 N 个讨论、M 个会话」只在换表 / 断开的确认框里；提案卡「已写入 · 在 Lark 打开」只在讨论所属的那一行上显示。

### 12.10 2026-10-18 真实的表上核对 SuDuo 的 Lark 看板（只读）

用户接入真实的表后，以应用身份直接读 Lark 接口（字段、按视图的 records/search、视图）与本机看板接口、全部行的详情逐行比对（脚本与数据只在本机临时目录，不进仓库）：

- **一致**：行数与行 id、整体顺序、分列（顺序与选项一致、每列条数与列内顺序）、标题、优先级、负责人、标签（多个字段拼接的值与顺序）、分段文字全文（含换行）、超链接（地址与显示文字）、日期的时间点、选项颜色序号。
- **改了的**：
  - 列头原先把颜色序号按 10 取余套到状态色上，与 Lark 对不上（「已上线」显示成红、「故障」显示成绿）。Lark 没有公开色板，按用户在 Lark 里的截图取色，对上序号 0、10、11、12、13、15、17、18、20、32，推出「每 11 个一行、5 行、每行最后一个是灰，第 1 行起色相依次为红橙黄青柠绿青天蓝蓝靛紫灰、越往下越深」（`web/src/features/lark/board/lark-colors.ts`，没对过的序号是推断的）；令牌在 `tokens.css`「Lark 选项颜色」，亮暗两套、过 AA（Lark 自己的深灰配白字只有 3.0:1，SuDuo 用深一档的灰）。列名、优先级、模块 / 标签、速览与详情、筛选菜单都用这套颜色；徽标形状保持 SuDuo 的。
  - 负责人对应文本字段时，卡片原先画名字首字头像；改为按字段类型区分（`LarkBoardDto.assigneeKind`、`LarkRecordDto.assigneeKind`），文本原样显示。
  - 日期带上 Lark 字段的显示格式（`LarkFieldDto.dateFormat`、`LarkCellDto.format`），界面按它显示（旧表的行、接入预览）。
- **按设计不同**：现在这张表的行详情只显示对应上的字段（需求 4.4），没对应的字段（例如修改时间）不显示；Lark 的接口不返回看板视图的卡片设置（view 的 property 为空），SuDuo 的卡片用固定版式。

---

## 变更记录

| 日期 | 内容 |
|---|---|
| 2026-10-17 | 初稿：K1 锚点另建表；K3 推荐 SuDuo 自带 Lark 工具（待用户确认）；X1–X6 分片 |
| 2026-10-17 | 按独立复核修订：K7 决定只追加；新增 K9–K14；本机会话绑定改为新表；接口与文件清单补全；证据去敏 |
| 2026-10-17 | 按第二次独立复核修订：代次号与退出等待续期（K18）、工具与登录状态解耦（K13、K22）、需要重新登录只认续期端点三个错误码（K17）、多进程共用数据目录、登录态与进行中分开、只改 Secret 不退出、登录会话单独成文件（K20）、讨论任务分开所有者与点按者（K21）、未登录可以仍然开工、退路方案的代价写清、日志脱敏、证据去敏 |
| 2026-10-18 | 整体复核：按代码修正文档差异（12.9）；官方 gate-c 虚拟机中文全量 23 步、英文冒烟 9 步通过 |
| 2026-10-18 | 真实的表上核对（12.10）：选项颜色按 Lark 色板校准、负责人区分人员 / 文本字段、日期按 Lark 的显示格式 |
| 2026-10-17 | 用户确认 K3 / K11 / K12，选定成员本人登录：新增 K15–K19、4.0 Lark 账号流程与连接状态、本机登录接口与存储；设备授权码实测（12.5）；分片改为 X1–X7（新增 X2 Lark 账号） |
| 2026-10-17 | X3：补 12.6（多维表格接口字段与错误码按文档核对）；本机看板接口另加开发用的 `SUDUO_LARK_DEV_ENDPOINT`（只认 loopback，界面验证时指到假 Lark） |
| 2026-10-17 | X4：补 12.7（写接口、文档接口按文档核对）；外部条目会话同时记所属项目（`v2_project_session_refs`），toolContext 先认外部条目；Lark 工具的看板配置在工具里按项目缓存 30 秒（没放进同步的 toolContext） |
| 2026-10-17 | X5 独立复核：讨论里读这一行前在所有者本机核对范围（本项目接着的或接过的表，`GET external-board` 另带 `knownTables`），不在范围里不读、任务卡写「不在本项目接入的表里」；续接的话题把这一次重新读到的需求卡放在回合输入前面；外部条目列表的讨论数改为 `counts=1` 才算；讨论头部补 4.11 的「这一行来自之前接的表」「这个项目已不再接 Lark 看板」 |
| 2026-10-17 | X5：019 另加 `agent_runs.context_code / context_params`（任务卡的读取说明，K21）；`RoomDto.externalItem` 带这一行在外部的位置；外部讨论任务会话的那一行（base / table / record）记在本机内存里（`room_task_sessions` 只记外部条目 id，toolContext 是同步的）；讨论里的 `suduo_lark_doc_read` 先以所有者身份读这一行、链接对得上才读（K12）；所有者那边的提醒放在 `LarkConnectionDto.roomTaskNotice`（只在内存） |
| 2026-10-17 | X6：020 另加 `room_messages.system_kind / system_params`（系统消息类型 + 参数，不计未读）与 `GET /v2/change-proposals/:id`；房间事件加 `room.change_proposal`；决定的 `result` 多一个 `field`；提案只给本项目现在接入的那张表提与执行（同会话里的写工具；所属那一行来自之前接的表时说明），点按者本机执行前同样核对；任务会话的「正在执行的那次任务」由房间模块在内存里给出（改动提案挂在它上面）；外部条目的 SuDuo 动态里，确认写入与来源是这条提案的写入记录只显示前者。独立复核后：提案改的不是讨论所属的那一行时，所有者只核对字段与取值、不读那一行（ADR-0022 读的例外只到「这一行」），提案标未校验；卡片按真正会写进去的取值显示，删除与改别的行以看的人本人的身份读这一行当前的标题（确认框也用它）；字段 id 现在的名字与提案里的名字对不上、表里又另有同名字段时说明并记为失败、不写；写之前就失败的记「没有写入」，不说「结果未确认」 |
| 2026-10-17 | X7：gate-c 加 `lark-board` 步骤（假 Lark + 假云端的外部看板、Agent 任务与改动提案，真实 Codex 提提案；中文全量与英文冒烟共用），`settings-shell`、`capabilities-page` 的设置导航顺序补上 Lark，补 12.8；「五、测试策略」逐项核对并写明覆盖的测试；CHANGELOG「未发布」、中英 README 与客户端说明加 Lark 看板 |
