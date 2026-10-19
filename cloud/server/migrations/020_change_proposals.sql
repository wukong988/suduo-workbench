-- 需求看板接入 Lark 多维表格 X6（需求 4.8、R11、R12、R18，技术设计 4.4 / 6.1 / K7 / K21，ADR-0022）：讨论里的改动提案。
-- 外部讨论里被 @ 的 Agent（所有者本机、只读档）提出「改哪一行、哪个字段、改成什么」；讨论里任何人点「确认写入」，
-- 由点按者本机以点按者本人的 Lark 身份执行，再把结果作为一条决定记到这里。
-- 一致性（ADR-0004 / K7）：提案本体创建后不改；决定只追加、不覆盖，显示状态由决定记录推出（有一次 applied 就是已写入，
-- 否则取最新一条，没有记录是待确认）。没有锁、没有按状态的拒绝；这里只有形状约束与大小上限（输入校验）。

CREATE TABLE room_change_proposals (
  id uuid PRIMARY KEY,
  room_id uuid NOT NULL REFERENCES rooms(id) ON DELETE RESTRICT,
  run_id uuid NOT NULL REFERENCES agent_runs(id) ON DELETE RESTRICT,
  -- 讨论所属的外部条目（Lark 的一行）：提案改的是这张表；审计挂在它上面（SuDuo 动态）。
  external_item_id uuid NOT NULL REFERENCES external_items(id) ON DELETE RESTRICT,
  proposed_by_agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  operation varchar(16) NOT NULL,
  -- 改 / 删哪一行；新建为空。
  record_id varchar(128) NULL,
  -- 提案时这一行的标题（新建时是新行的标题；读不到为空串）。
  title varchar(200) NOT NULL DEFAULT '',
  -- 字段：[{ fieldId（所有者读到时的 Lark 字段 id，读不到为 null）, name（字段名快照）, mode（set / append）, value, text }]。
  payload jsonb NOT NULL,
  -- 所有者读到了字段、校验过；false = 未校验（K21），点按者预览时以自己的身份再核对。
  validated boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT room_change_proposals_operation_fixed CHECK (operation IN ('update', 'create', 'delete')),
  CONSTRAINT room_change_proposals_record_shape CHECK ((operation = 'create') = (record_id IS NULL)),
  -- 大小兜底：服务端按序列化后 32KB 判断并说明（输入校验）；jsonb 转成文字时会多出空格，这里留出余量。
  CONSTRAINT room_change_proposals_payload_size CHECK (octet_length(payload::text) <= 65536)
);

CREATE INDEX room_change_proposals_room_idx ON room_change_proposals (room_id, created_at, id);
CREATE INDEX room_change_proposals_run_idx ON room_change_proposals (run_id);

CREATE TABLE room_change_proposal_decisions (
  id uuid PRIMARY KEY,
  proposal_id uuid NOT NULL REFERENCES room_change_proposals(id) ON DELETE RESTRICT,
  decision varchar(16) NOT NULL,
  decided_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  -- 执行时用的 Lark 账号（名字、open_id，R26）；不用了的为空。
  lark_user jsonb NULL,
  -- 执行结果：失败的原因 code 与说明、写成后的 record_id。
  result jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT room_change_proposal_decisions_decision_fixed CHECK (decision IN ('applied', 'dismissed', 'failed'))
);

CREATE INDEX room_change_proposal_decisions_proposal_idx ON room_change_proposal_decisions (proposal_id, created_at, id);

-- 讨论里的系统消息存「类型 + 参数」，各人前端按自己的语言渲染（同 012 评论的做法）；body 仍必填，存英文兜底给老客户端。
-- 首个类型是改动提案写入后的「X 确认写入了 Lark · 字段」（change_proposal_applied）。
ALTER TABLE room_messages
  ADD COLUMN system_kind varchar(32) NULL,
  ADD COLUMN system_params jsonb NULL;
