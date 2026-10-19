-- 会话自动命名（需求「会话自动命名」R1）：会话标题的来源。
--   default       = 创建时没给标题（「新会话」），等第一条消息占位；
--   first_message = 第一条消息的前几十个字（占位），等 Agent 起的名字；
--   agent         = Agent 起的名字（只起一次，之后不再自动改）；
--   user          = 人改过的名字（永远不被自动覆盖）；
--   given         = 创建时给定（需求标题、Lark 行标题、委派任务、评审、试做、房间话题等）。
-- 只有 default 与 first_message 会被自动改。存量行先记为 given（不碰）。
ALTER TABLE sessions ADD COLUMN title_source TEXT NOT NULL DEFAULT 'given'
  CHECK (title_source IN ('default', 'first_message', 'agent', 'user', 'given'));

-- 向 Agent 要名字的次数（R3：最多两次；记在库里，重启不清零）。
ALTER TABLE sessions ADD COLUMN title_attempts INTEGER NOT NULL DEFAULT 0
  CHECK (title_attempts >= 0);

-- 存量里仍是默认名、没有关联需求或 Lark 行的普通会话：记为 default，本机服务启动后补名（4.4）。
-- 只认两种语言的默认名；有人恰好改成这个名字的，按默认名补（之前分不出是不是人改的）。
-- 老会话不另调模型起名（4.4）：次数直接记满（2 = 服务里的上限），只取 Agent 已经起好的名字。
UPDATE sessions
SET title_source = 'default', title_attempts = 2
WHERE kind = 'normal'
  AND title IN ('新会话', 'New session')
  AND id NOT IN (SELECT session_id FROM v2_requirement_session_refs)
  AND id NOT IN (SELECT session_id FROM v2_external_session_refs);
