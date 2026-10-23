import type { SessionListOrderDto } from "@suduo/client-contracts";
import type { DatabasePort } from "../database-port.js";

interface OrderRow {
  container: string;
  item_key: string;
}

/**
 * 会话列表的拖动排序（迁移 031）：按项目记每一「处」里人排的顺序。
 * 一处被拖时整处重写（先删再按顺序插，一个事务）；不比对版本、不加锁，以最后一次写为准（ADR-0004：个人偏好，人随时可再拖）。
 */
export class SessionListOrderRepository {
  constructor(private readonly database: DatabasePort) {}

  /** 这个项目记下的所有处，每处按位置从上到下；处按名字排，顺序稳定。 */
  list(projectId: string): SessionListOrderDto[] {
    const rows = this.database
      .prepare(
        "SELECT container, item_key FROM session_list_order WHERE project_id = @projectId ORDER BY container ASC, position ASC, item_key ASC",
      )
      .all<OrderRow>({ projectId });
    const result: SessionListOrderDto[] = [];
    for (const row of rows) {
      const last = result.at(-1);
      if (last !== undefined && last.container === row.container) last.items.push(row.item_key);
      else result.push({ container: row.container, items: [row.item_key] });
    }
    return result;
  }

  /** 整处重写；items 为空等于清掉这一处。返回写后的这一处。 */
  replace(projectId: string, container: string, items: readonly string[], now = Date.now()): SessionListOrderDto {
    this.database.transaction(() => {
      this.clear(projectId, container);
      const insert = this.database.prepare(
        "INSERT INTO session_list_order (project_id, container, item_key, position, updated_at) " +
          "VALUES (@projectId, @container, @itemKey, @position, @now)",
      );
      items.forEach((itemKey, position) => insert.run({ projectId, container, itemKey, position, now }));
    })();
    return { container, items: [...items] };
  }

  /** 清掉一处；不给 container 清掉整个项目。本来就没记过也算成功。 */
  clear(projectId: string, container?: string): void {
    if (container === undefined) {
      this.database.prepare("DELETE FROM session_list_order WHERE project_id = @projectId").run({ projectId });
      return;
    }
    this.database
      .prepare("DELETE FROM session_list_order WHERE project_id = @projectId AND container = @container")
      .run({ projectId, container });
  }
}
