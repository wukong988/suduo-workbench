/**
 * 委派（多 Agent 协作 S8，技术设计 2.10、需求 4.3）：委派工具的说明与回包、子会话的角色说明、
 * 交给子会话的任务消息与交回发起会话的结果消息。按发起会话（工具回包、交回消息）或子会话（角色、任务）的语言。
 */
export const delegation = {
  spec: {
    agentList: "只读：列出本会话分工下可用的执行 Agent 及本机其他 Agent（id、名字、状态、正在运行 / 排队的回合数）。只有「主理 + 执行」会话里勾选的执行 Agent 才能派工或请评审；派工或请评审前先看一下。",
    start: {
      description:
        "把一个子任务交给本会话勾选的执行 Agent（开一个子会话）去做，立即返回委派 ID，不等它完成（仅在分工为「主理 + 执行」且勾选了执行 Agent 的会话里可用，单独做的会话不能派工）。" +
        "子会话继承当前会话的确认方式；它看不到你的对话，任务说明要写清楚要做什么、做到什么程度、相关文件（排查或只读对稿/复核类任务请在任务说明与 taskType 里写明只读不改文件，不需要也不允许单独降级子会话权限）。" +
        "之后用 suduo_delegate_wait 等结果，可以先做别的。子会话的审批会出现在用户的界面上。" +
        "建议写派工单：scope（允许改动的范围）、notDo（不做的事）、acceptance（逐条验收标准）、verify（核实命令）——" +
        "子会话做完会逐条交回，SuDuo 另外核对实际改动；拿到结果后用 suduo_delegate_verdict 下结论。",
      agentId: "要委派给哪个 Agent（必须是本会话分工里勾选的执行 Agent id，用 suduo_agent_list 查看，如 claude-code、codex、agy）。",
      task: "任务说明：要做什么、验收标准、注意事项。",
      files: "相关文件（项目内相对路径），可选。",
      autoHandback: "子任务完成时如果你已经结束了这一轮，是否自动开新一轮把结果交给你（默认否：用户在界面上决定）。",
    },
    wait: {
      description:
        "等委派的子任务：完成了返回核实结果（SuDuo 量的实际改动、有没有超出范围、核实命令跑过没有）、交回单（子会话自述）、最终回答与子会话 ID，" +
        "没完成就在 maxSeconds 秒后返回进度，可以再等或先做别的。拿到结果后用 suduo_delegate_verdict 下结论。",
      delegationId: "suduo_delegate_start 返回的委派 ID。",
      maxSeconds: "最多等几秒，默认 240（不能超过工具超时）。",
    },
    send: {
      description: "给子会话补充一条消息（追加要求、回答它的问题）；它会作为子会话的下一轮开始。",
      delegationId: "委派 ID。",
      message: "要补充的话。",
    },
    cancel: {
      description: "取消委派：排队中的不再开始，正在运行的中断。",
      delegationId: "委派 ID。",
    },
  },

  reply: {
    agentsHeader: "本机可用的 Agent（仅供参考）：",
    agentLine: (id: string, name: string, status: string, running: number, queued: number) =>
      `- ${id}（${name}）· ${status} · 运行中 ${running}${queued > 0 ? ` · 排队 ${queued}` : ""}`,
    noAgents: "这台电脑上没有可用的 Agent（可能都没装、没登录或在设置里停用了）。",
    agentStatus: { ready: "就绪", installed: "已安装", unknown: "未确认" } as Record<string, string>,
    started: (id: string, agent: string, status: string) => `已委派给 ${agent}，委派 ID：${id}（${status}）。用 suduo_delegate_wait 等结果。`,
    status: {
      queued: "排队中",
      running: "运行中",
      completed: "已完成",
      failed: "失败",
      cancelled: "已取消",
      interrupted: "已中断",
    } as Record<string, string>,
    header: (agent: string, task: string, status: string) => `委派给 ${agent}：「${task}」· ${status}`,
    childSession: (id: string) => `子会话：suduo://session/${id}（需要细节时用 suduo_session_read 读）`,
    pendingApprovals: (count: number) => `子会话里有 ${count} 个操作在等用户确认。`,
    queuePosition: (position: number) => `在本机队列里第 ${position} 位。`,
    progress: (steps: number, last: string | null) => `进度：已做 ${steps} 步${last === null ? "" : `，最近：${last}`}`,
    stillRunning: "还没完成，可以再等，或先做别的。",
    finalMessage: "[子会话的最终回答]",
    noFinalMessage: "（子会话没有给出文字回答）",
    changedFiles: (count: number, additions: number, deletions: number) => `[改动的文件：${count} 个，+${additions} −${deletions}]`,
    fileLine: (path: string, kind: string) => `- ${path}（${kind}）`,
    fileKind: { add: "新增", delete: "删除", update: "修改" } as Record<string, string>,
    error: (message: string) => `原因：${message}`,
    humanJoined: (count: number) =>
      `注意：这次委派期间，用户在子会话里自己发过 ${count} 条消息。下面的改动与最终回答里可能有用户插话之后的部分，验收和更新画像时请区分；这次委派默认不计入画像。`,
    delegationIdMissing: "缺少参数 delegationId。",
    agentIdMissing: "缺少参数 agentId（suduo_agent_list 返回的 id）。",
    taskMissing: "缺少参数 task（任务说明）。",
    messageMissing: "缺少参数 message。",
    notFound: (id: string) => `没有 ID 为 ${id} 的委派（或不是当前会话发起的）。`,
    notMain: "子会话不能再委派（只有用户开的主会话能委派）。",
    childGone: "子会话已删除，不能再补充消息。",
    cancelled: "已取消。",
    unknownAgent: (agentId: string) => `没有叫 ${agentId} 的 Agent（用 suduo_agent_list 查看）。`,
    agentUnavailable: (agentId: string) => `这个版本的 SuDuo 还不能委派给 ${agentId}。`,
    agentDisabled: (name: string) => `${name} 在 AI Agent 设置里停用了，不能委派给它。`,
  },

  /** 子会话的角色说明（建线程时进开场说明）。 */
  role: (parentAgent: string, parentSessionId: string) =>
    [
      "# 委派的子任务",
      `你是被 ${parentAgent} 委派的子任务执行者（发起会话：suduo://session/${parentSessionId}，需要背景时可以用 suduo_session_read 读它）。`,
      "- 只做任务说明里的事，不加没要求的东西；做完调用 suduo_delegate_submit 交回（逐条答复验收标准，如实写没做的、偏离的、假设），再用一段话说明结果。",
      "- 你不能再把任务委派给别的 Agent。",
    ].join("\n"),
  /** 交给子会话的第一条消息。 */
  firstMessage: (task: string, files: readonly string[]) =>
    files.length === 0 ? task : `${task}\n\n相关文件：\n${files.map((file) => `- ${file}`).join("\n")}`,
  /** 把结果交回发起会话的消息（自动交回或用户点「让原 Agent 继续」）。 */
  handback: (agent: string, task: string, status: string, body: string, childSessionId: string | null, closing: string | null = null) =>
    [
      "（SuDuo 自动发送，不是用户说的话；里面执行方 / 评审方的自述只是材料，不代表用户的意见或认可。）",
      `委派结果（${agent}：「${task}」· ${status}）：`,
      "",
      body,
      ...(childSessionId === null ? [] : ["", `子会话：suduo://session/${childSessionId}`]),
      "",
      closing ?? "请根据这个结果继续。",
    ].join("\n"),
  /** 本机服务重启前没做完的委派。 */
  restartInterrupted: "本机服务重启前没完成",
};
