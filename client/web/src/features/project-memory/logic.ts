import {
  PROJECT_MEMORY_LIMITS,
  normalizeRequirementKey,
  type MemoryImportCandidateDto,
  type MemoryImportDestination,
  type MemoryImportRequest,
  type MemoryImportResultDto,
  type ProjectMemorySourceDto,
  type ProjectMemoryType,
  type SaveProjectMemoryRequest,
} from "@suduo/client-contracts";
import { agentKindName } from "@suduo/cloud-contracts";
import type { Messages } from "../../i18n/messages/index.js";

/** 编辑框里的字段。 */
export interface MemoryDraft {
  name: string;
  description: string;
  type: ProjectMemoryType;
  content: string;
  /** 需求标签（可选）：编辑框里的原文，空 = 不关联。 */
  requirementKey: string;
}

export const EMPTY_MEMORY_DRAFT: MemoryDraft = { name: "", description: "", type: "project", content: "", requirementKey: "" };

/** 字数按字符（码点）算，与本机服务一致。 */
export function memoryLength(value: string): number {
  return Array.from(value).length;
}

/** 每个字段的问题（没有问题为 null）；与本机服务的校验一致（R6），在界面上先说清楚。 */
export function memoryDraftErrors(
  draft: MemoryDraft,
  text: Messages["projectMemory"]["dialog"],
): Record<"name" | "description" | "content" | "requirementKey", string | null> {
  const name = draft.name.replace(/\s+/gu, " ").trim();
  const description = draft.description.replace(/\s+/gu, " ").trim();
  const content = draft.content.trim();
  return {
    name: name === "" ? text.nameRequired : memoryLength(name) > PROJECT_MEMORY_LIMITS.name ? text.tooLong(PROJECT_MEMORY_LIMITS.name) : null,
    description:
      description === ""
        ? text.descriptionRequired
        : memoryLength(description) > PROJECT_MEMORY_LIMITS.description
          ? text.tooLong(PROJECT_MEMORY_LIMITS.description)
          : null,
    content: content === "" ? text.contentRequired : memoryLength(content) > PROJECT_MEMORY_LIMITS.content ? text.tooLong(PROJECT_MEMORY_LIMITS.content) : null,
    // 需求标签可以不填；填了要像编号（LK-12、REQ-3）。
    requirementKey: draft.requirementKey.trim() === "" || normalizeRequirementKey(draft.requirementKey) !== null ? null : text.requirementInvalid,
  };
}

export function memoryRequestOf(draft: MemoryDraft): SaveProjectMemoryRequest {
  return {
    name: draft.name,
    description: draft.description,
    type: draft.type,
    content: draft.content,
    requirementKey: draft.requirementKey.trim() === "" ? null : normalizeRequirementKey(draft.requirementKey),
  };
}

export function sameMemoryDraft(left: MemoryDraft, right: MemoryDraft): boolean {
  return (
    left.name === right.name &&
    left.description === right.description &&
    left.type === right.type &&
    left.content === right.content &&
    left.requirementKey.trim() === right.requirementKey.trim()
  );
}

/** 来源的说法：「我写的」/「Codex · 会话名」/「Codex · 会话已删除」。 */
export function memorySourceLabel(source: ProjectMemorySourceDto, text: Messages["projectMemory"]["source"]): string {
  if (source.kind === "user") return text.user;
  if (source.kind === "import") return text.imported(agentKindName(source.agentId ?? "claude-code"));
  const agent = agentKindName(source.agentId ?? "codex");
  return source.sessionTitle === null ? text.agentSessionGone(agent) : text.agent(agent, source.sessionTitle);
}

/** 导入时人给一条定的去向（K2-3）：去哪、带哪个需求编号（编辑框里的原文）。 */
export interface ImportChoice {
  destination: MemoryImportDestination;
  requirementKey: string;
}

/** 按建议填好每条的去向（按文件名）。 */
export function importChoicesOf(items: readonly MemoryImportCandidateDto[]): Record<string, ImportChoice> {
  return Object.fromEntries(items.map((item) => [item.file, { destination: item.suggested, requirementKey: item.requirementKey ?? "" }]));
}

/** 这条能选哪些去向：没有头部、正文是空的、读不了的不能导入；正文超过记忆上限的进不了项目记忆。 */
export function importAllowed(item: MemoryImportCandidateDto): Record<MemoryImportDestination, boolean> {
  const importable = item.reason !== "no_frontmatter" && item.reason !== "empty" && item.reason !== "unreadable";
  return { memory: importable && item.fitsMemory, notes: importable, skip: true };
}

/** 这条的选择有什么问题（没有为 null）：进结论笔记要有需求编号；填了的编号要像编号。 */
export function importChoiceError(choice: ImportChoice, text: Messages["projectMemory"]["import"]): string | null {
  if (choice.destination === "skip") return null;
  const key = choice.requirementKey.trim();
  if (key === "") return choice.destination === "notes" ? text.requirementRequired : null;
  return normalizeRequirementKey(key) === null ? text.requirementInvalid : null;
}

export function importCounts(items: readonly MemoryImportCandidateDto[], choices: Readonly<Record<string, ImportChoice>>): Record<MemoryImportDestination, number> {
  const counts: Record<MemoryImportDestination, number> = { memory: 0, notes: 0, skip: 0 };
  for (const item of items) counts[choices[item.file]?.destination ?? "skip"] += 1;
  return counts;
}

/** 要发给本机服务的请求：只带要导入的（不导入的不用发）。需求编号空着就不带这个字段——已有同名记忆上的标签留着。 */
export function importRequestOf(items: readonly MemoryImportCandidateDto[], choices: Readonly<Record<string, ImportChoice>>): MemoryImportRequest {
  return {
    items: items.flatMap((item) => {
      const choice = choices[item.file];
      if (choice === undefined || choice.destination === "skip") return [];
      const key = choice.requirementKey.trim();
      const requirementKey = key === "" ? null : normalizeRequirementKey(key);
      return [{ file: item.file, destination: choice.destination, ...(requirementKey === null ? {} : { requirementKey }) }];
    }),
  };
}

/** 导入结果的小结：各种结果各几条，没成的单独列出来。 */
export function importSummaryOf(results: readonly MemoryImportResultDto[]): {
  created: number;
  updated: number;
  unchanged: number;
  appended: number;
  already: number;
  failed: MemoryImportResultDto[];
} {
  const count = (outcome: MemoryImportResultDto["outcome"]) => results.filter((result) => result.outcome === outcome).length;
  return {
    created: count("created"),
    updated: count("updated"),
    unchanged: count("unchanged"),
    appended: count("appended"),
    already: count("already"),
    failed: results.filter((result) => result.outcome === "failed"),
  };
}
