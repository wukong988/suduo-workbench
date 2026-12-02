/**
 * 会话内容手动分享到讨论（讨论与会话互通 S3，技术设计 7.3）：
 * 预览标题、前置校验报错与工具读卡片全文的模板（中文；英文对齐见 en/roomShare.ts）。
 */
export const roomShare = {
  defaultSessionLabel: "未命名会话",
  title: {
    singleRound: (session: string, round: number) => `${session} 第 ${String(round)} 轮`,
    roundRange: (session: string, from: number, to: number) => `${session} 第 ${String(from)}–${String(to)} 轮`,
    roundList: (session: string, rounds: readonly number[]) => `${session} 第 ${rounds.join("、")} 轮`,
    excerptAnswer: (session: string) => `${session} 的一段回答`,
    excerptQuestion: (session: string) => `${session} 的一段提问`,
  },
  card: {
    header: (p: {
      title: string;
      publishedBy: string;
      agentName: string;
      sessionLabel: string;
      roundRange: string;
      publishedAt: string;
    }) => `分享卡片「${p.title}」（${p.publishedBy} 分享了 ${p.agentName} 会话「${p.sessionLabel}」· ${p.roundRange} · ${p.publishedAt}）`,
    roundSingle: (round: number) => `第 ${String(round)} 轮`,
    roundRange: (from: number, to: number) => `第 ${String(from)}–${String(to)} 轮`,
    roundHeading: (round: number, startedAt: string | null) =>
      startedAt === null ? `### 第 ${String(round)} 轮` : `### 第 ${String(round)} 轮（${startedAt}）`,
    roundOrdinalHeading: (ordinal: number, startedAt: string | null) =>
      startedAt === null ? `### 回合 ${String(ordinal)}` : `### 回合 ${String(ordinal)}（${startedAt}）`,
    question: "问题：",
    answer: "回答：",
    files: "改动的文件：",
    commands: "运行的命令：",
    exitCode: (code: number) => `（退出码 ${String(code)}）`,
    excerptHeading: (roundIndex: number, role: string) => `摘录（第 ${String(roundIndex)} 轮 · ${role}）：`,
    excerptRole: {
      user: "提问",
      agent: "回答",
    },
    retracted: (title: string, retractedBy: string | null, retractedAt: string | null) => {
      const detail = [retractedBy, retractedAt].filter((part): part is string => part !== null && part !== "").join(" · ");
      return detail === "" ? `分享卡片「${title}」已撤回，内容不在了。` : `分享卡片「${title}」已撤回（${detail}），内容不在了。`;
    },
  },
  errors: {
    notMainSession: "只能分享主会话的内容（子会话、评审、试做和房间任务不能分享）",
    noRemoteProject: "这个会话没有关联远程项目，不能分享到讨论",
    projectMismatch: "目标讨论不属于这个会话所在的项目",
    kindInvalid: "kind 必须是 rounds、message 或 excerpt",
    roundsEmpty: "没选到有效回合，没法生成分享预览",
    roundNotFound: "找不到指定回合，没法生成分享预览",
    roundIndexInvalid: "roundIndex 必须是正整数",
    withProcessInvalid: "withProcess 必须是布尔值",
    excerptRoleInvalid: "role 必须是 user 或 agent",
    excerptEmpty: "选中的摘录内容不能为空",
    tooLarge: (sizeKb: number, limitKb: number) =>
      `分享内容约 ${String(sizeKb)} KB，超过 ${String(limitKb)} KB 的上限：少选几轮或关闭「带执行过程」再试。`,
    roomIdRequired: "roomId 必须是非空字符串",
    clientIdRequired: "clientId 必须是非空字符串，且不超过 120 字",
    bodyInvalid: "body 必须是字符串",
    threadRootIdInvalid: "threadRootId 必须是字符串或 null",
    cardInvalid: (field: string) => `分享卡片字段 ${field} 不对`,
  },
};
