-- 主理与执行（ADR-0029，技术设计第三节）：委派要过验收、委派记录、Agent 画像、会话的分工。
-- 033–035 留给「项目记忆与知识库」；迁移按版本号逐个补，不要求连续。

-- 委派：派工单、派工时附带的派工须知与模型、交回单、核实结果、验收结论与问题、返工轮数、重派自。
ALTER TABLE delegations ADD COLUMN brief_json TEXT CHECK (brief_json IS NULL OR json_valid(brief_json));
ALTER TABLE delegations ADD COLUMN notice_json TEXT CHECK (notice_json IS NULL OR json_valid(notice_json));
ALTER TABLE delegations ADD COLUMN model_key TEXT;
ALTER TABLE delegations ADD COLUMN reasoning_effort TEXT;
ALTER TABLE delegations ADD COLUMN agent_version TEXT;
ALTER TABLE delegations ADD COLUMN submission_json TEXT CHECK (submission_json IS NULL OR json_valid(submission_json));
ALTER TABLE delegations ADD COLUMN facts_json TEXT CHECK (facts_json IS NULL OR json_valid(facts_json));
ALTER TABLE delegations ADD COLUMN verdict TEXT CHECK (verdict IS NULL OR verdict IN ('adopt', 'rework', 'discard', 'takeover'));
ALTER TABLE delegations ADD COLUMN verdict_by TEXT CHECK (verdict_by IS NULL OR verdict_by IN ('agent', 'user'));
ALTER TABLE delegations ADD COLUMN verdict_at INTEGER;
ALTER TABLE delegations ADD COLUMN verdict_note TEXT;
ALTER TABLE delegations ADD COLUMN issues_json TEXT CHECK (issues_json IS NULL OR json_valid(issues_json));
ALTER TABLE delegations ADD COLUMN rework_rounds INTEGER NOT NULL DEFAULT 0 CHECK (rework_rounds >= 0);
ALTER TABLE delegations ADD COLUMN redo_of TEXT;

-- 委派记录（需求 4.6）：每次下结论时 SuDuo 直接写一行（主键 = 委派 ID，再下结论就覆盖）。
-- 不引用 sessions / delegations：发起会话删了，记录照留。
CREATE TABLE IF NOT EXISTS delegation_records (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  model_key TEXT NOT NULL,
  reasoning_effort TEXT,
  agent_version TEXT,
  project_id TEXT,
  project_name TEXT,
  requirement_label TEXT,
  session_title TEXT,
  task TEXT NOT NULL,
  task_type TEXT NOT NULL,
  dir_mode TEXT NOT NULL DEFAULT 'shared' CHECK (dir_mode IN ('shared', 'worktree')),
  verdict TEXT NOT NULL CHECK (verdict IN ('adopt', 'rework', 'discard', 'takeover')),
  verdict_by TEXT NOT NULL CHECK (verdict_by IN ('agent', 'user')),
  rework_rounds INTEGER NOT NULL DEFAULT 0,
  issues_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(issues_json)),
  facts_json TEXT CHECK (facts_json IS NULL OR json_valid(facts_json)),
  duration_ms INTEGER,
  additions INTEGER NOT NULL DEFAULT 0,
  deletions INTEGER NOT NULL DEFAULT 0,
  -- 不计入画像（R24）：记录留着，数字不再算它。
  excluded INTEGER NOT NULL DEFAULT 0 CHECK (excluded IN (0, 1)),
  redo_of TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_delegation_records_agent ON delegation_records(agent_id, model_key, decided_at);

-- Agent 画像（需求 4.7）：按「Agent + 模型」各一份；只存本机（R13）。
CREATE TABLE IF NOT EXISTS agent_profiles (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  model_key TEXT NOT NULL,
  -- 条目从哪个画像带过来（模型更替，第三步）。
  inherited_from TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (agent_id, model_key)
);

-- 画像条目：tier = 某类任务的监督档位；notice = 派工须知；observation = 观察。
-- source / status 的 lead、inherited、unverified、stale 第三步才会写出，先留着不用再改表。
CREATE TABLE IF NOT EXISTS agent_profile_entries (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES agent_profiles(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('tier', 'notice', 'observation')),
  task_type TEXT,
  tier TEXT CHECK (tier IS NULL OR tier IN ('none', 'strict', 'normal', 'free')),
  content TEXT NOT NULL DEFAULT '',
  -- 只在这个本机项目里适用；NULL = 所有项目。
  project_id TEXT,
  source TEXT NOT NULL DEFAULT 'user' CHECK (source IN ('user', 'lead', 'inherited')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unverified', 'stale', 'retired')),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  evidence_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence_json)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_profile_entries_profile ON agent_profile_entries(profile_id, kind);

-- 会话的分工（需求 4.12）：work_mode NULL = 单独做，lead = 主理 + 执行；worker_agents_json = 执行 Agent 的 id。
-- lead_brief_state：中途改了分工、下一条消息要附的说明（pending_on / pending_off），附过就清掉（R26）。
ALTER TABLE sessions ADD COLUMN work_mode TEXT CHECK (work_mode IS NULL OR work_mode IN ('lead'));
ALTER TABLE sessions ADD COLUMN worker_agents_json TEXT CHECK (worker_agents_json IS NULL OR json_valid(worker_agents_json));
ALTER TABLE sessions ADD COLUMN lead_brief_state TEXT CHECK (lead_brief_state IS NULL OR lead_brief_state IN ('pending_on', 'pending_off'));

-- 项目的默认分工：按 SuDuo 项目（开工对话框拿得到的项目 id）记，只存本机，只管我自己的会话。
CREATE TABLE IF NOT EXISTS project_work_modes (
  project_id TEXT PRIMARY KEY,
  work_mode TEXT NOT NULL CHECK (work_mode IN ('solo', 'lead')),
  worker_agents_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(worker_agents_json)),
  updated_at INTEGER NOT NULL
);
