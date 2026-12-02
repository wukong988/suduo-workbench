export const sessions = {
  /** 推理强度的用户词表（需求 §5.1）：不显示档位原值。 */
  effort: {
    off: "不推理",
    none: "不推理",
    minimal: "最快",
    low: "快速",
    medium: "均衡",
    high: "深入",
    xhigh: "最深入",
    max: "极致",
    ultra: "极致+",
  },
  checkpoints: {
    turnStart: "回合前自动存档",
    manual: (note: string) => `检查点：${note}`,
  },
  /** 会话列表成员徽标与搜索命中提示（主理会话成员栏 R2、R3）。 */
  delegation: {
    running: (count: number) => `执行中 ${String(count)}`,
    awaiting: (count: number) => `待验收 ${String(count)}`,
    separator: " · ",
    /** 搜索命中被收起的子会话时的行下提示（R3）。 */
    searchHit: (agent: string, title: string) => (agent === "" ? `命中成员任务：${title}` : `命中成员任务：${title} · ${agent}`),
    /** 叠放头像超过 3 个时的溢出计数。 */
    moreAgents: (count: number) => `+${String(count)}`,
    /** 成员头像组的悬停提示与读屏说明。 */
    membersTitle: (names: string) => `参与成员：${names}`,
  },
  /** 会话共享到讨论（讨论与会话互通 C1 / 第十一节）。 */
  roomShare: {
    menuLabel: "共享到…",
    menuItem: "共享到讨论…",
    dialog: {
      title: (title: string) => `把「${title}」共享到讨论`,
      roomLabel: "讨论",
      roomPlaceholder: "选择讨论",
      roomsLoading: "正在加载讨论…",
      roomsEmpty: "这个项目还没有可共享的讨论",
      roomsLoadFailed: (message: string) => `没能读取讨论列表：${message}`,
      defaultRoomTag: "默认",
      nameLabel: "名字",
      namePlaceholder: "在讨论里显示的名字",
      durationLabel: "时长",
      durations: {
        until_closed: "直到我关闭",
        two_hours: "2 小时",
        today: "今天",
      },
      noticeTitle: "共享后：",
      notices: {
        permissions: "讨论里的人能 @ 它做任何事，权限和工具与你自己用时一样",
        history: "它过去的对话可能随回答出现在讨论里",
        server: "回答和执行过程会存到团队服务器",
        account: (agent: string) => `用的是你的 ${agent} 账号和额度`,
      },
      cancel: "取消",
      confirm: "共享",
      shared: (roomName: string) => `已共享到讨论「${roomName}」`,
      shareFailed: (message: string) => `没能共享到讨论：${message}`,
      activeTitle: "已开着的共享",
      close: "关闭共享",
      closed: "已关闭共享",
      closeFailed: (message: string) => `没能关闭共享：${message}`,
    },
    banner: {
      single: (roomName: string, expiry: string) => `已共享到讨论「${roomName}」· ${expiry}`,
      multiple: (count: number) => `已共享到 ${String(count)} 个讨论`,
      untilClosed: "直到你关闭",
      untilTime: (time: string) => `到 ${time}`,
      close: "关闭共享",
      expandList: "查看已共享的讨论",
      collapseList: "收起已共享的讨论",
    },
  },
};
