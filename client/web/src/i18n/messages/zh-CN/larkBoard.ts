import type { LarkMappingSlot } from "@suduo/client-contracts";

/**
 * Lark 看板（需求看板接入 Lark 多维表格 X3；需求 4.2–4.4、4.11、11.2–11.4）：需求页的看板切换、只读的 Lark 看板 / 列表 / 速览 / 详情、
 * 项目设置里的「Lark 看板」与接入向导。文案要点（11.4）：讲「以你的 Lark 身份」，不讲令牌等术语；SuDuo 不拦人，只说明原因与下一步。
 */
/** 「已挂在 Lark 行上的 N 个讨论、M 个会话会保留。」数不出来时不写数字。 */
function keptLine(rooms: number | null, sessions: number | null): string {
  if (rooms === null || sessions === null) return "挂在 Lark 行上的讨论和会话都会保留，";
  return `已挂在 Lark 行上的 ${String(rooms)} 个讨论、${String(sessions)} 个会话会保留，`;
}

export const larkBoard = {
  /** 需求页顶部的看板切换（R2：个人的视图选择，本机记住）。 */
  source: {
    label: "看板来源",
    suduo: "SuDuo 看板",
    lark: "Lark 看板",
  },
  /** 讨论、会话列表跟着当前看板（R14，X5）：「<当前看板> ｜ 全部」。 */
  scope: {
    all: "全部",
  },
  page: {
    /** 顶部「来自 Lark「表名」· x 分钟前更新」。 */
    sourceLine: (table: string) => `来自 Lark「${table}」`,
    updatedJustNow: "刚刚更新",
    updatedMinutesAgo: (minutes: number) => `${String(minutes)} 分钟前更新`,
    updatedAt: (clock: string) => `${clock} 更新`,
    refreshing: "正在从 Lark 读取…",
    refresh: "刷新",
    openInLark: "在 Lark 打开",
    createInLark: "在 Lark 里新建",
    createInLarkHint: "在 Lark 里打开这张表新建一行。SuDuo 里的 Lark 看板只看不改。",
    searchLabel: "搜索 Lark 看板",
    searchPlaceholder: "搜索标题、标签、负责人",
    loading: "正在读取 Lark 看板",
  },
  filter: {
    column: "分列",
    columnValue: (name: string) => `分列：${name}`,
    allColumns: "全部分列",
    priority: "优先级",
    priorityValue: (names: readonly string[]) => `优先级：${names.join("、")}`,
    anyPriority: "不限优先级",
    noPriority: "无优先级",
    tags: "模块 / 标签",
    tagsValue: (names: readonly string[]) => `模块 / 标签：${names.join("、")}`,
    anyTag: "不限模块 / 标签",
    view: "Lark 视图",
    viewValue: (name: string) => `视图「${name}」`,
    allRows: "全部行（不按视图）",
    configuredView: "（接入时选的）",
  },
  column: {
    /** 没有分列值的行所在的那一列。 */
    empty: "未分列",
    cards: "没有卡片",
  },
  card: {
    untitled: "（无标题）",
    /** 卡片的读屏描述。 */
    description: (column: string, priority: string | null, assignees: string) =>
      [`分列：${column}`, priority === null ? null : `优先级：${priority}`, assignees === "" ? null : `负责人：${assignees}`]
        .filter((part) => part !== null)
        .join("，"),
    anchored: (code: string) => `${code}：已在 SuDuo 里用过这一行`,
    moreTags: (count: number) => `+${String(count)}`,
    /** 卡片上的讨论未读（X5）。 */
    discussions: (unread: number, mentioned: boolean) => `这一行的讨论有 ${String(unread)} 条未读${mentioned ? "，有人 @ 你" : ""}`,
  },
  list: {
    region: "Lark 看板列表",
    header: {
      title: "标题",
      priority: "优先级",
      assignee: "负责人",
      tags: "模块 / 标签",
    },
  },
  board: {
    region: "Lark 看板",
  },
  /** 读不到时（需求 11.2「Lark 看板 / 详情」列）。 */
  states: {
    permissionTitle: "你在 Lark 里没有这张表的权限",
    permissionDescription: "SuDuo 以你的 Lark 身份读这张表，能看什么以 Lark 的权限为准。可以在 Lark 里打开它申请权限。",
    notFoundTitle: "Lark 里找不到这张表",
    notFoundDescription: "这张表可能已被删除或移动。可以在项目设置里换一张表。",
    siteMismatchTitle: "你设置的 Lark 应用打不开这张表",
    siteMismatchDescription: (boardSite: string, appSite: string) =>
      `这张表在 ${boardSite}，你设置的 Lark 应用属于 ${appSite}。在 设置 › Lark 换成对应站点的应用后再看。`,
    emptyTitle: "这张表里还没有行",
    emptyDescription: "表是空的，或按你在 Lark 里的权限看不到任何行（表开了高级权限时会这样）。",
    loadFailed: (message: string) => `没能读取 Lark 看板：${message}`,
    refreshFailed: (message: string) => `没能从 Lark 刷新，下面是上次读到的内容：${message}`,
    scopeTitle: "缺少 Lark 权限",
    viewMissing: "选的视图在 Lark 里找不到了（可能已删除），现在显示全部行。",
    allRowsAction: "看全部行",
    truncated: "这张表超过 5000 行，只显示前 5000 行。要看全部，请在 Lark 里打开，或接入时选一个视图。",
    mappingIssues: (count: number) => `有 ${String(count)} 个字段对不上（在 Lark 里删了或改了类型），对应不上的内容暂不显示。`,
    fixMapping: "去项目设置重选",
    goSettings: "去设置",
    noBoardTitle: "这个项目没有接 Lark 看板",
    noBoardDescription: "在项目设置里接入一张 Lark 多维表格后再看。",
  },
  peek: {
    label: "Lark 行速览",
    labelWith: (title: string) => `Lark 行速览：${title}`,
    loading: "正在读取这一行",
    loadFailed: (message: string) => `没能读取这一行：${message}`,
    notFoundTitle: "Lark 里找不到这一行",
    notFoundDescription: "可能已被删除，或你没有这一行的权限。",
    permissionTitle: "你在 Lark 里没有这一行的权限",
    field: {
      column: "分列",
      priority: "优先级",
      assignee: "负责人",
      tags: "模块 / 标签",
    },
    links: "链接",
    noLinks: "没有链接",
    anchorSnapshot: (code: string) => `${code} · 上次在 SuDuo 里看到的标题`,
    oldTable: "这一行来自之前接的表",
    oldTableDescription: "现在的字段对应不适用于它，下面按 Lark 里的原字段名逐个显示。",
    /** 项目已断开 Lark 看板（需求 4.11）。 */
    boardDisconnected: "这个项目已不再接 Lark 看板",
    boardDisconnectedDescription: "挂在这一行上的讨论、会话都还在，照常可用。",
    allFields: "字段",
    showMore: "展开",
    showLess: "收起",
    activity: "SuDuo 动态",
    activityEmpty: "这一行还没在 SuDuo 里用过。",
    activityLoadFailed: (message: string) => `没能读取 SuDuo 动态：${message}`,
    loadMoreActivity: "加载更多",
    breadcrumb: "面包屑",
    requirements: "需求",
    backToBoard: "回到 Lark 看板",
    checked: "是",
  },
  /** SuDuo 动态（需求 4.4：谁在 SuDuo 里对这一行做过什么，含写入记录）。 */
  activity: {
    created: "开始在 SuDuo 里用这一行",
    written: (fields: string) => (fields === "" ? "写入了 Lark" : `写入了 Lark · ${fields}`),
    createdRow: "在 Lark 里新建了这一行",
    deletedRow: "在 Lark 里删除了这一行",
    as: (name: string) => `以 ${name} 的 Lark 身份`,
    /** 讨论里的改动提案（X6）：谁通过哪个 Agent 提出、谁确认写入 / 不用了、写入失败。detail 是改了什么（字段名，或「新建行 / 删除行 · 标题」），可能为空串。 */
    proposalCreated: (agent: string, detail: string) => `通过 ${agent} 提出了改动提案${detail === "" ? "" : ` · ${detail}`}`,
    proposalApplied: (detail: string) => `确认写入了 Lark${detail === "" ? "" : ` · ${detail}`}`,
    proposalDismissed: (detail: string) => `不用这条改动提案${detail === "" ? "" : ` · ${detail}`}`,
    proposalFailed: (detail: string, reason: string) => `写入 Lark 失败${detail === "" ? "" : `（${detail}）`}：${reason}`,
    proposalUnvalidated: "未校验",
    /** 提出提案的 Agent 不在记录里时的称呼。 */
    agentUnknown: "Agent",
  },
  /** 这一行的 Lark 评论（Lark 行评论需求 4.3）：只看，评论去 Lark 里写。 */
  comments: {
    title: "Lark 评论",
    count: (count: number) => `${count} 条`,
    refresh: "刷新评论",
    commentInLark: "在 Lark 里评论",
    empty: "这一行还没有评论",
    loading: "正在读取评论…",
    loadFailed: (message: string) => `读不到评论：${message}`,
    solved: (count: number) => `已解决 ${count} 条`,
    solvedBadge: "已解决",
    showAll: (count: number) => `查看全部 ${count} 条`,
    someone: "Lark 用户",
    you: "你",
    me: (name: string) => `${name}（你）`,
    image: "[图片]",
    unattributedOnly: (count: number) => `Lark 没告诉 SuDuo 这张表里的 ${count} 条评论各挂在哪一行，这里认不出这一行的评论，请在 Lark 里看`,
    unattributed: (count: number) => `这张表另有 ${count} 条评论认不出属于哪一行，没有列出`,
    truncated: "这张多维表格的评论太多，只读了最近的一部分",
    namesUnavailable: "缺「获取用户基本信息」权限：评论人显示为「Lark 用户」",
    scopeTitle: "读评论需要 Lark 的「查看评论」权限",
    scopeDescription: "请管理员在 Lark 开发者后台为应用开通「查看评论」并发布版本，然后在这里重新登录一次。",
    repliesLabel: "回复",
  },
  /** 会话（需求看板接入 Lark X4；需求 4.5、4.6、4.10、11.2「开工」「会话里的 Lark 工具」）。 */
  session: {
    start: "开工",
    startHint: "从这一行开会话：Agent 能读这一行与它链接的 Lark 文档，改 Lark 前会请你确认",
    /** 开工对话框顶部（R27：不阻止，推荐先登录）。 */
    gate: {
      signedOut: "没登录 Lark，需求卡只有标题与链接",
      relogin: "Lark 登录已过期，需求卡只有标题与链接",
      setup: "还没设置 Lark，需求卡只有标题与链接",
      appError: "Lark 应用有问题，需求卡只有标题与链接",
      description: "会话里随时登录后，Agent 就能读到完整内容。",
      signIn: "用 Lark 登录（推荐）",
      relogIn: "重新登录（推荐）",
      goSetup: "去设置",
      startAnyway: "仍然开工",
    },
    /** 会话头部与列表里的标记。 */
    mark: "Lark",
    chip: (code: string | null, title: string) => (code === null ? `${title} · Lark` : `${code} ${title} · Lark`),
    untitled: "（无标题）",
    /** 会话顶部的横幅（需求 11.2「会话里的 Lark 工具」列）。 */
    banner: {
      signedOut: "Lark 未登录：会话里的 Lark 工具要登录后才能用，登录后接着用，不用重开会话。",
      relogin: "Lark 登录已过期：重新登录后接着用，不用重开会话。",
      setup: "还没设置 Lark：设置并登录后，会话里的 Lark 工具才能用。",
      appError: "Lark 应用有问题：去设置看看原因。",
      signIn: "登录",
      relogIn: "重新登录",
      goSetup: "去设置",
    },
    /** 会话右栏「需求」标签里的 Lark 行。 */
    materials: {
      openDetail: "打开这一行",
      openInLark: "在 Lark 打开",
      loading: "正在从 Lark 读取这一行…",
      oldTable: "这一行来自之前接的表",
      snapshot: "SuDuo 记下的标题",
    },
    /** Lark 行详情页的右栏（与 SuDuo 需求详情页的属性栏同一样子）。 */
    rail: {
      label: "这一行的属性",
      code: "短代号",
      noCode: "还没在 SuDuo 里用过",
      column: "分列",
      priority: "优先级",
      assignee: "负责人",
      tags: "模块 / 标签",
      none: "无",
      sessions: "本机会话",
    },
    /** 卡片上的标记。 */
    marker: {
      running: "会话进行中",
      sessions: (count: number) => `本机有 ${String(count)} 个会话`,
    },
  },
  /** 项目设置 › Lark 看板（需求 4.2、4.11）。 */
  settings: {
    /** 哪几列算结束（K3 / KB3）：由项目管理员逐列指定；没指定过按列名认。 */
    ended: {
      title: "哪几列算结束",
      hint: "需求走到哪一步只认看板。体检、交付收尾的提示、概览页的卡片都按这里的结果。",
      summary: (done: readonly string[], cancelled: readonly string[], configured: boolean) =>
        `${configured ? "团队指定的" : "按列名认的（还没指定过）"}：${[done.length > 0 ? `做完了 = ${done.join("、")}` : "", cancelled.length > 0 ? `不做了 = ${cancelled.join("、")}` : ""].filter((part) => part !== "").join("；")}`,
      noneGuessed: "还没指定过，从列名也认不出哪一列算结束：Lark 行的状态现在比不了。",
      noneConfigured: "团队指定的：没有哪一列算结束。",
      allMissing: "团队指定过，但指定的列现在在表里一列都找不到了。",
      missing: (names: readonly string[]) =>
        `团队指定的${names.map((name) => `「${name}」`).join("")}在表里找不到了（可能在 Lark 里改了名或删了）：原来在这些列的行现在按没结束算。点「设置」重新指定。`,
      edit: "设置",
      kinds: { open: "没结束", done: "做完了", cancelled: "不做了" },
      save: "保存",
      cancel: "取消",
      saved: "已保存：之后按这里指定的算。",
      changedElsewhere: "看板的配置刚被别人改过（断开了，或换了表、换了分列字段），这里的选择没有保存。已刷新，请按现在的列重新指定。",
      needColumns: "登录 Lark、读到看板之后才能设置（要先知道有哪些列）。",
      unsupported: "团队服务器的版本比较早，还存不了这一项：现在按列名认。升级团队服务器后可以在这里指定。",
    },
    heading: "Lark 看板",
    notConnected: "还没接 Lark 看板。接入后，需求页可以在 SuDuo 看板和 Lark 看板之间切换，两边数据不互通。",
    connected: (table: string, site: string) => `表「${table}」· ${site}`,
    mappingLabel: "字段对应：",
    mappingUnknown: "登录 Lark 后显示字段名",
    issues: (slots: string) => `对不上的字段：${slots}。请点「改字段对应」重选。`,
    loadingConfig: "正在读取这个项目的看板配置…",
    connect: "接入 Lark 看板",
    editMapping: "改字段对应",
    changeTable: "换表",
    disconnect: "断开",
    /** rooms / sessions：已挂在 Lark 行上的讨论数（团队服务器上）与本机会话数；数不出来时为 null（需求 4.11）。 */
    disconnectConfirm: {
      title: "断开 Lark 看板？",
      description: (rooms: number | null, sessions: number | null) =>
        `需求页不再显示 Lark 看板。${keptLine(rooms, sessions)}随时可以重新接回。`,
      confirm: "断开",
    },
    changeTableConfirm: {
      title: "换一张 Lark 表？",
      description: (rooms: number | null, sessions: number | null) =>
        `接上新表后，Lark 看板显示新表。${keptLine(rooms, sessions)}挂在旧表行上的打开时仍按旧表显示。`,
      confirm: "换表",
    },
    disconnected: "已断开 Lark 看板",
    failures: {
      disconnect: "没能断开 Lark 看板",
    },
  },
  /** 接入向导（需求 11.3「项目设置 › Lark 看板」线框）。 */
  connect: {
    title: "接入 Lark 看板",
    editTitle: "改字段对应",
    changeTitle: "换一张 Lark 表",
    description: "SuDuo 以你的 Lark 身份读这张表；表地址和字段对应存在团队服务器，登录信息只在这台电脑上。",
    step1: "① 粘贴链接",
    step2: "② 字段对应",
    step3: "③ 确认接入",
    linkLabel: "表或视图的链接",
    linkPlaceholder: "https://….larksuite.com/base/…?table=…&view=…",
    linkHint: "多维表格或知识库里的多维表格都可以。",
    inspect: "识别",
    inspectFirst: "先粘贴链接",
    loginFirst: "先登录 Lark",
    recognized: (base: string, table: string | null, view: string | null) =>
      [`多维表格「${base}」`, table === null ? null : `表「${table}」`, view === null ? null : `视图「${view}」`].filter((part) => part !== null).join(" · "),
    missingTable: "链接里的表在这个多维表格里找不到了（可能已删除，或你没有权限），请重新选一张表。",
    tableLabel: "表",
    tablePlaceholder: "选择要接入的表",
    pickTable: "这个多维表格里有几张表，请选一张。",
    viewLabel: "视图（可选）",
    noView: "不按视图（全部行）",
    slots: {
      title: "标题",
      column: "看板分列",
      priority: "优先级",
      assignee: "负责人",
      tags: "模块 / 标签",
      links: "链接",
      sections: "分段文字",
    } satisfies Record<LarkMappingSlot, string>,
    slotHints: {
      title: "卡片标题，通常是主字段",
      column: "单选字段，选项就是看板的列",
      priority: "单选字段",
      assignee: "人员或文本字段",
      tags: "单选、多选或文本，用来筛选",
      links: "超链接字段，如需求文档、设计稿",
      sections: "详情里分段显示的文字，如进展、待决策",
    } satisfies Record<LarkMappingSlot, string>,
    none: "不对应",
    pick: "请选择",
    pickSome: "选择字段",
    selectedCount: (count: number) => `已选 ${String(count)} 个`,
    noSingleSelect: "这张表没有单选字段，看板没法分列。请在 Lark 里加一个单选字段（如「状态」）后重新识别。",
    noTitleField: "这张表没有可以当标题的字段。",
    preview: "预览（前 3 行）",
    previewEmpty: "这张表还没有行（或按你的权限看不到），接入后有行就会显示。",
    confirmNote: "接入后，需求页出现「SuDuo 看板 ｜ Lark 看板」切换。挂在 SuDuo 需求上的会话和讨论不受影响。",
    connect: "接入",
    save: "保存",
    cancel: "取消",
    connected: "已接入 Lark 看板",
    saved: "已保存字段对应",
    endedCleared: "分列字段或表换了，原来指定的「哪几列算结束」不再适用，已清掉：现在按列名认，需要的话在下面重新指定。",
    goLook: "去看看",
    failed: "没能接入 Lark 看板",
    inspectFailed: (message: string) => `没能识别：${message}`,
    requiredHint: "标题和看板分列必须选",
  },
  /** 手机端只读列表与单栏详情（手机端适配 M2）。 */
  mobile: {
    allColumnsTab: "全部",
    columnTabsLabel: "按分列筛选",
    readOnlyHint: "Lark 看板为只读视图，编辑请前往 Lark",
    moreInfo: "代码目录、会话与 AI 协作",
  },
};
