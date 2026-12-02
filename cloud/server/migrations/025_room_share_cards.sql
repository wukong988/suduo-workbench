-- 讨论与会话互通：讨论里的会话分享卡片（需求 suduo-requirement-room-session-bridge-001，技术设计 7.2）。
-- 发布时在一个事务里建讨论消息与分享卡片（按 room_messages(room_id, client_id) 合并重试）；
-- 项目成员都能撤回（记下是谁），撤回后内容与摘要从服务器删掉，标题、来源与撤回记录留着。

CREATE TABLE room_share_cards (
  id uuid PRIMARY KEY,
  room_id uuid NOT NULL REFERENCES rooms(id) ON DELETE RESTRICT,
  message_id uuid NOT NULL UNIQUE REFERENCES room_messages(id) ON DELETE RESTRICT,
  kind varchar(16) NOT NULL,
  title varchar(200) NOT NULL,
  content jsonb,
  summary text NOT NULL DEFAULT '',
  size_bytes integer NOT NULL,
  session_label varchar(200) NOT NULL,
  agent_kind varchar(32) NOT NULL,
  round_from integer NOT NULL,
  round_to integer NOT NULL,
  published_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  retracted_at timestamptz,
  retracted_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  CONSTRAINT room_share_cards_kind_known CHECK (kind IN ('rounds', 'excerpt')),
  CONSTRAINT room_share_cards_title_length CHECK (char_length(title) BETWEEN 1 AND 200),
  CONSTRAINT room_share_cards_session_label_length CHECK (char_length(session_label) BETWEEN 1 AND 200),
  CONSTRAINT room_share_cards_summary_length CHECK (char_length(summary) <= 500),
  CONSTRAINT room_share_cards_size_range CHECK (size_bytes BETWEEN 0 AND 1572864),
  CONSTRAINT room_share_cards_agent_kind_format CHECK (agent_kind ~ '^[a-z][a-z0-9-]{0,31}$'),
  CONSTRAINT room_share_cards_round_range CHECK (round_from >= 1 AND round_to >= round_from),
  CONSTRAINT room_share_cards_retracted_pair CHECK ((retracted_at IS NULL) = (retracted_by IS NULL)),
  -- 没撤回的必须有内容；撤回后内容置空、摘要清空。
  CONSTRAINT room_share_cards_content_until_retracted CHECK ((retracted_at IS NULL) = (content IS NOT NULL)),
  CONSTRAINT room_share_cards_summary_empty_when_retracted CHECK (retracted_at IS NULL OR summary = '')
);

CREATE INDEX room_share_cards_room_idx ON room_share_cards (room_id, published_at DESC, id DESC);

-- 审计：分享卡片的发布与撤回归到房间一组审计动作，资源类型新增 room_share_card（只属于项目，需求 / 外部条目归属跟随房间）。
ALTER TABLE audit_logs
  DROP CONSTRAINT audit_logs_resource_type_fixed;

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_resource_type_fixed CHECK (
    resource_type IN (
      'project', 'requirement', 'comment', 'attachment', 'artifact_version', 'room', 'agent_share', 'session_share',
      'room_share_card', 'shared_item', 'ai_rules', 'external_board', 'external_item', 'change_proposal',
      'project_member', 'ops_account'
    )
  );

ALTER TABLE audit_logs
  DROP CONSTRAINT audit_logs_requirement_scope;

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_requirement_scope CHECK (
    (resource_type IN ('project', 'ai_rules') AND requirement_id IS NULL)
    OR (resource_type IN ('external_board', 'project_member', 'ops_account') AND requirement_id IS NULL AND external_item_id IS NULL)
    OR (resource_type IN ('external_item', 'change_proposal') AND requirement_id IS NULL AND external_item_id IS NOT NULL)
    OR resource_type IN ('room', 'agent_share', 'session_share', 'room_share_card')
    OR (resource_type = 'shared_item' AND num_nonnulls(requirement_id, external_item_id) = 1)
    OR (
      resource_type NOT IN (
        'project', 'ai_rules', 'external_board', 'project_member', 'ops_account', 'external_item', 'change_proposal',
        'room', 'agent_share', 'session_share', 'room_share_card', 'shared_item'
      )
      AND requirement_id IS NOT NULL
    )
  );
