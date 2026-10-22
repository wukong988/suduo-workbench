-- 会话列表的置顶（会话列表按来源分组与置顶）：普通会话按会话置顶（session）；需求会话置顶的是整条需求，
-- requirement = SuDuo 需求（远程需求 id），external_item = Lark 行（外部条目 id）。
-- 个人偏好，只存本机；会话归档、删除时由本机服务清掉它的置顶，需求下的会话都归档或删除了也清掉这条需求的置顶。不建外键：对象按类型指向不同的表，需求与 Lark 行在云端。
CREATE TABLE session_list_pins (
  kind TEXT NOT NULL CHECK (kind IN ('session', 'requirement', 'external_item')),
  target_id TEXT NOT NULL CHECK (length(target_id) > 0),
  pinned_at INTEGER NOT NULL,
  PRIMARY KEY (kind, target_id)
);
