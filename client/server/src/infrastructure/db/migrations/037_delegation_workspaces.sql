-- 主理与执行第二步（ADR-0030）：写代码的委派在独立工作目录里做，采用才合回。
-- workspace_json：{ mode, root, path, branch, base, present, note }——root 是发起会话干活的目录，path 是 SuDuo 建的 git worktree，
--   base 是派工那一刻发起会话目录的快照（提交对象），present 表示工作目录还在不在。
-- merge_json：{ state, at, files, conflicts, message, patchPath }——合回的情况；patchPath 是这次合回用的补丁（撤回、手动合回时用）。
ALTER TABLE delegations ADD COLUMN workspace_json TEXT CHECK (workspace_json IS NULL OR json_valid(workspace_json));
ALTER TABLE delegations ADD COLUMN merge_json TEXT CHECK (merge_json IS NULL OR json_valid(merge_json));

-- SuDuo 为委派建的分支（R22：没合回的改动都在这些分支里，设置里看得到、清得掉）。
-- 不引用 delegations：发起会话删了（委派随之删除），分支与这条登记照留。
CREATE TABLE IF NOT EXISTS delegation_branches (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  root TEXT NOT NULL,
  path TEXT NOT NULL,
  branch TEXT NOT NULL,
  base TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  task TEXT NOT NULL,
  -- active = 工作目录还在；saved = 改动存进分支、目录已清；deleted = 分支已删。
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'saved', 'deleted')),
  merged INTEGER NOT NULL DEFAULT 0 CHECK (merged IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_delegation_branches_project ON delegation_branches(project_id, state);
