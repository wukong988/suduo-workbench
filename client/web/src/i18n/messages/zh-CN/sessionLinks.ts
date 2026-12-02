/**
 * 会话之间的关系（多 Agent 协作 S7，需求 4.1 / 4.2）：引用别的会话、Agent 读取会话的标签、交给另一个 Agent 接着做。
 */
export const sessionLinks = {
  /** 时间线上 Agent 读取另一个会话的步骤：「读取了 Claude Code ·「导出接口」· 最近 3 轮」。 */
  read: {
    title: (agent: string, title: string, view: string) => `读取了 ${agent} ·「${title}」· ${view}`,
    /** 会话信息还没取到（或已删除）时。 */
    pending: (view: string) => `读取了一个会话 · ${view}`,
    views: {
      summary: "概要",
      conversation: (rounds: number) => `最近 ${rounds} 轮`,
      turns: "回合列表",
      turn: (turn: number) => `第 ${turn} 回合`,
      changes: "累计改动",
    },
  },
  /** 时间线上 Agent 读取讨论的步骤（讨论与会话互通 S2）：「读取了讨论 · 订单中心 · 导出接口慢」「读取了讨论 · 最近消息」。 */
  roomRead: {
    title: (detail: string) => `读取了讨论 · ${detail}`,
    withRoom: (room: string, detail: string) => `读取了讨论 · ${room} · ${detail}`,
    views: {
      recent: "最近消息",
      thread: "话题",
      message: "单条消息",
      around: "上下文消息",
      file: "文件",
    },
  },
  /** 消息里的会话标签。 */
  chip: {
    open: (title: string) => `打开会话「${title}」`,
  },
  /** 消息里的讨论标签（讨论与会话互通 S2）。 */
  roomChip: {
    label: (room: string, topic: string | null) => (topic === null ? `讨论 · ${room}` : `讨论 · ${room} · ${topic}`),
    fallback: (roomId: string) => `讨论 · ${roomId}`,
    open: (label: string) => `打开${label}`,
  },
  /** 输入框 @ 面板。 */
  palette: {
    sessions: "会话",
    rooms: "讨论",
    files: "文件",
    sessionMeta: (agent: string, project: string) => `${agent} · ${project}`,
  },
  continue: {
    button: "交给另一个 Agent 接着做",
    title: "交给另一个 Agent 接着做",
    description: (title: string) =>
      `开一个新会话接着「${title}」做：新会话会引用这个会话，首条消息已预填好，你确认后再发出。工作目录与关联的需求不变。`,
    start: "开始",
    failed: (message: string) => `没能开新会话：${message}`,
    /** 新会话输入框里预填的首条消息；link 是插好的会话标签。 */
    prefill: (link: string) => `接着 ${link} 继续：`,
  },
  banner: {
    continuedFrom: "接续自",
    continuedBy: "已由这些会话接着做",
    deleted: "（已删除）",
    session: (agent: string, title: string) => `${agent} ·「${title}」`,
  },
  list: {
    continuedFrom: (title: string) => `接续自「${title}」`,
    /** 上级会话不在列表里、委派 / 评审子会话单独显示时（主理会话成员栏 R1.2）。 */
    delegatedFrom: (title: string) => `委派自「${title}」`,
    reviewOf: (title: string) => `评审「${title}」`,
  },
};
