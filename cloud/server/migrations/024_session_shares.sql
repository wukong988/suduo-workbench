-- 讨论与会话互通：共享会话（需求 suduo-requirement-room-session-bridge-001，技术设计 3.1）。
-- 共享会话是现有共享 Agent 任务的另一种目标：复用 agent_runs，只增 session_shares 与 agent_runs.session_share_id。
-- 唯一约束只用于「合并」（按 (owner_id, client_key) 合并网络重试与同会话同讨论复用，ADR-0004）。

CREATE TABLE session_shares (
  id uuid PRIMARY KEY,
  room_id uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_key varchar(64) NOT NULL,
  name varchar(120) NOT NULL,
  requirement_id uuid NULL REFERENCES requirements(id) ON DELETE SET NULL,
  listed boolean NOT NULL DEFAULT true,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NULL,
  closed_at timestamptz NULL,
  closed_reason varchar(16) NULL,
  CONSTRAINT session_shares_closed_reason_fixed CHECK (
    closed_reason IS NULL OR closed_reason IN ('closed', 'expired', 'session_gone')
  ),
  CONSTRAINT session_shares_name_length CHECK (char_length(name) BETWEEN 1 AND 120),
  CONSTRAINT session_shares_owner_client_key_unique UNIQUE (owner_id, client_key)
);

CREATE INDEX session_shares_room_open ON session_shares (room_id) WHERE closed_at IS NULL;
-- 到期扫描只看开着且有到期时间的共享会话。
CREATE INDEX session_shares_open_expiry_idx ON session_shares (expires_at) WHERE closed_at IS NULL AND expires_at IS NOT NULL;

ALTER TABLE agent_runs ADD COLUMN session_share_id uuid NULL REFERENCES session_shares(id) ON DELETE SET NULL;
ALTER TABLE agent_runs DROP CONSTRAINT agent_runs_trigger_agent_unique;
CREATE UNIQUE INDEX agent_runs_trigger_agent ON agent_runs (trigger_message_id, agent_id) WHERE session_share_id IS NULL;
CREATE UNIQUE INDEX agent_runs_trigger_session ON agent_runs (trigger_message_id, session_share_id) WHERE session_share_id IS NOT NULL;
CREATE INDEX agent_runs_session_share ON agent_runs (session_share_id) WHERE session_share_id IS NOT NULL;

-- 审计：共享会话的开启与关闭归到房间一组审计动作，资源类型新增 session_share（只属于项目，需求 / 外部条目归属跟随房间）。
ALTER TABLE audit_logs
  DROP CONSTRAINT audit_logs_resource_type_fixed;

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_resource_type_fixed CHECK (
    resource_type IN (
      'project', 'requirement', 'comment', 'attachment', 'artifact_version', 'room', 'agent_share', 'session_share',
      'shared_item', 'ai_rules', 'external_board', 'external_item', 'change_proposal', 'project_member', 'ops_account'
    )
  );

ALTER TABLE audit_logs
  DROP CONSTRAINT audit_logs_requirement_scope;

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_requirement_scope CHECK (
    (resource_type IN ('project', 'ai_rules') AND requirement_id IS NULL)
    OR (resource_type IN ('external_board', 'project_member', 'ops_account') AND requirement_id IS NULL AND external_item_id IS NULL)
    OR (resource_type IN ('external_item', 'change_proposal') AND requirement_id IS NULL AND external_item_id IS NOT NULL)
    OR resource_type IN ('room', 'agent_share', 'session_share')
    OR (resource_type = 'shared_item' AND num_nonnulls(requirement_id, external_item_id) = 1)
    OR (
      resource_type NOT IN (
        'project', 'ai_rules', 'external_board', 'project_member', 'ops_account', 'external_item', 'change_proposal',
        'room', 'agent_share', 'session_share', 'shared_item'
      )
      AND requirement_id IS NOT NULL
    )
  );
