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
};
