/**
 * 项目设置「知识库」与会话右栏「相关文档」（ADR-0028 修订注记；需求「项目记忆、知识库与工作方式」K2-1）：只读地清点项目本机目录里的
 * 文档——位置与提醒、体量概览、按类型 / 按需求的列表、只读预览。文档的标题与内容是人写的，原样显示。
 */
export const projectKnowledge = {
  title: "知识库",
  description:
    "项目的文档就是知识库：总览、架构、模块规格、经验、决策是常青知识；需求、技术设计、汇报是跟着某条需求走的过程文档。SuDuo 只读地清点它们，不改任何文件。",
  loading: "正在清点知识库……",
  loadFailed: (reason: string) => `知识库读不出来：${reason}`,
  refresh: "重新清点",
  location: {
    label: "知识库位置",
    /** 「docs（在 /Users/…/shop 里）」 */
    inRoot: (root: string) => `在 ${root} 里`,
    change: "更改",
    placeholder: "相对项目目录的路径，如 docs",
    hint: "写相对项目本机目录的路径；写 . 表示整个项目目录。只存在这台电脑上。",
    save: "保存",
    cancel: "取消",
    saved: (path: string) => `知识库位置已改为 ${path}`,
    saveFailed: "知识库位置没有保存成功",
    unmapped: "这个项目还没有关联本机目录。先在「常规」里选好代码目录，再回来看知识库。",
    missing: (path: string) => `项目目录里没有「${path}」这个目录（或它指到了项目目录之外）。可以把知识库位置改成你放文档的地方。`,
    empty: "这个目录里还没有 Markdown 文档。",
  },
  /** 开关（KS8）：只存本机、只管我自己的会话。 */
  settings: {
    enabled: "在这个项目的会话里使用知识库",
    enabledHint: "开着时，新开的会话开场会带上入口文档与常青知识的目录，Agent 可以搜知识库、看大纲、只读要的那一节。关掉后不带目录、不挂这些工具；Agent 照常能直接读工作目录里的文件。",
    saveFailed: "开关没有保存成功",
  },
  /** 知识库目录不在任何 git 仓库里（KR7：只提醒）。 */
  notVersioned: "这个目录不在任何 git 仓库里：文档没有版本历史，同事也拿不到。建议把它放进一个仓库。",
  /** 字数的说法：「680 字」「1.2 万字」「168 万字」。 */
  size: (chars: number) => {
    if (chars < 10_000) return `${String(chars)} 字`;
    const wan = chars / 10_000;
    return `${wan >= 100 ? String(Math.round(wan)) : wan.toFixed(1).replace(/\.0$/u, "")} 万字`;
  },
  truncated: (limit: number) => `文档太多或目录太深，只清点了一部分（最多 ${String(limit)} 篇）。`,
  summary: {
    evergreen: "常青知识",
    evergreenHint: "总览、架构、模块规格、接口、经验、决策",
    process: "需求过程文档",
    processHint: (active: number, ended: number) => `进行中 ${String(active)} · 已结束 ${String(ended)}`,
    rest: "归档与其他",
    restHint: (archived: number, other: number, templates: number) => `归档 ${String(archived)} · 其他 ${String(other)} · 模板 ${String(templates)}`,
    count: (count: number) => `${String(count)} 篇`,
  },
  attention: {
    title: (count: number) => `需要留意（${String(count)}）`,
    typeInferred: (count: number) => `${String(count)} 篇没写类型，按所在目录推断的`,
    noStatus: (count: number) => `${String(count)} 篇过程文档没写状态，按进行中算`,
    unlinked: (count: number) => `${String(count)} 篇过程文档没关联到需求`,
    /** 一类里只列前几篇，后面写「等 N 篇」。 */
    more: (count: number) => `……等 ${String(count)} 篇`,
    largest: "最大的几篇",
    hint: "在文档头部写上 doc_type、status、requirement_id 就能认准；SuDuo 不会替你改文档。",
  },
  view: { label: "怎么看", byType: "按类型", byRequirement: "按需求" },
  types: {
    project_overview: "项目总览",
    architecture: "架构",
    module_spec: "模块规格",
    interface_doc: "接口文档",
    lesson: "经验沉淀",
    adr: "决策记录",
    requirement: "需求",
    technical_design: "技术设计",
    dev_task: "开发任务",
    plan: "计划",
    report: "汇报",
    other: "其他",
  },
  requirementGroup: {
    untitled: "（没有需求文档）",
    ended: "已结束",
    active: "进行中",
    unlinked: "没关联需求的过程文档",
    none: "还没有文档关联到需求。在文档头部写 requirement_id，或让文件名以需求编号开头（如 LK-12-…）。",
  },
  doc: {
    ended: "已结束",
    noStatus: "没写状态",
    inferred: "类型为推断",
    modified: (time: string) => `${time}修改`,
    open: (title: string) => `预览 ${title}`,
  },
  preview: {
    loading: "正在读取……",
    loadFailed: (reason: string) => `这篇读不出来：${reason}`,
    truncated: "文档太长，只显示了前一部分。",
    close: "关闭",
    empty: "这篇文档是空的。",
  },
  /** 会话右栏「需求」标签里的相关文档（KR10）。 */
  related: {
    title: "相关文档",
    count: (count: number) => `${String(count)} 篇`,
    hint: "知识库里关联到这条需求的文档，点开在右侧预览。",
    /** 不在会话里（需求详情页、Lark 行详情页）：点开是弹出的只读预览。 */
    hintPreview: "知识库里关联到这条需求的文档，点开预览。",
    failed: (reason: string) => `相关文档查不到：${reason}`,
    retry: "重试",
    none: "知识库里还没有关联到这条需求的文档。",
  },
  /** 交付收尾（K2-4）：替人给这个会话的 Agent 发一条预置的话。 */
  wrapUp: {
    action: "交付收尾",
    hint: "需求做完后，请 Agent 把文档收尾：改文档状态、更新受影响的常青文档、沉淀决策、整理这条需求的记忆。它会先列出打算做的事，等你确认。",
    pending: "这条需求在看板上已完成，文档里还有没写成已交付的。点「交付收尾」让 Agent 来处理。",
    queued: "已把「交付收尾」发给 Agent（在发送队列里，轮到就发）。",
    /**
     * 发给 Agent 的话（按界面语言）。不写死工具名：各家 Agent 拿到的工具名不一样（有的带前缀），也可能没有这些工具；
     * 但要提一句有哪几类工具、名字里带什么——实测不提的话 Agent 会找不到这些工具，以为没有。
     */
    message:
      "这条需求做完了，请做交付收尾。先不要改任何东西：查清楚，把你打算做的事按下面四项列出来，等我逐项确认后再动手。\n" +
      "1. 文档状态：找出知识库里这条需求的文档（需求、技术设计等），哪些的状态要改成已交付。\n" +
      "2. 常青文档：这条需求改动了什么；项目总览、架构、模块规格、接口文档里哪些段落要跟着更新（写出文档与章节）。\n" +
      "3. 决策：过程中定下的、以后还要遵守的决定，哪些值得写成决策记录，各用一句话说明。\n" +
      "4. 记忆与结论：这条需求的项目记忆里，哪些已经过时可以删、哪些并进结论笔记、哪些其实跨需求都用得上（去掉需求标签留着）；结论笔记要不要补上最终结论。\n" +
      "等我确认、你改完之后：列出这次改了哪些文件，提醒我把知识库的改动提交并推送（推上去同事的 Agent 才读得到）；你不要自己提交、推送。\n" +
      "SuDuo 给了你查知识库、项目记忆、结论笔记的工具：在你的工具清单里找名字里带 suduo 的（前后可能还有别的前缀），其中带 docs、memory、notes 的就是，先用它们查；确实没有就直接读工作目录里的文件。列完就停下等我。",
  },
  /** 生成文档结构（4.3.3）：人点了才生成；先看要建什么，确认后才写；已有的不动。 */
  scaffold: {
    action: "生成文档结构",
    hint: "按一套常用的目录建好文档结构与模板。先给你看要建什么，确认后才写；已经有的文件不会动。",
    title: "生成文档结构",
    description: "在知识库位置下建一套目录与模板。下面列的是要建的东西：已经有的不会动，只建没有的。",
    optionalTitle: "核心目录之外，还要哪些",
    sections: {
      architecture: { label: "架构设计", hint: "系统总架构与子系统架构" },
      modules: { label: "模块规格", hint: "模块级的细节规格" },
      api: { label: "接口文档", hint: "对外与模块之间的接口" },
      lessons: { label: "经验沉淀", hint: "踩过的坑与经验" },
    },
    planning: "正在看要建哪些……",
    planFailed: (reason: string) => `没看出来要建哪些：${reason}`,
    unmapped: "这个项目还没有关联本机目录，没处可建。先在「常规」里关联本机目录。",
    summary: (fresh: number, existing: number) => `会新建 ${String(fresh)} 项${existing > 0 ? `；${String(existing)} 项已经有了，不会动` : ""}。`,
    nothingNew: "这些都已经有了，没有要建的。",
    willCreate: "新建",
    exists: "已有，不动",
    blockedSummary: (count: number) => `有 ${String(count)} 项照现在的样子建不了（下面标出来了），其余照建。`,
    blockedOutside: "建不了：指到了项目目录之外",
    blockedNotDirectory: "建不了：被同名的文件占着",
    cancel: "取消",
    apply: (count: number) => (count === 0 ? "生成" : `生成 ${String(count)} 项`),
    applyFailed: (reason: string) => `没有生成：${reason}`,
    done: (created: number, skipped: number) => `建好了 ${String(created)} 项${skipped > 0 ? `，${String(skipped)} 项已经有了、没动` : ""}。`,
    failedTitle: (count: number) => `${String(count)} 项没建成：`,
    reasonSeparator: "：",
    reasons: {
      outsideProject: "这个位置实际指到了项目目录之外（符号链接），没有写",
      notDirectory: "这个位置（或它的上一级）已经有一个同名的文件，不是目录，建不了",
      writeFailed: "写不进去（没有权限，或磁盘出错）",
    },
    close: "关闭",
  },
  /** 项目的工作方式（K3）：团队的约定，项目里设一次、全员的会话都按这一档。 */
  playbook: {
    title: "工作方式",
    hint: "团队的约定：这里设一次，所有成员在这个项目里新开的会话都按这一档。已经开着的会话不变。",
    light: "轻量",
    docs: "文档驱动",
    lightHint: "轻量：会话开场带项目记忆与知识库目录，Agent 按需查。",
    docsHint: "文档驱动：在轻量之上，开场再加一段工作规则（先分级、先写文档再实施、做完要验证、提交先问人），并挂上四个流程 Skill。",
    savedDocs: "已改成文档驱动：之后新开的会话按它来。",
    savedLight: "已改成轻量：之后新开的会话按它来。",
    unsupported: "团队服务器的版本比较早，还没有「工作方式」这一项：现在都按轻量走。升级团队服务器后可以在这里改。",
    showRules: "看「文档驱动」会加进开场的规则全文",
    rulesLoading: "正在读……",
    rulesFailed: "规则没读出来（本机服务没答复）。",
    skillsTitle: "会挂上的四个流程 Skill",
    skillSeparator: "：",
    rulesNote: "这是内置的一份，不能在这里改。团队自己的补充写在「AI 规范」里；两边冲突时以 AI 规范为准。",
  },
  /** 概览页的知识库卡片（4.5，KV3）：有多少文档、和远端差多少、哪些需求该收尾。 */
  card: {
    title: "知识库",
    open: "打开知识库",
    docs: (evergreen: number, active: number, ended: number, other: number) =>
      `${String(evergreen)} 篇常青文档 · 需求过程文档进行中 ${String(active)} 篇、已结束 ${String(ended)} 篇${other > 0 ? ` · 其他 ${String(other)} 篇` : ""}`,
    docsTruncated: "（文档太多，只清点了一部分）",
    notVersioned: "不在版本管理里：文档没有版本历史，同事也拿不到。",
    ignored: "知识库目录被所在的仓库忽略了，等于没进版本管理：同事拿不到。",
    differs: (items: readonly string[]) => `和远端有出入：${items.join("，")}。`,
    syncUnsure: "和远端差多少说不准（没核对过，或比不了），点「打开知识库」看。",
    pending: (count: number) => `${String(count)} 条需求在看板上已结束，文档还没收尾：`,
    pendingPartial: (count: number) => `${String(count)} 条需求在看板上已结束，文档还没收尾（有没比上的，可能还有）：`,
    pendingMore: (count: number) => `还有 ${String(count)} 条`,
    pendingNone: "没有该收尾的需求。",
    pendingUnsure: "有没有该收尾的需求说不准：看板或 Lark 表没读到、没读全，或有的行读不到。做一次体检能看到是哪些没比上。",
    pendingUncomparable: (count: number) => `有 ${String(count)} 篇还没标结束的需求文档认不出需求编号，没法和看板比；别的没有该收尾的。`,
    pendingLoading: "正在看有没有该收尾的需求……",
    pendingFailed: "该收尾的需求没查出来（本机服务没答复）。",
  },
  /** 同步状态（K2-5）：知识库在团队共用的仓库里才是共享的。只告知，SuDuo 不替人同步。 */
  sync: {
    title: "同步",
    hint: "知识库放在团队共用的 git 仓库里，同事的 Agent 才读得到。",
    where: (branch: string | null, upstream: string | null) =>
      branch === null ? "现在没在任何分支上" : upstream === null ? `分支 ${branch}` : `分支 ${branch}，对应远端的 ${upstream}`,
    behind: (count: number) => `落后远端 ${String(count)} 个提交`,
    uncommitted: (count: number) => `${String(count)} 个文件改了没提交`,
    unpushed: (count: number) => `${String(count)} 个提交没推送`,
    same: "和远端一致。",
    localClean: "本机没有没提交的改动。",
    uncommittedUnknown: "没提交的改动没数出来。",
    noUpstream: "没有对应的远端分支：有没有落后、有没有没推送的，比不了。",
    uncounted: "落后、没推送的提交数没数出来（读仓库超时或出错）。",
    ignoredDocs: (count: number) => `知识库目录里有 ${String(count)} 处文档被仓库忽略（.gitignore），不会进版本管理，同事拿不到。`,
    checkedAt: (time: string) => `上次和远端核对：${time}（「落后」是按那时远端的样子算的）`,
    neverChecked: "不知道上次什么时候和远端核对的：有没有落后说不准，点「核对远端」看一下。",
    checkedStale: (time: string) => `上次和远端核对：${time}，已经过了很久，有没有落后说不准，点「核对远端」看一下。`,
    fetched: "已和远端核对。",
    fetch: "核对远端",
    fetchHint: "联网取一次远端的最新情况（git fetch）。不改你的文件，不拉取、不推送。",
    fetchTimeout: "没核对上：30 秒内没取完（远端没回应，或要取的太多）。可以在终端里自己跑一次 git fetch。",
    fetchNoRemote: "这个仓库没有设置远端，没有可核对的。",
    fetchFailed: (detail: string | null) => `没核对上：${detail ?? "git 没说原因（可能没网，或者需要登录）"}`,
    noGit: "这台机器上没有 git，看不了同步情况。",
    ignored: "知识库目录被所在的仓库忽略了（.gitignore），等于没进版本管理：文档没有版本历史，同事也拿不到。",
    unknown: "读不了这个仓库的状态，同步情况没查。",
    failed: (reason: string) => `同步情况没读出来：${reason}`,
  },
  /** 体检（K2-4）：只读，人点了才跑。 */
  health: {
    title: "体检",
    hint: "看看哪里过时了：文档状态和看板对不上的、可能过时的常青文档、失效的链接。只检查，不改任何文档。",
    run: "开始体检",
    rerun: "重新体检",
    checked: (docs: number) => `查了 ${String(docs)} 篇文档`,
    failed: (reason: string) => `体检没有做成：${reason}`,
    clean: "没有发现问题。",
    cleanPartial: "查到的部分没有发现问题；没查、没查全的见下面。",
    notReady: "体检没有做：知识库目录现在找不到了（可能被挪走，或换了分支）。点右上角的刷新重新清点。",
    more: (count: number) => `还有 ${String(count)} 条没列出`,
    status: {
      title: (count: number) => `状态对不上（${String(count)}）`,
      boardCompleted: (key: string, docStatus: string | null) => `看板上 ${key} 是「已完成」，文档${docStatus === null ? "没写状态" : `写的是 ${docStatus}`}`,
      docEnded: (key: string, docStatus: string, board: string) => `文档写的是 ${docStatus}，看板上 ${key} 还是「${board}」`,
      unavailable: "状态对不上：SuDuo 需求（REQ-12 这样的）没查。读不到看板上的需求状态，可能没连上团队服务器。",
      partial: "项目的需求太多（或看板读得太慢），看板状态没读全，「状态对不上」可能不全。",
      uncomparable: (count: number) => `有 ${String(count)} 篇需求文档认不出 SuDuo 需求编号（头部的 id、文件名开头都不是 REQ-12 这样的），它们的状态没和看板比。`,
      /** Lark 行（K4）：认它在 Lark 表里所在的列；哪几列算结束是按列名认的。 */
      larkEnded: (key: string, column: string, docStatus: string | null) => `Lark 表里 ${key} 在「${column}」这一列（算结束），文档${docStatus === null ? "没写状态" : `写的是 ${docStatus}`}`,
      larkOpen: (key: string, docStatus: string, column: string) => `文档写的是 ${docStatus}，Lark 表里 ${key} ${column === "" ? "还没有分列" : `还在「${column}」这一列`}`,
      /** `configured`：团队在外部看板设置里指定的；否则是按列名认的。 */
      larkColumns: (columns: readonly string[], configured: boolean) =>
        `Lark 表里${configured ? "团队指定" : "按列名认"}这几列算结束：${columns.join("、")}。${configured ? "" : "认得不对的话，项目管理员可以在「外部看板」里指定。"}`,
      larkUnavailable: (count: number) => `另有 ${String(count)} 篇 Lark 行的需求文档没比：读不到 Lark 表（没登录 Lark、项目没接表、读取失败或太慢）。`,
      /** `why`：guessed 没指定过、从列名也认不出；none 团队指定了一列都不算；missing 团队指定的列在表里都找不到了。 */
      larkUnrecognized: (count: number, why: "guessed" | "none" | "missing") =>
        `另有 ${String(count)} 篇 Lark 行的需求文档没比：${
          why === "guessed"
            ? "不知道 Lark 表的哪一列算结束（从列名认不出来；项目管理员可以在「外部看板」里指定）"
            : why === "none"
              ? "团队指定了 Lark 表里没有哪一列算结束"
              : "团队指定的结束列在 Lark 表里一列都找不到了"
        }。`,
      larkEndedMissing: (names: readonly string[]) =>
        `团队指定的结束列${names.map((name) => `「${name}」`).join("")}在 Lark 表里找不到了（可能在 Lark 里改了名或删了），原来在这些列的行现在按没结束算，「文档标了结束而 Lark 表里还没结束」这一向这次没比。请项目管理员在「外部看板」里重新指定。`,
      larkRowMissing: (count: number) => `另有 ${String(count)} 篇 Lark 行的需求文档没比：对应的行不在读到的看板里（不在视图里、已被删、属于换表前的旧表，或表太大没读到）。`,
      /** `configured`：团队指定过结束列（这时不是「没认出」，是没指定或指定的找不到了）。 */
      larkDoneUnrecognized: (configured: boolean): string =>
        configured
          ? "团队指定的结束列里，现在没有对得上的「做完了」的列（没指定，或指定的在表里找不到了），「文档标了结束而 Lark 表里还没结束」这一向没比。"
          : "Lark 表里没认出表示「做完了」的列（只认出了取消、归档这类），「文档标了结束而 Lark 表里还没结束」这一向没比。",
      larkPartial: "Lark 表的行太多没读全，Lark 行的「状态对不上」可能不全。",
    },
    stale: {
      title: (count: number) => `常青文档可能过时（${String(count)}）`,
      undated: (count: number) => `有 ${String(count)} 条已结束的需求，它的文档头部没写更新日期（updated），没算进「之后结束」。`,
      /** `declared`：日期是文档头部自己写的；否则是文件的修改时间（换机器、重新拉仓库后不准）。 */
      item: (date: string, declared: boolean, endedAfter: number, referencedBy: number) =>
        `${declared ? "上次更新" : "文件修改于"} ${date}，之后结束了 ${String(endedAfter)} 条需求${referencedBy > 0 ? `，其中 ${String(referencedBy)} 条的文档引用过它` : ""}`,
    },
    links: {
      title: (total: number, docs: number) => `失效的相对链接（${String(total)} 处，在 ${String(docs)} 篇里）`,
      item: (line: number, target: string) => `第 ${String(line)} 行 → ${target}`,
    },
    linksTruncated: "链接没查全（链接太多，或有的文档特别大、有特别长的行）。",
    scanTruncated: "知识库太大，没有清点完，体检只覆盖了清点到的那部分。",
    unreadable: (count: number) => `有 ${String(count)} 篇文档读不了，没查。`,
  },
};
