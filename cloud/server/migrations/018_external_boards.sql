-- 需求看板接入 Lark 多维表格（需求 suduo-requirement-source-lark-001，技术设计 6.1，ADR-0021）：
-- 项目的外部看板配置与外部条目（需求文档里叫「锚点」）。外部看板的内容不进 SuDuo：这里只存表地址与字段对应，
-- 以及「用到时才建」的外部条目（来源、表、行 id、链接、标题快照、短代号）。外部条目不复用需求的表和列（技术设计 K1）。
-- 唯一约束只用于「合并」，不用于拒绝（ADR-0004）：
--   - 一个项目一张外部看板：PUT 按项目合并写（后写生效），断开 = 删这一行；挂在外部条目上的东西一律不删；
--   - 外部条目按（项目、来源、base、table、record）合并：重复建立返回已有的那一个，只更新标题快照；
--   - 外部条目短代号由 projects.next_external_item_number 在建立事务里取号（同需求编号，不占 REQ 编号）。
-- 项目归档不挡任何一项（人随时可以恢复项目，东西都还在）。

-- 外部条目短代号计数器（LK-1、LK-2 …），与需求编号各算各的。
ALTER TABLE projects
  ADD COLUMN next_external_item_number integer NOT NULL DEFAULT 1;

ALTER TABLE projects
  ADD CONSTRAINT projects_next_external_item_number_positive
    CHECK (next_external_item_number > 0);

-- 项目的外部看板：一个项目一行。字段对应存 Lark 字段 id（改名不坏，技术设计 K5）：
-- { "title": "fld…", "column": "fld…", "priority": "fld…" | null, "assignee": "fld…" | null,
--   "tags": ["fld…"], "links": ["fld…"], "sections": ["fld…"] }。
CREATE TABLE project_external_boards (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  source varchar(16) NOT NULL,
  site varchar(16) NOT NULL,
  base_token varchar(128) NOT NULL,
  table_id varchar(128) NOT NULL,
  view_id varchar(128) NULL,
  url text NOT NULL,
  table_name varchar(200) NOT NULL,
  field_mapping jsonb NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  updated_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT project_external_boards_project_unique UNIQUE (project_id),
  CONSTRAINT project_external_boards_source_known CHECK (source IN ('lark')),
  CONSTRAINT project_external_boards_site_known CHECK (site IN ('lark', 'feishu')),
  CONSTRAINT project_external_boards_url_length CHECK (char_length(url) BETWEEN 1 AND 2048),
  CONSTRAINT project_external_boards_field_mapping_object CHECK (jsonb_typeof(field_mapping) = 'object')
);

-- 外部条目：外部看板上的一行在 SuDuo 的锚点。标题只是快照（本机读到这一行时顺手更新，后写生效），正文与其他字段每次实时读外部。
-- 换表、断开都不删外部条目：挂在旧表行上的讨论、会话照常在。
CREATE TABLE external_items (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  source varchar(16) NOT NULL,
  site varchar(16) NOT NULL,
  base_token varchar(128) NOT NULL,
  table_id varchar(128) NOT NULL,
  record_id varchar(128) NOT NULL,
  url text NOT NULL,
  title_snapshot varchar(200) NOT NULL,
  number integer NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT external_items_source_known CHECK (source IN ('lark')),
  CONSTRAINT external_items_site_known CHECK (site IN ('lark', 'feishu')),
  CONSTRAINT external_items_number_positive CHECK (number > 0),
  CONSTRAINT external_items_url_length CHECK (char_length(url) BETWEEN 1 AND 2048),
  -- 合并用：同一行再建立时找到已有的那一条（R6）。
  CONSTRAINT external_items_identity_unique UNIQUE (project_id, source, base_token, table_id, record_id),
  -- 数据完整性：取号在建立事务里排队进行，本身不会冲突。
  CONSTRAINT external_items_project_number_unique UNIQUE (project_id, number)
);

-- 审计：外部条目的 SuDuo 动态（建立、写入记录，X6 起还有改动提案）按 external_item_id 走索引。
-- 与 requirement_id 一样不是外键：审计只追加，不挡外部条目的任何变化。
ALTER TABLE audit_logs
  ADD COLUMN external_item_id uuid NULL;

CREATE INDEX audit_logs_external_item_created_cursor_idx
  ON audit_logs (external_item_id, created_at DESC, id DESC)
  WHERE external_item_id IS NOT NULL;

ALTER TABLE audit_logs
  DROP CONSTRAINT audit_logs_resource_type_fixed;

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_resource_type_fixed CHECK (
    resource_type IN (
      'project', 'requirement', 'comment', 'attachment', 'artifact_version', 'room', 'agent_share', 'shared_item', 'ai_rules',
      'external_board', 'external_item', 'change_proposal'
    )
  );

-- 外部看板的接入、修改、断开只属于项目；外部条目与改动提案属于外部条目、不属于需求；
-- 其余（房间、共享开关以外）照旧必须属于需求。
ALTER TABLE audit_logs
  DROP CONSTRAINT audit_logs_requirement_scope;

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_requirement_scope CHECK (
    (resource_type IN ('project', 'ai_rules') AND requirement_id IS NULL)
    OR (resource_type = 'external_board' AND requirement_id IS NULL AND external_item_id IS NULL)
    OR (resource_type IN ('external_item', 'change_proposal') AND requirement_id IS NULL AND external_item_id IS NOT NULL)
    OR resource_type IN ('room', 'agent_share')
    OR (
      resource_type NOT IN ('project', 'ai_rules', 'external_board', 'external_item', 'change_proposal', 'room', 'agent_share')
      AND requirement_id IS NOT NULL
    )
  );

-- 一条审计至多属于一个挂载目标：需求或外部条目，不会两个都是。
ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_single_target CHECK (requirement_id IS NULL OR external_item_id IS NULL);
