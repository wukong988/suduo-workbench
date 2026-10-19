import type { LarkFieldDto, LarkTableDto, LarkViewDto } from "@suduo/client-contracts";
import type { LarkClient } from "./lark-client.js";

/**
 * 多维表格与知识库的读接口（需求看板接入 Lark X3；技术设计 4.1、九）：都以登录者本人的令牌经 LarkClient 请求，
 * 失败抛 LarkApiError（由调用方归类说明）。请求与响应的字段名按飞书开放平台文档核对（2026-10-17）：
 * - `GET  /open-apis/bitable/v1/apps/:app_token` → `data.app.name`
 * - `GET  …/apps/:app_token/tables`（page_size ≤ 100）→ `items[].table_id / name`
 * - `GET  …/tables/:table_id/fields`（page_size ≤ 100）→ `items[].field_id / field_name / type / ui_type / is_primary / property.options[]`
 * - `GET  …/tables/:table_id/views`（page_size ≤ 100）→ `items[].view_id / view_name / view_type`
 * - `POST …/tables/:table_id/records/search?page_size=500`（体 `{view_id?, automatic_fields}`；有 filter / sort 时 view_id 被忽略，这里都不传）
 * - `POST …/tables/:table_id/records/batch_get`（体 `{record_ids ≤ 100, with_shared_url, automatic_fields}`）→ `records[]`、`absent_record_ids`、`forbidden_record_ids`
 * - `GET  /open-apis/wiki/v2/spaces/get_node?token=` → `data.node.obj_type / obj_token / title`
 * 行的 `fields` 以字段名为键（不是字段 id）。
 *
 * X4 起加写接口与读文档（同样按文档核对，2026-10-17）：
 * - `PUT    …/tables/:table_id/records/:record_id`（体 `{fields}`，只改给出的字段，null 清空）→ `data.record {record_id, fields}`
 * - `POST   …/tables/:table_id/records`（体 `{fields}`）→ `data.record {record_id, fields}`
 * - `DELETE …/tables/:table_id/records/:record_id` → `data {deleted, record_id}`
 * - `GET    /open-apis/docx/v1/documents/:document_id/raw_content` → `data.content`（纯文本）；`GET …/documents/:document_id` → `data.document.title`
 * 同一张表不支持并发写（1254291 写冲突、1254607 数据未就绪、1254608 重复提交）：由 LarkChangeExecutor 按表串行并重试；
 * 写请求在 LarkClient 里不做限流重试（只在执行器一处重试）。
 */

/** 分页接口每页条数（tables / fields / views 的上限 100）。 */
const META_PAGE_SIZE = 100;
/** records/search 每页条数（上限 500）。 */
export const SEARCH_PAGE_SIZE = 500;
/** 元数据（表、字段、视图）最多翻这么多页，防止 Lark 一直回 has_more。 */
const META_MAX_PAGES = 50;

export interface LarkRecordRaw {
  recordId: string;
  /** 字段名 → 原始值。 */
  fields: Record<string, unknown>;
  sharedUrl: string | null;
}

export interface LarkSearchResult {
  records: LarkRecordRaw[];
  /** 还有更多行没读（超过 limit）。 */
  truncated: boolean;
  total: number | null;
}

export interface LarkWikiNode {
  objType: string;
  objToken: string;
  title: string;
}

interface Page<T> {
  items?: T[] | null;
  has_more?: boolean;
  page_token?: string;
  total?: number;
}

interface RawField {
  field_id?: string;
  field_name?: string;
  type?: number;
  ui_type?: string;
  is_primary?: boolean;
  property?: { options?: Array<{ id?: string; name?: string; color?: number }> | null; date_formatter?: string } | null;
}

interface RawRecord {
  record_id?: string;
  fields?: Record<string, unknown> | null;
  shared_url?: string;
  record_url?: string;
}

export class LarkBitable {
  constructor(private readonly client: Pick<LarkClient, "request">) {}

  async appName(baseToken: string): Promise<string> {
    const data = await this.client.request<{ app?: { name?: string } } | null>({ method: "GET", path: `/open-apis/bitable/v1/apps/${enc(baseToken)}` });
    return data?.app?.name ?? "";
  }

  async tables(baseToken: string): Promise<LarkTableDto[]> {
    const items = await this.pages<{ table_id?: string; name?: string }>(`/open-apis/bitable/v1/apps/${enc(baseToken)}/tables`);
    return items.flatMap((item) => (typeof item.table_id === "string" ? [{ id: item.table_id, name: item.name ?? "" }] : []));
  }

  async fields(baseToken: string, tableId: string): Promise<LarkFieldDto[]> {
    const items = await this.pages<RawField>(`/open-apis/bitable/v1/apps/${enc(baseToken)}/tables/${enc(tableId)}/fields`);
    return items.flatMap((item) =>
      typeof item.field_id === "string"
        ? [
            {
              id: item.field_id,
              name: item.field_name ?? "",
              type: typeof item.type === "number" ? item.type : 0,
              uiType: typeof item.ui_type === "string" ? item.ui_type : null,
              isPrimary: item.is_primary === true,
              options: (item.property?.options ?? []).flatMap((option) =>
                typeof option.name === "string"
                  ? [{ id: option.id ?? option.name, name: option.name, color: typeof option.color === "number" ? option.color : null }]
                  : [],
              ),
              ...(typeof item.property?.date_formatter === "string" && item.property.date_formatter !== "" ? { dateFormat: item.property.date_formatter } : {}),
            },
          ]
        : [],
    );
  }

  async views(baseToken: string, tableId: string): Promise<LarkViewDto[]> {
    const items = await this.pages<{ view_id?: string; view_name?: string; view_type?: string }>(
      `/open-apis/bitable/v1/apps/${enc(baseToken)}/tables/${enc(tableId)}/views`,
    );
    return items.flatMap((item) =>
      typeof item.view_id === "string" ? [{ id: item.view_id, name: item.view_name ?? "", type: item.view_type ?? null }] : [],
    );
  }

  /**
   * 读行（records/search），按视图（有的话）翻页取全，最多 `limit` 行；超出时 truncated。
   * 一次刷新串行翻页（限频 20 次 / 秒，技术设计九）。
   */
  async search(baseToken: string, tableId: string, options: { viewId: string | null; limit: number; pageSize?: number }): Promise<LarkSearchResult> {
    const records: LarkRecordRaw[] = [];
    let pageToken: string | undefined;
    let total: number | null = null;
    const pageSize = Math.min(options.pageSize ?? SEARCH_PAGE_SIZE, SEARCH_PAGE_SIZE);
    // Lark 一直说还有下一页、却不给行时也会停下（最多比应有的多翻两页）。
    const maxPages = Math.ceil(options.limit / pageSize) + 2;
    for (let pageIndex = 0; ; pageIndex += 1) {
      const page = await this.client.request<Page<RawRecord> | null>({
        method: "POST",
        path: `/open-apis/bitable/v1/apps/${enc(baseToken)}/tables/${enc(tableId)}/records/search`,
        query: { page_size: Math.min(pageSize, options.limit - records.length), ...(pageToken === undefined ? {} : { page_token: pageToken }) },
        body: { ...(options.viewId === null ? {} : { view_id: options.viewId }), automatic_fields: true },
      });
      total = typeof page?.total === "number" ? page.total : total;
      for (const item of page?.items ?? []) {
        const raw = rawRecord(item);
        if (raw !== null) records.push(raw);
      }
      const more = page?.has_more === true && typeof page.page_token === "string" && page.page_token !== "";
      if (!more) return { records, truncated: false, total };
      if (records.length >= options.limit || pageIndex + 1 >= maxPages) return { records: records.slice(0, options.limit), truncated: true, total };
      pageToken = page.page_token;
    }
  }

  /** 读几行（batch_get，带在 Lark 里打开的链接）。不存在或没有权限的行不在结果里，另给它们的 id。 */
  async batchGet(baseToken: string, tableId: string, recordIds: readonly string[]): Promise<{ records: LarkRecordRaw[]; absent: string[]; forbidden: string[] }> {
    const data = await this.client.request<{ records?: RawRecord[] | null; absent_record_ids?: string[] | null; forbidden_record_ids?: string[] | null } | null>({
      method: "POST",
      path: `/open-apis/bitable/v1/apps/${enc(baseToken)}/tables/${enc(tableId)}/records/batch_get`,
      body: { record_ids: [...recordIds], with_shared_url: true, automatic_fields: true },
    });
    return {
      records: (data?.records ?? []).flatMap((item) => {
        const raw = rawRecord(item);
        return raw === null ? [] : [raw];
      }),
      absent: [...(data?.absent_record_ids ?? [])],
      forbidden: [...(data?.forbidden_record_ids ?? [])],
    };
  }

  /** 改一行（只改给出的字段）。返回 Lark 回的 record_id。 */
  async updateRecord(baseToken: string, tableId: string, recordId: string, fields: Record<string, unknown>): Promise<{ recordId: string }> {
    const data = await this.client.request<{ record?: RawRecord | null } | null>({
      method: "PUT",
      path: `/open-apis/bitable/v1/apps/${enc(baseToken)}/tables/${enc(tableId)}/records/${enc(recordId)}`,
      body: { fields },
      retryRateLimit: false,
    });
    return { recordId: data?.record?.record_id ?? recordId };
  }

  /** 新建一行。返回新行的 record_id（Lark 没给时为空串）。 */
  async createRecord(baseToken: string, tableId: string, fields: Record<string, unknown>): Promise<{ recordId: string }> {
    const data = await this.client.request<{ record?: RawRecord | null } | null>({
      method: "POST",
      path: `/open-apis/bitable/v1/apps/${enc(baseToken)}/tables/${enc(tableId)}/records`,
      body: { fields },
      retryRateLimit: false,
    });
    return { recordId: data?.record?.record_id ?? "" };
  }

  /** 删除一行。 */
  async deleteRecord(baseToken: string, tableId: string, recordId: string): Promise<{ deleted: boolean }> {
    const data = await this.client.request<{ deleted?: boolean } | null>({
      method: "DELETE",
      path: `/open-apis/bitable/v1/apps/${enc(baseToken)}/tables/${enc(tableId)}/records/${enc(recordId)}`,
      retryRateLimit: false,
    });
    return { deleted: data?.deleted !== false };
  }

  /** 文档的纯文本正文。 */
  async docRawContent(documentId: string): Promise<string> {
    const data = await this.client.request<{ content?: string } | null>({
      method: "GET",
      path: `/open-apis/docx/v1/documents/${enc(documentId)}/raw_content`,
    });
    return typeof data?.content === "string" ? data.content : "";
  }

  /** 文档标题；读不到为空串（不影响读正文）。 */
  async docTitle(documentId: string): Promise<string> {
    const data = await this.client.request<{ document?: { title?: string } } | null>({
      method: "GET",
      path: `/open-apis/docx/v1/documents/${enc(documentId)}`,
    });
    return data?.document?.title ?? "";
  }

  /** 知识库节点 → 实际的文档（多维表格时 obj_token 就是 app_token）。 */
  async wikiNode(token: string): Promise<LarkWikiNode> {
    const data = await this.client.request<{ node?: { obj_type?: string; obj_token?: string; title?: string } } | null>({
      method: "GET",
      path: "/open-apis/wiki/v2/spaces/get_node",
      query: { token },
    });
    const node = data?.node;
    return { objType: node?.obj_type ?? "", objToken: node?.obj_token ?? "", title: node?.title ?? "" };
  }

  private async pages<T>(path: string): Promise<T[]> {
    const items: T[] = [];
    let pageToken: string | undefined;
    for (let index = 0; index < META_MAX_PAGES; index += 1) {
      const page = await this.client.request<Page<T> | null>({
        method: "GET",
        path,
        query: { page_size: META_PAGE_SIZE, ...(pageToken === undefined ? {} : { page_token: pageToken }) },
      });
      items.push(...(page?.items ?? []));
      if (page?.has_more !== true || typeof page.page_token !== "string" || page.page_token === "") break;
      pageToken = page.page_token;
    }
    return items;
  }
}

function rawRecord(item: RawRecord): LarkRecordRaw | null {
  if (typeof item.record_id !== "string") return null;
  const shared = typeof item.shared_url === "string" && item.shared_url !== "" ? item.shared_url : typeof item.record_url === "string" && item.record_url !== "" ? item.record_url : null;
  return { recordId: item.record_id, fields: item.fields ?? {}, sharedUrl: shared };
}

function enc(value: string): string {
  return encodeURIComponent(value);
}
