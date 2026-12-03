export const settingsConnection = {
  /** 试连模型服务失败的原因（按本机服务给出的类型与网络错误码说明）。 */
  network: {
    /** 常见网络错误码的说法；原码放在括号里便于排查。 */
    codes: {
      ECONNREFUSED: "对方拒绝连接，端口上可能没有服务",
      ECONNRESET: "连接被中断",
      ETIMEDOUT: "连接超时",
      ENOTFOUND: "找不到这个地址",
      EAI_AGAIN: "暂时解析不了这个地址",
      EHOSTUNREACH: "网络不可达",
      ENETUNREACH: "网络不可达",
      CERT_HAS_EXPIRED: "对方的证书已过期",
      UNABLE_TO_VERIFY_LEAF_SIGNATURE: "无法验证对方的证书",
      SELF_SIGNED_CERT_IN_CHAIN: "对方使用了自签名证书",
    },
    withCode: (text: string, code: string) => `${text}（${code}）`,
    invalidBaseUrl: "当前模型服务地址无效，无法进行连通性检查",
    invalidProxy: "当前启动环境里的代理变量无效，无法进行连通性检查",
    connectionFailed: "连接失败",
  },
  /**
   * Codex 的「接入」块里沿用的几段（Agent 接入整合 A2 起原「模型服务」表单已移除，SuDuo 不再写 Codex 的配置）：
   * Codex 的配置提醒、上下文上限的说明与校验、用 ChatGPT 账号登录。
   */
  model: {
    banner: {
      warningTitle: "Codex 对当前配置有提醒",
      warningFallback: "配置中有 Codex 不认识的项，模型服务可能按默认方式运行。",
      details: "查看详情",
    },
    validation: {
      contextWindowInteger: "请输入整数，例如 200000",
      contextWindowRange: "请输入 4000 到 100000000 之间的整数",
    },
    contextWindow: {
      label: "上下文上限",
      description:
        "单位是 token。留空时用 Codex 对该模型的已知上限（它不认识的模型按约 27 万估算）；填写只能调小，模型实际上限更小时在这里填实际值。",
      placeholder: "例如 200000",
    },
    /** 用 ChatGPT 账号登录 Codex（桌面应用 D2）：授权在系统浏览器里完成，凭据由 Codex 自己保存。 */
    chatgpt: {
      label: "ChatGPT 账号",
      description: "用 ChatGPT 账号登录 Codex：在系统浏览器里完成授权，登录凭据由 Codex 自己保存，SuDuo 不经手。",
      loading: "正在读取 Codex 的登录状态…",
      unavailable: (reason: string) => `读不到 Codex 的登录状态：${reason}`,
      signedIn: (email: string | null, plan: string | null) =>
        `已用 ChatGPT 账号登录${email === null ? "" : `：${email}`}${plan === null ? "" : `（${plan}）`}`,
      apiKey: "现在用的是 API Key 登录",
      other: "现在用的是别的登录方式",
      none: "还没登录",
      customProvider: "当前用的是自定义模型服务，ChatGPT 账号登录只在用 OpenAI 默认服务时起作用。",
      signIn: "用 ChatGPT 账号登录",
      signOut: "退出登录",
      waiting: "已在浏览器里打开授权页，完成后这里会自动更新。",
      openAgain: "重新打开授权页",
      cancel: "取消",
      succeeded: "已用 ChatGPT 账号登录 Codex",
      failed: (reason: string) => `没能登录：${reason}`,
      cancelled: "已取消登录",
      signedOut: "已退出登录",
      failures: { start: "没能开始登录", signOut: "没能退出登录" },
      replacesApiKey: "登录后会替换现在的 API Key 登录。",
      remoteOnly: "请在 Mac 上操作",
      reasons: { timeout: "10 分钟内没有完成授权", codexExited: "Codex 意外退出了", unknown: "原因不明" },
    },
  },
  /** 设置 › 网络代理。 */
  proxy: {
    /** 有未保存更改时，离开提示里的分组名。 */
    groupName: "网络代理",
    intro: "AI Agent 连接模型服务时使用的代理。",
    description:
      "AI Agent（Codex、Claude Code 等）连接模型服务时使用的代理。都留空时沿用本机服务启动时的代理环境变量（HTTP_PROXY 等，没有就直连）。保存后 Codex 会重新连接一次，正在运行的 Codex 回合会被中断；其他 Agent 下次启动时才用新设置（会话空闲一段时间后会自动重新启动）。",
    loading: "正在读取代理设置",
    loadFailed: (message: string) => `没能读取代理设置：${message}`,
    fields: {
      httpProxy: { label: "HTTP 代理", description: "访问 http:// 地址时使用。" },
      httpsProxy: { label: "HTTPS 代理", description: "访问 https:// 地址时使用，模型服务通常走这一项。" },
      allProxy: { label: "其他连接的代理", description: "上面两项没填时的兜底，也用于其他协议，支持 SOCKS。" },
      noProxy: { label: "不走代理的地址", description: "多个用逗号分隔，例如内网域名、localhost。" },
    },
    validation: {
      invalid: "这不是一个有效的代理地址，例如 http://127.0.0.1:7890",
      protocol: "只支持 http、https、socks5 代理",
      host: "代理地址里要有主机名或 IP",
      credentials: "暂不支持带账号密码的代理",
      path: "代理地址只写到端口，不带路径",
      noProxyNewline: "不能换行，多个地址用逗号分隔",
    },
    saved: "代理已保存。Codex 已按新设置重新连接；其他 Agent 下次启动时生效。",
    saveFailedTitle: "没能保存",
    test: {
      label: "连接测试",
      descriptionDraft: "用当前填写的内容试连 Codex 的模型服务一次，不会保存。",
      descriptionEnv: "按本机服务启动时的代理环境变量（没有就直连）试连 Codex 的模型服务。",
      descriptionSaved: "用已保存的代理试连 Codex 的模型服务。",
      fixFirst: "先改正上面标红的地址再测试。",
      noTarget: "还没有模型服务地址可以测：Codex 用的是自己的登录（如 ChatGPT 账号），配置里没有自定义的服务地址。",
      noTargetSuggestion: "用自己的 Key 或团队的 LLM 网关时，在「AI Agent › Codex」的接入里选「使用 SuDuo 保管的 Key」并填好地址，再来测代理。",
      viaProxy: "经代理",
      direct: "直连",
      /** target 为空时不写（没有可显示的目标地址）。 */
      ok: (route: string, elapsed: string, target: string) =>
        `能连上模型服务 · ${route} · ${elapsed}${target === "" ? "" : ` · ${target}`}`,
      unreachable: (route: string, reason: string) => `连不上模型服务（${route}）：${reason}`,
      suggestionProxy: "检查代理地址和端口是否正确、代理软件是否在运行；内网地址可以加到「不走代理的地址」里。",
      suggestionDirect: "如果公司网络需要代理才能访问模型服务，在上面填写代理地址后再试。",
    },
    /** 保存会让 Codex 重新连接：先说明会影响几个会话。 */
    interrupt: {
      titleUnknown: "保存后 Codex 会重新连接",
      titleBusy: (count: number) => `有 ${String(count)} 个 Codex 会话正在运行或等你确认`,
      descriptionUnknown:
        "没能确认有没有会话正在运行。保存后 Codex 会重新连接，正在进行的回合会被中断、等你确认的操作会被取消。",
      descriptionBusy:
        "保存后 Codex 会重新连接，这些会话正在进行的回合会被中断、等你确认的操作会被取消。可以先等它们结束再保存。其他 Agent 的会话不受影响，下次启动时才用新设置。",
      confirm: "仍然保存",
    },
  },
  /** 设置 › 代码目录（每个项目在本机对应的代码目录）。 */
  workspace: {
    description: "每个项目在你电脑上对应的代码目录。会话会在这里读写代码，代码不会上传到需求服务。",
    recheck: "重新检查",
    link: "关联代码目录",
    linkedProjects: "已关联的项目",
    loading: "正在读取代码目录",
    loadFailed: (message: string) => `没能读取代码目录：${message}`,
    empty: {
      title: "还没有关联代码目录",
      description: "关联后才能在本机开始会话。第一次开始会话时也会请你选择。",
    },
    availability: {
      ok: "可用",
      missing: "目录已不存在",
      noPermission: "SuDuo 没有权限读写这个目录",
      unavailable: "目录暂时不可用",
    },
    /** 读屏念的一行：项目名与目录状态。 */
    rowLabel: (name: string, status: string) => `${name}：${status}`,
    change: "更改目录",
    reselect: "重新选择",
    moreActions: (name: string) => `「${name}」的更多操作`,
    unlink: "解除关联",
    unlinkFailed: "没能解除关联",
    unavailableHint: "目录可能被移动、删除或改了权限。点「重新选择」换一个目录；把原目录恢复后，点「重新检查」。",
    unlinkConfirm: {
      title: (name: string) => `解除「${name}」的代码目录？`,
      description: "解除后，开始这个项目的会话前需要重新选择目录。目录里的代码不会被删除。",
      confirm: "解除关联",
    },
    dialog: {
      titleLink: "关联代码目录",
      titleChange: (name: string) => `更改「${name}」的代码目录`,
      description: "选择这个项目的代码在你电脑上的目录。SuDuo 需要能读写这个目录。",
      project: "项目",
      projectPlaceholder: "选择项目",
      /** 接在项目名后面。 */
      alreadyLinked: "（已关联，会替换原目录）",
      projectRequired: "先选择项目",
      pathRequired: "先选一个代码目录",
      pathUnusable: "这个目录现在用不了，换一个可以读写的目录",
      cancel: "取消",
      link: "关联",
      useFolder: "使用这个目录",
    },
  },
};
