-- 能力层一期（需求「能力层与插件」九、技术设计第六节）：成员在 SuDuo 里添加的 MCP 与 Skills（「我的能力」）。
-- 第三方凭据不在这里：config_json 只放「这里有个密钥」的占位，值在本机密钥文件 secrets/access.json（ADR-0018）。
CREATE TABLE capabilities (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('mcp', 'skill')),
  name TEXT NOT NULL CHECK (length(name) > 0),
  -- 工具命名空间 `<短名>__<工具名>`（D-T10）：添加时由名称生成，冲突时加序号，之后不变。
  short_name TEXT NOT NULL UNIQUE CHECK (length(short_name) > 0),
  -- MCP：传输方式、命令 / 参数 / 环境变量或地址 / 请求头、最近一次测试的工具统计；Skill：SKILL.md 的名称、说明、正文预览；两者都有来源。
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),
  -- Skill 的安装目录（<数据目录>/capabilities/skills/<名>/）；MCP 为 NULL。
  install_dir TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 按项目启用（R9）：没有行 = 这个项目启用（个人能力默认对所有项目启用）；enabled = 0 是在这个项目关掉。
CREATE TABLE capability_projects (
  capability_id TEXT NOT NULL REFERENCES capabilities(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  PRIMARY KEY (capability_id, project_id)
);

CREATE INDEX capability_projects_project_idx ON capability_projects (project_id);
