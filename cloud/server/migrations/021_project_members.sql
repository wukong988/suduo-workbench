-- 项目成员与角色（需求 suduo-project-members-roles-001，技术设计 6.1 / K10，ADR-0024）：
-- 项目只对成员可见；角色分管理员（admin）/ 成员（member）两档。
-- 一致性（ADR-0004）：这里只有主键（一人在一个项目里只有一行）与取值约束，没有拒绝式守卫；
-- 「至少一位管理员」（需求 R3）由服务层在改动时判断。

CREATE TABLE project_members (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  role varchar(16) NOT NULL,
  -- 由谁加入；升级时回填的为空（不是哪个人加的）。
  added_by uuid NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, user_id),
  CONSTRAINT project_members_role_fixed CHECK (role IN ('admin', 'member'))
);

-- 「我所在的项目」（项目列表、跨项目接口、实时事件按连接过滤）。
CREATE INDEX project_members_user_idx ON project_members (user_id, project_id);

-- 回填（需求 D5）：升级前已注册的所有用户都成为所有现有项目的成员，什么都不会消失；项目的创建人成为管理员。
-- 加入时间取「项目建立」与「这个人注册」中较晚的那个。之后新注册的人默认不在任何项目里。
INSERT INTO project_members (project_id, user_id, role, added_by, created_at, updated_at)
SELECT
  p.id,
  u.id,
  CASE WHEN u.id = p.created_by THEN 'admin' ELSE 'member' END,
  NULL,
  GREATEST(p.created_at, u.created_at),
  GREATEST(p.created_at, u.created_at)
FROM projects p
CROSS JOIN users u;

-- ───────────────────────────── 审计 ─────────────────────────────

-- 成员变动（加入、移除、退出、改角色）写进项目活动：只属于项目，不属于需求或外部条目。
ALTER TABLE audit_logs
  DROP CONSTRAINT audit_logs_resource_type_fixed;

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_resource_type_fixed CHECK (
    resource_type IN (
      'project', 'requirement', 'comment', 'attachment', 'artifact_version', 'room', 'agent_share', 'shared_item', 'ai_rules',
      'external_board', 'external_item', 'change_proposal', 'project_member'
    )
  );

ALTER TABLE audit_logs
  DROP CONSTRAINT audit_logs_requirement_scope;

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_requirement_scope CHECK (
    (resource_type IN ('project', 'ai_rules') AND requirement_id IS NULL)
    OR (resource_type IN ('external_board', 'project_member') AND requirement_id IS NULL AND external_item_id IS NULL)
    OR (resource_type IN ('external_item', 'change_proposal') AND requirement_id IS NULL AND external_item_id IS NOT NULL)
    OR resource_type IN ('room', 'agent_share')
    OR (resource_type = 'shared_item' AND num_nonnulls(requirement_id, external_item_id) = 1)
    OR (
      resource_type NOT IN (
        'project', 'ai_rules', 'external_board', 'project_member', 'external_item', 'change_proposal', 'room', 'agent_share', 'shared_item'
      )
      AND requirement_id IS NOT NULL
    )
  );
