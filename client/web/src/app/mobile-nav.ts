/**
 * 手机端二级页面的路由与返回规则（手机端适配技术设计 §2.6）：
 * - `backTargetOf(location)` 给出各二级页面的上一级路径；一级页面返回 `null`（顶栏显示 ☰ 抽屉按钮）。
 * - 「‹ 返回」优先 `history.back()`（应用内有上一页时），否则跳到 `backTargetOf(location)`（例如从推送直达二级页时不会退出或落空白页）。
 */

export interface MobileLocation {
  pathname: string;
  search?: Record<string, unknown> | string;
  searchStr?: string;
}

function readSearchParam(location: MobileLocation, key: string): string | null {
  if (typeof location.search === "object" && location.search !== null) {
    const value = location.search[key];
    if (typeof value === "string" && value.trim() !== "") return value;
    if (typeof value === "number") return String(value);
  }
  const raw =
    typeof location.search === "string"
      ? location.search
      : typeof location.searchStr === "string"
        ? location.searchStr
        : "";
  if (raw === "") return null;
  const params = new URLSearchParams(raw.startsWith("?") ? raw.slice(1) : raw);
  const value = params.get(key);
  return value !== null && value.trim() !== "" ? value : null;
}

/**
 * 按当前路径与查询参数计算上一级目标路径：
 * - 文件查看器（`/sessions/:id?panel=...&file=...`）→ 检查面板（`/sessions/:id?panel=...`）
 * - 检查面板（`/sessions/:id?panel=...`）→ 会话（`/sessions/:id`）
 * - 会话详情（`/sessions/:id`）→ 会话列表（`/sessions`）
 * - 并行试做（`/trials/:id`）→ 会话列表（`/sessions`）
 * - 需求描述编辑（`/p/:pid/requirements/:number?edit=description`）→ 需求详情
 * - 需求详情 → 需求列表（`/p/:pid/requirements`）；Lark 详情 → Lark 看板（`/p/:pid/requirements?board=lark`）
 * - 运行详情（`/p/:pid/rooms/:roomId?thread=X&run=Y`）→ 话题（`?thread=X`）
 * - 话题（`?thread=...`）或只带 `?run=` → 房间（`/p/:pid/rooms/:roomId`）
 * - 房间（`/p/:pid/rooms/:roomId`）→ 讨论列表（`/p/:pid/rooms`）
 * - 设置 Agent 详情（`/settings/agents/:agentId`）→ AI Agent 设置分组（`/settings/agents`）
 * - 设置分组（`/settings/:section`）→ 设置列表（`/settings`）
 * - 全局搜索（`/search`）→ 我的工作（`/my`）
 * - 「需要我」铃铛页（`/attention`）→ 我的工作（`/my`）
 * - 一级页面（`/my`、`/sessions`、`/p/:pid/requirements`、`/p/:pid/rooms`、`/p/:pid/overview`、`/settings`）→ `null`
 */
export function backTargetOf(location: MobileLocation): string | null {
  const pathname = location.pathname.replace(/\/+$/, "") || "/";

  // 1. 会话页及其检查面板 / 文件查看器
  const sessionMatch = /^\/sessions\/([^/]+)$/.exec(pathname);
  if (sessionMatch !== null) {
    const sessionId = sessionMatch[1]!;
    const panel = readSearchParam(location, "panel");
    const file = readSearchParam(location, "file");
    if (panel !== null && file !== null) {
      return `/sessions/${sessionId}?panel=${encodeURIComponent(panel)}`;
    }
    if (panel !== null) {
      return `/sessions/${sessionId}`;
    }
    return "/sessions";
  }

  // 2. 并行试做
  if (/^\/trials\/[^/]+$/.test(pathname)) {
    return "/sessions";
  }

  // 3. 需求详情（含描述编辑与 Lark 详情）
  const larkDetailMatch = /^\/p\/([^/]+)\/requirements\/lark\/[^/]+$/.exec(pathname);
  if (larkDetailMatch !== null) {
    // 回到 Lark 看板（不带 ?board=lark 会落到 SuDuo 看板；深链直达时没有上一页可退）。
    return `/p/${larkDetailMatch[1]!}/requirements?board=lark`;
  }
  const reqDetailMatch = /^\/p\/([^/]+)\/requirements\/([^/]+)$/.exec(pathname);
  if (reqDetailMatch !== null) {
    const pid = reqDetailMatch[1]!;
    const number = reqDetailMatch[2]!;
    if (readSearchParam(location, "edit") === "description") {
      return `/p/${pid}/requirements/${number}`;
    }
    return `/p/${pid}/requirements`;
  }

  // 4. 讨论房间及其话题 / 运行详情
  const roomMatch = /^\/p\/([^/]+)\/rooms\/([^/]+)$/.exec(pathname);
  if (roomMatch !== null) {
    const pid = roomMatch[1]!;
    const roomId = roomMatch[2]!;
    const thread = readSearchParam(location, "thread");
    const run = readSearchParam(location, "run");
    if (thread !== null && run !== null) {
      return `/p/${pid}/rooms/${roomId}?thread=${encodeURIComponent(thread)}`;
    }
    if (thread !== null || run !== null) {
      return `/p/${pid}/rooms/${roomId}`;
    }
    return `/p/${pid}/rooms`;
  }

  // 5. 设置分组与 Agent 详情
  if (/^\/settings\/agents\/[^/]+$/.test(pathname)) {
    return "/settings/agents";
  }
  if (/^\/settings\/[^/]+$/.test(pathname)) {
    return "/settings";
  }

  // 6. 全局搜索页与「需要我」页
  if (pathname === "/search" || pathname === "/attention" || pathname === "/desk") {
    return "/my";
  }

  return null;
}

/**
 * 当前浏览器历史栈里是否有应用内上一页。
 * TanStack Router 会在 `history.state.__TSR_index` 里记录应用内步数（首次进入为 0，每跳一次递增）。
 */
export function hasInAppHistory(): boolean {
  if (typeof window === "undefined") return false;
  const state = window.history.state as { __TSR_index?: unknown; idx?: unknown; fromList?: unknown } | null;
  if (state !== null && typeof state === "object") {
    if (typeof state.__TSR_index === "number") return state.__TSR_index > 0;
    if (typeof state.idx === "number") return state.idx > 0;
    if (state.fromList === true) return true;
  }
  return false;
}

export interface MobileBackOptions {
  location: MobileLocation;
  /** 显式指定的返回目标；不传时按 `backTargetOf(location)` 计算。 */
  overrideTarget?: string;
  /** 优先使用的历史返回函数（默认 `() => window.history.back()`）。 */
  goBack?: () => void;
  /** 没有应用内上一页时的兜底跳转。 */
  navigateTo: (href: string) => void;
  /** 可覆盖应用内上一页判定（供单测使用）。 */
  canGoBack?: boolean;
}

/**
 * 执行手机端顶栏「‹ 返回」：
 * 应用内有上一页且未指定强制覆盖目标时走 `history.back()`，否则跳到计算出的上一级目标路径。
 */
export function navigateMobileBack(options: MobileBackOptions): boolean {
  const canGoBack = options.canGoBack ?? hasInAppHistory();
  if (canGoBack && options.overrideTarget === undefined) {
    if (options.goBack !== undefined) {
      options.goBack();
    } else if (typeof window !== "undefined") {
      window.history.back();
    }
    return true;
  }
  const target = options.overrideTarget ?? backTargetOf(options.location);
  if (target !== null) {
    options.navigateTo(target);
    return true;
  }
  return false;
}
