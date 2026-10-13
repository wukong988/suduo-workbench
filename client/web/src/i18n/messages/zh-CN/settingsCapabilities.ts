/**
 * 设置 › 能力 › 我的能力（能力层一期 C1-4，需求「能力层与插件」4.1–4.3、R6、R9、D9、D10）：
 * SuDuo 托管的 MCP 与 Skills——装一次，开会话时按各家 Agent 的方式自动挂上；以及 0.11.0 两个旧页面（Codex 自带）的页头说明。
 */
export const settingsCapabilities = {
  description: "你的 MCP 与 Skills 交给 SuDuo 托管：装一次，所有 Agent 自动挂上。开会话时 SuDuo 按这家 Agent 的方式挂上去，不往各家 Agent 自己的配置里写。",
  /** 两个视图（分段切换）。 */
  views: {
    label: "能力类型",
    mcp: "MCP",
    skill: "Skills",
    count: (label: string, count: number) => `${label} ${String(count)}`,
  },
  add: {
    mcp: "添加 MCP",
    skill: "添加 Skill",
  },
  loading: "正在读取我的能力…",
  loadFailed: (message: string) => `没能读取我的能力：${message}`,
  empty: {
    mcpTitle: "还没有添加 MCP",
    skillTitle: "还没有添加 Skill",
    description: "装一次，所有 Agent 自动挂上：开会话时 SuDuo 按各家 Agent 的方式挂上去，不用每家各装一遍。",
  },
  list: {
    mcpLabel: "我的 MCP",
    skillLabel: "我的 Skills",
    kind: { mcp: "MCP", skill: "Skill" },
    transport: { stdio: "命令行", http: "HTTP" },
    /** 来源：手动添加（MCP）、本地目录 / zip / git（Skill）。 */
    source: {
      manual: "手动添加",
      folder: "本地目录",
      zip: "zip",
      git: "git",
    },
    gitRef: (ref: string) => `分支或标签 ${ref}`,
    gitSubdir: (subdir: string) => `子目录 ${subdir}`,
    projectsAll: "全部项目",
    projectsSome: (off: number) => `部分项目（${String(off)} 个关掉）`,
    projectsOpen: (name: string) => `设置「${name}」在哪些项目启用`,
    supportLabel: "对各家 Agent 的支持",
    support: { native: "原生", degraded: "降级" },
    supportLegend: "✓ 原生：这家 Agent 自己加载、自己调用。◐ 降级：这家 Agent 不能由 SuDuo 指定 Skill 目录——会话开头列出名称与用途，用到时再读全文。",
    tools: {
      untested: "还没测试：点「测试」看看有哪些工具、哪些会写",
      /** 最近一次测试的工具统计。 */
      summary: (total: number, read: number, write: number) =>
        total === 0
          ? "没有工具"
          : write === 0
            ? `工具 ${String(total)} 个（全部只读）`
            : read === 0
              ? `工具 ${String(total)} 个（全部会写）`
              : `工具 ${String(total)} 个（${String(read)} 个只读、${String(write)} 个会写）`,
    },
    credentialsLabel: "凭据：",
    /** 并列几项之间的分隔。 */
    separator: "、",
    credentialEmpty: "未填",
    noDescription: "没有说明",
    /** 目录里根以外的 SKILL.md（各家 Agent 只认根上的）；最多列 3 个。 */
    nestedSkills: (files: readonly string[]) =>
      `目录里还有 ${String(files.length)} 个嵌套的 SKILL.md（${files.slice(0, 3).join("、")}${files.length > 3 ? " 等" : ""}）：各家 Agent 只认根上的那个，嵌套的不会作为 Skill 生效。要用它们，请分别添加成 Skill。`,
    moreActions: (name: string) => `「${name}」的更多操作`,
    test: "测试",
    edit: "修改",
    projects: "按项目启用",
    remove: "删除",
    showPreview: "看正文预览",
    hidePreview: "收起预览",
    previewEmpty: "SKILL.md 的正文是空的",
    previewLabel: (name: string) => `「${name}」的正文预览`,
  },
  /** MCP 的「测试」：连上去列工具与只读 / 写的判定；连不上时说明原因。 */
  test: {
    running: "正在连接并列出工具…命令行方式第一次启动可能要下载依赖，最长等 60 秒。",
    ok: "连上了",
    failed: "没有连上",
    server: (name: string, version: string | null) => (version === null ? name : `${name} ${version}`),
    duration: (seconds: string) => `用时 ${seconds} 秒`,
    toolCount: (total: number, read: number, write: number) =>
      `共 ${String(total)} 个工具：${String(read)} 个只读、${String(write)} 个会写`,
    noTools: "这个服务没有提供工具。",
    toolsLabel: "工具清单",
    risk: { read: "只读", write: "写" },
    params: (names: readonly string[]) => `参数：${names.join("、")}`,
    required: (name: string) => `${name}（必填）`,
    riskNote: "只读的直接调用；写操作在调用之前请你确认。判定以工具自报的只读标注为准，没标的一律按写处理。",
    requestFailed: (message: string) => `没能测试：${message}`,
    close: "收起",
  },
  /** 添加 / 修改 MCP。 */
  mcpForm: {
    addTitle: "添加 MCP",
    editTitle: (name: string) => `修改「${name}」`,
    description: "SuDuo 统一启动或连接这个服务，开会话时把它的工具交给你选的 Agent；凭据只在这台电脑上，由 SuDuo 在调用时注入。",
    name: "名称",
    nameHint: "给自己看的名字，比如 db-readonly。",
    nameHintEdit: (prefix: string) => `交给 Agent 的工具名前缀在添加时定下，不随名称改变：${prefix}__工具名`,
    transport: "连接方式",
    /** 修改时换了连接方式：原来那种方式的字段（含已保存的密钥）保存后不再保留（告知，不拦）。 */
    transportChange: {
      fromStdio: "换了连接方式：保存后原来的命令、参数与环境变量（含已保存的密钥）不再保留；密钥变量照旧。",
      fromHttp: "换了连接方式：保存后原来的地址与请求头（含已保存的密钥）不再保留；密钥变量照旧。",
    },
    command: "命令",
    commandHint: "可执行文件的名字或完整路径，如 npx、uvx、/opt/db-mcp/server。",
    args: "参数",
    argsHint: "用空格分开；含空格的参数加引号。凭据别直接写在这里，用下面的「密钥变量」引用。",
    url: "地址",
    urlHint: "Streamable HTTP 的地址。令牌在地址里时用「密钥变量」引用。",
    env: "环境变量",
    envHint: "需要凭据的勾选「密钥」：值只存在这台电脑上，界面只显示掩码。",
    headers: "请求头",
    headersHint: "需要凭据的（如 Authorization）勾选「密钥」：值只存在这台电脑上，界面只显示掩码。",
    secretVars: "密钥变量",
    secretVarsHint:
      "给不能放进环境变量或请求头的凭据用：在参数或地址里写 ${名} 引用，启动或连接时才换成真实值。参数里的值在这台电脑的进程列表里看得见，能用环境变量的尽量用环境变量。",
    undefinedVars: (names: readonly string[]) => `引用了没有定义的密钥变量：${names.join("、")}（会原样传过去）`,
    secretsNote: "标为密钥的值只存在这台电脑上：不上云、不写进任何 Agent 的配置、不进日志。修改时留空 = 保留原来的值。",
    oauthNote: "需要 OAuth 登录的远程 MCP 暂不支持：请先在 Agent 自己的命令行里配置。",
    cancel: "取消",
    add: "添加",
    save: "保存",
    nameRequired: "请填写名称",
    nameInvalid: "名称最多 64 个字符，不能有换行",
    commandRequired: "请填写命令",
    commandInvalid: "命令不能有换行",
    urlInvalid: "请填写 http:// 或 https:// 开头的完整地址",
  },
  /** 环境变量 / 请求头 / 密钥变量的编辑行。 */
  fields: {
    add: { env: "添加环境变量", header: "添加请求头", var: "添加密钥变量" },
    namePlaceholder: { env: "变量名，如 DB_URL", header: "请求头名，如 Authorization", var: "变量名，如 DB_PASSWORD" },
    nameLabel: (label: string, index: number) => `${label}第 ${String(index)} 项的名字`,
    valueLabel: (label: string, index: number) => `${label}第 ${String(index)} 项的值`,
    valuePlaceholder: "值",
    secretPlaceholder: "值（存在本机，只显示掩码）",
    keepPlaceholder: (masked: string) => `已保存 ${masked}，留空 = 保留`,
    secret: "密钥",
    secretLabel: (label: string, index: number, name: string) => `${label}第 ${String(index)} 项${name === "" ? "" : `（${name}）`}标为密钥`,
    alwaysSecret: "密钥",
    remove: (name: string) => (name === "" ? "删除这一项" : `删除 ${name}`),
    nameInvalid: { env: "变量名要以字母或下划线开头，只含字母、数字、下划线", header: "请求头名只能用字母、数字和 - 等符号", var: "变量名要以字母或下划线开头，只含字母、数字、下划线，最多 64 个字符" },
    nameRequired: "这一项填了值，还要填名字",
    duplicated: (name: string) => `名字重复了：${name}`,
    /** 已存的密钥这次保存会被清掉（只告知）。 */
    clearsStored: (name: string, masked: string) => `保存后会清掉 ${name} 已存的值（${masked}）`,
    removedStored: (names: readonly string[]) => `删掉的 ${names.join("、")}：保存后会清掉已存的值`,
    newlineDropped: "这个浏览器的密钥框只能单行，粘贴内容里的换行被去掉了；多行的值（如私钥）请在 SuDuo 桌面版或 Chrome 里填写。",
    valueNewline: (name: string) => `${name} 的值不能有换行`,
  },
  /** 添加 Skill。 */
  skillForm: {
    title: "添加 Skill",
    description:
      "Skill 是给 Agent 的做事说明（带 SKILL.md 的文件夹）。装一次各家 Agent 都能用：Codex、Claude Code 原生加载；其他 Agent 降级——会话开头列出名称与用途，用到时读全文。",
    source: "来源",
    sources: { folder: "本地目录", zip: "zip 文件", git: "git 仓库" },
    folderHint: "选一个包含 SKILL.md 的文件夹。SuDuo 复制一份到自己的能力库，原文件夹不动。",
    folderRequired: "请选择或填写文件夹",
    zip: "zip 文件",
    zipHint: "最大 30 MiB；SKILL.md 放在根目录，或在唯一的顶层文件夹里。",
    zipChosen: (name: string, size: string) => `${name}（${size}）`,
    zipRequired: "请选择一个 zip 文件",
    zipTooLarge: (size: string) => `这个文件有 ${size}，超过 30 MiB 的上限`,
    zipReadFailed: "没能读取这个文件",
    gitUrl: "仓库地址",
    gitUrlRequired: "请填写仓库地址",
    gitRef: "分支或标签",
    gitSubdir: "子目录",
    optionalField: (label: string) => `${label}（可选）`,
    gitSubdirHint: "Skill 不在仓库根目录时填，如 skills/commit-style。",
    gitHint: "只取最新一版，最长等 2 分钟。私有仓库要的凭据请先在这台电脑的 git 里配好；要输入密码的会直接失败，不会卡住。",
    install: "安装",
    cancel: "取消",
    stillWorking: "仍在安装…git 仓库较大时会久一些。",
    installed: (name: string) => `已安装「${name}」`,
    renamed: (name: string) => `已经有同名的 Skill，这一个叫「${name}」。`,
    skillName: "名称",
    skillDescription: "说明",
    preview: "正文预览",
    done: "完成",
  },
  /** 按项目启用。 */
  projects: {
    title: (name: string) => `在哪些项目启用「${name}」`,
    description: "默认对你所有项目启用，之后新关联的项目也会自动启用。在某个项目关掉后，这个项目里新开的会话不再挂它。",
    stateAll: "现在：全部项目都启用",
    stateSome: (off: number) => `现在：${String(off)} 个项目关掉了`,
    enableAll: "全部项目启用",
    listLabel: "项目",
    toggle: (name: string) => `在「${name}」启用`,
    loading: "正在读取项目…",
    loadFailed: (message: string) => `没能读取项目：${message}`,
    empty: "还没有关联代码目录的项目",
    emptyAction: "去关联代码目录",
    hiddenOff: (count: number) =>
      `另有 ${String(count)} 个项目单独关掉了，但不在上面的列表里（例如关联在别的需求服务上）；点「全部项目启用」会一并恢复。`,
    done: "完成",
  },
  /** 删除。 */
  remove: {
    title: (name: string) => `删除「${name}」？`,
    mcpDescription: "删除后各家 Agent 新开的会话不再挂这个 MCP；保存在这台电脑上的凭据一并删除，要用得重新添加。",
    skillDescription: "删除后各家 Agent 新开的会话不再挂这个 Skill；SuDuo 能力库里的这份文件一并删除（原来的文件夹或仓库不受影响）。",
    confirm: "删除",
    failed: "没能删除",
    keptDir: (dir: string) => `已删除。安装目录没有删掉：${dir}——需要的话请自己处理。`,
  },
  saveFailed: "没能保存",
  installFailed: "没能安装",
  /** 0.11.0 的两个旧页面（Codex 自带）的页头说明。 */
  codexOnly: {
    skills: "这里的 Skills 写入 Codex 的配置（装进 Codex 的 Skills 目录），只对 Codex 生效；想让各家 Agent 都能用，在「我的能力」里添加。",
    mcp: "这里的 MCP 写入 Codex 的配置，只对 Codex 生效；想让各家 Agent 都能用，在「我的能力」里添加。",
    link: "去我的能力",
  },
};
