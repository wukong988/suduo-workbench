-- 会话列表的拖动排序（会话列表拖动排序）：按项目（远程项目 id）记每一「处」里人排的顺序。
-- container：pinned = 置顶区；groups = 组这一层（需求组 + 普通会话组，不含置顶的组）；group:<组键> = 这个组里的会话。
-- item_key：置顶区里是 session:<id> / requirement:<id> / external_item:<id>；组这一层是组键（general / requirement:<id> / external_item:<id>）；
-- 组里是 session:<id>（只记顶层行，接着做 / 委派缩进的子会话跟着父会话走）。
-- 个人偏好，只存本机；一处被拖时整处重写（先删再按顺序插），以最后一次为准、不比对版本（ADR-0004）。
-- 不建外键：项会指向已删的会话或没了的组，显示时忽略，下次整处重写时自然清掉。
CREATE TABLE session_list_order (
  project_id TEXT NOT NULL CHECK (length(project_id) > 0),
  container TEXT NOT NULL CHECK (length(container) > 0),
  item_key TEXT NOT NULL CHECK (length(item_key) > 0),
  position INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, container, item_key)
);
