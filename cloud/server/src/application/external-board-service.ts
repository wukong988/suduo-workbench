import type {
  DisconnectProjectExternalBoardResponse,
  EnsureExternalItemRequest,
  ExternalItemActivityEntryDto,
  ExternalItemDto,
  ExternalWriteRecordDto,
  GetProjectExternalBoardResponse,
  ListExternalItemActivityQuery,
  ListExternalItemActivityResponse,
  ListExternalItemsQuery,
  ListExternalItemsResponse,
  ProjectExternalBoardDto,
  PutProjectExternalBoardRequest,
  RecordExternalWriteRequest,
} from "@suduo/cloud-contracts";
import { EXTERNAL_ITEM_TITLE_MAX, EXTERNAL_TABLE_NAME_MAX, EXTERNAL_WRITE_FIELD_NAME_MAX, EXTERNAL_WRITE_VALUE_MAX } from "@suduo/cloud-contracts";
import type { ExternalBoardRepository } from "../infrastructure/external-board-repository.js";
import type { ExternalItemRepository } from "../infrastructure/external-item-repository.js";
import { clean } from "./ai-collab-service.js";
import { pageLimit } from "./cursor.js";
import { ApplicationError } from "./errors.js";

/** 执行写入的 Lark 账号名字上限（字符）。 */
const LARK_USER_NAME_MAX = 200;

/**
 * 需求看板接入外部来源（技术设计 6.1 / 七，ADR-0021）：项目的外部看板配置（接入、修改、断开）与外部条目
 * （建立 / 合并、标题快照、写入记录、SuDuo 动态）。合并不拒绝（ADR-0004）；项目归档不挡任何一项。
 * 写库前的字符串都去掉 NUL、换掉孤立的代理字符（同 AI 协作）；超长的截断，不拒绝；结构不对才报参数错（400，输入校验）。
 */
export class ExternalBoardService {
  constructor(
    private readonly boards: ExternalBoardRepository,
    private readonly items: ExternalItemRepository,
  ) {}

  /** 看板配置，另带这个项目接过的全部表（X5：讨论里的 Agent 读一行前据此核对范围）。 */
  async board(projectId: string): Promise<GetProjectExternalBoardResponse> {
    const board = await this.boards.get(projectId);
    return { board, knownTables: await this.boards.knownTables(projectId) };
  }

  /** 接入或修改：按项目合并写，内容没变时 changed 为 false（不写审计、不推送）。 */
  putBoard(projectId: string, actorId: string, request: PutProjectExternalBoardRequest): Promise<{ board: ProjectExternalBoardDto; changed: boolean }> {
    const tableName = clip(clean(request.tableName).trim(), EXTERNAL_TABLE_NAME_MAX);
    if (tableName === "") invalid("tableName");
    return this.boards.put(projectId, actorId, {
      source: request.source,
      site: request.site,
      baseToken: request.baseToken,
      tableId: request.tableId,
      viewId: request.viewId ?? null,
      url: clean(request.url).trim(),
      tableName,
      fieldMapping: {
        title: request.fieldMapping.title,
        column: request.fieldMapping.column,
        priority: request.fieldMapping.priority,
        assignee: request.fieldMapping.assignee,
        tags: [...request.fieldMapping.tags],
        links: [...request.fieldMapping.links],
        sections: [...request.fieldMapping.sections],
        // 带了就按带的存（去重、去空白）；没带由数据层决定保留还是清掉（见 ExternalFieldMapping.endedColumns）。
        ...(request.fieldMapping.endedColumns === undefined
          ? {}
          : { endedColumns: endedColumns(request.fieldMapping.endedColumns) }),
      },
    });
  }

  /** 断开：没接过照样成功；外部条目与挂在上面的东西都不删。 */
  disconnect(projectId: string, actorId: string): Promise<DisconnectProjectExternalBoardResponse> {
    return this.boards.disconnect(projectId, actorId);
  }

  /** 建立或合并外部条目（R6）：同一行再建立返回已有的那一个。`changed` 表示新建了或标题快照变了。 */
  ensureItem(projectId: string, actorId: string, request: EnsureExternalItemRequest): Promise<{ item: ExternalItemDto; created: boolean; changed: boolean }> {
    return this.items.ensure({
      actorId,
      projectId,
      source: request.source,
      site: request.site,
      baseToken: request.baseToken,
      tableId: request.tableId,
      recordId: request.recordId,
      url: clean(request.url).trim(),
      title: snapshotTitle(request.title),
    });
  }

  /** `counts=1` 时列表另带每一条的讨论数与看的人的未读数（X5）。 */
  async listItems(projectId: string, query: ListExternalItemsQuery, viewerId: string | null = null): Promise<ListExternalItemsResponse> {
    return {
      items: await this.items.list(
        projectId,
        {
          ...(query.baseToken === undefined ? {} : { baseToken: query.baseToken }),
          ...(query.tableId === undefined ? {} : { tableId: query.tableId }),
        },
        query.counts === "1" ? viewerId : undefined,
      ),
    };
  }

  item(id: string): Promise<ExternalItemDto> {
    return this.items.get(id);
  }

  /** 更新标题快照：后写生效，不写审计；可以改成空串（这一行在外部把标题清空了）。 */
  updateItemTitle(id: string, title: string): Promise<{ item: ExternalItemDto; changed: boolean }> {
    return this.items.updateTitle(id, snapshotTitle(title));
  }

  /**
   * 记一条写入记录（R16）：字段名与新值去掉 NUL、换掉孤立代理字符；新值超过 1000 字符截断并标出，不拒绝。
   * 字段数超出上限由请求校验报参数错。
   */
  async recordWrite(id: string, actorId: string, request: RecordExternalWriteRequest): Promise<{ entry: ExternalItemActivityEntryDto; projectId: string }> {
    const fields = request.fields.map((field): ExternalWriteRecordDto["fields"][number] => {
      const name = clip(clean(field.name).trim(), EXTERNAL_WRITE_FIELD_NAME_MAX);
      if (name === "") invalid("fields.name");
      const value = clean(field.value);
      const truncated = clip(value, EXTERNAL_WRITE_VALUE_MAX);
      return truncated === value ? { name, value } : { name, value: truncated, truncated: true };
    });
    const ref = request.origin.ref === undefined ? null : clean(request.origin.ref).trim();
    const openId = clean(request.larkUser.openId).trim();
    if (openId === "") invalid("larkUser.openId");
    return this.items.recordWrite({
      actorId,
      externalItemId: id,
      record: {
        operation: request.operation,
        recordId: request.recordId,
        fields,
        larkUser: { openId, name: clip(clean(request.larkUser.name).trim(), LARK_USER_NAME_MAX) },
        origin: { kind: request.origin.kind, ref: ref === "" ? null : ref },
      },
    });
  }

  activity(id: string, query: ListExternalItemActivityQuery): Promise<ListExternalItemActivityResponse> {
    return this.items.listActivity({
      externalItemId: id,
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      limit: pageLimit(query.limit),
    });
  }
}

/** 标题快照：去 NUL 与孤立代理字符，换行等空白并成一个空格，截到 200 字符。 */
export function snapshotTitle(value: string): string {
  return clip(clean(value).replace(/\s+/gu, " ").trim(), EXTERNAL_ITEM_TITLE_MAX);
}

/** 超长截断（按字符，不切开代理对），末尾加「…」，总长不超过 max。 */
function clip(value: string, max: number): string {
  const characters = Array.from(value);
  if (characters.length <= max) return value;
  return characters.slice(0, Math.max(0, max - 1)).join("") + "…";
}

function invalid(field: string): never {
  throw new ApplicationError(400, "VALIDATION_ERROR", `Invalid ${field}`, { field });
}

/** 结束列的选项名：去掉存不进库的字符（同别的字符串）、首尾空白与空的、重复的，保持顺序。 */
function columnNames(names: readonly string[]): string[] {
  return [...new Set(names.map((name) => clean(name).trim()).filter((name) => name !== ""))];
}

/** 同一个名字两类都写了：算「做完了」（客户端也是这么认的），不在「不做了」里再留一份。 */
function endedColumns(input: { done: readonly string[]; cancelled: readonly string[] }): { done: string[]; cancelled: string[] } {
  const done = columnNames(input.done);
  return { done, cancelled: columnNames(input.cancelled).filter((name) => !done.includes(name)) };
}
