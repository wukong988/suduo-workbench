import type { skillMount as zh } from "../zh-CN/skillMount.js";

/** English for capabilities phase 1 (C1-3): SuDuo-managed Skills mounted on sessions; ACP agents get skill_list / skill_read. */
export const skillMount: typeof zh = {
  catalog: {
    header: "Skills available in this session (instructions and practices your teammate installed in SuDuo; they are not tools):",
    item: (name: string, description: string) => `- ${name}: ${description}`,
    usage: "When a task matches what a Skill is for, first call SuDuo's skill_read tool (with name) to read the whole Skill, then follow it; read files the Skill refers to with skill_read too (with file). skill_list shows this session's Skills at any time.",
  },
  spec: {
    list: "Lists the Skills available in this session (managed by SuDuo): name, what each is for, and how many extra files it has. Returns text.",
    read: {
      description:
        "Reads a Skill in full (SKILL.md) plus the list of its other files; with file, reads one file in the Skill's folder. Long content comes in parts: pass offset as the hint says to continue. Returns text.",
      name: "The Skill's name (as listed by skill_list)",
      file: "Optional: a path relative to the Skill's folder (such as reference.md or scripts/check.sh); reads SKILL.md when omitted",
      offset: "Optional: the character to continue from (the number in the previous part's hint); defaults to 0",
    },
  },
  reply: {
    listHeader: (count: number) => `Skills available in this session (${String(count)}):`,
    listItem: (name: string, description: string, files: number) =>
      `- ${name}: ${description}${files > 0 ? ` (${String(files)} extra file${files === 1 ? "" : "s"})` : ""}`,
    listUsage: "Call skill_read (with name) to read one in full when you need it.",
    empty: "No Skills are available in this session (none installed in SuDuo, or turned off for this project).",
    roomUnavailable: "The shared agent in a discussion doesn't get members' Skills.",
    nameRequired: "skill_read needs a name (as listed by skill_list)",
    notEnabled: (name: string) => `This session has no Skill named "${name}". Check skill_list for the available ones.`,
    fileInvalid: (file: string) => `"${file}" isn't a relative path inside this Skill's folder (no absolute paths, no ..).`,
    fileOutside: (file: string) => `"${file}" is outside this Skill's folder and can't be read.`,
    fileNotFound: (file: string) => `This Skill has no "${file}".`,
    binary: (file: string, size: string) => `"${file}" is a binary file (${size}) and can't be read as text.`,
    tooLarge: (file: string, size: string) => `"${file}" is too large (${size}); the limit is 1MB.`,
    skillHeader: (name: string, file: string) => `Skill "${name}" · ${file}`,
    filesHeader: "Other files:",
    fileItem: (path: string, size: string) => `- ${path} (${size})`,
    filesMore: (count: number) => `- …and ${String(count)} more`,
    directoryHeader: (name: string, dir: string) => `Skill "${name}" · files under ${dir}/:`,
    continueHint: (next: number, total: number) => `… (not finished: ${String(total)} characters in all; pass offset=${String(next)} to continue)`,
    offsetBeyond: (total: number) => `offset is past the end of the file (${String(total)} characters in all).`,
  },
};
