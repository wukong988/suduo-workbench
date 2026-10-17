-- 需求看板接入 Lark 多维表格 X5（需求 suduo-requirement-source-lark-001 4.7 / 4.9，技术设计 6.1 / K1 / K21，ADR-0021 / 0022）：
-- 讨论（房间）、共享对象（交接包、评审报告、会话快照）、协作记录可以挂在外部条目（锚点）上。
-- 外部条目一律走新列，不塞进 requirement_id（技术设计 K1、K9）：现有按需求走的读写路径拿不到外部条目的 id。
-- 一致性（ADR-0004）：这里只有表示「挂在哪」的形状约束与合并用的唯一索引，没有拒绝式守卫。
--   - 房间：kind = 'external' 时只挂外部条目、要有名字（与需求房间同一形状）；
--   - 共享对象、协作记录：requirement_id 与 external_item_id 恰好一个非空；
--   - 协作记录按（外部条目、成员、类型、本机编号）合并，与需求那一条唯一约束同一用途（再报时更新状态）。

-- ───────────────────────────── 房间 ─────────────────────────────

ALTER TABLE rooms
  ADD COLUMN external_item_id uuid NULL REFERENCES external_items(id) ON DELETE RESTRICT;

ALTER TABLE rooms
  DROP CONSTRAINT rooms_kind_fixed;

ALTER TABLE rooms
  ADD CONSTRAINT rooms_kind_fixed CHECK (kind IN ('project_default', 'requirement', 'external'));

ALTER TABLE rooms
  DROP CONSTRAINT rooms_kind_shape;

ALTER TABLE rooms
  ADD CONSTRAINT rooms_kind_shape CHECK (
    (kind = 'project_default' AND requirement_id IS NULL AND external_item_id IS NULL AND name IS NULL)
    OR (kind = 'requirement' AND requirement_id IS NOT NULL AND external_item_id IS NULL AND name IS NOT NULL)
    OR (kind = 'external' AND external_item_id IS NOT NULL AND requirement_id IS NULL AND name IS NOT NULL)
  );

CREATE INDEX rooms_external_item_idx ON rooms (external_item_id, created_at) WHERE external_item_id IS NOT NULL;

-- ───────────────────────────── 共享对象 ─────────────────────────────

ALTER TABLE requirement_shared_items
  ALTER COLUMN requirement_id DROP NOT NULL;

ALTER TABLE requirement_shared_items
  ADD COLUMN external_item_id uuid NULL REFERENCES external_items(id) ON DELETE RESTRICT;

ALTER TABLE requirement_shared_items
  ADD CONSTRAINT requirement_shared_items_single_target CHECK (num_nonnulls(requirement_id, external_item_id) = 1);

CREATE INDEX requirement_shared_items_external_item_idx
  ON requirement_shared_items (external_item_id, published_at DESC, id DESC)
  WHERE external_item_id IS NOT NULL;

-- ───────────────────────────── 协作记录 ─────────────────────────────

ALTER TABLE requirement_ai_activity
  ALTER COLUMN requirement_id DROP NOT NULL;

ALTER TABLE requirement_ai_activity
  ADD COLUMN external_item_id uuid NULL REFERENCES external_items(id) ON DELETE RESTRICT;

ALTER TABLE requirement_ai_activity
  ADD CONSTRAINT requirement_ai_activity_single_target CHECK (num_nonnulls(requirement_id, external_item_id) = 1);

-- 合并用（同 requirement_ai_activity_local_ref_unique）：挂外部条目的记录再报时按它更新，写入走自己的 ON CONFLICT。
-- 需求那一条唯一约束不动：requirement_id 为空的行不参与它的比较。
CREATE UNIQUE INDEX requirement_ai_activity_external_local_ref_idx
  ON requirement_ai_activity (external_item_id, member_id, kind, local_ref)
  WHERE external_item_id IS NOT NULL;

CREATE INDEX requirement_ai_activity_external_item_idx
  ON requirement_ai_activity (external_item_id, updated_at DESC, id DESC)
  WHERE external_item_id IS NOT NULL;

-- ───────────────────────────── 讨论任务的读取说明 ─────────────────────────────

-- 外部讨论里被 @ 的 Agent 在所有者本机、以所有者的 Lark 身份读这一行（ADR-0022 读的有限例外，技术设计 K21）：
-- 任务卡上注明「需求内容来自 X 的 Lark 权限」或「X 的 Lark 未登录，只读到标题」。存 code + 参数，各人前端按自己的语言渲染
-- （同 013 的进度与原因）；只限长度、不限取值，老客户端不认识就不显示。重试时随上一次的结果一起清掉。
ALTER TABLE agent_runs
  ADD COLUMN context_code text NULL,
  ADD COLUMN context_params jsonb NULL;

-- ───────────────────────────── 审计 ─────────────────────────────

-- 共享对象的发布与撤回：属于需求，或属于外部条目（二者恰好一个）。房间与共享开关照旧可以挂需求或外部条目，
-- 由 audit_logs_single_target（018）保证至多一个。
ALTER TABLE audit_logs
  DROP CONSTRAINT audit_logs_requirement_scope;

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_requirement_scope CHECK (
    (resource_type IN ('project', 'ai_rules') AND requirement_id IS NULL)
    OR (resource_type = 'external_board' AND requirement_id IS NULL AND external_item_id IS NULL)
    OR (resource_type IN ('external_item', 'change_proposal') AND requirement_id IS NULL AND external_item_id IS NOT NULL)
    OR resource_type IN ('room', 'agent_share')
    OR (resource_type = 'shared_item' AND num_nonnulls(requirement_id, external_item_id) = 1)
    OR (
      resource_type NOT IN ('project', 'ai_rules', 'external_board', 'external_item', 'change_proposal', 'room', 'agent_share', 'shared_item')
      AND requirement_id IS NOT NULL
    )
  );
