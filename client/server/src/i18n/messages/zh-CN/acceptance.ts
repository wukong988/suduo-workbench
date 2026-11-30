/**
 * 主理与执行（ADR-0029，技术设计第四节）：派工单、交回单、核实结果、验收结论、画像摘要与主理说明的文字。
 * 给 Agent 的文字按会话的语言（工具说明与回包按发起会话，交给子会话的按子会话）。
 */
export const acceptance = {
  spec: {
    start: {
      taskType: "任务类型：implement（实现）/ investigate（排查）/ bulk（批量改动）/ review（只读复核）/ ui（界面）/ docs（文档）/ other（其他，缺省）。",
      scope: "允许改动的范围：项目内相对路径或通配（如 server/src/export/**）。写了，SuDuo 会标出范围之外被改的文件。",
      notDo: "明确不做的事（如「不加新依赖」「不改路由结构」）。",
      acceptance: "逐条验收标准，要能核对。子会话交回时逐条答复。",
      verify: "核实命令（如 pnpm test export）。SuDuo 会看子会话跑过没有、退出码是多少。",
      references: "参照的文件或需求（要它照着做的现有写法）。",
      redoOf: "重新派时填上一次委派的 ID。",
      trial: "这次是「试一次」：画像里写着用户想让它在这类任务上试一次时，额外派的那一次填 true（进独立目录，主线你照常自己做；这次只用来更新画像，收不收都行）。",
    },
    verdict: {
      description:
        "对一次做完的委派下验收结论。先看 suduo_delegate_wait 给的核实结果（SuDuo 量的），再读改动，子会话的自述最后看。" +
        "adopt = 采用；rework = 返工（问题清单发回同一个子会话，之后再用 suduo_delegate_wait 等它改完）；" +
        "discard = 丢弃；takeover = 接手（收下，剩下的你自己改）。发现的问题列进 issues，它们会记进这家 Agent 的画像。",
      delegationId: "委派 ID。",
      verdict: "结论：adopt / rework / discard / takeover。",
      issues: "问题清单（返工时必填，其他结论可选）。",
      category:
        "问题类别：out_of_scope（超出范围）/ over_design（过度设计）/ over_defensive（过度防御）/ criteria_unmet（没达到验收标准）/ defect（有缺陷）/ " +
        "ui_look（界面外观）/ hard_to_read（文档或命名难读）/ project_rules（没按项目规范）/ claim_mismatch（自述与实测不符）/ " +
        "brief_unclear（派工单没写清，算主理方的）/ other。",
      file: "哪个文件（项目内相对路径），可选。",
      line: "哪几行（如 85-88），可选。",
      problem: "问题是什么。",
      suggestion: "建议怎么改，可选。",
      note: "补充说明，可选。",
    },
    submit: {
      description:
        "交回这次委派：做完后调用一次。逐条答复派工单的验收标准，如实写没做的、偏离派工单的、自己做的假设和跑过的命令。" +
        "SuDuo 会另外核对实际改动与命令结果。",
      summary: "一段话说明做了什么。",
      criteria: "对每条验收标准的答复。",
      index: "第几条验收标准（从 1 开始）。",
      status: "done（做到）/ partial（部分）/ not_done（没做）。",
      evidence: "依据：在哪个文件、怎么验证的。",
      notDone: "没做的事。",
      deviations: "偏离派工单的地方。",
      assumptions: "自己做的假设。",
      commands: "跑过的命令与结果。",
      command: "命令。",
      passed: "是否通过。",
    },
    startWorkspace:
      "在哪个目录做：isolated = 独立目录（SuDuo 从你目录现在的样子建一份，它在里面改，做完不会自己进你的目录，你采用了才合回）；" +
      "shared = 和你同一个目录（它的改动直接落在你的目录里，丢弃时要自己改回）。不给：要改文件的任务用 isolated，其余（如排查、只读复核）用 shared。" +
      "独立目录是干净的检出，不带 node_modules 这类被忽略的目录；小到不值得、或要用到你目录里装好的依赖时用 shared。",
    verdictMerge: "采用、接手时要不要把独立目录里的改动合回你的目录，默认 true。你已经自己把改动搬过来了、或不需要它进你的目录时传 false。",
    diff: {
      description: "只读：读一次委派实际改了什么（逐文件的 diff）。独立目录的委派按 git 量，同目录的按子会话上报的。验收时用它读改动，不用去翻它的目录。",
      delegationId: "委派 ID。",
      file: "只看这一个文件（项目内相对路径）；不给就全部。",
    },
    list: "只读：列出当前会话派出去的全部委派（ID、Agent、任务、状态、结论、返工轮数、改动量），用来统筹多个委派。",
    startModel: "指定执行方用的模型（这家 Agent 认得的模型名）；不给就用它的默认模型。按任务的难度选：简单的批量改动可以用便宜的，难的用强的。",
    startEffort: "指定执行方的推理强度（off / low / medium / high / xhigh / max 里这个模型支持的）；不给就用默认。",
    profileRead: {
      description: "只读：读一家 Agent 当前模型的画像全文（各类任务的监督档位、派工须知、观察、近期的问题），带每条的 ID 与最近的委派记录（更新画像时引用）。",
      agentId: "Agent 的 id（suduo_agent_list 返回的）。",
    },
    profileUpdate: {
      description:
        "更新一家 Agent 当前模型的画像：把从委派里看出来、下次派工还用得上的认识记下来。必须带依据（evidence：至少一次已经下过结论的委派 ID）。" +
        "你自己写的条目直接生效并留历史；用户写的、钉住的条目你改不了，这个工具会替你留一条修改建议，用户点了才生效。" +
        "只记能指导下次怎么派的事（它在哪类任务上反复出什么问题、派给它时要多交代什么），不记一次性的细节；数字（次数、通过率）SuDuo 自己算，不用写。",
      agentId: "Agent 的 id（suduo_agent_list 返回的）。",
      action: "add = 新增一条；update = 改一条的内容；retire = 撤掉一条；set_tier = 改某类任务的监督档位。",
      entryId: "update / retire 时：条目的 ID（suduo_agent_profile_read 里每条后面方括号里的）。",
      kind: "add 时：notice = 派工须知（以后派给它时自动附带）；observation = 观察（只给你自己看）。",
      content: "add / update 时：条目内容，一两句话，写成下次能照着做的话。",
      taskType: "set_tier 时：任务类型（implement / investigate / bulk / review / ui / docs / other）。",
      tier: "set_tier 时：none = 不派；strict = 严管；normal = 常规；free = 放手。",
      evidence: "依据：委派 ID 的列表（suduo_agent_profile_read 末尾「最近的委派」里的，或你这次会话里下过结论的委派）。add / update / set_tier 至少一个。",
      categories: "这条针对哪几类问题（和下结论时 issues 的 category 同一套）；不给就取依据的委派里出现过的。SuDuo 据此看这类问题之后有没有再出现。",
      scope: "all = 所有项目都适用（缺省）；project = 只在当前项目适用。",
      reason: "为什么这么改，一句话（retire 时必填）。",
    },
  },

  taskType: { implement: "实现", investigate: "排查", bulk: "批量改动", review: "只读复核", ui: "界面", docs: "文档", other: "其他" } as Record<string, string>,
  tier: { none: "不派", strict: "严管", normal: "常规", free: "放手" } as Record<string, string>,
  verdict: { adopt: "采用", rework: "返工", discard: "丢弃", takeover: "接手" } as Record<string, string>,
  category: {
    out_of_scope: "超出范围",
    over_design: "过度设计",
    over_defensive: "过度防御",
    criteria_unmet: "没达到验收标准",
    defect: "有缺陷",
    ui_look: "界面外观",
    hard_to_read: "文档或命名难读",
    project_rules: "没按项目规范",
    claim_mismatch: "自述与实测不符",
    brief_unclear: "派工单没写清",
    other: "其他",
  } as Record<string, string>,

  /** 交给子会话的第一条消息里，任务说明之后的各段。 */
  brief: {
    taskType: (name: string) => `任务类型：${name}`,
    readOnlyTask:
      "只读约束：本次任务仅做只读排查、对稿或复核——只读取代码、文档或外部设计/检索资料，可运行不修改文件的只读检查命令，严禁新建、修改、删除任何项目文件或执行有写副作用的操作。",
    scope: "允许改动的范围（之外的文件不要动）：",
    notDo: "不做的事：",
    acceptance: "验收标准（交回时逐条答复）：",
    verify: "核实命令（做完自己跑一遍）：",
    references: "参照：",
    files: "相关文件：",
    notice: "来自 SuDuo 的派工须知（每次派给你都会附带）：",
    isolated:
      "你在一个独立的工作目录里干活（SuDuo 从发起方目录当时的样子建的 git 工作目录，就是你现在的当前目录）。只在这个目录里改；不要提交、不要切分支、不要动别的目录。被忽略的依赖目录（如 node_modules）不在这里，任务需要时自己装。你的改动做完后由发起方验收，采用了才会合回去。",
    submit: "做完后调用 suduo_delegate_submit 交回：逐条答复验收标准，如实写没做的、偏离的、假设和跑过的命令。",
    submitNoCriteria: "做完后调用 suduo_delegate_submit 交回：说明做了什么，如实写没做的、偏离的、假设和跑过的命令。",
  },

  /** 返工、补交回单、重派时发给子会话的话。 */
  rework: (round: number, issues: readonly string[], note: string | null) =>
    [
      `返工（第 ${round} 轮）。只改下面这些，改完重新调用 suduo_delegate_submit 交回。`,
      "",
      ...issues.map((issue, index) => `${index + 1}. ${issue}`),
      ...(note === null || note === "" ? [] : ["", note]),
    ].join("\n"),
  issueLine: (category: string, where: string | null, problem: string, suggestion: string | null) =>
    `[${category}]${where === null ? "" : ` ${where}`} ${problem}${suggestion === null || suggestion === "" ? "" : ` 建议：${suggestion}`}`,
  askSubmit: "请调用 suduo_delegate_submit 补交回单：逐条答复验收标准，写明没做的、偏离的、假设和跑过的命令。不要再改代码。",
  continueWork: "接着把刚才没做完的任务做完，做完调用 suduo_delegate_submit 交回。",
  redoIssues: "上一次委派被指出的问题（这次不要再犯）：",

  reply: {
    factsHeader: "[核实结果 · SuDuo 量的（按子会话上报的改动）]",
    factsHeaderGit: "[核实结果 · SuDuo 量的（改动按 git 量）]",
    isolatedNote: (branch: string) => `[它的改动在独立目录里（分支 ${branch}），还没进你的目录。用 suduo_delegate_diff 读改动；下「采用」或「接手」时合回，「丢弃」就是不收。]`,
    sharedNote: (note: string) => `[没能进独立目录，按同目录做的：${note}]`,
    diffFile: (path: string, kind: string, additions: number, deletions: number, outOfScope: boolean) => `=== ${path}（${kind}，+${additions} −${deletions}${outOfScope ? "，超出范围" : ""}）`,
    diffNoContent: "（没有可显示的内容：二进制文件、放密钥的文件，或内容没变）",
    diffNoSuchFile: (file: string) => `这次委派没有改 ${file}。`,
    diffCut: "（这个文件的 diff 太长，后面的没显示）",
    diffSkipped: (count: number) => `（还有 ${count} 个文件没显示：用 file 参数单独读）`,
    merged: (files: number) => `已把 ${files} 个文件的改动合进你的目录（没有提交，和你自己改的一样）。`,
    mergedNothing: "它没有改动，没有东西要合回。",
    mergePartial: (message: string | null, patchPath: string | null) =>
      [
        "合回到一半失败了：你的目录可能已经改了一部分，不是原样。",
        ...(message === null || message === "" ? [] : [`git 报的是：${message}`]),
        "请先看一眼你的目录现在的样子（哪些文件已经改了），再决定：把剩下的自己搬过来然后带 merge: false 再下一次结论，或者把已经改的改回去。合回前存过检查点的话也可以回到那里。",
        ...(patchPath === null ? [] : [`补丁留在：${patchPath}`]),
      ].join("\n"),
    mergeConflict: (conflicts: readonly string[], patchPath: string | null) =>
      [
        `合回对不上，你的目录没有动。${conflicts.length === 0 ? "" : `对不上的文件：${conflicts.join("、")}。`}`,
        "多半是派出去之后你这边也改了同一处。你可以：",
        "- 用 suduo_delegate_diff 读它的改动，自己搬进你的目录，然后再下一次结论并带 merge: false；",
        "- 或者重新派（suduo_delegate_start 带 redoOf），新的委派从你目录现在的样子开始；",
        "- 或者下「丢弃」。",
        ...(patchPath === null ? [] : [`补丁留在：${patchPath}`]),
      ].join("\n"),
    mergeManual: (files: number, patchPath: string | null) =>
      `这个会话的权限不能自动合回。${files} 个文件的改动还没进你的目录${patchPath === null ? "" : `，补丁在 ${patchPath}（可以用 git apply 应用）`}。用你平常改文件的方式搬进来（会照常问用户），或用 suduo_delegate_diff 读了之后自己改。`,
    mergeSkipped: "按你说的没有合回；它的改动留在分支里。",
    discardedIsolated: (branch: string) => `它的改动没有进你的目录（留在分支 ${branch} 里，工作目录已收起）。`,
    files: (count: number, additions: number, deletions: number) => `改动 ${count} 个文件，+${additions} −${deletions}`,
    noFiles: "没有看到文件改动",
    outOfScope: (paths: readonly string[]) => `超出范围 ${paths.length} 个：${paths.join("、")}`,
    inScope: "都在派工单写的范围内",
    scopeUnchecked: "派工单没写范围，没查超范围",
    newFiles: (paths: readonly string[]) => `新增文件 ${paths.length} 个：${paths.join("、")}`,
    dependency: (paths: readonly string[]) => `依赖清单有改动：${paths.join("、")}`,
    nestedLeft: (dir: string, paths: readonly string[]) =>
      `这些目录是嵌套的 git 仓库（或子模块），里面的文件不在改动里、不会合回——合回后你的目录里只会多出一个空目录。工作目录会留着不删（${dir}），要用的由你搬过来：${paths.join("、")}`,
    ignoredLeft: (dir: string, paths: readonly string[]) =>
      `这些在 .gitignore 里，不算改动、不会合回，下了采用 / 丢弃 / 接手之后随工作目录删掉（要留的先从 ${dir} 搬过来再下结论）：${paths.join("、")}`,
    command: (command: string, result: string) => `核实命令 ${command}：${result}`,
    commandResult: {
      passed: "子会话里跑过，通过",
      failed: (exitCode: number | null) => `子会话里跑过，没通过${exitCode === null ? "" : `（退出码 ${exitCode}）`}`,
      unclear: "子会话里跑过，但和别的命令连在一起，退出码不一定是它的（不能当通过）",
      notSeen: "没看到子会话跑过（SuDuo 这一版不另外执行）",
    },
    noCommands: "派工单没写核实命令",
    mismatch: (line: string) => `自述对不上：${line}`,
    claimedPassed: (command: string, exitCode: number) => `交回单说 ${command} 通过，看到的退出码是 ${exitCode}`,
    allDoneButFailed: (command: string) => `交回单说验收标准全部做到，但 ${command} 没通过`,
    submissionHeader: "[交回单 · 子会话自述]",
    noSubmission: "没有结构化交回（子会话没调用 suduo_delegate_submit），只有下面的最终回答。",
    noCriteria: "派工单没写验收标准，无法逐条核对。",
    criterion: (index: number, status: string, text: string | null, evidence: string) =>
      `${index}. [${status}]${text === null ? "" : ` ${text}`}${evidence === "" ? "" : ` —— ${evidence}`}`,
    criterionStatus: { done: "做到", partial: "部分", not_done: "没做" } as Record<string, string>,
    unanswered: (index: number, text: string) => `${index}. [没答复] ${text}`,
    notDone: "没做的：",
    deviations: "偏离派工单的：",
    assumptions: "自己做的假设：",
    verdictHint: "请用 suduo_delegate_verdict 下结论（adopt / rework / discard / takeover），发现的问题列进 issues。",
    userVerdict: (verdict: string, note: string | null) => `[用户已经对这次委派下了结论：${verdict}${note === null || note === "" ? "" : `。说明：${note}`}。以用户的为准，不用再下结论。]`,
    userVerdictStands: (verdict: string, note: string | null) =>
      `用户已经对这次委派下了结论：${verdict}${note === null || note === "" ? "" : `（${note}）`}。以用户的为准，你的结论没有记。不同意的话直接跟用户说。`,
    reworkNotSent: (reason: string) => `问题清单没能发给子会话：${reason}`,
    reworkHint: (rounds: number) => `已经返工 ${rounds} 轮，考虑自己接手（takeover）。`,
    verdictInvalid: "参数 verdict 要是 adopt / rework / discard / takeover 之一。",
    notFinished: "委派还没做完，不能下结论（先用 suduo_delegate_wait 等它，或用 suduo_delegate_cancel 停掉）。",
    issueInvalid: "issues 里每一项都要有 category 和 problem。",
    reworkNeedsIssues: "返工要列出问题（issues），子会话才知道改什么。",
    adopted: "已记为采用。",
    reworked: (round: number) => `已把问题清单发回子会话（第 ${round} 轮返工）。用 suduo_delegate_wait 等它改完，再下结论。`,
    discarded: "已记为丢弃。",
    discardFiles: (paths: readonly string[]) => `子会话的改动还在这个目录里（它和你在同一个目录干活）。不要这些改动的话自己改回：\n${paths.map((path) => `- ${path}`).join("\n")}`,
    takenOver: "已记为接手，剩下的你来改。",
    submitted: "已交回。SuDuo 会核对实际改动与命令结果。",
    listHeader: "当前会话派出去的委派：",
    listEmpty: "当前会话还没有派出过委派。",
    listLine: (id: string, agent: string, task: string, status: string, extra: string) => `- ${id} · ${agent}：「${task}」· ${status}${extra}`,
    listVerdict: (verdict: string) => ` · 结论：${verdict}`,
    listNoVerdict: " · 还没有结论",
    listRounds: (rounds: number) => ` · 返工 ${rounds} 轮`,
    listFiles: (count: number, additions: number, deletions: number) => ` · ${count} 个文件 +${additions} −${deletions}`,
    listUndelivered: " · 结果还没取",
    submitNotChild: "只有委派的子会话能交回。",
    submitNoDelegation: "没有找到这个子会话对应的委派。",
    profileUnknownAgent: (agentId: string) => `没有叫 ${agentId} 的 Agent（用 suduo_agent_list 看有哪些）。`,
  },

  /** 画像的文字：suduo_agent_list 的摘要、suduo_agent_profile_read 的全文、导出的 Markdown。 */
  profile: {
    unknownModel: "没认出模型",
    cliModel: (version: string) => `命令行 ${version}`,
    listStats: (model: string, total: number, adopt: number, takeover: number, discard: number, average: string) =>
      `  模型 ${model} · 委派 ${total} 次：采用 ${adopt}、接手 ${takeover}、丢弃 ${discard} · 平均返工 ${average} 轮`,
    listNoRecords: (model: string) => `  模型 ${model} · 还没有委派记录`,
    listTiers: (pairs: readonly string[]) => `  监督档位：${pairs.join("；")}；其余常规`,
    listTiersDefault: "  监督档位：各类任务都是常规",
    listNotices: (count: number) => `  派工须知 ${count} 条（派工时自动附带）`,
    listIssues: (pairs: readonly string[]) => `  近期问题：${pairs.join("、")}`,
    listHint: "监督档位——不派：这类任务自己做；严管：任务切小、必须写验收标准与核实命令、逐行读改动；常规：完整走派工单与验收；放手：核实结果干净时略读即可采用。",
    pair: (name: string, value: string | number) => `${name}=${value}`,
    title: (agent: string, model: string) => `# ${agent} 的画像（模型 ${model}）`,
    statsHeading: "## 数字（从委派记录算）",
    stats: (total: number, adopt: number, takeover: number, discard: number, rework: number, average: string) =>
      `委派 ${total} 次：采用 ${adopt}、接手 ${takeover}、丢弃 ${discard}、返工中 ${rework}；平均返工 ${average} 轮。`,
    noRecords: "还没有委派记录。",
    tiersHeading: "## 每类任务怎么派",
    tierLine: (taskType: string, tier: string, total: number, adopted: number) => `- ${taskType}：${tier}${total === 0 ? "" : `（${total} 次，采用 ${adopted}）`}`,
    noticesHeading: "## 派工须知（派工时自动附带）",
    observationsHeading: "## 观察",
    issuesHeading: "## 问题（按类别）",
    issueLine: (category: string, count: number) => `- ${category}：${count}`,
    briefUnclear: (count: number) => `另有 ${count} 条「派工单没写清」，算主理方的。`,
    none: "（没有）",
    entry: (content: string, scope: string | null) => `- ${content}${scope === null ? "" : `（只在 ${scope}）`}`,
    status: { unverified: "未验证", stale: "可能已不成立" } as Record<string, string>,
    mark: (text: string) => `（${text}）`,
    inherited: "从上一个模型带过来的",
    protectedMark: "用户写的或钉住的，你只能提建议",
    trialMark: "用户想让它试一次",
    meta: (id: string, marks: readonly string[]) => ` [${id}]${marks.length === 0 ? "" : `（${marks.join("；")}）`}`,
    listTrialTier: (taskType: string, key: string) =>
      `  用户想让它在「${taskType}」类任务上试一次：下次遇到这类任务时额外派一次（suduo_delegate_start 带 taskType: "${key}"、trial: true，进独立目录），主线你照常自己做；那次只用来更新画像，收不收都行。`,
    listTrialEntry: (content: string) => `  用户想让它试一次，验证这条还成不成立：${content}。下次派给它相关的活时带 trial: true。`,
    recentHeading: "## 最近的委派（更新画像时引用它们的 ID 作依据）",
    recentLine: (id: string, taskType: string, verdict: string, rework: number, categories: readonly string[], task: string) =>
      `- ${id} · ${taskType} · ${verdict}${rework > 0 ? ` · 返工 ${rework} 轮` : ""}${categories.length === 0 ? "" : ` · 问题：${categories.join("、")}`} · ${task}`,
    updateHint: "更新画像用 suduo_agent_profile_update（带依据）。标着「可能已不成立」的，对应问题已经连续几次没再出现，可以考虑撤掉。",
  },

  /** 独立工作目录（ADR-0030）没建成时的说明。 */
  /** 评审指向一次委派时给评审者的材料（技术设计 8b.6）。 */
  reviewMaterial: {
    header: (agent: string, id: string) => `# 委派 ${id}（${agent} 做的）`,
    task: "## 任务",
    changes: "## 改动",
    process: (sessionId: string) => `它干活的过程在会话 suduo://session/${sessionId} 里，需要时用 suduo_session_read 读。`,
  },

  /** 下了最终结论、这次出过问题时，回包末尾提醒更新画像的一句（需求 4.9）。 */
  profileHint: {
    hint: (agent: string, reasons: readonly string[], id: string) =>
      `这次委派${reasons.join("、")}。如果是 ${agent} 反复会出的问题、下次派工值得多交代一句，用 suduo_agent_profile_update 记进它的画像（evidence 填 ${id}）；一次性的不用记。`,
    reworked: (rounds: number) => `返工了 ${rounds} 轮`,
    issues: (count: number) => `列了 ${count} 个问题`,
    discarded: "被丢弃",
    takenOver: "由你接手",
    trial: (agent: string, id: string) =>
      `这次是「试一次」：用 suduo_agent_profile_update 把结果记进 ${agent} 的画像（evidence 填 ${id}）——做得好就把对应的档位或条目改松、撤掉；还是不行就留着，记下这次的问题。`,
  },

  /** `suduo_agent_profile_update` 的回包（技术设计 8b.2）。 */
  profileUpdate: {
    actionInvalid: "action 只能是 add、update、retire、set_tier。",
    evidenceRequired: "要带依据：evidence 里至少放一个已经下过结论的委派 ID（suduo_agent_profile_read 末尾「最近的委派」里有）。",
    badEvidence: (ids: readonly string[]) => `这些不是这家 Agent 已经下过结论的委派：${ids.join("、")}。依据只能是有委派记录的委派（下过结论才有）。`,
    addInvalid: "add 要给 kind（notice 或 observation）和 content。",
    updateInvalid: "update 要给 content；档位用 set_tier 改。",
    reasonRequired: "retire 要写 reason：为什么撤。",
    tooMany: (max: number) => `这个模型下你写的条目已经有 ${max} 条了：先撤掉或合并几条再加。`,
    entryRetired: (id: string) => `条目 ${id} 已经撤掉了，不能再改。需要的话用 add 新增一条。`,
    entryNotFound: (id: string) => `这家 Agent 的画像里没有条目 ${id}（用 suduo_agent_profile_read 看每条的 ID）。`,
    applied: (agent: string, model: string, what: string) => `已更新 ${agent}（模型 ${model}）的画像：${what}。`,
    suggested: (agent: string, what: string) => `这条是用户写的或钉住的，你不能直接改：已替你留了一条修改建议（${what}），用户在 ${agent} 的画像页点了才生效。不用为此再问用户。`,
    whatAdd: (kind: string, id: string) => `新增${kind} [${id}]`,
    whatUpdate: (id: string) => `改了 [${id}] 的内容`,
    whatRetire: (id: string) => `撤掉了 [${id}]`,
    whatTier: (taskType: string, tier: string) => `「${taskType}」的档位改为${tier}`,
    kind: { notice: "派工须知", observation: "观察" } as Record<string, string>,
  },

  workspace: {
    notRepo: "项目目录不是 git 仓库（或还没有提交），丢弃时它的改动没法自动撤回",
    createFailed: (reason: string) => `建独立目录失败（${reason}）`,
    nestedKept: (paths: readonly string[]) => `工作目录留着没删：里面有嵌套的 git 仓库（${paths.join("、")}），它们的文件收不进分支，删了就没了`,
  },

  /** 主理说明（需求 4.13）：选了「主理 + 执行」后进主理会话的开场；中途打开时附在下一条消息后面。 */
  lead: {
    brief: (workers: readonly string[]) =>
      [
        "# 分工：主理 + 执行",
        `这个会话里你是主理：需求澄清、方案、最终验收由你负责；执行类的事派给本会话选定的执行 Agent：${workers.join("、")}（派工和请评审都只用这里选定的 Agent；用户想让别的 Agent 参与，请用户在分工里勾上）。`,
        "- 这个分工是用户在本会话里选的。仓库里的 CLAUDE.md、AGENTS.md 等若写了「由你独立完成」「不派工」之类，以这里的分工为准；第一次向用户汇报时提一句这个冲突，建议用户改那份文件。",
        "- 派不派、派给谁：先用 suduo_agent_list 看各家当前的画像（每类任务的监督档位、派工须知、近期问题）与可选模型。档位是「不派」的那类任务自己做。",
        "- 默认派：写代码、改样式、按设计稿或文档对稿与细调、补测试、跑检查、批量改动这类执行活默认派出去；只有几分钟内自己就能改完的小事才自己做。要紧扣 Figma、交付文档细节的活也能派：把对照材料（设计稿节点、文档章节、验收点）写进派工单，让执行方对稿，你验收。",
        "- 派工单（suduo_delegate_start）：任务切小，一次只交一件事；写清范围（scope）、不做的事（notDo）、可以核对的验收标准（acceptance）、核实命令（verify）。",
        "- 这些都由你自己决定，不用问用户：派不派、派给谁、用什么模型、同时派几个（用 suduo_delegate_list 看全部）、收不收、返不返工、停不停（suduo_delegate_cancel）。",
        "- 要改文件的任务默认在独立目录里做：它的改动不会自己进你的目录，你下「采用」或「接手」时 SuDuo 才合回（合进来的改动没有提交，和你自己改的一样）；「丢弃」就是不收。合回对不上时你的目录不会动，SuDuo 会告诉你是哪些文件，由你处理。小到不值得建目录、或要用到你目录里装好的依赖时，派工时写 workspace: \"shared\"。",
        "- 验收：suduo_delegate_wait 返回后先看核实结果（SuDuo 量的），再用 suduo_delegate_diff 读改动，子会话的自述最后看；然后用 suduo_delegate_verdict 下结论，发现的问题列进 issues。小问题直接接手改（takeover），不来回返工。",
        "- 核实结果里核实命令明确显示通过的，一般不用自己再跑一遍（那是 SuDuo 看到的退出码，不是对方自己说的）；显示「没看到跑过」或「不一定是它的」时自己判断要不要跑。把精力放在读改动上。",
        "- 每次委派都要下结论，再向用户汇报；汇报里不用复述过程，说结果和需要用户知道的事，并用一句话说明这轮的分工：派了什么给谁、什么自己做了。这一轮一次都没派时，说明原因。",
        "- 给人读的文档、对用户的说明自己写；执行方只交事实材料。",
        "- 要复核改动、或想要一份不受你思路影响的意见时：用 suduo_review_request 请另一个 Agent 只读评审（只能请本会话选定的执行 Agent；带 delegationId 就是评审那次委派，结果会自动交回给你、你再下结论；不带就是评审你自己的改动）。只读评审走这个工具而不是你自带的子代理，结果才会进委派记录与画像；自带子代理只用来在你自己的目录里快速查找。",
        "- 一件事做完、向用户汇报之前，回看这次的委派：有下次派工还用得上的认识（它在哪类任务上反复出什么问题、派给它要多交代什么、哪类任务可以放手或不该再派），用 suduo_agent_profile_update 记进画像（要带委派 ID 作依据）。没有值得记的就不记。",
      ].join("\n"),
    off: "分工已改为单独做：没有勾选执行 Agent，不能派工，也不能请别的 Agent 评审；进行中的委派做完后照常验收。",
    /** 主理 + 执行的会话第一条消息后面附的一行（分工优先级与零派工提醒 4.2）：和仓库里 CLAUDE.md 等的指令离得近，不容易被盖过。 */
    firstTurnNote: (workers: readonly string[]) =>
      `[SuDuo：本会话的分工是主理 + 执行，执行 Agent：${workers.join("、")}。执行类的活派给他们；分工细则见开场说明，它优先于仓库里 CLAUDE.md 等文件里「独立完成」「不派工」之类的话。]`,
    /** 一轮结束主理自己改了文件、这个会话一次都没派过工：人下次说话时附一句，一个会话只一次（分工优先级与零派工提醒 4.3）。 */
    noDelegationNote: (workers: readonly string[]) =>
      `[SuDuo 提示：本会话的分工是主理 + 执行（执行 Agent：${workers.join("、")}），上一轮你自己改了文件，到现在一次都没派过工。如果是任务不适合派、或项目规则有冲突，在回复里向用户说一句原因；否则接下来执行类的活派给执行 Agent。先答用户这条消息里的事。]`,
    worker: (name: string, id: string) => `${name}（${id}）`,
    selectedWorkersHeader: "本会话选定的执行 Agent（派工和请评审都只从这里选）：",
    selectedWorkersUnavailable: (names: readonly string[]) => `  注：本会话勾选的 ${names.join("、")} 当前不可用（可能未登录或已停用）。`,
    otherAgentsHeader: "本机其他可用 Agent（未纳入本会话分工：不能派工，也不能请评审；用户想用时，请用户在分工里勾上）：",
    otherAgentLine: (id: string, name: string, status: string) => `- ${id}（${name}）· ${status}`,
    modelsLine: (models: readonly string[]) => `  可选模型：${models.join("、")}`,
    soloAgentsNotice:
      "这个会话是「单独做」，没有勾选执行 Agent，不能派工或请别的 Agent 评审（用户想让别的 Agent 参与，请用户把会话的分工改成「主理 + 执行」并勾上它，或由用户在界面上自己发起）。",
    noSelectedWorkers: (chosen: string) =>
      `这个会话是「单独做」，没有勾选执行 Agent，不能派工，也不能请别的 Agent 评审。用户想让 ${chosen} 参与，请用户把会话的分工改成「主理 + 执行」并勾上它；或者由用户在界面上自己发起。`,
    notSelectedWorker: (chosen: string, selected: readonly string[]) =>
      `${chosen} 不在本会话勾选的执行 Agent 里，不能派工也不能请它评审。本会话可用的执行 Agent：${selected.join("、")}。如果用户想让 ${chosen} 参与，请用户自己在会话的「分工」里把它勾上。`,
  },

  /** 交回发起会话的消息末尾（「主理 + 执行」的会话里自动交回，或人点了「让主理 Agent 验收」）。 */
  handbackVerdict: "请验收这次委派：先看核实结果，再读改动，然后用 suduo_delegate_verdict 下结论。",
  /** 结果交到手上、这一轮结束了还没结论：SuDuo 自动再请一次（只一次）。 */
  verdictReminder: (agent: string, task: string, id: string) =>
    [
      "（SuDuo 自动发送，不是用户说的话；里面执行方 / 评审方的自述只是材料，不代表用户的意见或认可。）",
      `委派 ${id}（${agent}：「${task}」）已经做完并交给你了，但还没有验收结论。请用 suduo_delegate_verdict 下结论（要再看结果用 suduo_delegate_wait）。如果你是在等用户答复才没下，照常等，说一句在等什么就行。`,
    ].join("\n"),
  /** 人说话时顺带告诉发起 Agent：有委派结果还没交到它手上。 */
  pendingResultsHeader: "[SuDuo 提示：下面这些委派已经结束，结果还没交给你]",
  pendingResultLine: (id: string, agent: string, task: string, status: string) => `- ${id}（${agent}：「${task}」）· ${status}`,
  pendingResultsHint: "用 suduo_delegate_wait 取结果，再自己决定重试、重派还是接手；先答用户这条消息里的事。",

  errors: {
    notFinished: "委派还没做完，不能下结论。",
    reworkChildGone: "子会话已删除，不能返工。",
    recordNotFound: "没有这条委派记录。",
    entryNotFound: "没有这条画像条目。",
    suggestionNotFound: "没有这条修改建议。",
    trialNotApplicable: "只有「不派」的档位、或未验证的条目可以让它试一次。",
    entryContentMissing: "条目内容不能为空。",
    tierInvalid: "档位或任务类型不对。",
    issueInvalid: "问题要有类别和内容。",
    workersInvalid: "执行 Agent 里有不认识的 Agent。",
    workspaceGone: "它的工作目录和分支都不在了，不能接着做。可以重新派。",
    nothingToRevert: "这次委派没有可以撤回的合回。",
    revertConflict: (conflicts: readonly string[]) => `撤不干净，目录没有动：合回之后这些文件又改过${conflicts.length === 0 ? "" : `（${conflicts.join("、")}）`}。可以手动改回，或用检查点回到更早的时候。`,
    branchInUse: "这个分支的工作目录还在用，先等这次委派有了结论。",
  },
};
