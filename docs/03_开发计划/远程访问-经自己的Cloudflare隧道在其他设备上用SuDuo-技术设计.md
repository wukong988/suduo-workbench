---
id: suduo-remote-access-design-001
title: 远程访问 技术设计
doc_type: technical_design
status: delivering
created: 2026-12-01
---

# 远程访问 技术设计

> 对应需求：[远程访问](../02_需求设计/远程访问-经自己的Cloudflare隧道在其他设备上用SuDuo-需求.md) ｜ 决策：[ADR-0034](../06_决策记录/ADR-0034-远程访问经用户自己的Cloudflare隧道-守卫只多认该域名-远程只认扫码配对的设备.md)、[ADR-0026](../06_决策记录/ADR-0026-讨论里的任务读不到SuDuo数据目录-本机接口凭口令访问.md) ｜ 最后更新：2026-12-01
>
> 现状按 2026-12-01 的 main（a6cbd9a）核对。第八节「动手前的实测」里标了「待测」的几项，测完回填；结论和本文不符时以实测为准，改本文。

---

## 一、现状与接入点

以下路径都在 `client/` 下。

| 现有 | 位置 | 这次怎么用 |
|---|---|---|
| 本机守卫：Host 只认本机地址；写请求 Origin 必须是本机且与 Host 一致 | `server/src/infrastructure/http/loopback-guard.ts:7-64` | 多认一个隧道域名，并给请求打上「远程」标记（3.1） |
| 总入口：`/mcp` 跳过 → 守卫 → `/api/*` 与 `/doctor` 验口令 | `server/src/infrastructure/http/http-server.ts:282-295`、`requiresLocalAuth` `:1737` | 远程请求改验设备凭据（3.2） |
| 口令、启动码、会话 Cookie（`HttpOnly; SameSite=Strict`，名字带端口） | `server/src/infrastructure/http/local-auth.ts`、`contracts/src/local-auth.ts` | 本机规则不动；远程另起一套设备凭据 |
| `requestPort` 从 Host 取端口，取不到当 `80` | `http-server.ts:1745` | 远程请求不走它 |
| 页面 CSP：`img-src 'self' data:` | `http-server.ts:1826` | 不改；回答里的本机图片改走同源接口（5.4） |
| 起停钩子：`onListen` 拿实际端口，`close()` 收尾 | `server/src/server-application.ts:1565`、`:1595-1627` | 起停 cloudflared |
| 子进程退避重启：250ms 起翻倍、有上限 | `server/src/application/runtime-consumer.ts:32-119` | cloudflared 意外退出后重启（R10） |
| 子进程成组、先 SIGTERM 再 SIGKILL、进程退出兜底 | `server/src/application/capabilities/upstream-mcp-pool.ts:422`、`:684-692` | 同样的收尾方式 |
| 找可执行文件：PATH、`/opt/homebrew/bin`、`/usr/local/bin` | `server/src/application/agents/resolver.ts:19`、`:74` | 找 cloudflared；另加「手动填路径」（2.2） |
| `secrets/` 读写：目录 700、文件 600、临时文件改名；讨论任务读不到 | `infrastructure/requirements-v2/local-json-store.ts:32`、`application/secrets/local-secret-store.ts`、`server-application.ts:341` | 登录证书、隧道凭据、设备表都放这里 |
| 非密钥设置写 `settings.json` | `server/src/application/settings-service.ts:46` | 开关、域名、隧道 ID、cloudflared 路径 |
| SSE 心跳 15 秒（`: ping`），可调 5–60 秒 | `application/event-stream.ts:213`、`main.ts:137` | 经 Cloudflare 时够不够，看实测 |
| 401 → 「请从启动入口打开」页 | `web/src/api/local-auth.ts` → `web/src/app/AppRoot.tsx:15-20` → `LocalAuthRequiredPage.tsx` | 远程时换成「这台设备还没有配对」页 |
| 是否在桌面外壳里：`desktopBridge()` | `web/src/desktop/bridge.ts:7` | 照它写 `isRemote()` |
| 设置页分组注册 | `web/src/features/settings/sections.ts`、`SettingsPage.tsx:155` | 新增「远程访问」分组；模板用 `sections/DesktopSection.tsx` |
| 桌面外壳起本机服务、拿端口 | `desktop/src/main/index.ts:213-345` | 订阅远程访问状态：阻止闲置休眠、弹通知（第六节） |
| raw 文件接口：有 Content-Type，**没有 Content-Disposition、不支持 Range** | `http-server.ts:565`、`server/src/infrastructure/http/routes/local-file-routes.ts:45` | 加 `?download=1`（5.3） |

两处顺带要修的现状问题（远程会放大，本机也受影响）：

- `fileRawUrl`（`web/src/api/client.ts:1122`）**不带 sessionId**。在独立工作目录里的会话，预览 PDF / xlsx 会读到主项目里的同名文件。5.3 一起修。
- 会话回答 Markdown 里的本机图片在 Mac 上也是裂图（`web/src/ui/markdown.tsx:47-61` 没有处理 img）。5.4 修。

---

## 二、S1 隧道管理（`client/server`）

### 2.1 文件

```
server/src/application/remote-access/
  remote-access-service.ts      对外的门面：状态、登录、建隧道、开关、配对、设备、解除绑定
  cloudflared.ts                找可执行文件、跑子命令、解析输出（只有这里知道 cloudflared 的命令行）
  tunnel-supervisor.ts          起停 `cloudflared tunnel run`、退避重启、状态变化事件
  remote-access-store.ts        secrets/ 下的设备表与操作记录；settings.json 里的非密钥设置
server/src/infrastructure/http/routes/remote-access-routes.ts
contracts/src/remote-access.ts  接口类型、状态枚举、路径常量
```

### 2.2 找 cloudflared

- 顺序：设置里手动填的路径 → `resolveExecutable("cloudflared")`（PATH、Homebrew 的两个位置）。
- 找到后跑 `cloudflared --version`（`agent-exec.ts` 的 `execAgentCommand`，带超时），显示版本和路径。
- 没找到：显示「没找到 cloudflared」、两种装法（`brew install cloudflared`，或从官方发布页下载），以及「手动填路径」输入框和「重新检测」。
  - 要有手动填路径，是因为本机实测时 cloudflared 是用 mise 装在 SSD 上的，不在 PATH 和 Homebrew 位置里；桌面应用从访达启动时的 PATH 也比终端里短。

### 2.3 登录 Cloudflare

- 跑 `cloudflared tunnel login`，**把子进程的 `HOME` 设成 `secrets/cloudflared/home`**。
  - 实测（2026-12-01）：登录证书总是写到 `$HOME/.cloudflared/cert.pem`，`--origincert` 和 `TUNNEL_ORIGIN_CERT` 都管不到。
  - 证书写好后移到 `secrets/cloudflared/cert.pem`，再删掉 `home/`。
- 从子进程输出里解析授权链接（`https://dash.cloudflare.com/argotunnel?...`），通过接口返回给发起登录的页面：
  - 在 Mac 上发起：cloudflared 自己会打开 Mac 的浏览器，页面也显示链接；
  - 在 iPad 上发起：页面显示链接，点开在 iPad 上授权。cloudflared 仍会在 Mac 上打开一次浏览器，不拦（ADR-0004：最坏是 Mac 上多一个标签页）。
- cloudflared 轮询大约 8 分钟拿不到授权就退出（实测：每 53 秒一次，10 次后报「Failed to fetch resource」）。界面显示倒计时，超时后状态回到「没登录」，可以重来。
- 登录只选一个域名（zone）。证书能在这个域下建隧道、改解析，所以 2.6 建完隧道就删掉它（待实测确认运行不需要证书）。

### 2.4 建隧道

用户填**完整域名**（例如 `su.suduo.dev`），不拆子域名和根域：证书里看不出选的是哪个 zone，填完整域名最直接。

1. `cloudflared tunnel --origincert <cert> create -o json --credentials-file secrets/cloudflared/tunnel.json suduo-<随机 8 位>`，从输出取隧道 ID。
2. `cloudflared tunnel --origincert <cert> route dns <隧道 ID> <域名>`，**不带 `--overwrite-dns`**。
   - 已有记录时 cloudflared 会报错。SuDuo 用 DNS over HTTPS 查出现有记录（A / AAAA / CNAME 的值），连同 cloudflared 的原话一起给用户看，问要不要覆盖（R8）。
   - 用户点「覆盖」才带 `--overwrite-dns` 重跑。
   - 查现有记录要走 DoH，不能用系统 DNS：本机有代理时系统 DNS 返回的是 198.18.x 的虚拟地址。
3. 域名、隧道 ID 写进 `settings.json`。

改域名：只重跑第 2 步（新域名指向同一条隧道），旧域名的解析记录提示用户手动删。配对凭据跟着域名走，改完全部设备要重新配对（需求 4.3）。

### 2.5 运行与看护（`tunnel-supervisor.ts`）

- 命令：`cloudflared tunnel --no-autoupdate run --credentials-file secrets/cloudflared/tunnel.json --url http://127.0.0.1:<当前端口> <隧道 ID>`。
  - `--no-autoupdate`：cloudflared 由用户自己装、自己升级（R7），不让它自己换文件。
  - 端口在 `onListen` 时从 `httpServer.server.address()` 取，每次起都按当前端口（R9）。
- 状态：`not_installed` / `signed_out` / `no_tunnel` / `off` / `connecting` / `connected` / `error`。
  - `connecting` → `connected`：看 cloudflared 的输出里出现「Registered tunnel connection」（JSON 日志格式 `--logfile` 或 `--output json`，以实测为准）。
  - 守卫在 `connecting` 和 `connected` 时都放行隧道域名（R1）。
- 意外退出：照 `runtime-consumer.ts` 的退避，1 秒起翻倍、最长 60 秒；连上后清零。最近 40 行输出留在内存，出错时显示在设置页。
- 本机服务关闭（`close()`）：先 SIGTERM，5 秒后 SIGKILL，挂 `process.on("exit")` 兜底，不留孤儿进程。
- 自动重开：`settings.json` 里记着开关；`onListen` 时开着就起（R10）。

### 2.6 登录证书用完就删（待实测）

- 如果实测确认 `tunnel run` 只要隧道凭据，2.4 做完就删掉 `secrets/cloudflared/cert.pem`。
- 之后要用证书的操作（改域名、在 Cloudflare 上删隧道）先走一次 2.3 登录，拿到新证书，用完再删。
- 理由：证书能改 suduo.dev 整个域的解析，官网和 `cloud.suduo.dev` 都在这个域下；这台电脑上跑着全权限的 Agent，能读用户目录里的文件。

### 2.7 解除绑定

1. 停掉 cloudflared；
2. 能拿到证书（已登录，或用户同意再登录一次）就跑 `cloudflared tunnel delete`；拿不到就只清本机，提示用户到 Cloudflare 后台删隧道；
3. 删本机的隧道凭据、证书、全部配对；
4. 解析记录 cloudflared 没有删除命令，提示用户到后台删 `<域名>` 这条记录。

### 2.8 接口（`remote-access-routes.ts`）

| 端点 | 方法 | 说明 |
|---|---|---|
| `/api/v1/remote-access` | GET | 状态、域名、cloudflared 版本与路径、设备列表、最近的操作记录 |
| `/api/v1/remote-access/events` | GET（SSE） | 状态变化、远程管理操作（桌面外壳订阅，用来弹通知和阻止休眠） |
| `/api/v1/remote-access/cloudflared` | PUT | 手动填 cloudflared 路径 / 重新检测 |
| `/api/v1/remote-access/cloudflare/login` | POST | 发起登录，返回授权链接和截止时间 |
| `/api/v1/remote-access/tunnel` | POST | 建隧道或改域名：`{ hostname, overwrite? }`；已有记录时回 `{ conflict: { records, message } }`，不当错误 |
| `/api/v1/remote-access/enabled` | PUT | `{ enabled }` |
| `/api/v1/remote-access/pairing-codes` | POST | 生成配对码，返回配对链接和截止时间 |
| `/api/v1/remote-access/devices/:id` | DELETE | 移除设备 |
| `/api/v1/remote-access/cloudflare` | DELETE | 解除绑定 |
| `/auth/pair?code=` | GET | 只认隧道域名：配对码换设备凭据，302 回 `/` |

谁都能调（本机或配对设备，R3）；远程调了管理类接口（除 GET 和移除设备外的全部），写一条操作记录并发事件（4.4）。

---

## 三、S2 守卫与配对（`client/server`）

### 3.1 守卫

`LoopbackGuard` 改为接收一个 `remoteHost(): string | null`（由 `RemoteAccessService` 提供，`connecting` / `connected` 时返回域名，其余返回 null）。

| 请求 | 判断 |
|---|---|
| Host 是本机地址 | 原规则不变 |
| Host 是隧道域名（不带端口，或 `:443`），且 `remoteHost()` 等于它 | 放行，`request.remote = true`；写请求 Origin 必须是 `https://<域名>` |
| 其他 | 403，同现在 |

- `/mcp` 的守卫（`mcp-endpoint.ts:165`）不改，仍只认本机 Host。
- 这不能区分「经隧道来的」和「本机进程自己带上 `Host: su.suduo.dev` 打过来的」。后者照样要设备凭据，所以不需要区分。

### 3.2 远程请求的口令

`http-server.ts` 的 onRequest 在守卫之后分两路：

| | 本机请求 | 远程请求（`request.remote`） |
|---|---|---|
| `/api/*`、`/doctor` | 会话 Cookie 或 Bearer（不变） | **只认设备凭据**，会话 Cookie 和 Bearer 都不认（R2）；无效回 401 `REMOTE_DEVICE_REQUIRED` |
| `/api/v1/local-auth/status` | 不变 | 回 `{ authenticated, remote: true }`，页面据此显示「还没有配对」 |
| `/auth/launch` | 不变 | 404：远程不认启动码 |
| `/auth/pair` | 404 | 配对（3.3） |
| 静态页面、`/healthz` | 不变 | 不变（R13） |

### 3.3 配对码与设备凭据

- **配对码**：32 字节随机数（base64url），内存里只存摘要；5 分钟、用一次；生成新码后旧码作废（R4）。和启动码一样，请求日志里抹掉 `code=`（`withRedactedRequests` 已经按参数名抹，`/auth/pair` 用同一个参数名就自动覆盖）。
- **配对链接**：`https://<域名>/auth/pair?code=<码>`。页面用它生成二维码。
- **设备凭据**：32 字节随机数，Cookie 名 `suduo_device`，属性 `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=34560000`（400 天，浏览器允许的上限）。
  - 用 Strict：iPad 从相机扫码打开的第一下是跨站导航，不带 Cookie，但那一下拿的是静态页面，本来就不需要凭据；之后的接口请求都是同源，会带上。
  - 续期：设备每天第一次使用时重发 Cookie，400 天从最后一次使用算起。
- **设备表**（`secrets/remote-devices.json`，`writePrivateJson` 写）：

```ts
interface RemoteDevice {
  id: string;            // 随机
  name: string;          // 由 User-Agent 推出，例如「iPad · Safari」
  tokenHash: string;     // sha256(凭据)，常量时间比较
  pairedAt: string;
  pairedBy: "local" | { deviceId: string; name: string };
  lastUsedAt: string;    // 最多每分钟落盘一次
}
```

- 关掉远程访问、解除绑定、改域名：清空设备表（R5）。
- `local-secret-store.ts:126` 清理残留临时文件的正则要加上新文件名。

### 3.4 远程管理操作的告知

- 远程调了管理类接口，写一条操作记录（`secrets/remote-devices.json` 里的 `activity`，留最近 50 条）：时间、哪台设备、做了什么。
- 同时在 `/api/v1/remote-access/events` 上发一条事件，桌面外壳收到后弹系统通知（第六节）。
- 源码运行时没有外壳，只在设置页的操作记录里看得到（需求 4.5）。

---

## 四、契约（`client/contracts/src/remote-access.ts`）

```ts
export type RemoteAccessStatus =
  | "not_installed" | "signed_out" | "no_tunnel" | "off" | "connecting" | "connected" | "error";

export interface RemoteAccessState {
  status: RemoteAccessStatus;
  hostname: string | null;
  cloudflared: { path: string; version: string } | null;
  login: { url: string; expiresAt: string } | null;   // 登录进行中
  error: { message: string; recentOutput: string[] } | null;
  devices: RemoteDeviceView[];                        // 不含 tokenHash
  activity: RemoteAccessActivity[];
  currentDeviceId: string | null;                     // 远程请求时是哪台设备；本机为 null
}

export const REMOTE_DEVICE_COOKIE = "suduo_device";
export const REMOTE_PAIR_PATH = "/auth/pair";
export const REMOTE_PAIRING_CODE_TTL_MS = 5 * 60_000;
```

---

## 五、S3 远程时的界面（`client/web` 与 raw 接口）

### 5.1 判断远程

`web/src/app/remote.ts`：`isRemote()` = `location.hostname` 不是 `127.0.0.1` / `localhost` / `[::1]` / `::1`（R12）。不放进全局上下文，和 `desktopBridge()` 一样由用到的地方直接调。

### 5.2 「在 Mac 上打开」类按钮

| 位置 | 改法 |
|---|---|
| `components/OpenMenu.tsx` | 远程时整个组件返回 null。5 个使用点（`Drawer.tsx:128/196/233/302`、`EnvPanel.tsx:111`）一次覆盖 |
| `components/ImageLightbox.tsx` | 远程时不显示「在访达中显示」（调用方不传 `onReveal`，或组件内判断） |
| `features/settings/sections/agents/AgentDetail.tsx:445` | 远程时不显示「打开配置文件」 |
| `app/SessionRuntime.tsx:1231-1256` | 远程时：⌘ 点击按普通单击处理（预览）；目录不渲染成链接（`markdown.tsx` 收到 `remote` 标记后把目录路径渲染成文字） |

服务端的「打开」类接口不拦（讨论 6）。

### 5.3 预览与下载

- raw 接口（项目 `http-server.ts:565`、项目外 `local-file-routes.ts:45`）加 `download=1` 参数：带上就回 `Content-Disposition: attachment; filename*=UTF-8''<文件名>`。
- `fileRawUrl` 补上 sessionId 参数（修一中提到的问题），和 `content.url` 的拼法对齐。
- `Drawer.tsx` 的预览头部、「无法预览」页、兜底页加「下载」按钮（本机也显示），链接就是 raw 地址加 `download=1`。
- PDF：先在 iPad 实机试现在的 iframe（第八节）。只显示第一页的话，远程时在 PDF 预览上方加「在新标签页打开」，用 Safari 自带的 PDF 阅读器完整翻看。不引入 pdf.js。

### 5.4 回答里的本机图片

- `ui/markdown.tsx` 覆盖 `img`：用 `markdown-links.ts` 现有的解析规则（相对路径按 `workRoot` 规整、`~/` 与项目外绝对路径当本机路径、`file://` 去前缀）。
  - 项目内：`fileRawUrl(projectId, path, sessionId)`；
  - 项目外：`localFileRawUrl(path)`；
  - `http(s)://`：不改，仍被 CSP 拦，显示替代文字和原链接（需求不做项）。
- 点击图片打开 `ImageLightbox`，带下载。
- `markdownUrlTransform` 目前只拦 `javascript:` 等，图片地址也要过一遍，不让 `data:` 以外的奇怪协议进 `src`。

### 5.5 其他

| 项 | 改法 |
|---|---|
| 没配对 | `AppRoot.tsx` 收到 401 时，`isRemote()` 为真就显示 `RemotePairingRequiredPage`（「这台设备还没有配对，请到 Mac 上 SuDuo 的 设置 → 远程访问 里配对」） |
| 上传超限 | 远程时上传前比对大小，超过 Cloudflare 上限（实测值）就提示「远程最多传 xx MB，更大的文件请在 Mac 上传」。会话附件（50 MB）不受影响；需求附件（300 MB）、房间文件、评论文件要判断 |
| SSE 断开 | 沿用现在的 `ConnectionBanner`（只由普通请求失败触发）；不改 |
| 要在 Mac 上开浏览器的登录 | Codex / Claude Code 登录按钮旁，远程时加一句「请在 Mac 上操作」 |

### 5.6 设置页「远程访问」分组

- 在 `sections.ts` 的 6 处登记（分组 ID、布局、过滤、搜索索引、`SettingsPage` 的 switch、字典）；**本机和远程都显示**（不像「桌面应用」分组只在外壳里显示）。
- 内容照需求第十一节：状态与地址（复制）、cloudflared 版本与路径、Cloudflare 登录（授权链接和倒计时）、域名输入与「建立」、覆盖确认、开关、配对新设备（二维码、复制链接、倒计时）、设备列表（由谁配对、最近使用、移除，当前设备标「这台设备」）、操作记录、解除绑定。
- 会把当前设备断开的操作（远程时关、解除绑定、改域名）先弹确认（R3）。
- 二维码：`web` 加依赖 `uqr`（无依赖、MIT、生成 SVG）。现在没有二维码库。
- 新增的 `data-testid` 要跑 `pnpm testid:baseline` 更新基线。

---

## 六、S4 桌面外壳（`client/desktop`）

- 主进程启动本机服务后，用口令（Bearer，`main/local-auth.ts` 已经能读）订阅 `/api/v1/remote-access/events`：
  - 状态是 `connecting` / `connected`：`powerSaveBlocker.start("prevent-app-suspension")`，阻止闲置休眠，合盖照常睡（R15）；其他状态 `stop`。
  - 收到远程管理操作：用 Electron `Notification` 弹通知，「iPad · Safari 配对了新设备 Chrome · Windows」，点通知打开设置页的远程访问分组。
- 订阅断了按 `server-process.ts` 的节奏重连；本机服务重启后重新订阅。

---

## 七、分片与分工

执行类分片派给执行 Agent，主理负责验收；每片在独立工作目录里做，合回后在 `client/` 跑 `pnpm typecheck` / `pnpm lint` / `pnpm test`。

| 片 | 内容 | 依赖 | 验证 |
|---|---|---|---|
| P1 契约与隧道管理 | 第四节契约；2.1–2.8（cloudflared 用假的可执行脚本测：输出授权链接、建隧道、已有记录报错、运行后打印已连接、意外退出） | 实测结论 | server 测试：状态流转、退避重启、关闭时不留进程、证书移动与删除 |
| P2 守卫与配对 | 第三节 | P1 的契约（`remoteHost()` 可以先打桩） | 守卫测试：隧道域名只在开着时放行；远程不认会话 Cookie / Bearer / 启动码；`/mcp` 仍只认本机；配对码过期、复用、作废；设备移除后 401；Origin 校验 |
| P3 远程界面 | 5.1–5.5；raw 接口的 `download=1`；`fileRawUrl` 补 sessionId | 无（可与 P1 并行） | web 测试：远程时 OpenMenu 不渲染、⌘ 点击走预览、目录不是链接；Markdown 图片地址映射；下载链接；未配对页 |
| P4 设置页 | 5.6 | P1、P2 | web 测试 + 本机界面走查；testid 基线 |
| P5 桌面外壳 | 第六节 | P1 | desktop 测试；本机实测休眠阻止（`pmset -g assertions`） |
| P6 端到端 | 用 `su.suduo.dev` 真隧道：配对、会话输出实时刷新、预览与下载、上传上限、重启后自动重开、改端口跟随；iPad 实机走查 | 全部 | 主理自己做，iPad 部分要用户配合 |

---

## 八、动手前的实测

用临时服务 `Dev/tmp/suduo/remote-access-probe/probe-server.mjs`（`/sse`、`/upload`）挂在 `su.suduo.dev` 上测；测完删掉测试用的隧道和解析记录，或直接留给 P6 用。

| 项 | 结论 |
|---|---|
| 登录证书写到哪 | **已测**：总是 `$HOME/.cloudflared/cert.pem`，`TUNNEL_ORIGIN_CERT` 不影响；靠设子进程的 HOME 控制（2.3） |
| 登录等待多久 | **已测**：约 8 分钟（每 53 秒轮询一次，共 10 次） |
| 只用隧道凭据能不能跑 | **已测（2026-12-03）**：建完隧道后证书被删，`tunnel run` 照常连上 |
| 转发到本机时 Host 是不是原域名 | **已测**：本机服务日志里 `host` 是 `su.suduo.dev`，`remoteAddress` 是 127.0.0.1。守卫按 Host 区分本机 / 远程的前提成立 |
| SSE 经过 Cloudflare 会不会被缓冲 | **已测**：经隧道订阅 `/api/v1/remote-access/events`，首个事件约 2 秒到（含建连），之后每 15 秒一次心跳准时到，没有缓冲 |
| 空闲多久被断 | 有 15 秒心跳，50 秒观测内连接稳定；更长时间的空闲断开没有单独测（心跳保证不会空闲） |
| 上传上限 | **已测**：104,857,000 字节能到本机服务，101 MiB 被 Cloudflare 回 413（HTML）。上限是 100 MiB，与前端 `REMOTE_UPLOAD_LIMIT_BYTES` 一致 |
| 已有解析记录时 `route dns` 的报错原文 | 未测（`su.suduo.dev` 原本没有记录）；按假 cloudflared 的约定匹配 `already exists` |
| iPad 扫码后 Cookie 能不能保住、「添加到主屏幕」是否独立 | P6 用 iPad 实机测 |
| iPad Safari 的 iframe 里 PDF 能不能翻页 | P6 用 iPad 实机测 |

---

## 九、风险与取舍

| 项 | 取舍 |
|---|---|
| 填完整域名，而不是「选 zone + 填子域名」 | 证书里看不出 zone 名，列 zone 要调 Cloudflare API（要另一种令牌）；填完整域名最简单，填错了 `route dns` 会报错 |
| 设备表放 `secrets/` 的 JSON，不进 SQLite | 量很小（几台设备），而且要和登录证书一样讨论任务读不到；不加迁移 |
| 不引入 pdf.js | 体积大；Safari 自带的 PDF 阅读器在新标签页里已经能完整翻看 |
| 远程时 cloudflared 登录仍会在 Mac 上开浏览器 | 关掉要改 cloudflared 的行为或篡改 PATH，不值得；最坏是 Mac 上多一个标签页 |
| Host 伪造 | 本机进程能带任意 Host 打到 127.0.0.1，但仍要设备凭据；不新增拒绝式守卫（本片只多放行一个域名，判据见需求讨论 7） |

---

## 十、实施记录（2026-12-02）

### 10.1 与设计的出入

| 项 | 设计 | 实际 |
|---|---|---|
| 契约文件 | 一个 `remote-access.ts` | 拆成两个：`remote-access.ts`（隧道状态与接口）和 `remote-devices.ts`（设备、配对码、操作记录、Cookie 常量）。P1 和 P2 并行开发，各管一个 |
| 设备与配对 | 2.1 里归 `remote-access-service.ts` | 单独的 `RemoteDeviceService`（`application/remote-access/remote-devices.ts`）和路由 `remote-device-routes.ts`。`server-application.ts` 把两个服务接起来：`remoteHost` 默认取隧道服务的 `remoteHost()`；隧道服务发出「改域名 / 已关闭 / 已解除」时调 `remoteDevices.clearAll()` |
| `remoteHost()` | 未规定实现 | 守卫每个请求都会调，只读内存里的设置和看护状态，不碰磁盘 |
| 事件流 | 2.8 只写了状态 | `/api/v1/remote-access/events` 推两种事件：`state`（状态变了才推）和 `activity`（远程管理操作）。桌面外壳靠 `activity` 弹通知 |
| 远程管理操作的记录 | 3.4 | 配对、移除设备在设备服务里记；开关、登录、建隧道、解除、改 cloudflared 路径由 `http-server.ts` 的 onResponse 钩子按路由记（远程、带设备、状态码 < 400、非 GET） |
| 下载响应头 | 两个 raw 接口各写一份 | 抽成 `infrastructure/http/content-disposition.ts` |
| 二维码 | `uqr` | 照设计，`client/web` 加依赖 `uqr@0.1.3`（MIT，无依赖） |

### 10.2 验证

- 每片合回 `plan/remote-access` 工作树后，都在 `client/` 跑了 `pnpm typecheck`、`pnpm lint`，以及 contracts、server、web、desktop 测试和 `pnpm testid:check`，全部通过。
- 集成测试 `server/test/remote-access.test.ts`「隧道与配对接在一起」用假 cloudflared 走完整条链路：
  1. 隧道连上前，域名不放行；
  2. 连上后本机生成配对码，远程用码换到设备凭据；
  3. 远程用凭据访问接口；
  4. 远程改设置后，事件流里出现 `activity`；
  5. 关掉后配对清空，域名不再放行。

### 10.3 没有验证的

- 第八节标「待测」的几项都还没测：真 Cloudflare 隧道（Host 是否保留、SSE 是否被缓冲、空闲多久断开、上传上限、建完隧道删证书后能否运行）、iPad 实机（Cookie 能否保住、PDF 能否翻页）。要等用户完成 Cloudflare 授权，在 P6 里测。
- 桌面外壳阻止休眠只有单元测试，还没有在打包后的应用里用 `pmset -g assertions` 看过。

### 10.4 真隧道实测（2026-12-03，`su.suduo.dev`）

用工作树构建的本机服务（端口 18795、临时数据目录）走完整条链路：
1. 设置里的「用 Cloudflare 登录」：证书落在 `secrets/cloudflared/cert.pem`（600），没有写到 `~/.cloudflared`；之前两次没授权的登录约 8 分钟后自动回到「未登录」并清掉临时目录。
2. 建隧道 `su.suduo.dev`：第一次建好自动开启；证书随即删除；`config.yml` 与隧道凭据都是 600。
3. **QUIC 被本机代理挡住**：cloudflared 默认用 QUIC（UDP 7844），本机代理（TUN 模式）不放行，cloudflared 反复重试约 2.5 分钟才退回 HTTP/2。改为在 `config.yml` 里固定 `protocol: http2`，重启后约 4 秒连上。
4. 经隧道：未配对的 `/api` 回 401 `REMOTE_DEVICE_REQUIRED`；本机启动码接口回 404；配对确认页的响应头（CSP、`Referrer-Policy: same-origin`）正确；表单提交（带 `Origin: https://su.suduo.dev`）后 303 并发出设备凭据，之后接口可用。
5. SSE 不被缓冲；上传上限 100 MiB（见第八节）。
6. 本机服务停止时 cloudflared 一起退出，不留进程；重启后远程访问自动重开。

还没测：iPad / iPhone 实机（真浏览器的表单 Origin、Cookie 能否保住、PDF、主屏幕 App）。

---

## 十一、访问密钥登录（2026-12-03，需求讨论 10、R16–R18、ADR-0034 补充）

### 11.1 服务端

- **存储**：`secrets/remote-access-key.json`（`writePrivateJson`，600；`local-secret-store.ts` 的临时文件正则加上它）：`{ key, custom, enabled, createdAt }`。密钥要能在 Mac 上再显示，所以存原文（与 `local-api.key` 同级保护）；比较时先规整（去空白、大写），再常量时间比较。
- **生成**：6 位，字母表 `23456789ABCDEFGHJKMNPQRSTUVWXYZ`（去掉 0 O 1 I L），`crypto.randomInt`。远程访问第一次建隧道时自动生成。
- **自设**：至少 6 位、同时有字母和数字、最多 64 位；不分大小写（规整成大写存）。
- **限速**（内存，进程重启清零）：
  - 来源 = `cf-connecting-ip` 请求头（经隧道一定有）；没有时用 `remoteAddress`；
  - 同一来源连续错 5 次 → 该来源 15 分钟内直接回「稍后再试」（429），成功一次清零；
  - 全局 10 分钟内错 10 次 → 暂停密钥登录 30 分钟（所有来源 429），记一条操作记录 `key_login_paused` 并发 activity 事件（桌面外壳弹通知）；
  - Mac 上「解除暂停」清空全部计数。
  - 来源记录 15 分钟没有新的失败就回收（零散输错不会无限累积）；记录数超过上限时先淘汰最早的（2026-12-04 合并前评审）；
  - 已知边界：本机进程直连本机端口、伪造 `Host` / `Origin` / `cf-connecting-ip` 也能走到这条路由，可以换来源绕过单来源计数，最多触发全局暂停（阻断密钥登录 30 分钟，Mac 上可解除）；本机进程本就在用户自己的电脑上，按本机边界接受，不另加隧道内部凭据。
- **接口**：

| 端点 | 方法 | 谁能调 | 说明 |
|---|---|---|---|
| `/auth/key` | POST | 只认远程 | 表单（urlencoded，作用域内单独注册解析）`password`、`name`（可选）；对 → 新建设备（`pairedBy: { kind: "key" }`）、发 `suduo_device` Cookie、记 `key_login` 操作记录、303 到 `/`；错 → 303 回 `/?keyError=1`（限速中 `/?keyError=locked`）；不管对错日志里不出现密钥 |
| `/api/v1/remote-access/key` | GET | 本机或配对设备 | `{ key, custom, enabled, paused: { until } \| null }` |
| `/api/v1/remote-access/key` | POST | 本机或配对设备 | `{ action: "regenerate" }` 或 `{ action: "set", key }` 或 `{ action: "enable" \| "disable" }` 或 `{ action: "unpause" }`；远程调用记操作记录 |

- 关掉远程访问、解除绑定：密钥保留（下次开启照样能用）；改域名不影响密钥。
- 操作记录新增动作：`key_login`、`key_regenerate`、`key_set`、`key_login_paused`；桌面外壳与设置页的文案随之补齐。

### 11.2 前端

- **登录页**（远程、未登录时，取代原「这台设备还没有配对」页）：标题「登录 SuDuo」；一个**真正的表单**（`method="post" action="/auth/key"`，让钥匙串能存）：隐藏的 `username` 字段（值 `SuDuo`，`autocomplete="username"`）、`password` 输入框（`autocomplete="current-password"`、`inputmode="text"`、`autocapitalize="characters"`、16px）、设备名称（可选，预填）、「登录」按钮；`?keyError=1` 时显示「密钥不对」，`locked` 时显示「尝试太多次，请稍后再试」；下面一行「也可以在 Mac 上扫码配对」。
- **设置 › 远程访问**：新增「访问密钥」一行：默认显示 `••••••`，「显示」「复制」「重新生成」（确认）、「自定义」（输入框，校验规则同上）、「允许用访问密钥登录」开关；暂停中显示「已暂停到 hh:mm」与「解除暂停」。
- **配对对话框**：二维码下面显示配对链接与「复制链接」（已有，保留），再加一行「或在手机上打开 https://<域名>，输入访问密钥」。
