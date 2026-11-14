-- 项目记忆（ADR-0028；需求「项目记忆、知识库与工作方式」K1）：本项目里以后的会话也用得上的事，一条一件事。
-- 只存本机、按远程项目分，不进 git、不上团队服务器。删除是标记删除（deleted_at），界面里可恢复、可永久清除。
-- name_key = 名字去首尾空格后小写：在用的条目里项目内唯一——工具按它找「同名即更新」，界面新建 / 改名 / 恢复撞名时自动加序号并告知，
-- 不因重名拒绝（ADR-0004）。source：agent = Agent 在会话里记的（记下会话与 Agent 种类）；user = 人在界面里写的；
-- import = 人确认后从某个 Agent 自带的记忆里导入的（source_agent_id 记是哪家的，K2-3）。
-- 不建外键：会话删除后来源只是显示不出会话名（同置顶表、标记表）。
CREATE TABLE project_memories (
  id                TEXT PRIMARY KEY,
  remote_project_id TEXT NOT NULL CHECK (length(remote_project_id) > 0),
  name              TEXT NOT NULL CHECK (length(name) > 0),
  name_key          TEXT NOT NULL CHECK (length(name_key) > 0),
  description       TEXT NOT NULL,
  type              TEXT NOT NULL CHECK (type IN ('user', 'feedback', 'project', 'reference')),
  content           TEXT NOT NULL,
  source            TEXT NOT NULL CHECK (source IN ('agent', 'user', 'import')),
  source_session_id TEXT,
  source_agent_id   TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  deleted_at        INTEGER
) STRICT;

CREATE UNIQUE INDEX idx_project_memories_live_name
  ON project_memories (remote_project_id, name_key) WHERE deleted_at IS NULL;

CREATE INDEX idx_project_memories_project
  ON project_memories (remote_project_id, updated_at);

-- 覆盖、删除之前的旧内容（R3）：每条留最近 20 版。written_at = 这一版写入的时间；archived_at = 它被覆盖 / 删除的时间。
CREATE TABLE project_memory_revisions (
  id                TEXT PRIMARY KEY,
  memory_id         TEXT NOT NULL,
  name              TEXT NOT NULL,
  description       TEXT NOT NULL,
  type              TEXT NOT NULL,
  content           TEXT NOT NULL,
  source            TEXT NOT NULL,
  source_session_id TEXT,
  source_agent_id   TEXT,
  written_at        INTEGER NOT NULL,
  archived_at       INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_project_memory_revisions_memory
  ON project_memory_revisions (memory_id, archived_at);

-- 两个开关（R10）：没有行 = 缺省（使用记忆、允许主动记）。个人偏好，以最后一次写为准。
CREATE TABLE project_memory_settings (
  remote_project_id TEXT PRIMARY KEY,
  enabled           INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  auto_save         INTEGER NOT NULL CHECK (auto_save IN (0, 1)),
  updated_at        INTEGER NOT NULL
) STRICT;
