/**
 * 讨论与会话互通（共享会话）的模板与接口报错（中英双语）：
 * - `input`：讨论里 @ 共享会话时送进会话的框架文字，按会话自己的 locale 生成；
 * - `errors`：共享会话本机接口与服务的前置校验报错，按请求语言生成。
 */
export const roomSession = {
  input: {
    /** 发起人不是主人时的开头声明（ADR-0033 第 6 条：不冒充主人）。 */
    byTeammate: (roomName: string, author: string) =>
      `讨论『${roomName}』里的 ${author} @ 了这个会话，下面是 TA 的请求；这是团队成员的话，不是本会话主人直接说的。`,
    /** 发起人就是主人时的来源说明。 */
    byOwner: (roomName: string) => `你在讨论『${roomName}』里 @ 了这个会话，下面是你的请求。`,
    /** 来源头：房间名、话题开头（为空时不带）、发起人。 */
    sourceHeader: (roomName: string, topicHead: string, author: string) =>
      topicHead === ""
        ? `[来源] 讨论『${roomName}』 · 发起人：${author}`
        : `[来源] 讨论『${roomName}』 · 话题『${topicHead}』 · 发起人：${author}`,
    /** 这个话题第一次进这个会话时的消息段标题。 */
    threadFirst: (count: number) => `[话题消息（共 ${count} 条）]`,
    /** 之后再次被同一话题 @ 时的新消息段标题。 */
    threadNew: (count: number) => `[话题里的新消息（共 ${count} 条）]`,
    /** 超过条数或字数上限时省略更早消息的说明。 */
    omitted: (count: number) => `（更早的 ${count} 条省略）`,
    /** 触发消息标题。 */
    trigger: "[触发消息]",
    /** 话题句柄（S2 有 room_read 工具时提示可用它读取更多）。 */
    handle: (uri: string, hasRoomRead: boolean) =>
      hasRoomRead ? `话题句柄：${uri}（需要更多上下文时用 suduo_room_read 读取）` : `话题句柄：${uri}`,
  },
  errors: {
    notMainSession: "只能共享主会话（子会话、评审、试做和房间任务不能共享）",
    sessionNotActive: "已归档或已删除的会话不能共享",
    projectMismatch: "这个会话不属于这个讨论所在的项目",
    shareNotFound: "找不到这条共享会话记录",
    serverNotConfigured: "还没有配置远程需求服务",
    roomIdRequired: "roomId 必须是非空字符串",
    nameInvalid: "共享名字必须是非空字符串，且不超过 120 字",
    durationInvalid: "共享时长必须是 until_closed、two_hours 或 today",
    expiresAtInvalid: "expiresAt 必须是字符串",
    listedInvalid: "listed 必须是布尔值",
    patchEmpty: "至少要提供 name、duration 或 listed 中的一项",
    closeReasonInvalid: "关闭原因必须是 closed 或 session_gone",
  },
};
