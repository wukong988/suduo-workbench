/**
 * 房间模块的查询键（需求 suduo-v2-rooms-shared-agent-001）。按前缀组织：
 * - ["rooms", "list", "project", projectId] / ["rooms", "list", "requirement", requirementId] / ["rooms", "list", "external", externalItemId]：
 *   房间列表（带当前用户未读）；项目的列表一律是全部讨论（targets=all），按当前看板在前端筛（X5）；
 * - ["rooms", "room", roomId, …]：单个房间的详情、成员、消息、话题、共享、申请；
 * - ["rooms", "agents", …]：Agent 列表与本机 Agent 状态；
 * - ["rooms", "run", runId]：运行详情（完整执行过程）；
 * - ["rooms", "proposal", proposalId, "preview"]：改动提案的预览（以看的人本人的 Lark 身份读，X6）。
 * 断线补拉时没人在看的消息 / 话题缓存直接丢掉，其余整组 ["rooms"] 失效；打开着的消息查询自己按序号增量补
 * （见 realtime.ts 的 resyncRooms、queries.ts 的 fetchMessages）。
 */
export const roomKeys = {
  all: ["rooms"] as const,
  lists: ["rooms", "list"] as const,
  projectRooms: (projectId: string) => ["rooms", "list", "project", projectId] as const,
  requirementRooms: (requirementId: string) => ["rooms", "list", "requirement", requirementId] as const,
  /** 外部条目（Lark 的一行）上的讨论（需求看板接入 Lark X5）。 */
  externalItemRooms: (externalItemId: string) => ["rooms", "list", "external", externalItemId] as const,
  room: (roomId: string) => ["rooms", "room", roomId] as const,
  detail: (roomId: string) => ["rooms", "room", roomId, "detail"] as const,
  members: (roomId: string) => ["rooms", "room", roomId, "members"] as const,
  messages: (roomId: string) => ["rooms", "room", roomId, "messages"] as const,
  threads: (roomId: string) => ["rooms", "room", roomId, "thread"] as const,
  thread: (roomId: string, rootId: string) => ["rooms", "room", roomId, "thread", rootId] as const,
  shares: (roomId: string) => ["rooms", "room", roomId, "shares"] as const,
  /** 讨论里的共享会话列表（讨论与会话互通 S1）。 */
  sessionShares: (roomId: string) => ["rooms", "room", roomId, "session-shares"] as const,
  /** 这台电脑上、讨论所在项目里的主会话（@ 面板与共享面板「我的会话」）。 */
  mySessions: (roomId: string) => ["rooms", "room", roomId, "my-sessions"] as const,
  shareRequests: (roomId: string) => ["rooms", "room", roomId, "share-requests"] as const,
  /** 外部讨论里的改动提案（X6）。 */
  proposals: (roomId: string) => ["rooms", "room", roomId, "proposals"] as const,
  /** 以看的人本人的 Lark 身份读到的提案预览（X6）。 */
  proposalPreview: (proposalId: string) => ["rooms", "proposal", proposalId, "preview"] as const,
  /** 全部提案预览（Lark 账号换了、写了 Lark 之后整组重读，X7 复核 M3）。 */
  proposalPreviews: ["rooms", "proposal"] as const,
  agents: ["rooms", "agents"] as const,
  selfAgent: ["rooms", "agents", "self"] as const,
  run: (runId: string) => ["rooms", "run", runId] as const,
};
