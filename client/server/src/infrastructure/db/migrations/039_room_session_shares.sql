-- 讨论与会话互通（技术设计 4.1）：本机共享会话记录与话题已读水位线。

CREATE TABLE IF NOT EXISTS room_session_shares (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  room_id         TEXT NOT NULL,
  remote_share_id TEXT,
  server_origin   TEXT NOT NULL,
  listed          INTEGER NOT NULL CHECK (listed IN (0, 1)),
  created_at      INTEGER NOT NULL,
  closed_at       INTEGER,
  UNIQUE (session_id, room_id, server_origin),
  CHECK (length(id) > 0),
  CHECK (length(room_id) > 0),
  CHECK (length(server_origin) > 0),
  CHECK (remote_share_id IS NULL OR length(remote_share_id) > 0)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_room_session_shares_remote
  ON room_session_shares (remote_share_id, server_origin)
  WHERE remote_share_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_room_session_shares_session
  ON room_session_shares (session_id, server_origin);

CREATE INDEX IF NOT EXISTS idx_room_session_shares_room
  ON room_session_shares (room_id, server_origin);

-- 会话在某个话题里已经看过的最后一条消息序号（用来只附带新消息，不重复附整个话题）。
CREATE TABLE IF NOT EXISTS room_session_threads (
  session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  room_id        TEXT NOT NULL,
  thread_root_id TEXT NOT NULL,
  last_seen_seq  INTEGER NOT NULL CHECK (last_seen_seq >= 0),
  PRIMARY KEY (session_id, room_id, thread_root_id),
  CHECK (length(room_id) > 0),
  CHECK (length(thread_root_id) > 0)
) STRICT;
