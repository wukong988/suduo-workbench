-- 主理与执行第三步（技术设计 8b）：主理 Agent 更新画像（留历史、对人写的条目只能提建议）、模型更替时带条目过来、
-- 试一次、独立复核指向委派。

-- 条目：内容是谁写的（决定主理 Agent 能不能直接改，R11 / R25；带到新模型之后沿用原来的）、针对哪几类问题
--（判断「对应问题有没有再出现」）、人点了「让它试一次」的时间、从哪一条带过来的。
ALTER TABLE agent_profile_entries ADD COLUMN owner TEXT NOT NULL DEFAULT 'user' CHECK (owner IN ('user', 'lead'));
UPDATE agent_profile_entries SET owner = 'lead' WHERE source = 'lead';
ALTER TABLE agent_profile_entries ADD COLUMN categories_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(categories_json));
ALTER TABLE agent_profile_entries ADD COLUMN trial_at INTEGER;
ALTER TABLE agent_profile_entries ADD COLUMN inherited_entry TEXT;

-- 条目历史：每次改动一行，记改之前与改之后的样子（可回看、可恢复，D5）。
-- 不引用条目表：条目所在的画像删了，历史不拦着。
CREATE TABLE IF NOT EXISTS agent_profile_entry_history (
  id TEXT PRIMARY KEY,
  entry_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create', 'update', 'retire', 'restore', 'status', 'inherit')),
  actor TEXT NOT NULL CHECK (actor IN ('user', 'lead', 'system')),
  before_json TEXT CHECK (before_json IS NULL OR json_valid(before_json)),
  after_json TEXT NOT NULL CHECK (json_valid(after_json)),
  session_id TEXT,
  note TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_profile_entry_history_entry ON agent_profile_entry_history(entry_id, created_at);

-- 修改建议：主理 Agent 对人写的、钉住的条目只能留建议，人点了才生效（R11）。
CREATE TABLE IF NOT EXISTS agent_profile_suggestions (
  id TEXT PRIMARY KEY,
  entry_id TEXT NOT NULL REFERENCES agent_profile_entries(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('update', 'retire')),
  content TEXT,
  tier TEXT CHECK (tier IS NULL OR tier IN ('none', 'strict', 'normal', 'free')),
  reason TEXT NOT NULL DEFAULT '',
  evidence_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence_json)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'ignored')),
  session_id TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_agent_profile_suggestions_entry ON agent_profile_suggestions(entry_id, status);

-- 评审指向哪次委派（需求 4.14）；不指向委派的评审为 NULL。
ALTER TABLE review_reports ADD COLUMN delegation_id TEXT;
CREATE INDEX IF NOT EXISTS idx_review_reports_delegation ON review_reports(delegation_id);
