import type { Locale } from "@suduo/cloud-contracts";

/**
 * 工作方式（需求「项目记忆、知识库与工作方式」K3）在本机的接口：文档结构脚手架、内置规则与 Skill 的说明。
 * 档位本身（light / docs）是项目的设置，存团队服务器（`ProjectDto.playbook`）。
 */

/**
 * 文档结构脚手架里可以勾选的目录（需求 4.3.3）。总览、需求设计、开发计划、决策记录、归档是固定的核心；
 * 各项目的目录并不一样，其余的生成时勾选。
 */
export const KNOWLEDGE_SCAFFOLD_OPTIONAL = ["architecture", "modules", "api", "lessons"] as const;

export type KnowledgeScaffoldOptional = (typeof KNOWLEDGE_SCAFFOLD_OPTIONAL)[number];

export function isKnowledgeScaffoldOptional(value: unknown): value is KnowledgeScaffoldOptional {
  return typeof value === "string" && (KNOWLEDGE_SCAFFOLD_OPTIONAL as readonly string[]).includes(value);
}

/** 生成哪一套：模板的语言（按点按时的界面语言）与勾选的目录。 */
export interface KnowledgeScaffoldRequest {
  locale: Locale;
  optional: KnowledgeScaffoldOptional[];
}

/** 要建的一项：相对项目目录的路径（`/` 分隔）；`exists` 为真的不会动。 */
export interface KnowledgeScaffoldItem {
  path: string;
  kind: "directory" | "file";
  exists: boolean;
  /**
   * 照现在的样子建不了的原因（和生成时判的是同一回事，先看的时候就标出来）：outside_project 这个位置实际指到了项目目录之外；
   * not_directory 要建目录的位置（或它的上一级）被一个文件占着。建得了、或已经有了不带这一项。
   */
  blocked?: "outside_project" | "not_directory";
}

/** 先看要建什么（不写任何东西）。`unmapped`：项目没有关联本机目录，没处可建。 */
export interface KnowledgeScaffoldPlanResponse {
  state: "unmapped" | "ready";
  /** 知识库位置（相对项目的本机目录）。 */
  docsPath: string;
  items: KnowledgeScaffoldItem[];
}

/**
 * 没建成的原因：outside_project 解析后落在项目目录之外（符号链接）；not_directory 要建目录的位置（或它的上一级）已经被一个文件占着；
 * write_failed 写不进去（没权限、磁盘满、项目目录不见了等）。
 */
export type KnowledgeScaffoldFailure = "outside_project" | "not_directory" | "write_failed";

/** 生成的结果：只新建、不覆盖——已经有的记在 `skipped` 里。 */
export interface KnowledgeScaffoldResult {
  state: "unmapped" | "ready";
  created: string[];
  skipped: string[];
  failed: Array<{ path: string; reason: KnowledgeScaffoldFailure }>;
}

/** 内置的工作方式给人看的说明（项目设置里）：「文档驱动」会加进开场的规则全文、会挂上的内置 Skill。 */
export interface PlaybookInfoResponse {
  /** 规则，一条一项（按请求的语言）。 */
  rules: string[];
  skills: Array<{ name: string; description: string }>;
}
