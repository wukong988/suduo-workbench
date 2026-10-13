/**
 * 能力层一期 C1-3：SuDuo 托管的 Skills 挂到会话上。ACP 各家不能由 SuDuo 指定 Skill 目录（降级）：
 * 开场说明里列出 Skill，用到时经 SuDuo 工具 skill_list / skill_read 读（需求 D5）。
 */
export const skillMount = {
  /** ACP 会话开场说明里的 Skill 目录（第一条消息前，与需求卡等说明放在一起）。 */
  catalog: {
    header: "本会话可用的 Skills（成员在 SuDuo 里装的说明与做法，不是工具）：",
    item: (name: string, description: string) => `- ${name}：${description}`,
    usage: "任务和某个 Skill 的用途对得上时，先调 SuDuo 的 skill_read 工具（参数 name）读它的全文，再照着做；Skill 里提到的附属文件也用 skill_read（参数 file）读。skill_list 随时可查本会话的 Skill 清单。",
  },
  spec: {
    list: "列出本会话可用的 Skills（SuDuo 托管）：名称、用途与附属文件数。返回文本。",
    read: {
      description:
        "读一个 Skill 的全文（SKILL.md）与附属文件清单；带 file 时读这个 Skill 目录里的某个附属文件。正文较长时分段返回，按提示带 offset 接着读。返回文本。",
      name: "Skill 的名称（skill_list 列出的名字）",
      file: "可选：Skill 目录里的相对路径（如 reference.md、scripts/check.sh）；不带时读 SKILL.md",
      offset: "可选：从第几个字符接着读（上一段末尾提示的数字）；默认 0",
    },
  },
  reply: {
    listHeader: (count: number) => `本会话可用的 Skills（${String(count)} 个）：`,
    listItem: (name: string, description: string, files: number) =>
      `- ${name}：${description}${files > 0 ? `（附属文件 ${String(files)} 个）` : ""}`,
    listUsage: "用到时调 skill_read（参数 name）读全文。",
    empty: "本会话没有可用的 Skill（成员没在 SuDuo 里装，或在这个项目里关掉了）。",
    roomUnavailable: "讨论里的共享 Agent 不提供成员的 Skills。",
    nameRequired: "skill_read 需要参数 name（skill_list 列出的名字）",
    notEnabled: (name: string) => `本会话没有叫「${name}」的 Skill。先用 skill_list 看看有哪些。`,
    fileInvalid: (file: string) => `「${file}」不是这个 Skill 目录里的相对路径（不能是绝对路径，不能含 ..）。`,
    fileOutside: (file: string) => `「${file}」不在这个 Skill 的目录里，不能读。`,
    fileNotFound: (file: string) => `这个 Skill 里没有「${file}」。`,
    binary: (file: string, size: string) => `「${file}」是二进制文件（${size}），不能当文字读。`,
    tooLarge: (file: string, size: string) => `「${file}」太大（${size}），超过 1MB 的上限，不能读。`,
    skillHeader: (name: string, file: string) => `Skill「${name}」· ${file}`,
    filesHeader: "附属文件：",
    fileItem: (path: string, size: string) => `- ${path}（${size}）`,
    filesMore: (count: number) => `- ……另有 ${String(count)} 个`,
    directoryHeader: (name: string, dir: string) => `Skill「${name}」· ${dir}/ 下的文件：`,
    continueHint: (next: number, total: number) => `……（还没完：共 ${String(total)} 个字符，带 offset=${String(next)} 接着读）`,
    offsetBeyond: (total: number) => `offset 超出了文件长度（共 ${String(total)} 个字符）。`,
  },
};
