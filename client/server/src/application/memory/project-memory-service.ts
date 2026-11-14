import {
  PROJECT_MEMORY_LIMITS,
  isProjectMemoryType,
  normalizeRequirementKey,
  type ListProjectMemoryRevisionsResponse,
  type ProjectMemoryDto,
  type ProjectMemoryResponse,
  type ProjectMemorySettingsDto,
  type ProjectMemorySourceDto,
  type ProjectMemoryType,
  type SaveProjectMemoryResponse,
} from "@suduo/client-contracts";
import type {
  ProjectMemoryInput,
  ProjectMemoryRecord,
  ProjectMemoryRepository,
  ProjectMemoryWriter,
} from "../../infrastructure/db/repositories/project-memory-repository.js";
import type { SessionRepository } from "../../infrastructure/db/repositories/session-repository.js";
import { ApiError } from "../api-error.js";
import { scanSecrets } from "../collab/secret-scan.js";

/** 开场索引里的一条（名字、类型、一行说明、需求标签）。 */
export interface ProjectMemoryIndexItem {
  name: string;
  type: ProjectMemoryType;
  description: string;
  requirementKey: string | null;
}

/** 开会话时要的东西（R8、R10）：两个开关、在用的总数、放进开场的那些（最近更新的在前，受条数与字数上限）。 */
export interface ProjectMemorySetup {
  enabled: boolean;
  autoSave: boolean;
  total: number;
  shown: ProjectMemoryIndexItem[];
}

/**
 * 项目记忆（ADR-0028）：校验与整理输入、给接口与工具用的读写、开场索引。数据在本机库（ProjectMemoryRepository）。
 * 这里没有拒绝式守卫：字段不合格是输入校验（400），其余一律写入并把要告知的事带回去（重名改了名、疑似密钥）。
 */
export class ProjectMemoryService {
  constructor(
    private readonly deps: {
      memories: ProjectMemoryRepository;
      /** 来源会话的名字（界面上显示「Codex · 会话名」）；会话删了查不到。 */
      sessions: Pick<SessionRepository, "getById">;
    },
  ) {}

  settings(projectId: string): ProjectMemorySettingsDto {
    return this.deps.memories.settings(projectId);
  }

  saveSettings(projectId: string, patch: unknown): ProjectMemorySettingsDto {
    if (typeof patch !== "object" || patch === null || Array.isArray(patch)) throw invalid((t) => t.memory.validation.settingsInvalid);
    const { enabled, autoSave } = patch as Record<string, unknown>;
    if ((enabled !== undefined && typeof enabled !== "boolean") || (autoSave !== undefined && typeof autoSave !== "boolean")) {
      throw invalid((t) => t.memory.validation.settingsInvalid);
    }
    return this.deps.memories.saveSettings(projectId, {
      ...(enabled === undefined ? {} : { enabled }),
      ...(autoSave === undefined ? {} : { autoSave }),
    });
  }

  /** 项目设置「记忆」要的全部：开关、在用的、已删除的。 */
  overview(projectId: string): ProjectMemoryResponse {
    return {
      settings: this.settings(projectId),
      items: this.deps.memories.listLive(projectId).map((record) => this.toDto(record)),
      deleted: this.deps.memories.listDeleted(projectId).map((record) => this.toDto(record)),
    };
  }

  /**
   * 开会话时用（同步读本机库）。关着时不带条目。`currentKey` 是这个会话所属需求的编号（项目会话没有）：
   * 索引的顺序是 当前需求的 → 没带需求标签的 → 别的需求的，各段内最近更新的在前（KR9），再套条数与字数上限（R8）。
   */
  setupFor(projectId: string, currentKey: string | null = null): ProjectMemorySetup {
    const settings = this.settings(projectId);
    if (!settings.enabled) return { ...settings, total: 0, shown: [] };
    const live = this.deps.memories.listLive(projectId);
    const ordered = [
      ...live.filter((record) => currentKey !== null && record.requirementKey === currentKey),
      ...live.filter((record) => record.requirementKey === null),
      ...live.filter((record) => record.requirementKey !== null && record.requirementKey !== currentKey),
    ];
    const shown: ProjectMemoryIndexItem[] = [];
    let chars = 0;
    for (const record of ordered) {
      if (shown.length >= PROJECT_MEMORY_LIMITS.indexItems) break;
      const size = record.name.length + record.description.length;
      if (shown.length > 0 && chars + size > PROJECT_MEMORY_LIMITS.indexChars) break;
      chars += size;
      shown.push({ name: record.name, type: record.type, description: record.description, requirementKey: record.requirementKey });
    }
    return { ...settings, total: live.length, shown };
  }

  /** 在用的条目，按关键字（名字、说明、正文，不分大小写）、类型、需求标签筛。 */
  search(projectId: string, filter: { query?: string; type?: ProjectMemoryType; requirementKey?: string }): ProjectMemoryRecord[] {
    const query = filter.query?.trim().toLowerCase() ?? "";
    return this.deps.memories.listLive(projectId).filter(
      (record) =>
        (filter.type === undefined || record.type === filter.type) &&
        (filter.requirementKey === undefined || record.requirementKey === filter.requirementKey) &&
        (query === "" ||
          record.name.toLowerCase().includes(query) ||
          record.description.toLowerCase().includes(query) ||
          record.content.toLowerCase().includes(query)),
    );
  }

  countLive(projectId: string): number {
    return this.deps.memories.countLive(projectId);
  }

  findByName(projectId: string, name: string): ProjectMemoryRecord | null {
    return this.deps.memories.findLiveByName(projectId, name);
  }

  /** 名字接近的几条（读不到时提示）：互相包含，或有共同的词。 */
  similarNames(projectId: string, name: string, limit = 5): string[] {
    const key = name.trim().toLowerCase();
    if (key === "") return [];
    const words = key.split(/[\s\-_/·:：,，。.]+/u).filter((word) => word.length > 1);
    return this.deps.memories
      .listLive(projectId)
      .filter((record) => {
        const other = record.name.toLowerCase();
        return other.includes(key) || key.includes(other) || words.some((word) => other.includes(word));
      })
      .slice(0, limit)
      .map((record) => record.name);
  }

  /** 工具的「记一条」（R4：同名即更新）。 */
  saveByName(
    projectId: string,
    input: unknown,
    writer: ProjectMemoryWriter,
  ): { item: ProjectMemoryRecord; previous: ProjectMemoryRecord | null; changed: boolean } {
    return this.deps.memories.upsertByName(projectId, normalizeMemoryInput(input), writer);
  }

  /**
   * 导入（K2-3，KI6）：按名字「同名即更新」，来源记为从哪家 Agent 的记忆导入。`requirementKey` 没给（不带这个字段）时保留原来的标签。
   * 字段不合格抛 400（由导入服务转成这一条的失败原因）。
   */
  importByName(projectId: string, input: unknown, agentId: string): { item: ProjectMemoryRecord; previous: ProjectMemoryRecord | null; changed: boolean } {
    return this.deps.memories.upsertByName(projectId, normalizeMemoryInput(input), { kind: "import", agentId });
  }

  /**
   * 导入预览用（K2-3）：SuDuo 里有没有同名的在用记忆，内容（说明、类型、正文）和这一条一不一样。只比对、不写。
   * 字段不合格抛 400。
   */
  compareByName(projectId: string, input: unknown): "new" | "same" | "different" {
    const normalized = normalizeMemoryInput(input);
    const live = this.deps.memories.findLiveByName(projectId, normalized.name);
    if (live === null) return "new";
    return live.description === normalized.description && live.type === normalized.type && live.content === normalized.content ? "same" : "different";
  }

  /** 界面新建。 */
  create(projectId: string, input: unknown): SaveProjectMemoryResponse {
    const saved = this.deps.memories.create(projectId, normalizeMemoryInput(input), { kind: "user" });
    return { item: this.toDto(saved.item), renamedFrom: saved.renamedFrom, overwritten: null, restored: false };
  }

  /**
   * 界面编辑。不比对版本、不因状态拒绝（ADR-0004）：打开编辑框之后这条被 Agent 或另一个窗口改过（`baseUpdatedAt` 对不上），
   * 照常保存并在 `overwritten` 里带回被盖掉的是谁何时写的那一版（它在历史里）；期间被删除了的，保存并恢复（`restored`）。
   * 只有已被永久清除的才找不到。
   */
  update(projectId: string, id: string, input: unknown): SaveProjectMemoryResponse {
    const base = baseUpdatedAtOf(input);
    const saved = this.deps.memories.update(projectId, id, normalizeMemoryInput(input), { kind: "user" });
    if (saved === null) throw notFound();
    const changedMeanwhile = base !== null && saved.previous.updatedAt !== base && saved.changed;
    return {
      item: this.toDto(saved.item),
      renamedFrom: saved.renamedFrom,
      overwritten: changedMeanwhile ? { source: this.sourceOf(saved.previous), updatedAt: saved.previous.updatedAt } : null,
      restored: saved.restored,
    };
  }

  /** 删除（可恢复）。已经删了的不报错（最后的结果一样）。 */
  remove(projectId: string, id: string): void {
    if (this.deps.memories.getById(projectId, id) === null) throw notFound();
    this.deps.memories.softDelete(projectId, id);
  }

  /** 工具的「删一条」：按记录删。 */
  removeRecord(record: ProjectMemoryRecord): void {
    this.deps.memories.softDelete(record.remoteProjectId, record.id);
  }

  restore(projectId: string, id: string): SaveProjectMemoryResponse {
    const current = this.deps.memories.getById(projectId, id);
    if (current === null) throw notFound();
    // 没删的「恢复」什么也不做（最后的结果一样）。
    if (current.deletedAt === null) return { item: this.toDto(current), renamedFrom: null, overwritten: null, restored: false };
    const restored = this.deps.memories.restore(projectId, id);
    if (restored === null) throw notFound();
    return { item: this.toDto(restored.item), renamedFrom: restored.renamedFrom, overwritten: null, restored: true };
  }

  /**
   * 永久清除已删除的一条。在用的不清：永久清除找不回来（ADR-0004 红线之一：不可逆字节损失），要先删除、在「已删除」里再清；
   * 这时回说明，不装作清掉了。
   */
  purge(projectId: string, id: string): void {
    const current = this.deps.memories.getById(projectId, id);
    if (current === null) throw notFound();
    if (current.deletedAt === null) throw invalid((t) => t.memory.validation.purgeLive);
    this.deps.memories.purge(projectId, id);
  }

  revisions(projectId: string, id: string): ListProjectMemoryRevisionsResponse {
    if (this.deps.memories.getById(projectId, id) === null) throw notFound();
    return {
      items: this.deps.memories.revisions(id).map((revision) => ({
        id: revision.id,
        name: revision.name,
        description: revision.description,
        type: revision.type,
        content: revision.content,
        source: this.sourceOf(revision),
        writtenAt: revision.writtenAt,
        archivedAt: revision.archivedAt,
      })),
    };
  }

  sourceOf(record: Pick<ProjectMemoryRecord, "source" | "sourceSessionId" | "sourceAgentId">): ProjectMemorySourceDto {
    if (record.source === "user") return { kind: "user" };
    if (record.source === "import") return { kind: "import", agentId: record.sourceAgentId };
    const session = this.liveSession(record.sourceSessionId);
    return {
      kind: "agent",
      sessionId: session === null ? null : session.id,
      sessionTitle: session === null ? null : session.title,
      agentId: record.sourceAgentId ?? session?.agentId ?? null,
    };
  }

  /** 来源会话：删掉的会话（标记删除，库里还查得到）按查不到算，不给出点不进去的会话名。 */
  liveSession(sessionId: string | null): ReturnType<SessionRepository["getById"]> {
    const session = sessionId === null ? null : this.deps.sessions.getById(sessionId);
    return session === null || session.state === "deleted" ? null : session;
  }

  private toDto(record: ProjectMemoryRecord): ProjectMemoryDto {
    return {
      id: record.id,
      projectId: record.remoteProjectId,
      name: record.name,
      description: record.description,
      type: record.type,
      content: record.content,
      requirementKey: record.requirementKey,
      source: this.sourceOf(record),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      deletedAt: record.deletedAt,
      secretHits: memorySecretHits(record),
    };
  }
}

/** 说明与正文里疑似密钥的处数（R13：只告知）。 */
export function memorySecretHits(input: Pick<ProjectMemoryInput, "description" | "content">): number {
  return scanSecrets({ description: input.description, content: input.content }).length;
}

/**
 * 校验并整理四个字段（R6）：归一成 NFC，去首尾空格，名字与说明里的换行、控制字符、连续空白压成一个空格（它们在索引里各占一行）；
 * 只有看不见的字符（零宽字符等）算空；不合格抛 400（工具层转成给 Agent 的说明）。字数按字符（码点）算。
 */
export function normalizeMemoryInput(input: unknown): ProjectMemoryInput {
  const fields = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const name = singleLine(fields["name"]);
  const description = singleLine(fields["description"]);
  const content = typeof fields["content"] === "string" ? fields["content"].normalize("NFC").replace(/\0/gu, "").trim() : "";
  const type = fields["type"];
  if (name === "") throw invalid((t) => t.memory.validation.nameEmpty);
  if (length(name) > PROJECT_MEMORY_LIMITS.name) throw invalid((t) => t.memory.validation.nameTooLong(PROJECT_MEMORY_LIMITS.name));
  if (description === "") throw invalid((t) => t.memory.validation.descriptionEmpty);
  if (length(description) > PROJECT_MEMORY_LIMITS.description) {
    throw invalid((t) => t.memory.validation.descriptionTooLong(PROJECT_MEMORY_LIMITS.description));
  }
  if (!isProjectMemoryType(type)) throw invalid((t) => t.memory.validation.typeInvalid);
  if (invisible(content)) throw invalid((t) => t.memory.validation.contentEmpty);
  const contentLength = length(content);
  if (contentLength > PROJECT_MEMORY_LIMITS.content) {
    throw invalid((t) => t.memory.validation.contentTooLong(PROJECT_MEMORY_LIMITS.content, contentLength));
  }
  const requirementKey = requirementKeyIn(fields);
  return { name, description, type, content, ...(requirementKey === undefined ? {} : { requirementKey }) };
}

/**
 * 需求标签（KR9）：接口里叫 `requirementKey`，工具里叫 `requirement`。没给 = undefined（更新时保留原来的）；
 * null 或空 = 去掉；给了就得像编号（`LK-12`），否则 400。
 */
function requirementKeyIn(fields: Record<string, unknown>): string | null | undefined {
  const raw = "requirementKey" in fields ? fields["requirementKey"] : fields["requirement"];
  if (raw === undefined) return undefined;
  if (raw === null || (typeof raw === "string" && raw.trim() === "")) return null;
  const key = normalizeRequirementKey(raw);
  if (key === null) throw invalid((t) => t.memory.validation.requirementInvalid);
  return key;
}

function singleLine(value: unknown): string {
  if (typeof value !== "string") return "";
  const line = value.normalize("NFC").replace(/[\p{Cc}\s]+/gu, " ").trim();
  return invisible(line) ? "" : line;
}

/** 去掉空白与格式字符（零宽字符、方向标记等）之后什么都不剩。 */
function invisible(value: string): boolean {
  return value.replace(/[\p{Cf}\p{Cc}\s]/gu, "") === "";
}

/** 请求体里的 `baseUpdatedAt`（打开编辑框时看到的更新时间）；没带或不是数为 null。 */
function baseUpdatedAtOf(input: unknown): number | null {
  if (typeof input !== "object" || input === null) return null;
  const value = (input as Record<string, unknown>)["baseUpdatedAt"];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function length(value: string): number {
  return Array.from(value).length;
}

function invalid(message: ConstructorParameters<typeof ApiError>[2]): ApiError {
  return new ApiError(400, "VALIDATION_ERROR", message);
}

function notFound(): ApiError {
  return new ApiError(404, "NOT_FOUND", (t) => t.memory.validation.notFound);
}
