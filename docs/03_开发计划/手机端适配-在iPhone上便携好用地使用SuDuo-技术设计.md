---
id: suduo-mobile-design-001
title: 手机端适配 技术设计
doc_type: technical_design
status: delivering
created: 2026-12-03
---

# 手机端适配 技术设计

> 对应需求：[手机端适配](../02_需求设计/手机端适配-在iPhone上便携好用地使用SuDuo-需求.md) ｜ 原型：`.suduo/out/mobile/prototype/`（截图编号见各节）｜ 前置：[远程访问 技术设计](远程访问-经自己的Cloudflare隧道在其他设备上用SuDuo-技术设计.md) ｜ 最后更新：2026-12-03
>
> 用户 2026-12-03「整体还行，你来全权推进」：本文由 Claude 定稿后直接按第九节分片实施，实施中与本文不符处回填第十二节。

---

## 一、现状与接入点

以下路径都在 `client/` 下（基于 `plan/remote-access`）。

| 现有 | 位置 | 本需求怎么用 |
|---|---|---|
| 断点散在各处：1599 收侧栏、1280 检查面板浮层、1440 速览、639 讨论悬浮窗；`use-breakpoint.ts` 前三个导出没人用 | `web/src/ui/use-breakpoint.ts`、`app/shell/AppShell.tsx:157`、`features/rooms/window/store.ts:21` | 新增统一的布局档位（2.1），手机档的改动都挂在它下面；清掉死代码 |
| 外壳：`h-dvh`，侧栏 240 / 56（收起偏好在 localStorage），main 里 ConnectionBanner、UpdateBanner、Outlet | `app/shell/AppShell.tsx:119-151`、`Sidebar.tsx:173-180` | 手机档换成「顶栏 + 抽屉」外壳（2.2） |
| 基础组件有 dialog、dropdown-menu、popover、sheet（只有左右）、command；没有底部抽屉 | `web/src/components/ui/` | 引入 `vaul`，新增底部面板与自适应弹窗 / 菜单（2.3） |
| Toast 用 sonner，固定右下角、宽 360 | `ui/message.tsx:34`、`components/ui/toaster.tsx:19,27` | 手机上放顶部、整宽（2.5） |
| ⌘K 命令面板是对话框，状态在模块级 store | `app/shell/CommandPalette.tsx:93`、`shell-actions.ts:52` | 抽出搜索主体，手机上做成全屏搜索页（2.7） |
| 会话页：SessionHeader + PanelGroup（对话最小 420、检查面板 400）；检查面板开合和标签存 localStorage，文件查看器是组件状态 | `app/SessionRuntime.tsx:330,527,1668,1759-2037` | 手机上单栏；检查面板与文件查看器进 URL（2.6、三） |
| 审批坞：卡片 max-w 760，⏎ / Esc 直接决定；卡片类型在同一文件和 OpsToolCallCard | `features/sessions/ApprovalDock.tsx:103-290` | 手机形态（三） |
| 「我的工作」：`GET /api/v2/my/workbench` 只聚合本机会话的待批准、失败、待评审、目录失效；前端再补评论、漂移、停滞 | `server/.../my-workbench-service.ts:109,232-300`、`web/src/features/my-work/` | 「需要我」改由服务端统一汇总（七），列表卡片加直接处理（六） |
| 浏览器通知只对当前打开的会话、标签页在后台时；点了只聚焦 | `features/sessions/attention.ts` | 推送另起（七）；这里保留不动 |
| 事件：所有 ledger 写入经 `EventBroker.subscribeAll`；房间事件经 `RemoteEventsHub`（SSE 事件名 `room`，`room.message` 带 mentions，`room.change_proposal`） | `server/src/application/event-broker.ts:28`、`remote-events-hub.ts:57,106` | 「需要我」汇总与推送的事件源（七） |
| 本机服务自己的 fetch 不走代理；Lark 有 undici ProxyAgent | `infrastructure/lark/proxy-dispatcher.ts:42` | 泛化成通用的代理 fetch，推送用它（七） |
| 静态文件：`/*` 只放行 `assets/` 与 `favicon.svg`，其余回 index.html；媒体类型没有 webmanifest、png；CSP 同源文件不用放开 | `server/src/infrastructure/http/http-server.ts:933-976,1814-1853` | 放行清单、类型与 sw.js 的缓存头（2.9） |
| 远程设备存储 `secrets/remote-devices.json`，加载时丢弃不认识的字段；有撤销通知 | `server/src/application/remote-access/remote-devices.ts` | 短配对码（2.10）；推送订阅单独存文件、跟随撤销删除（七） |
| web 测试用 `vi.stubGlobal("matchMedia", …)`；gate-c 只有 1440×900 / 1280×800 | `web/test/room-quick-access.test.tsx:148`、`server/test/gate-c/visual-baseline.ts:21-26` | 手机档测试同法；视觉对照用主理的截图脚本（十） |

---

## 二、M0 基础

### 2.1 布局档位

新文件 `web/src/ui/layout-tier.ts`：

```ts
export type LayoutTier = "phone" | "tablet" | "desktop";
export const PHONE_QUERY = "(max-width: 767px)";
export const DESKTOP_QUERY = "(min-width: 1280px)";
export function useLayoutTier(): LayoutTier;   // useSyncExternalStore + matchMedia，跟随变化
export function isPhone(): boolean;            // 非 React 处用
```

- CSS 用 Tailwind 自带的 `max-md:`（< 768）写手机样式，`xl:`（≥ 1280）是电脑；不新造断点名。
- 现有 1280 / 1440 / 1599 等断点照旧管平板与电脑；手机档的行为一律由 `useLayoutTier() === "phone"` 或 `max-md:` 触发，**电脑上的代码路径不变**。
- 删掉 `use-breakpoint.ts` 里没人用的三个导出。

### 2.2 手机外壳

`AppShell` 在手机档渲染 `MobileShell`（新文件 `app/shell/mobile/`）：

| 组件 | 说明 |
|---|---|
| `MobileTopBar` | 高 44 + `env(safe-area-inset-top)`。左：☰ 或「‹ 返回」；中：标题（点一下滚回顶部）；右：页面主操作（最多一个）、「需要我」铃铛（数字来自七的汇总接口）、搜索 |
| `NavDrawer` | vaul 抽屉，从左滑出、宽 85%；内容复用 `Sidebar` 的展开形态（项目切换、导航带数字、运行、设置、账号） |
| `usePageChrome({ title, back, primaryAction, menu })` | 页面向顶栏登记自己的标题、返回目标、主操作和「⋯」菜单；不登记时按路由给默认标题 |

- 侧栏的图标栏在手机档不渲染；ConnectionBanner 照常在顶栏下。
- 讨论悬浮窗在手机档本来就关（< 640），保持。

### 2.3 底部面板与自适应弹窗 / 菜单

- 新增依赖 `vaul`（MIT，只依赖已有的 `@radix-ui/react-dialog`）。
- `components/ui/bottom-sheet.tsx`：带拖拽把手、底部安全区、最大高度 90dvh、内容可滚动；`size="full"` 时撑满（用于项目设置、新建需求这类大表单）。
- `components/ui/adaptive-dialog.tsx`：与现有 `dialog.tsx` 同名同参的一组导出（`AdaptiveDialog`、`…Content`、`…Header`、`…Title`、`…Description`、`…Footer`）。电脑 / 平板渲染 Radix Dialog，手机渲染底部面板。
- `components/ui/adaptive-menu.tsx`：与 `dropdown-menu.tsx` 同名同参（Root、Trigger、Content、Item、Separator、Label、Sub）。手机上 Content 渲染成底部面板里的大行列表（每行 ≥ 48pt），Sub 变成面板内的下一级（带返回）。
- **迁移方式**：M0 只迁外壳与通用组件里的弹窗和菜单；各功能片（M1–M4）把自己目录里的 `dialog` / `dropdown-menu` 引用换成 adaptive 版本。电脑上渲染结果不变，所以可以分批换。
- 长按：`web/src/ui/use-long-press.ts`（按住 500ms、移动超过 8px 取消、触发时轻震 `navigator.vibrate?.(10)`），只在手机 / 触屏档启用，触发后打开该行的 AdaptiveMenu。

### 2.4 视口、安全区、键盘

- `index.html` 的 viewport 改为 `width=device-width, initial-scale=1, viewport-fit=cover`。
- `tokens.css` 加 `--safe-top/right/bottom/left: env(safe-area-inset-*)`；顶栏、底部操作栏、底部面板用它们留白。
- `web/src/ui/use-visual-viewport.ts`：监听 `visualViewport` 的 resize / scroll，把键盘占用高度写进 `--keyboard-inset`，并导出 `useKeyboardOpen()`。输入框、底部操作栏用 `bottom: var(--keyboard-inset)` 贴着键盘。
- 手机档 `body` 设 `overscroll-behavior: none`，防止下拉整页回弹带走输入框。

### 2.5 Toast 与提示

`toaster.tsx`：手机档 `position="top-center"`、宽 `calc(100vw - 24px)`、偏移顶部安全区；最多 2 条。

### 2.6 路由与返回

- **只在手机档**把这些状态放进 URL（电脑档读写方式不变）：会话检查面板 `?panel=changes|files|requirement|env|members`，文件查看器 `&file=<路径>&view=diff|preview`，需求描述编辑 `?edit=description`。
- 新增 `web/src/app/mobile-nav.ts`：`backTargetOf(location)` 按路由给出上一级（会话 → 会话列表、检查面板 → 会话、文件 → 检查面板、需求详情 → 需求列表、房间 → 讨论列表、话题 / 运行详情 → 房间、设置分组 → 设置列表）。「‹ 返回」优先 `history.back()`（应用内有上一页时），否则跳到上一级。
- 手机档 `/settings` 显示分组列表页（电脑档仍跳到默认分组）。

### 2.7 全局搜索

把 `CommandPalette` 的数据与结果列表抽成 `CommandSearchPanel`。电脑上仍放在 ⌘K 对话框里；手机上是全屏路由 `/search`（顶栏搜索按钮进入），结果分组：需求、会话、讨论、跳转、命令。

### 2.8 连接状态

- `navigator.onLine === false`：顶部细条「网络已断开」。
- 远程访问下（`isRemote()`）请求失败且响应是 Cloudflare 的源站不可达（502 / 503 / 504 / 520–530，响应不是 SuDuo 的 JSON），判为「Mac 上的 SuDuo 连不上」：整页 `RemoteHostUnavailablePage`（原型 26），「重试」每次请求 `/healthz`，通了自动恢复。入口在 `web/src/api/connectivity.ts`。
- 未配对页沿用远程访问的 `RemotePairingRequiredPage`，加「输入配对码」入口（2.10）。

### 2.9 添加到主屏幕

- `web/public/manifest.webmanifest`：`name` 速舵 SuDuo、`short_name` SuDuo、`start_url` `/my`、`display` standalone、`background_color` / `theme_color` 取亮色 tokens、图标 192 / 512（含 maskable）。
- 图标：`web/scripts/generate-icons.mjs` 用现有 favicon.svg 经 Playwright 栅格化出 180（apple-touch-icon）/ 192 / 512 的 PNG，产物提交进 `web/public/icons/`。
- `index.html` 加 manifest、apple-touch-icon、`apple-mobile-web-app-capable`、`apple-mobile-web-app-status-bar-style=black-translucent`、亮 / 暗两条 `theme-color`。
- 服务端 `http-server.ts` 的 `/*`：放行 `manifest.webmanifest`、`sw.js`、`icons/*`、`apple-touch-icon.png`；媒体类型加 `.webmanifest`（`application/manifest+json`）与 `.png`；`sw.js` 带 `Cache-Control: no-cache`。这些都不要凭据（未配对也要能装到主屏幕）。
- `InstallHint`：在 iPhone / iPad 的 Safari 里、远程访问、还不是主屏幕打开（`navigator.standalone !== true` 且不匹配 `(display-mode: standalone)`）时，「我的工作」顶部显示一次（原型 01）；关闭后记 localStorage。

### 2.10 ~~短配对码~~（2026-12-03 取消）

改由远程访问的「访问密钥登录」解决主屏幕 App 的登录（见远程访问技术设计第十一节）。手机档的未配对页就是密钥登录页。

---

## 三、M1 会话

| 位置 | 手机档的做法 | 原型 |
|---|---|---|
| `SessionsPage` | `/sessions` 只显示列表（全宽）；`/sessions/:id` 只显示会话页 | 05、08 |
| `SessionList` | 行尾「…」常显；长按打开同一菜单（AdaptiveMenu）；左滑露出「置顶」「归档」（指针事件 + translateX，阈值 64px，松手吸附）；筛选是可横向滑动的标签；来源、成员筛选与搜索收进搜索页 | 05–07 |
| 新建会话 | 「＋」打开底部面板，复用现有新建会话的内容 | — |
| 会话头 | `MobileSessionHeader`：返回、两行标题（标题 + Agent · 需求）、状态点、「⋯」（原会话头的全部操作）、检查面板按钮；点标题弹会话信息面板 | 08 |
| 时间线 | 步骤组默认收起；代码块 / 命令输出 `overflow-x:auto` 并带复制；不在底部时出现「↓ 回到最新」；选中文字后底部浮出「引用到输入框」「分享到讨论」；委派卡、评审卡只放 1–2 个主按钮，其余进「更多」 | 08 |
| 审批坞 | 固定在输入框上方；标题说清要做什么、关键内容（命令 / 路径 / 参数摘要）、可展开；「拒绝」「批准」高 44；危险操作（完全访问、运维、生产）批准用危险样式并二次确认；多个时显示 1/N；键盘弹起（`useKeyboardOpen`）时缩成一行「⚠ 有 N 个待批准，点开处理」，点它收起键盘回到完整卡片 | 08、11 |
| 输入框 | 一行：［＋］［输入框（随内容增高到 6 行）］［发送 / 停止］；下面一行「模型 · 档位 · 上下文」，点开是设置面板；「＋」面板：拍照（`capture="environment"`）、相册（`accept="image/*"`）、文件、@、/；@ 与 / 候选全宽显示在输入框上方；排队显示为输入框上方一行；草稿按会话存 localStorage | 08–10 |
| 检查面板 | `?panel=` 时全屏，顶部标签；每个标签是列表页，点进文件 / 差异（`&file=`，查看方式 `&fileView=diff\|preview\|patch`）；三个参数在会话详情路由的 `validateSearch` 里声明 | 12、13 |
| 文件与差异查看 | 手机档不加载 Monaco：新写 `MobileDiffView`（基于现有 `ui/diff.ts` 的 computeDiff，行内显示、默认换行、可切换不换行、上一处 / 下一处、行号）与 `MobileCodeView`（行号、换行开关、字号 A− / A+）；Markdown、图片、PDF、表格沿用现有；底部「下载」 | 13 |

---

## 四、M2 需求

| 位置 | 手机档的做法 | 原型 |
|---|---|---|
| `RequirementsPage` | 强制列表视图；顶部状态标签（横向滑动，带数量）代替看板列；筛选行（负责人、优先级、排序）点开是底部面板；不显示速览，点一条进详情 | 14 |
| 行操作 | 行尾「…」与长按：状态（下一级面板，原型 16）、优先级、负责人、开始会话、复制编号 | 15、16 |
| 新建需求 | AdaptiveDialog 全屏面板（标题、描述、优先级、负责人） | — |
| `RequirementDetailPage` | 单栏；属性收成一行摘要，点开底部面板逐项改（复用现有属性控件）；描述编辑 `?edit=description` 全屏编辑页（右上角「保存」）；附件区「＋」选拍照 / 相册 / 文件；底部操作栏「写评论」「开始会话」，写评论展开带 @ 与附件的输入框并贴着键盘 | 17、18 |
| Lark 看板与详情 | 同样按列表、单栏显示，只读 | — |

---

## 五、M3 讨论

| 位置 | 手机档的做法 | 原型 |
|---|---|---|
| `RoomsPage` | `/p/:pid/rooms` 房间列表（未读数、@ 标记、最后一条）；`/p/:pid/rooms/:roomId` 房间全屏 | 19、20 |
| 话题、运行详情 | `?thread=` / `?run=` 时全屏覆盖，返回回到房间 | — |
| 消息 | 消息右侧「…」常显；长按打开同一菜单（回复、发到我的会话、复制、引用）；任务状态行、改动提案卡、分享卡按钮加大 | 21 |
| 输入框 | 贴着键盘；回车换行、按钮发送（iPad 修复里已做） | 20 |
| 房间头 | 成员、共享 Agent、改名、归档收进「⋯」 | — |

---

## 六、M4 其余页面

| 页面 | 手机档的做法 | 原型 |
|---|---|---|
| 我的工作 | 单列卡片，按紧急程度排；卡片上直接处理（批准 / 拒绝只对需求 R12 允许的审批：运行命令、项目内文件改动；其余是「去处理」进会话）；右侧辅助列排到下面默认收起；下拉刷新 | 01 |
| 概览 | 单栏卡片、图表自适应；范围切换放顶部 | — |
| 试做 | 版本用顶部标签切换；「采用这一版」放底部操作栏 | — |
| 设置 | `/settings` 分组列表 → 分组页；表单整宽；未保存时底部「保存」栏 | 22、23 |
| 项目设置 | AdaptiveDialog 全屏：第一级页签列表 → 各页 | — |
| 首启向导 | 能用；关联代码目录一步提示「建议在 Mac 上完成」 | — |

R12 的判定：审批的 `ApprovalKind`（`contracts/src/api.ts:521`）为命令，或文件改动且所有路径在会话工作目录内，且会话权限档位不是完全访问、不是运维 / 生产相关工具，才允许在列表里直接批准；服务端汇总项里带 `directAction: "approve" | null`，前端只按它显示按钮。

---

## 七、M5 「需要我」汇总与推送

### 7.1 服务端汇总 `AttentionService`

新文件 `server/src/application/attention/attention-service.ts`：

- 订阅 `EventBroker.subscribeAll`（本机会话事件）与 `RemoteEventsHub.subscribe`（房间事件），在内存里维护当前「需要我」的项；启动时从现有数据恢复（待审批、失败回合、待验收委派、已提交评审）。

| 项 | 出现 | 消失 |
|---|---|---|
| 待批准 | `approval.requested` | `approval.resolved` |
| 回合失败 | `turn.completed` 且失败、`turn.start-failed` | 该会话开始新回合 |
| 委派待验收 | `delegation.updated` 到「已交回、待下结论」 | 下了结论 |
| 评审意见待处理 | `review.updated` 到 submitted | 处理完 |
| 讨论里 @ 我 | `room.message` 的 mentions 含当前登录用户（用户 id 取本机保存的需求服务会话） | 该房间已读到这条之后 |
| 改动提案待确认 | `room.change_proposal` 状态 pending，且我是提案所在房间的成员、不是发起人 | 提案确认或放弃 |

- 接口 `GET /api/v1/attention` → `{ items, count }`；每项带 `id`、`kind`、`title`、`summary`、`url`（深链）、`createdAt`、`directAction`。
- 「我的工作」的「需要你处理」改用它（再并上前端已有的评论、漂移、停滞）；顶栏铃铛、App 图标角标、推送共用它。

### 7.2 推送发送 `PushService`

- **不引入 web-push 包**（MPL-2.0，与本项目的 PolyForm 授权需另行处理）。新文件 `server/src/application/push/web-push.ts` 用 `node:crypto` 自己实现：
  - VAPID：P-256 密钥对，ES256 签 JWT（`aud` = 推送服务的 origin，`exp` 12 小时，`sub` = `mailto:noreply@suduo.dev`）；
  - 内容加密：RFC 8291 / RFC 8188 的 aes128gcm（ECDH P-256 + HKDF + AES-128-GCM，单记录）；
  - 用 RFC 8291 附录 A 的测试向量做单元测试。
- 发送用泛化后的代理 fetch（把 `infrastructure/lark/proxy-dispatcher.ts` 抽成 `infrastructure/http/proxy-fetch.ts`，Lark 与推送共用），跟随设置里的网络代理。
- 存储 `secrets/push.json`（`writePrivateJson`，600）：`{ vapid: { publicKey, privateKey }, subscriptions: [{ deviceId, endpoint, p256dh, auth, prefs: { events, hideContent }, createdAt, lastSuccessAt, failureCount }] }`；`local-secret-store.ts` 的临时文件正则加上 `push`。
- 订阅跟随设备：订阅 `RemoteDeviceService` 的撤销通知，设备被移除 / 清空时删除；推送服务回 404 / 410 时删除；连续失败 10 次删除。
- 推送规则（需求 R8 / R9）：
  - 只推「新出现」的项；同一会话 10 秒内的多个待批准合并成一条「有 N 个待批准」；
  - 项在发送前已消失（别的设备处理了）就不发；
  - 每台设备按自己的事件开关过滤；`hideContent` 时正文只写「有 1 件事需要你」；
  - payload：`{ title, body, url, tag, badge }`，`tag` 用会话 / 房间 id，让系统合并同一来源的通知；TTL 1 小时，待批准 `Urgency: high`。
- 接口（只认远程配对设备，本机调用回 400 说明「推送只给配对的远程设备」）：

| 端点 | 方法 | 说明 |
|---|---|---|
| `/api/v1/push/vapid-public-key` | GET | 公钥（base64url） |
| `/api/v1/push/subscription` | PUT | 登记 / 更新本设备的订阅与偏好 |
| `/api/v1/push/subscription` | DELETE | 关闭本设备推送 |
| `/api/v1/push/test` | POST | 给本设备发一条测试推送 |

### 7.3 Service Worker 与前端

- `web/public/sw.js`（不做任何缓存，不拦 fetch）：
  - `push`：`showNotification(title, { body, tag, data: { url }, icon, badge })`，并 `navigator.setAppBadge(badge)`；
  - `notificationclick`：找到已开的窗口就聚焦并跳到 `url`，没有就 `clients.openWindow(url)`。
- 注册：`main.tsx` 只在远程访问（https、`isRemote()`）时注册 `/sw.js`。
- 设置 › 通知新增「推送到这台设备」（原型 23）：
  - 不是主屏幕打开时显示「先添加到主屏幕」说明；
  - 「开启」在点击里调 `Notification.requestPermission()` → `pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })` → PUT 订阅；
  - 事件开关、锁屏不显示内容、测试推送。
- App 角标：前台时按 `/api/v1/attention` 的 count 调 `navigator.setAppBadge`。
- 顶栏铃铛数字与 `/attention` 页（原型 03）：共用一个 attention 查询（页面可见时 15 秒刷新、回到前台刷新）；`/attention` 是同一份汇总的精简列表，点开跳深链，返回到「我的工作」。
- 「我的工作」的「需要你处理」：汇总项 + 前端已有的新评论、需求变化、停滞与代码目录失效；不再用 workbench 里与汇总重复的待批准、失败、评审。

---

## 八、M6 对等验证与真机走查

2026-12-04 用户要求：「先确保移动端所有的操作、业务逻辑和 web 端一致……功能、交互、能力没有丢失，然后再确认交互流程、UI / UX 的美观、舒适、便捷」。分三步：

1. **静态对照审计**（只读）：按会话、需求、讨论、外壳与其他四个区域，以电脑形态为基准逐项列出能做的事（按钮、菜单、长按 / 右键、悬停才出现的操作、快捷键、拖放、上传、深链、实时更新），核对手机上怎么做到，标 ✅ 一样 / 🔀 入口不同 / ⚠️ 降级 / ❌ 做不到，附文件:行号；同时给出该区域应在手机上自动化跑的业务流程。产物在 `.suduo/out/mobile/parity/`。
2. **修缺口**：❌ 与中高 ⚠️ 按文件归属分片修（共用件、会话一、会话二、需求与 Lark、讨论、外壳与其他）。原则：手机入口可以不同，能做的事、看到的信息、业务结果和电脑一样。
3. **手机端 gate**：gate-c 加 `SUDUO_GATE_DEVICE=phone`。登录、建项目、关联目录与第一次开工仍在电脑尺寸上由 `v2-user-path` 完成（和真实用法一样先在 Mac 上配好），之后另开 iPhone 15 尺寸、触摸、移动端 UA 的上下文，按第 1 步的流程清单把各区域业务走一遍，断言界面与接口数据，必要时回到电脑页面核对两边结果一致；每页检查没有横向溢出。同样在 Lima 虚拟机里接真 Codex 跑。
4. **UI / UX 走查**：gate 截下手机各页各状态（浅色 / 深色），按原型与手机交互要点（拇指可达、热区、键盘遮挡、安全区、滚动、文字截断）逐页过一遍，问题再分片修。
5. **真机**：iPhone 主屏幕 App 与 Safari 各一遍，专门验推送从锁屏点开直达、角标、右滑返回、键盘弹起时的输入框与审批卡。安卓 Chrome 只做冒烟。

---

## 九、分片与分工

执行类分片派给执行 Agent（Antigravity），主理负责验收；每片在独立目录里先应用 `plan/remote-access` 的基础补丁再做。

| 波次 | 片 | 内容 | 依赖 |
|---|---|---|---|
| 1 | **M0** | 2.1–2.9：布局档位、手机外壳、底部面板与自适应弹窗 / 菜单、长按、视口与键盘、Toast、URL 与返回、全局搜索页、连接状态、添加到主屏幕（含服务端静态放行） | 无 |
| 1 | **M5a 服务端** | 7.1 汇总、7.2 推送发送与接口 | 无（与 M0 并行，只改 server） |
| 2 | **M1a** 会话 | 第三节除检查面板、文件与差异查看外的各行 | M0 |
| 2 | **M1b** 检查面板 | 第三节「检查面板」「文件与差异查看」两行 | M0 |
| 2 | **M2** 需求 | 第四节 | M0 |
| 2 | **M3** 讨论 | 第五节 | M0 |
| 2 | **M5b 前端** | 7.3、「我的工作」接汇总接口、顶栏铃铛数字与 `/attention` 页 | M0、M5a |
| 3 | **M4** 其余 | 第六节 | M0、M5a |
| 3 | **M6** | 真机走查与打磨 | 全部 |

第 2 波各片各改各的功能目录；共用组件只在 M0 里改，避免冲突。会话一片太大，拆成 M1a / M1b 并行：两片都要改 `app/SessionRuntime.tsx`，约定 M1b 只动渲染检查面板与文件查看的那一段，M1a 不碰那一段。「需要我」页与铃铛数字同一份数据，从 M4 挪到 M5b。

---

## 十、测试与验收

- **单元 / 组件测试**：手机档用 `vi.stubGlobal("matchMedia", …)` 让 `PHONE_QUERY` 命中；每片覆盖本片的形态切换与交互（长按、左滑、底部面板、URL 参数、键盘状态等）。电脑档现有测试全部照过。
- **推送**：web-push 加密与签名用 RFC 测试向量；发送用假的推送服务（本机 http 服务）验证请求头与加密体；去重合并、撤销删除、404 / 410 删除各有测试。
- **视觉对照**：主理用工作树构建的测试服务（真实数据）按 iPhone 15 尺寸截图，与原型同编号画面对照，差异列进验收结论。
- **电脑不变**：每片跑 `pnpm typecheck` / `pnpm lint` / 各端测试 / `pnpm testid:check`；全部合完后在虚拟机跑一次 gate-c 全量。

---

## 十一、风险与取舍

| 项 | 取舍 |
|---|---|
| 引入 `vaul` | 底部抽屉的手势、惯性、键盘处理自己写成本高；vaul 基于已有的 Radix Dialog，MIT |
| 推送不用 web-push 包 | 规避 MPL-2.0；协议部分有 RFC 测试向量，自写可控 |
| 手机档不用 Monaco | Monaco 在 iOS 上选择、滚动体验差且体积大；手机上只读查看用轻量组件 |
| URL 参数只在手机档读写 | 电脑上的行为（localStorage 记住面板开合）不变；代价是两套状态来源，集中在 `mobile-nav.ts` 与 SessionRuntime 一处 |
| 「需要我」汇总放服务端 | 推送、角标、铃铛要同一个口径；前端各自计算会对不上 |
| 推送依赖 Mac 醒着 | 需求已接受；设置页写明 |
| @ 我需要知道「我是谁」 | 取本机保存的需求服务登录会话里的用户 id；没登录时不推 @ |

---

## 十二、实施记录

（各片完成后回填：与设计的出入、验证、没验证的。）

| 片 | 提交 | 与设计的出入 | 验证 |
|---|---|---|---|
| M5a 服务端 | `8dc4bd32` | 推送订阅端点在生产只收 https（本机 http 只给测试用）；R12 直接批准的判定集中在 `evaluateApprovalDirectAction` | 加密与签名过 RFC 8291 附录 A 测试向量；假推送服务验请求头与密文；去重合并、设备撤销、404 / 410 删除各有测试 |
| M0 基础 | `81439415` | 2.10 短配对码取消，改为访问密钥登录（见远程访问技术设计第十一节） | typecheck / lint 0；contracts 22、server 1967、web 1738、desktop 56；testid 1473 对；真实数据 iPhone 15 尺寸截图核对我的工作、设置列表、远程登录页与原型一致，电脑会话页不变 |
| 第 2 波（M1a、M1b、M2、M3、M5b） | `57e6915d` | ① 检查面板的查看方式参数叫 `fileView`（叫 `view` 会和需求页的看板 / 列表参数在路由合并类型里撞名）；② SessionRuntime 沿用本文件「页面内跳转直接写 history」的惯例（它不依赖路由、单测多数没有路由环境），推入新条目时路由序号加一，返回判断才对；③ 需求详情路由声明 `edit` 参数，退出描述编辑走「应用内有上一页就后退」；④ 审批坞手机形态的「更多选择」菜单复用电脑形态的 `CHOICE_TEST_ID`，动态 testid 断言 14 → 15；⑤ 「需要我」页从 M4 挪到 M5b；⑥ sw.js 的兜底通知文案写死中文（Service Worker 拿不到界面语言） | typecheck / lint 0；web 1808、server 1967、contracts 22、desktop 56；testid 1647 对；真实数据 iPhone 15 尺寸截图核对需求列表与详情、讨论列表与房间、「需要我」、设置 › 通知，电脑端需求与讨论页不变。**没验证**：测试库里没有会话，会话页与检查面板只核对了执行方用假数据截的图；推送没有在真机上收过，留给 M6 |
| 第 3 波（M4a、M4b） | `e6b29d50`、`12ec8703` | ① M4 拆成两片并行：M4a（我的工作与「需要我」卡片直接处理、概览、试做）、M4b（设置分组页、项目设置、首启向导）；② 直接处理抽成 `features/attention/direct-approval.tsx`，「我的工作」与 `/attention` 共用，电脑上也有这两个按钮（R12 本来就不限设备）；③ 验收时调整手机卡片：徽标写种类（停滞较久、新评论等），标题不再重复种类前缀，「去处理」类按钮改次要样式，实心主色只留给「批准」 | typecheck / lint 0；web 1828、server 1967（`workspace.test.ts` 的文件监听防抖用例高负载下偶发失败，单独重跑通过）、contracts 22、desktop 56；testid 1671 对；真实数据 iPhone 15 尺寸截图核对我的工作、概览、设置 › 代理与 AI Agent，电脑端我的工作不变。**没验证**：真机上的卡片直接批准（测试库里没有待批准的审批） |
| 合并前评审与修复 | `62f5bf1c`、`2ac3fcf9`、`45c1b309` | 只读评审（委派 4d102465）查出 4 条高严重度：命令类审批无条件直接批准、路径只做字面比较（符号链接 / `~` 可绕过）、审批档缺失时默认放行、通知跳转可被 `/\evil.com` 绕到外站；已全部修掉。R12 判定现为：审批档白名单（ask / auto / readonly），工作目录、cwd 与涉及路径按真实路径都在工作目录内，`~` 开头与带 `..` 段的路径、带额外权限 / 网络审批 / 目录授权的请求一律进会话。推送：锁屏隐私时 tag、url 也脱敏；端点拒绝账号密码、IP 字面量与 localhost；只有 404 / 410 删订阅（网络错误、5xx 只记次数，去掉「连续 10 次失败删除」）；启动时清掉设备已不存在的订阅。gate-c 两处断言随功能更新：「我的工作」待批准卡片改为在卡片上直接拒绝真 Codex 的命令审批（R12 端到端），设置导航多了「远程访问」 | gate-c 全量（Lima 虚拟机）通过；web 1833、server 1970（`workspace.test.ts` 防抖用例偶发，与本分支无关）、contracts 22、desktop 56 |
| M6 对等审计与修缺口（F1–F6） | `ab046845`、`5d600ba1`、`3eaa13c2`、`9dd1aca7`、`ba48c489`、`d42a4b28` | 四份只读审计（会话、需求、讨论、外壳与其他，`.suduo/out/mobile/parity/`）列出的 ❌ 与中高 ⚠️ 按区域分六片修。原计划派给执行 Agent（agy），对方额度用完，六片都由主理自己做。要点：① 共用件——手机菜单一律模态、菜单项支持 `asChild`、面板里再开面板走 vaul `NestedRoot` 且层级逐层加 10（`components/ui/sheet-layer.ts`）、目录选择器每行有「进入」、触屏点选区浮条不先消失、协作类弹窗与 Lark 登录改自适应弹窗、项目切换器在抽屉里改内联列表；② 会话——运行中也能发（入队）与撤回上一条、新建会话直接走开工流程（去掉手机专用的新建面板）、审批与运维卡「本会话都同意」手机上也有、会话设置面板补模型读取失败与「去设置」；③ 检查面板 / 成员 / 验收——群会话默认打开成员页、验收面板手机分「文件 / 改动 / 结论」三页；④ 需求与 Lark——页内搜索、`?peek=` / `?lark=` 深链换成详情页、列表行带附件数评论数与更新时间；⑤ 讨论——长按正文留给系统选字、@ 候选有关闭键、待处理共享申请写在副标题与菜单里、运行详情只留一处返回且深链返回话题、Lark 改动对比竖排、相册可选视频；⑥ 外壳与其他——「我的工作」顶栏刷新、`/search` 讨论按 @ 我 > 未读排序、原地命令执行完离开搜索页、画像条目操作收进「⋯」、运维账号次数触屏直接显示。没新增业务能力，电脑与平板不变 | 每片 typecheck / lint 0；web 1864 条全过（合并前评审时 1833）；gate-c 单测 40；testid 1701 对（动态 15 不变） |
| M6 手机端 gate 与 UI 走查 | `18d80d5c`、`a113bcf3` | gate-c 加 `SUDUO_GATE_DEVICE=phone`：`v2-user-path` 在电脑尺寸上准备，之后 iPhone 15 上下文全程触摸点按走 `phone-shell`（抽屉导航、搜索、「需要我」）、`phone-requirements`（搜索、详情、属性面板改状态、评论，回电脑核对状态与评论）、`phone-rooms`（发消息、@ 候选、话题回复、成员与共享 Agent 面板，假云端与电脑都核对）、`phone-sessions`（skill 候选点选、真 Codex 审批卡在手机上批准、会话信息与检查面板，电脑核对）、`phone-settings`（未保存拦截继续编辑 / 放弃、外观、Agent 子页签）、`phone-visual`（11 个主要页面浅色 / 深色各一张）；每页查横向溢出，主要按钮查 44×44。走查按截图改了：需求列表行把更新时间并到第二行、没有附件评论时不多占一行；评论发表后滚到新评论；搜索页触屏不显示默认选中底色；全局关掉浏览器点按高亮（安卓 Chrome 是浅蓝色块）；截图前等面板动画走完 | 手机 gate 7 步在 Lima 虚拟机接真 Codex 通过；截图在 `.suduo/out/mobile/gate-phone/`。**没验证**：真机（iPhone 主屏幕 App 与 Safari、推送从锁屏点开、右滑返回、键盘弹起）仍待用户走查 |
