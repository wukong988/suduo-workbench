-- 项目知识库的设置（需求「项目记忆、知识库与工作方式」K2-1，KR1）：用不用、知识库位置（相对项目的本机目录，缺省 docs）。
-- 按远程项目分，只存本机；没有行 = 缺省（启用、位置 docs）。个人偏好，以最后一次写为准（ADR-0004）。
-- 清点结果不落库：每次从目录里读（进程内按修改时间与大小缓存）。
CREATE TABLE project_knowledge_settings (
  remote_project_id TEXT PRIMARY KEY,
  enabled           INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  docs_path         TEXT NOT NULL CHECK (length(docs_path) > 0),
  updated_at        INTEGER NOT NULL
) STRICT;

-- 记忆的需求标签（KR9）：可选，形如 LK-12、REQ-1（字母大写）。只属于某条需求的记忆带上它，开场索引据此把当前需求的排在前面。
ALTER TABLE project_memories ADD COLUMN requirement_key TEXT;
