import type {
  AgentRunCodexError,
  AgentRunFailureCategory,
  AgentRunStatus,
  AgentShareDuration,
  ChangeProposalFailureCode,
  ChangeProposalOperation,
  ChangeProposalStatus,
} from "@suduo/cloud-contracts";
import type { ReactNode } from "react";

/** 讨论房间与共享 Agent（需求十一、快捷入口需求）：讨论页、悬浮窗口与入口、需求下的讨论、共享面板、任务状态。 */
export const rooms = {
  /** 读屏标签里各段之间的分隔（「REQ-1 讨论，4 条未读，有人 @ 你」）。 */
  labelSeparator: "，",
  /** 「已归档」标记。 */
  archived: "已归档",
  /** 读屏标签里的「已归档」一段。 */
  archivedState: "已归档",
  unread: (count: number) => `${String(count)} 条未读`,
  mentioned: "有人 @ 你",
  noRooms: "这个项目还没有讨论",
  loadFailed: (message: string) => `查不到讨论：${message}`,
  roomLoadFailed: (message: string) => `查不到这个讨论：${message}`,
  usersLoadFailed: (message: string) => `查不到人员列表：${message}`,
  opening: "正在打开讨论",
  kind: {
    project: "项目讨论",
    requirement: "需求讨论",
    /** 挂在 Lark 的一行上的讨论（需求看板接入 Lark X5）。 */
    external: "Lark 需求讨论",
  },
  page: {
    regionLabel: "讨论区",
    emptyDescription: "项目讨论会在第一次打开时自动建立；需求下的讨论在需求详情里新建。",
    roomNotFound: "查不到这个讨论：它可能已被移走，或链接有误。",
  },
  list: {
    label: "讨论列表",
    title: "讨论",
    loading: "正在加载讨论",
    loadFailed: (message: string) => `查不到讨论列表：${message}`,
    activeLabel: "进行中的讨论",
    archivedToggle: (count: number) => `已归档 ${String(count)}`,
    archivedLabel: "已归档的讨论",
    requirementHint: "需求下的讨论在需求详情里新建。",
    /** 讨论列表跟着当前看板（R14）：分段选择的读屏名。 */
    scopeLabel: "按看板筛选讨论",
    /** 手机端房间列表里的「@ 我」标记。 */
    mentionMe: "@ 我",
  },
  header: {
    archivedToast: (name: string) => `已归档「${name}」`,
    unarchivedToast: (name: string) => `已取消归档「${name}」`,
    undo: "撤销",
    projectScope: "项目讨论 · 所有人都在",
    requirementPrefix: "需求",
    /** 外部讨论的「所属：[Lark] 标题 ›」。 */
    externalPrefix: "所属",
    externalLink: (title: string) => `打开 Lark 行「${title}」的详情`,
    openInLark: "在 Lark 打开",
    /** 这一行在 Lark 里读不到（R15：只提示，讨论照常）。 */
    rowMissing: "Lark 里找不到这一行（可能已删除，或你没有权限）",
    /** 需求 4.11：断开后、换表后的外部讨论（只提示，讨论照常可用）。 */
    boardDisconnected: "这个项目已不再接 Lark 看板",
    oldTable: "这一行来自之前接的表",
    join: "加入讨论",
    moreActions: "房间的更多操作",
    rename: "改名…",
    archive: "归档",
    unarchive: "取消归档",
    /** 手机端房间顶栏副标题与「⋯」菜单项。 */
    subtitle: (members: number, sharedAgents: number) =>
      sharedAgents > 0 ? `${String(members)} 位成员 · ${String(sharedAgents)} 个共享 Agent` : `${String(members)} 位成员`,
    membersItem: (count: number) => `成员（${String(count)}）`,
    sharedAgentsItem: (count: number) => (count > 0 ? `共享 Agent（${String(count)}）` : "共享 Agent"),
    pendingShareRequests: (count: number) => `${String(count)} 条共享申请待处理`,
    viewRequirement: (code: string) => `查看需求 ${code}`,
    viewLarkRow: "查看 Lark 行详情",
  },
  rename: {
    title: "给讨论改名",
    nameLabel: "名称",
    nameRequired: "名称不能为空",
    cancel: "取消",
    save: "保存名称",
  },
  members: {
    /** online 为 null：成员列表还没取回来，不说在线人数。 */
    buttonLabel: (count: number, online: number | null) =>
      `成员 ${String(count)} 人${online === null ? "" : `，${String(online)} 人在线`}`,
    heading: (count: number) => `成员 ${String(count)}`,
    onlineCount: (count: number) => `${String(count)} 人在线`,
    loadFailed: (message: string) => `查不到成员：${message}`,
    listLabel: "成员",
    online: "在线",
    offline: "离线",
    add: "添加成员",
    searchPlaceholder: "搜索要拉进来的人",
    loading: "正在加载成员…",
    noneToAdd: "没有可以添加的人",
    added: (name: string) => `已把 ${name} 拉进讨论`,
    /** 云端只加项目成员，不在项目里的人跳过（项目成员与角色 K8）。 */
    skipped: (names: readonly string[]) => `${names.join("、")} 不在这个项目里，已跳过`,
  },
  body: {
    loadingMessages: "正在加载消息",
    messagesLoadFailed: (message: string) => `查不到消息：${message}`,
    emptyTitle: "还没有消息",
    emptyDescription: "发第一条消息开始讨论；同事把 Agent 共享进来后，@ 它就能直接问代码层面的问题。",
    composerPlaceholder: (room: string) => `在「${room}」里发消息，@ 同事或共享进来的 Agent`,
    resizeSide: "调整话题栏宽度",
  },
  stream: {
    label: "消息记录",
    loadOlder: "更早的消息 · 加载更多",
    start: "这是讨论的开始",
    newMessages: "有新消息",
  },
  message: {
    systemAuthor: "系统",
    /** 改动提案写入后讨论里的系统消息（X6）：「X 确认写入了 Lark · 字段」。 */
    proposalApplied: (actor: string, operation: ChangeProposalOperation, fields: readonly string[]) => {
      const list = fields.length === 0 ? "" : ` · ${fields.join("、")}`;
      return operation === "create" ? `${actor} 在 Lark 里新建了一行${list}` : operation === "delete" ? `${actor} 在 Lark 里删除了一行` : `${actor} 确认写入了 Lark${list}`;
    },
    /** 所有者已不在项目里，他的 Agent 在这个讨论里停止共享（项目成员与角色 4.6）。 */
    agentShareClosed: (owner: string, agent: string, device: string) => `${owner} 的 ${agent} · ${device} 已停止在这里共享：${owner} 已不在这个项目里`,
    someone: "有人",
    label: (name: string, time: string) => `${name}，${time}`,
    replyLabel: (name: string) => `回复 ${name} 的消息`,
    reply: "回复",
    moreActions: "更多操作",
    sendToSession: "发到我的会话…",
    /** 手机端消息长按 / 「…」操作面板。 */
    actionsTitle: "消息操作",
    replyThread: "回复（进入话题）",
    quoteToComposer: "引用到输入框",
    copyText: "复制文字",
    copied: "已复制消息文字",
    copyFailed: "没能复制，请手动选取",
    /** 发送中的占位取不到自己名字时的称呼。 */
    me: "我",
    pendingLabel: (name: string) => `${name}，发送中`,
    sending: "发送中…",
    attachedFiles: (count: number) => `附带 ${String(count)} 个文件`,
  },
  /** 房间列表里「最后一条」的预览：没有文字时按第一个文件。 */
  preview: {
    image: "[图片]",
    video: "[视频]",
    file: (name: string) => `[文件] ${name}`,
    /** 多个附件：first 是第一个附件的预览，count 是附件总数（「[文件] a.pdf 等 3 个」）。 */
    more: (first: string, count: number) => `${first} 等 ${String(count)} 个`,
  },
  thread: {
    title: "话题",
    runTitle: "执行过程",
    close: "关闭话题",
    loading: "正在加载话题",
    loadFailed: (message: string) => `查不到这个话题：${message}`,
    noReplies: "还没有回复",
    replies: (count: number) => `${String(count)} 条回复`,
    lastReply: (time: string) => `最后回复 ${time}`,
    repliesLoadFailed: (message: string) => `查不到这个话题的回复：${message}`,
    loadOlder: "加载更早的回复",
    composerPlaceholder: "回复话题，@ 可以继续问 Agent",
  },
  composer: {
    shareRequested: (owner: string, agent: string) => `已向 ${owner} 申请共享 ${agent}`,
    archived: "这个讨论已归档，只能查看历史。需要继续讨论时，在右上角「更多」里取消归档。",
    sendFailed: (message: string) => `没能发出：${message}。内容已放回输入框。`,
    retry: "重试",
    dropFiles: "松开以把文件加入这条消息",
    filesLabel: "要发送的文件",
    messageLabel: (room: string) => `在「${room}」里发消息`,
    replyLabel: "回复话题",
    attachTitle: "添加文件（也可以直接粘贴或拖进来）",
    attach: "文件",
    fileInputLabel: "选择要发送的文件",
    mentionTitle: "@ 同事或共享进来的 Agent",
    mentionLabel: "插入 @",
    keyHint: "Enter 发送 · Shift+Enter 换行",
    keyHintTouch: "Enter 换行 · 点右侧按钮发送",
    waitForUpload: "等文件传完再发送",
    sendTitle: "发送（Enter）",
    send: "发送",
    /** 手机端输入框「＋」面板与占位文案。 */
    moreTitle: "添加",
    moreLabel: "添加附件或 @",
    takePhoto: "拍照",
    photoLibrary: "相册",
    chooseFile: "文件",
    mentionAction: "@ 提及",
    placeholderMobile: "发消息，@ 成员或 Agent…",
    file: {
      retry: (name: string) => `重新上传 ${name}`,
      remove: (name: string) => `移除 ${name}`,
      progress: (name: string) => `${name} 上传进度`,
      failed: "上传失败",
      /** 粘贴的截图没有文件名时，草稿里显示的名字。 */
      pastedImageName: "粘贴的图片.png",
      tooLarge: "文件超过 300 MB，无法上传",
    },
  },
  mention: {
    listLabel: "选择要 @ 的人或 Agent",
    people: "成员",
    agents: "Agent",
    sessions: "会话",
    mySessions: "我的会话（只有你看得到）",
    newSession: "＋ 新会话…",
    sessionScope: {
      requirement: (number: number) => `需求 #${String(number)}`,
      project: "项目",
    },
    mySessionNote: {
      unshared: "未共享",
      archived: "已归档",
    },
    newSessionDialog: {
      title: "新建会话",
      requirementDescription: (code: string) => `为 ${code} 新建一个会话，并插入到这条消息里 @ 它。`,
      projectDescription: "为这个项目新建一个会话，并插入到这条消息里 @ 它。",
      agentLabel: "选择 Agent",
      loading: "正在加载本机 Agent…",
      loadFailed: (message: string) => `查不到本机 Agent：${message}`,
      noUsable: "没有可用的本机 Agent，请先在设置里安装或启用。",
      agentNotReady: (agent: string, status: string) => `${agent} · ${status}`,
      createFailed: (message: string) => `没能新建会话：${message}`,
      cancel: "取消",
      submit: "新建并 @",
    },
    /** 「@ 所有人」候选在列表里显示的名字（插进正文的文字见下面的 text.everyone）。 */
    everyone: "所有人",
    everyoneNote: "提醒所有人，不唤起 Agent",
    online: "在线",
    loading: "正在加载成员…",
    noMatch: "没有匹配的人或 Agent",
    /** 离线但已共享的 Agent：@ 了照样发出，消息下显示「离线，未执行」，触发人之后可以重试。 */
    offlineHint: "离线时 @ 不会执行，之后可在消息上重试",
    agentNote: {
      available: "可用",
      offline: "离线",
      unsharedMine: "未共享 · 在「共享 Agent」里开启",
      unsharedRequested: "未共享 · 已申请",
      unsharedRequest: "未共享 · 回车申请共享",
    },
    /**
     * 选中候选后插进正文的文字（不含 @），按发送者的界面语言写；
     * 高亮时各语言的写法都认（model.ts 的 mentionHighlights），所以别人用另一种语言看也能高亮。
     */
    text: {
      everyone: "所有人",
      /** 「陈思远的Codex」；同一个人有多台设备时带设备名「陈思远的Codex·MacBook Pro」。agent 是 Agent 的产品名。 */
      agent: (owner: string, agent: string, device: string | null) =>
        device === null ? `${owner}的${agent}` : `${owner}的${agent}·${device}`,
    },
  },
  files: {
    video: (name: string) => `视频 ${name}`,
    audio: (name: string) => `音频 ${name}`,
    imagePreview: "图片预览",
    viewImage: (name: string) => `查看图片 ${name}`,
    download: (name: string) => `下载 ${name}`,
    preview: (name: string) => `在新标签页预览 ${name}`,
    previewUnavailable: "这张图片没法在线预览，可以下载后查看。",
    downloadAction: "下载",
    downloadOriginal: "下载原图",
  },
  agent: {
    /** 「陈思远 的 Codex」：Agent 在消息、状态行里的名字；agent 是 Agent 的产品名（Codex、Claude Code……）。 */
    name: (owner: string, agent: string) => `${owner} 的 ${agent}`,
    /** 「陈思远 的 Codex · MacBook Pro」：需要区分设备时（@ 候选、共享面板）的名字。 */
    withDevice: (owner: string, agent: string, device: string) => `${owner} 的 ${agent} · ${device}`,
    /** 「陈思远的 Claude Code ·「导出接口」」：共享会话在 @ 候选、状态行、卡片、消息与详情里的名字。 */
    sessionName: (owner: string, agent: string, name: string) => `${owner}的 ${agent} ·「${name}」`,
    available: "可用",
    offline: "离线",
  },
  run: {
    status: {
      queued: "排队中",
      running: "执行中",
      completed: "已完成",
      failed: "失败",
      stopped: "已停止",
      offline: "离线，未执行",
    } satisfies Record<AgentRunStatus, string>,
    stopping: "正在停止…",
    ahead: (count: number) => `前面还有 ${String(count)} 个`,
    queuedAhead: (status: string, count: number) => `${status}（前面还有 ${String(count)} 个）`,
    /** 共享会话的进度（讨论与会话互通）：在主人会话的本机队列里还没轮到 / 等主人确认。 */
    queuedInSession: (count: number) => `在会话里排队，前面还有 ${String(count)} 个`,
    awaitingOwnerApproval: "等主人确认",
    lineLabel: (agent: string, status: string) => `${agent}：${status}。打开话题`,
    stop: "停止",
    stopLabel: (agent: string) => `停止 ${agent} 的任务`,
    retry: "重试",
    retryLabel: (agent: string) => `重试 ${agent} 的任务`,
    elapsed: (duration: string) => `用时 ${duration}`,
    viewDetail: "查看详情",
    /**
     * 外部讨论的任务读到的需求内容来自哪里（需求 4.7 / 11.2「讨论任务里 Agent 所有者的状态」，R26），键是 code。
     * owner 是 Agent 所有者的名字。
     */
    context: {
      owner_lark_read: (owner: string) => `需求内容来自 ${owner} 的 Lark 权限`,
      owner_lark_signed_out: (owner: string) => `${owner} 的 Lark 未登录，只读到标题`,
      owner_lark_no_access: (owner: string) => `${owner} 在 Lark 里打不开这一行，只读到标题`,
      owner_lark_unavailable: (owner: string) => `${owner} 这次没读到 Lark 内容，只读到标题`,
      owner_lark_not_in_board: (owner: string) => `这一行不在本项目接入的 Lark 表里，没有用 ${owner} 的 Lark 权限读，只读到标题`,
    },
    /** 发起人可以在话题里 @ 所有者提醒一下（普通消息）。 */
    remind: (owner: string) => `提醒 ${owner} 登录`,
    remindAccess: (owner: string) => `提醒 ${owner}`,
    remindLabel: (owner: string) => `在话题里 @ ${owner} 提醒一下`,
    remindSignedOutBody: (mention: string) => `${mention} 你的 SuDuo 里 Lark 还没登录（或登录已过期），讨论里的 Agent 只读到了这一行的标题。登录后可以再 @ 一次 Agent。`,
    remindNoAccessBody: (mention: string) => `${mention} 你在 Lark 里打不开这一行，讨论里的 Agent 只读到了标题。可以在 Lark 里申请这一行的权限。`,
    reminded: "已在话题里提醒",
    remindedButton: "已提醒",
    remindFailed: "没能发出提醒",
    /**
     * 任务失败 / 停止 / 离线的原因，键是原因 code（中英双语技术设计 §4.3）。云端与所有者本机只存 code + 参数，
     * 各人按自己的语言看；参数里的路径、报错原文是所有者本机写下的原文，原样嵌进来。
     */
    reason: {
      not_shared: "未共享到这个房间",
      owner_offline: "所有者不在线",
      share_closed: "共享已关闭",
      share_expired: "共享已到期",
      owner_disconnected: "所有者本机下线，执行中断",
      stopped_by_owner: "所有者停止了任务",
      stopped_by_requester: "发起人停止了任务",
      no_local_folder: "这台电脑没有为这个项目关联代码目录",
      local_folder_unavailable: (path: string) => `这台电脑为这个项目关联的代码目录不可用（${path}），需要所有者重新关联`,
      trigger_message_missing: "找不到触发这次任务的消息",
      stopped_before_start: "开始执行前被叫停",
      stopped_while_running: "执行中被叫停",
      interrupted_locally: "在所有者电脑上被中断",
      stalled: (minutes: number) => `执行中断：${String(minutes)} 分钟没有任何进展`,
      local_start_failed: (detail: string) => `没能在本机开始执行：${detail}`,
      run_error: (detail: string) => `执行失败：${detail}`,
      reply_rejected: (detail: string) => `回答没能发到房间：${detail}`,
      local_service_restarted: "执行中断（本机服务重启）",
      result_not_delivered: "执行结果没能发回房间，详情见所有者本机的房间任务会话",
      start_connection_lost: "开始执行时与需求服务的连接中断，这次没有执行，可以重试",
      session_missing: "这台电脑上找不到被共享的会话（可能已删除）",
      session_gone: "被共享的会话已归档或删除",
      owner_cancelled: "主人从会话的排队里撤掉了这条请求",
      /** 回合失败：Codex 错误码 / 按状态码归类 / 报错原文 / 原因未知。 */
      turn_failed: {
        codexError: {
          contextWindowExceeded: "这段对话已经超出模型的上下文窗口。可以在新话题里重新 @，或请所有者处理。",
          usageLimitExceeded: "所有者的模型用量已经到上限，请稍后再试。",
          unauthorized: "所有者电脑上的模型服务认证失败（401），需要所有者检查模型服务设置。",
          serverOverloaded: "模型服务现在很忙，请稍等一会儿再重试。",
          internalServerError: "模型服务暂时出错，请稍后重试。",
          badRequest: "模型服务拒绝了这次请求，可能是参数或附件不被支持。",
          sandboxError: "命令没能在只读沙箱里运行。",
          rateLimitExceeded: "模型服务限流了，请稍等几分钟再重试。",
          misalignmentPolicyViolation: "这次请求触发了模型服务的安全策略，已停止。可以换个说法再试。",
          sessionBudgetExceeded: "这个话题的用量预算已经用完，可以在新话题里重新 @。",
          cyberPolicy: "请求涉及网络安全相关内容，被模型服务的安全策略拦下了。",
        } satisfies Record<AgentRunCodexError, string>,
        category: {
          rate_limited: "模型服务限流（429），请稍等几分钟再重试。",
          unauthorized: "所有者电脑上的模型服务认证失败（401），需要所有者检查模型服务设置。",
          forbidden: "模型服务拒绝了请求（403），所有者的凭证可能没有权限使用这个模型。",
          server_error: "模型服务暂时出错，请稍后重试。",
          timeout: "模型服务响应超时，请稍后重试。",
        } satisfies Record<AgentRunFailureCategory, string>,
        detail: (detail: string) => `执行失败：${detail}`,
        unknown: "执行失败，原因未知。",
      },
    },
  },
  runDetail: {
    back: "返回话题",
    loading: "正在加载执行过程",
    loadFailed: (message: string) => `查不到执行过程：${message}`,
    emptyQueued: "还在排队",
    emptyOffline: "没有执行",
    emptyNone: "还没有执行过程",
    offlineDescription: "所有者不在线或没有共享，这次没有执行。",
    emptyDescription: "开始执行后，这里会显示 Agent 查看了哪些文件、运行了哪些命令和它的回答。",
  },
  share: {
    button: "共享 Agent",
    buttonLabel: (shared: number, incoming: number) =>
      `共享 Agent${shared > 0 ? `，已共享 ${String(shared)} 个` : ""}${incoming > 0 ? `，${String(incoming)} 个申请待处理` : ""}`,
    duration: {
      until_closed: "直到我关闭",
      two_hours: "2 小时",
      today: "今天",
    } satisfies Record<AgentShareDuration, string>,
    /** 共享的到期说明：没有到期时间 / 到某个时刻（时刻由调用方按当前语言格式化）。 */
    expires: {
      untilClosed: "直到关闭",
      until: (time: string) => `到 ${time}`,
    },
    sharedHere: "本房间已共享",
    sharesLoadFailed: (message: string) => `查不到共享：${message}`,
    noneShared: "还没有人把 Agent 共享到这里。",
    incomingTitle: "待你处理的申请",
    incomingDurationLabel: "开启后共享多久",
    /** 「小王 申请使用 陈思远 的 Codex」：Agent 名字是调用方渲染好的节点。 */
    incomingRequest: (requester: string, agent: ReactNode): ReactNode[] => [requester, " 申请使用 ", agent],
    accept: "开启",
    ignore: "忽略",
    requestableTitle: "可以申请的 Agent",
    agentsLoadFailed: (message: string) => `查不到 Agent 列表：${message}`,
    noneRequestable: "同事的 Agent 都已经在这里了，或者还没有人登记 Agent。",
    request: "申请共享",
    requestLabel: (agent: string) => `申请共享 ${agent}`,
    requested: "已申请",
    requestedLabel: (agent: string) => `已申请 ${agent}`,
    myAgent: {
      title: "我的 Agent",
      loadFailed: (message: string) => `查不到本机 Agent：${message}`,
      /** message：本机服务给的原因（原样显示）；没有时用默认说明。 */
      unregistered: (message: string | null) =>
        `本机 Agent 还没登记${message === null ? "：登录并打开本机 SuDuo 后会自动登记。" : `：${message}`}`,
      unavailable: (message: string | null) => `本机 Agent 暂时不可用${message === null ? "，稍后再试。" : `：${message}`}`,
      /** 共享本机其他 Agent 的选择框（多 Agent S6）。 */
      shareAnother: "共享本机的其他 Agent…",
      shareAnotherLabel: "选择要共享到这个房间的本机 Agent",
      /** 不能用的 Agent 在选项里的说明：「Gemini CLI · 未登录」。 */
      anotherNotReady: (agent: string, status: string) => `${agent} · ${status}`,
      /** ADR-0026 R4：做不到「讨论里的任务读不到 SuDuo 数据目录」的 Agent（如 OpenCode）在选项里的说明。 */
      notShareable: (agent: string) => `${agent} · 不能共享进讨论`,
      /** 已登记的这类 Agent 行下的说明。 */
      notShareableNote: (agent: string) =>
        agent === "OpenCode"
          ? `${agent} 不能共享进讨论：它挡不住讨论里的任务读你的 SuDuo 数据目录与 Agent 登录文件（项目里的软链接、项目所在的 git 仓库都能绕过）。讨论里 @ 它不会执行，请改用 Codex 或 Claude Code。`
          : `${agent} 不能共享进讨论：它还不能保证讨论里的任务读不到你的 SuDuo 数据目录与 Agent 登录文件。讨论里 @ 它不会执行，请改用 Codex 或 Claude Code。`,
      /** 没有任何房间共享着时，可以不再在讨论里提供它（停止登记，以后可以再添加）。 */
      removeLabel: (agent: string) => `不再在讨论里提供 ${agent}（以后可以再添加）`,
      /** 有共享会话在讨论里使用该种类时不能去掉（讨论与会话互通）。 */
      sessionShareInUse: "有会话共享在讨论里，正在使用",
      /** ADR-0016 第 7 条：共享开关旁的说明，只告知、不限制。 */
      subscriptionNote:
        "个人订阅（如 Claude Pro / Max、ChatGPT Plus / Pro）按个人日常使用设计，团队长期共用建议改用厂商的团队或企业订阅（如 Claude Team / Enterprise、ChatGPT Business）或 API Key。",
      switchLabel: (agent: string) => `把 ${agent} 共享到这个房间`,
      /** 共享开关的悬停提示（2026-10-18 用户定：讨论里 Agent 的本机边界先提示、不限制）。 */
      switchRiskTip:
        "共享后，讨论里的人 @ 它时，它在你这台电脑上运行：能读到你电脑上的文件（SuDuo 的数据目录、Agent 的登录文件与会话记录除外），能连到本机端口，但没有口令调不动 SuDuo 的接口。只在信任的讨论里共享，用完记得关掉。",
      durationLabel: "共享多久",
      notShared: (duration: string) =>
        `没有共享到这个房间。打开后按「${duration}」共享，房间里的人可以 @ 它提问，它在你的电脑上只读地分析。`,
      shared: (expires: string) => `已共享 · ${expires}。随时可以关闭，正在执行的任务会停止。`,
      noMapping: "这个项目还没关联你电脑上的代码目录，Agent 回答不了代码相关的问题。",
      linkFolder: "关联代码目录",
      /** room 为 null：在执行的任务属于一个本地没缓存的房间。 */
      activeRun: (room: string | null, queued: number) =>
        `正在为${room === null ? "另一个讨论" : `「${room}」`}执行${queued > 0 ? `，还有 ${String(queued)} 个在排队` : ""}`,
      activeRuns: (count: number, queued: number) => `正在为讨论执行 ${String(count)} 个任务${queued > 0 ? `，还有 ${String(queued)} 个在排队` : ""}`,
      queued: (count: number) => `还有 ${String(count)} 个在排队`,
    },
    mySessions: {
      title: "我的会话",
      loadFailed: (message: string) => `查不到我的会话：${message}`,
      empty: "这个项目还没有可共享的本机主会话。",
      durationLabel: "共享会话多久",
      switchLabel: (title: string) => `把会话「${title}」共享到这个讨论`,
      nameLabel: (title: string) => `共享会话「${title}」的名字`,
      namePlaceholder: "共享名字",
      confirm: {
        title: (title: string) => `把「${title}」共享到讨论`,
        intro: "共享后：",
        pointPermissions: "讨论里的人能 @ 它做任何事，权限和工具和你自己用时一样",
        pointHistory: "它过去的对话可能随回答出现在讨论里",
        pointServer: "回答和执行过程会存到团队服务器",
        pointQuota: (agent: string) => `用的是你的 ${agent} 账号和额度`,
        cancel: "取消",
        submit: "共享",
      },
    },
  },
  /** 所有者收到的「申请共享」提醒。 */
  shareRequestToast: {
    message: (requester: string, room: string | null, agent: string, device: string) =>
      `${requester} 想在${room === null ? "一个讨论" : `「${room}」`}里使用你的 ${agent}（${device}）`,
    accept: "开启共享",
    accepted: "已共享到今天结束",
  },
  failures: {
    loadOlderMessages: "没能加载更早的消息",
    loadOlderReplies: "没能加载更早的回复",
    saveRoom: "没能保存房间",
    join: "没能加入",
    addMembers: "没能添加成员",
    openShare: "没能开启共享",
    closeShare: "没能关闭共享",
    openSessionShare: "没能共享会话",
    updateSessionShare: "没能更新共享会话",
    closeSessionShare: "没能关闭共享会话",
    mentionSession: "没能准备 @ 这个会话",
    removeAgent: "没能移除这个 Agent",
    requestShare: "没能申请共享",
    resolveRequest: "没能处理申请",
    stopRun: "没能停止",
    retryRun: "没能重试",
  },
  /** 需求详情的「讨论」区块。 */
  requirementRooms: {
    title: "讨论",
    create: "新建讨论",
    loadFailed: (message: string) => `查不到这条需求的讨论：${message}`,
    empty: "还没有讨论：需要和同事即时商量、请人共享 Agent 一起看代码时开一个",
    linkLabel: (name: string, archived: boolean, unread: number) =>
      `${name}${archived ? "（已归档）" : ""}${unread > 0 ? `，${String(unread)} 条未读` : ""}`,
    lastMessage: (author: string, preview: string) => `${author}：${preview}`,
  },
  /** 新建需求讨论的对话框。 */
  createDialog: {
    /** 缺省名字：存成房间名（用户数据），按创建者的语言生成。 */
    defaultName: (code: string) => `${code} 讨论`,
    title: "新建讨论",
    description: (code: string) => `挂在 ${code} 下。房间对所有人可见、可加入；你、需求负责人和需求创建人会自动在里面。`,
    nameLabel: "名称",
    membersLegend: "再拉几个人（可选）",
    noOthers: "没有其他人可以拉了。",
    failed: (message: string) => `没能新建：${message}`,
    cancel: "取消",
    submit: "新建讨论",
  },
  /** Lark 一行的「讨论」（需求看板接入 Lark X5，需求 4.7）：详情页的区块与新建对话框。 */
  larkRooms: {
    title: "讨论",
    create: "新建讨论",
    loadFailed: (message: string) => `查不到这一行的讨论：${message}`,
    empty: "还没有讨论：需要和同事即时商量、请人共享 Agent 一起看时开一个",
    /** 缺省名字：存成房间名（用户数据），按创建者的语言生成；标题过长时截断。 */
    defaultName: (title: string) => `${title} 讨论`,
    /** code 是这一行的短代号（LK-12），还没有锚点时为 null。 */
    description: (code: string | null, title: string) =>
      `挂在 Lark 的一行${code === null ? "" : ` ${code}`}「${title}」下。房间对所有人可见、可加入；只有你会自动在里面（Lark 的负责人对不上 SuDuo 账号，不自动拉人）。`,
  },
  /** 需求预览面板底部的讨论按钮。 */
  roomButton: {
    loadFailed: (message: string) => `查不到这条需求的讨论：${message}，点击重试`,
    retry: "讨论",
    enter: "进入讨论",
    create: "创建讨论",
    enterLabel: (room: string) => `进入讨论：${room}`,
    menuLabel: (count: number, unread: number, mentioned: boolean) =>
      `进入讨论：${String(count)} 个讨论${unread > 0 ? `，${String(unread)} 条未读` : ""}${mentioned ? "，有人 @ 你" : ""}`,
    newRoom: "新建讨论",
  },
  /**
   * 讨论里的改动提案卡（需求看板接入 Lark X6；需求 4.8、11.2「改动提案卡（我来确认）」、11.3 线框）：
   * 讲「以你的 Lark 身份」「以 Lark 账号 X」，不讲令牌；SuDuo 不拦人，只说明原因与下一步（11.4）。
   */
  proposal: {
    title: "改动提案",
    status: {
      pending: "待确认",
      applied: "已写入",
      dismissed: "不用了",
      failed: "写入失败",
    } satisfies Record<ChangeProposalStatus, string>,
    cardLabel: (status: string) => `改动提案，${status}`,
    unvalidated: "未校验",
    unvalidatedHint: "提案没能在所有者那边核对（读不到这张表的字段，或改的是别的行）。确认前可以展开看看 Lark 当前内容，SuDuo 会以你的身份核对。",
    operation: {
      update: "改字段",
      create: "新建行",
      delete: "删除行",
    } satisfies Record<ChangeProposalOperation, string>,
    mode: { append: "追加", set: "替换" },
    fieldsCount: (count: number) => `改 ${String(count)} 个字段`,
    record: (title: string, code: string | null) => (code === null ? title : `${title}（${code}）`),
    untitled: "（无标题）",
    recordId: (id: string) => `行 ${id}`,
    newRow: "新的一行",
    cleared: "（清空）",
    deleteNote: "删除这一行：Lark 里删除后可能无法恢复。",
    /** 改的不是讨论所属的那一行（X6 复核 H1）：没读到时只说是另一行，读到了带上它现在的标题。 */
    otherRow: "改的不是这个讨论所属的那一行，确认前请核对是哪一行。",
    otherRowNamed: (title: string) => `改的不是这个讨论所属的那一行：Lark 里这一行现在是「${title}」。`,
    currentRecord: (title: string) => `Lark 里这一行现在是「${title}」`,
    showCurrent: "看 Lark 当前内容",
    hideCurrent: "收起 Lark 当前内容",
    previewLoading: "正在以你的 Lark 身份读取…",
    previewAs: (name: string) => `以你的 Lark 账号「${name}」读到`,
    previewFailed: (message: string) => `读不到 Lark 当前内容：${message}`,
    previewSignIn: "用你的 Lark 账号登录后显示当前内容。",
    previewTimeout: "5 秒内没读到当前内容，下面只列要写的内容。",
    previewUnreadable: "读不到当前内容，下面只列要写的内容。",
    renamed: (from: string, to: string) => `字段「${from}」已改名为「${to}」`,
    problems: "对不上的地方（确认前请核对）：",
    dismiss: "不用了",
    apply: "确认写入",
    applyDelete: "删除这一行",
    applying: "正在写入…",
    applyAnyway: "仍然写入",
    retry: "重试",
    copy: "复制内容",
    /** 复制出去的一行：「待决策（追加）：注册是否强制验证手机号？」。 */
    copyField: (name: string, mode: string, value: string) => `${name}（${mode}）：${value}`,
    copied: "已复制提案内容",
    copyFailed: "没能复制，请手动选取",
    openInLark: "在 Lark 打开",
    signIn: "登录 Lark 后写入",
    setup: "设置 Lark 后写入",
    relogin: "重新登录后写入",
    asYou: "以你的 Lark 身份写入",
    appliedBy: (who: string, time: string, larkName: string | null) => (larkName === null ? `${who} ${time} 写入` : `${who} ${time} 以 Lark 账号「${larkName}」写入`),
    dismissedBy: (who: string, time: string) => `${who} ${time} 不用了`,
    dismissedAfter: (who: string) => `之后 ${who} 点了「不用了」，已写入的内容不受影响。`,
    failedBy: (who: string, time: string) => `${who} ${time} 尝试写入`,
    failed: (reason: string) => `写入失败：${reason}`,
    failure: {
      permission: "没有编辑这张表（或这一行）的权限",
      record_not_found: "这一行在 Lark 里找不到了（可能已删除）",
      field_changed: "字段已改名或删除",
      invalid_value: "取值写不进去（字段类型可能变了）",
      login_expired: "Lark 登录已过期",
      unconfirmed: "结果未确认，请先在 Lark 里核对",
      rate_limited: "Lark 太忙了，稍后重试",
      out_of_scope: "这一行不在本项目现在接入的 Lark 表里",
      other: "Lark 没有写成功",
    } satisfies Record<ChangeProposalFailureCode, string>,
    failureField: (reason: string, field: string) => `${reason}（字段「${field}」）`,
    confirmDelete: {
      title: "删除这一行？",
      description: (record: string) => `将以你的 Lark 身份删除「${record}」。Lark 里删除后可能无法恢复。`,
      reading: (record: string) => `将以你的 Lark 身份删除「${record}」（正在读取这一行现在的标题）。Lark 里删除后可能无法恢复。`,
      unreadable: (record: string) => `将以你的 Lark 身份删除「${record}」。读不到这一行现在的标题，请先在 Lark 里核对；Lark 里删除后可能无法恢复。`,
      confirm: "删除这一行",
    },
    appliedToast: "已写入 Lark",
    notRecorded: "已写入 Lark，但 SuDuo 里没记上这次写入。不要再点一次，稍后刷新看看。",
    failedToast: (reason: string) => `写入 Lark 失败：${reason}`,
    dismissFailed: "没能记下「不用了」",
    applyFailed: "没能写入 Lark",
    onRun: (count: number) => `${String(count)} 个改动提案`,
    onRunPending: (count: number) => `${String(count)} 个改动提案待确认`,
  },
  /** 讨论悬浮窗口。 */
  window: {
    kindSuffix: (kind: string) => `（${kind}）`,
    join: "加入",
    openInPage: "在讨论页打开",
    minimize: "收起",
    close: "关闭",
    switchRoom: "切换讨论",
    projectRooms: "本项目的讨论",
    loading: "正在加载…",
    roomNotFound: "查不到这个讨论：它可能已被移走。",
  },
  /** 讨论悬浮入口。stashed：收起在入口里的窗口的房间名。 */
  launcher: {
    fallbackName: "讨论",
    label: (stashed: string | null, unread: number, mentioned: boolean) =>
      `${stashed === null ? "讨论快捷入口" : `恢复讨论窗口：${stashed}`}${unread > 0 ? `，${String(unread)} 条未读` : ""}${mentioned ? "，有人 @ 你" : ""}`,
    title: "讨论（可拖到左边）",
    restoreTitle: (name: string) => `恢复「${name}」`,
    loading: "正在加载讨论…",
    allRooms: "全部讨论…",
    allRoomsLabel: "全部讨论…，进入讨论页",
    currentLabel: (label: string) => `${label}，已在窗口里打开`,
  },
  /** 发到我的会话 / 选中引用到会话（讨论与会话互通 A2 / A3）。 */
  sendToSession: {
    title: "发到我的会话",
    quoteTitle: "引用到会话",
    description: "选一个已有的会话，或新建一个；选好后会跳到该会话并把内容预填在输入框里，不会自动发出。",
    loading: "正在加载我的会话…",
    loadFailed: (message: string) => `查不到我的会话：${message}`,
    empty: "这个项目还没有可发过去的会话，可以新建一个。",
    listLabel: "选择目标会话",
    newSession: "＋ 新会话…",
    cancel: "取消",
    newSessionDialog: {
      title: "新建会话",
      requirementDescription: (code: string) => `为 ${code} 新建一个会话，并把内容预填到输入框里。`,
      projectDescription: "为这个项目新建一个会话，并把内容预填到输入框里。",
      submit: "新建并跳转",
    },
  },
  /** 讨论消息里选中文字后的浮动工具栏与引用块（讨论与会话互通 A3 / D5）。 */
  selection: {
    toolbarLabel: "选中文字操作",
    quoteToSession: "引用到会话",
    singleMessageOnly: "只能在一条消息里选",
    quoteAttribution: (author: string, room: string, time: string, handle: string) =>
      `> —— ${author} · 讨论「${room}」· ${time} [原消息](${handle})`,
  },
  /** 讨论里的会话分享卡片（讨论与会话互通 S3：摘要、展开全文、撤回）。 */
  shareCard: {
    sourceSingleRound: (author: string, agent: string, sessionLabel: string, round: number) =>
      `${author} 分享了 ${agent} 会话「${sessionLabel}」第 ${String(round)} 轮`,
    sourceRoundRange: (author: string, agent: string, sessionLabel: string, roundFrom: number, roundTo: number) =>
      `${author} 分享了 ${agent} 会话「${sessionLabel}」第 ${String(roundFrom)}–${String(roundTo)} 轮`,
    sourceExcerpt: (author: string, agent: string, sessionLabel: string, round: number) =>
      `${author} 分享了 ${agent} 会话「${sessionLabel}」第 ${String(round)} 轮的一段`,
    previewSingleRound: (agent: string, sessionLabel: string, round: number) =>
      `分享了 ${agent} 会话「${sessionLabel}」第 ${String(round)} 轮`,
    previewRoundRange: (agent: string, sessionLabel: string, roundFrom: number, roundTo: number) =>
      `分享了 ${agent} 会话「${sessionLabel}」第 ${String(roundFrom)}–${String(roundTo)} 轮`,
    previewExcerpt: (agent: string, sessionLabel: string, round: number) =>
      `分享了 ${agent} 会话「${sessionLabel}」第 ${String(round)} 轮的一段`,
    excerptRole: {
      user: "提问",
      agent: "回答",
    },
    excerptMeta: (role: string, round: number) => `${role} · 第 ${String(round)} 轮`,
    expand: "展开",
    collapse: "收起",
    loading: "正在加载全文…",
    loadFailed: (message: string) => `没能读取全文：${message}`,
    retry: "重试",
    retract: "撤回",
    retractTitle: "撤回分享卡片",
    retractDescription: "撤回后会清除卡片正文，仅保留标题、分享人、撤回人与撤回时间。已经看过的人收不回。",
    retractConfirm: "确认撤回",
    retractedToast: "已撤回分享卡片",
    retractFailed: "没能撤回分享卡片",
    sharedBy: (name: string) => `分享人：${name}`,
    retractedBy: (name: string) => `已由 ${name} 撤回`,
    retractedFallback: "已撤回",
  },
  /** 手机端卡片按钮超出 2 个时的「更多」菜单。 */
  card: {
    more: "更多",
    moreActions: "更多操作",
  },
};
