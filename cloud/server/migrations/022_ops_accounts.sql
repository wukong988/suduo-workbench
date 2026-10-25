-- 团队运维账号（需求 suduo-team-ops-accounts-001，技术设计 4.5 / 6.2 / K12–K14，ADR-0025）：
-- 项目管理员登记的 MySQL / SSH 账号、分配给谁、每次使用与查看的记录。
-- 凭据只以密文存放（AES-256-GCM，密钥在部署配置里、不在数据库里）；connection 只放连接信息，不含凭据。
-- 一致性（ADR-0004）：没有锁、没有版本校验；这里只有取值约束与大小上限（输入校验）。
-- 删除为软删除：账号行保留（使用记录还要显示账号名），凭据随即抹掉、分配一并删除。

CREATE TABLE ops_accounts (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  kind varchar(16) NOT NULL,
  name varchar(100) NOT NULL,
  note text NOT NULL DEFAULT '',
  environment varchar(16) NOT NULL,
  read_only boolean NOT NULL DEFAULT false,
  -- MySQL { host, port, username, database?, tls }；SSH { host, port, username, auth, hostKeyFingerprint? }。不含凭据。
  connection jsonb NOT NULL,
  -- 密文 v1.<密钥指纹>.<iv>.<tag>.<密文>（base64url）；还没填凭据、或账号已删除时为空。
  secret_ciphertext text NULL,
  -- 凭据第几版：每改一次 +1，没填过为 0。使用记录记下取到的是第几版（查看统计只算当前这一版）。
  secret_version integer NOT NULL DEFAULT 0,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  updated_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deleted_at timestamptz NULL,
  deleted_by uuid NULL REFERENCES users(id) ON DELETE RESTRICT,
  CONSTRAINT ops_accounts_kind_fixed CHECK (kind IN ('mysql', 'ssh')),
  CONSTRAINT ops_accounts_environment_fixed CHECK (environment IN ('dev', 'test', 'prod')),
  -- 「只读」只对数据库类账号有意义（SSH 命令无法判断读写，需求 D5）。
  CONSTRAINT ops_accounts_read_only_kind CHECK (NOT read_only OR kind = 'mysql'),
  CONSTRAINT ops_accounts_name_present CHECK (char_length(btrim(name)) > 0),
  CONSTRAINT ops_accounts_note_size CHECK (char_length(note) <= 2000),
  CONSTRAINT ops_accounts_connection_object CHECK (jsonb_typeof(connection) = 'object'),
  CONSTRAINT ops_accounts_secret_version_nonnegative CHECK (secret_version >= 0),
  CONSTRAINT ops_accounts_deleted_shape CHECK ((deleted_at IS NULL) = (deleted_by IS NULL)),
  -- 已删除的账号不留凭据。
  CONSTRAINT ops_accounts_deleted_secret_wiped CHECK (deleted_at IS NULL OR secret_ciphertext IS NULL)
);

-- 项目的运维账号列表（未删除的）。
CREATE INDEX ops_accounts_project_idx ON ops_accounts (project_id, name, created_at, id) WHERE deleted_at IS NULL;

CREATE TABLE ops_account_assignments (
  account_id uuid NOT NULL REFERENCES ops_accounts(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  assigned_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (account_id, user_id)
);

-- 「分配给我的账号」、成员离开项目时取消他的分配。
CREATE INDEX ops_account_assignments_user_idx ON ops_account_assignments (user_id, account_id);

CREATE TABLE ops_usage_records (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  account_id uuid NOT NULL REFERENCES ops_accounts(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  action varchar(16) NOT NULL,
  -- 本机的会话工具名（execute 才有）。
  tool varchar(64) NULL,
  -- 语句或命令，截 4000 字；不记查询结果与命令输出（需求 D7）。
  statement text NULL,
  -- { localSessionId, title（截 80 字）, agent, requirementNumber?, externalItemId? }
  session jsonb NULL,
  -- 取凭据时给出的是第几版凭据；没取凭据的记录（被拒、未同意）为空。
  secret_version integer NULL,
  status varchar(16) NOT NULL,
  duration_ms integer NULL,
  row_count bigint NULL,
  affected_rows bigint NULL,
  exit_code integer NULL,
  error text NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz NULL,
  CONSTRAINT ops_usage_records_action_fixed CHECK (action IN ('execute', 'reveal', 'test')),
  CONSTRAINT ops_usage_records_status_fixed CHECK (status IN ('started', 'succeeded', 'failed', 'rejected', 'declined')),
  -- started（取了凭据、还没补结果）没有结束时间，其余都有；只有执行会处于 started。
  CONSTRAINT ops_usage_records_finished_shape CHECK ((status = 'started') = (finished_at IS NULL)),
  CONSTRAINT ops_usage_records_started_execute CHECK (status <> 'started' OR action = 'execute'),
  CONSTRAINT ops_usage_records_statement_size CHECK (statement IS NULL OR char_length(statement) <= 4000),
  CONSTRAINT ops_usage_records_error_size CHECK (error IS NULL OR char_length(error) <= 2000),
  CONSTRAINT ops_usage_records_counts_nonnegative CHECK (
    (duration_ms IS NULL OR duration_ms >= 0)
    AND (row_count IS NULL OR row_count >= 0)
    AND (affected_rows IS NULL OR affected_rows >= 0)
  )
);

-- 项目的使用记录（管理员看全部）、我的使用记录（成员看自己的）、按账号筛选与查看统计。
CREATE INDEX ops_usage_records_project_idx ON ops_usage_records (project_id, created_at DESC, id DESC);
CREATE INDEX ops_usage_records_user_idx ON ops_usage_records (project_id, user_id, created_at DESC, id DESC);
CREATE INDEX ops_usage_records_account_idx ON ops_usage_records (account_id, created_at DESC, id DESC);

-- ───────────────────────────── 审计 ─────────────────────────────

-- 运维账号的登记、修改、改凭据、删除、分配与取消分配写进项目活动：只属于项目，不属于需求或外部条目。快照从不含凭据。
ALTER TABLE audit_logs
  DROP CONSTRAINT audit_logs_resource_type_fixed;

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_resource_type_fixed CHECK (
    resource_type IN (
      'project', 'requirement', 'comment', 'attachment', 'artifact_version', 'room', 'agent_share', 'shared_item', 'ai_rules',
      'external_board', 'external_item', 'change_proposal', 'project_member', 'ops_account'
    )
  );

ALTER TABLE audit_logs
  DROP CONSTRAINT audit_logs_requirement_scope;

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_requirement_scope CHECK (
    (resource_type IN ('project', 'ai_rules') AND requirement_id IS NULL)
    OR (resource_type IN ('external_board', 'project_member', 'ops_account') AND requirement_id IS NULL AND external_item_id IS NULL)
    OR (resource_type IN ('external_item', 'change_proposal') AND requirement_id IS NULL AND external_item_id IS NOT NULL)
    OR resource_type IN ('room', 'agent_share')
    OR (resource_type = 'shared_item' AND num_nonnulls(requirement_id, external_item_id) = 1)
    OR (
      resource_type NOT IN (
        'project', 'ai_rules', 'external_board', 'project_member', 'ops_account', 'external_item', 'change_proposal', 'room', 'agent_share',
        'shared_item'
      )
      AND requirement_id IS NOT NULL
    )
  );
