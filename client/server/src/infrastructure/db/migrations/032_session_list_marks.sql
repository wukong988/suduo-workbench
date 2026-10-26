-- 会话列表的标记与备注（会话列表标记与备注卡片）：对象同置顶表——session = 会话；requirement = SuDuo 需求（远程需求 id）；external_item = Lark 行（外部条目 id）。
-- mark：blocked 卡住 / parked 搁置 / done 已完成，没标为 NULL；note 纯文字（最多 2000 字，接口层校验）。
-- done_cleared_at：「已完成」因为你又在这里干活（发消息、在这条需求下开新会话）被自动取消的时间，前端据此提示一次、可撤销；人再改标记时清掉。
-- 个人偏好，只存本机；以最后一次写为准、不比对版本（ADR-0004）。会话删除时清掉它的，需求的一直留着。不建外键（同置顶表）。
CREATE TABLE session_list_marks (
  kind TEXT NOT NULL CHECK (kind IN ('session', 'requirement', 'external_item')),
  target_id TEXT NOT NULL CHECK (length(target_id) > 0),
  mark TEXT CHECK (mark IS NULL OR mark IN ('blocked', 'parked', 'done')),
  marked_at INTEGER,
  note TEXT,
  note_updated_at INTEGER,
  done_cleared_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (kind, target_id)
);
