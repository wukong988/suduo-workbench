-- 会话的未读水位（进行中看板与会话完成提醒）：一行一个看板会话（委派 / 评审子会话结束时记在上级上）。
-- 和「需要我」（AttentionService，纯内存）是两回事：这里只记「一轮结束后你看过没有」。
-- finished_at / finish_outcome / finish_seq：最近一次一轮结束（整棵树都停下）的时刻、结果（completed 完成 / failed 失败）与事件序号；从没有过为 NULL。
-- seen_at：最近一次「窗口在前台且这个会话开着」的时刻；unread_forced：手动「标为未读」，下次看过时清掉。
-- 未读 = unread_forced = 1，或 finished_at 不为空且（seen_at 为空或 finished_at > seen_at）。
-- 个人状态，只存本机；以最后一次写为准、不比对版本（ADR-0004）。不建外键（同 session_list_marks），会话删除时一并删。
CREATE TABLE session_reads (
  session_id TEXT PRIMARY KEY CHECK (length(session_id) > 0),
  finished_at INTEGER,
  finish_outcome TEXT CHECK (finish_outcome IS NULL OR finish_outcome IN ('completed', 'failed')),
  finish_seq INTEGER,
  seen_at INTEGER,
  unread_forced INTEGER NOT NULL DEFAULT 0 CHECK (unread_forced IN (0, 1)),
  updated_at INTEGER NOT NULL
);
