-- 需求看板接入 Lark 多维表格 X4（技术设计 6.2、K9）：会话、讨论任务、并行试做、共享草稿可以挂在外部看板的一行（外部条目）上。
-- 外部条目一律走新表、新列，不复用 remote_requirement_id / requirement_id：按需求 id 调 /v2/requirements/:id 的代码路径
-- 拿不到外部条目的 id（漏改只会功能缺失，不会调错接口）。

-- 1) 从外部看板的一行开的会话（与 v2_project_session_refs 同一做法）：外部条目、短代号与标题快照、这一行在 Lark 的位置。
--    这类会话同时在 v2_project_session_refs 里记所属项目（项目会话的那些路径照常认得它），toolContext 先认这张表。
CREATE TABLE v2_external_session_refs (
  session_id           TEXT PRIMARY KEY,
  remote_project_id    TEXT NOT NULL,
  external_item_id     TEXT NOT NULL,
  external_item_number INTEGER CHECK (external_item_number IS NULL OR external_item_number > 0),
  title_snapshot       TEXT NOT NULL DEFAULT '',
  site                 TEXT NOT NULL CHECK (site IN ('lark', 'feishu')),
  base_token           TEXT NOT NULL,
  table_id             TEXT NOT NULL,
  record_id            TEXT NOT NULL,
  created_at           INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE RESTRICT,
  CHECK (length(remote_project_id) > 0),
  CHECK (length(external_item_id) > 0),
  CHECK (length(base_token) > 0),
  CHECK (length(table_id) > 0),
  CHECK (length(record_id) > 0)
) STRICT;

CREATE INDEX idx_v2_external_session_refs_item ON v2_external_session_refs (external_item_id, created_at DESC);
CREATE INDEX idx_v2_external_session_refs_project ON v2_external_session_refs (remote_project_id, created_at DESC);

-- 2) 讨论（房间）任务会话挂外部讨论时填（X5 起用），requirement_id 为空。
ALTER TABLE room_task_sessions ADD COLUMN external_item_id TEXT;

-- 3) 并行试做从外部看板的一行发起时填；requirement_label 存「LK-n 标题」。
ALTER TABLE trial_groups ADD COLUMN external_item_id TEXT;

-- 4) 共享对象草稿可以挂外部条目（交接包挂外部条目在 X5 接上）：remote_requirement_id 改为可空，加 external_item_id，
--    两者恰好一个非空。SQLite 改不了列约束，只能重建表（做法同 015）；本表没有被其他表引用，已有的行原样搬过去。
CREATE TABLE shared_drafts_028 (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('handoff', 'review', 'snapshot')),
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  review_id TEXT,
  remote_requirement_id TEXT,
  external_item_id TEXT,
  agent_id TEXT,
  title TEXT NOT NULL,
  content_json TEXT NOT NULL CHECK (json_valid(content_json)),
  status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'discarded')),
  published_item_id TEXT,
  user_edited INTEGER NOT NULL DEFAULT 0 CHECK (user_edited IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((remote_requirement_id IS NULL) <> (external_item_id IS NULL))
);

INSERT INTO shared_drafts_028 (
  id, kind, session_id, review_id, remote_requirement_id, external_item_id, agent_id, title, content_json,
  status, published_item_id, user_edited, created_at, updated_at
)
SELECT
  id, kind, session_id, review_id, remote_requirement_id, NULL, agent_id, title, content_json,
  status, published_item_id, user_edited, created_at, updated_at
FROM shared_drafts;

DROP TABLE shared_drafts;

ALTER TABLE shared_drafts_028 RENAME TO shared_drafts;

CREATE INDEX shared_drafts_session_idx ON shared_drafts (session_id, created_at);
CREATE INDEX shared_drafts_review_idx ON shared_drafts (review_id) WHERE review_id IS NOT NULL;
