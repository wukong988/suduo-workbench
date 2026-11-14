-- 项目的工作方式档位（需求「项目记忆、知识库与工作方式」K3）：light 轻量（缺省，现有项目升级后行为不变）；docs 文档驱动。
-- 团队的约定：项目里设一次、所有成员的会话都按这一档；只有项目管理员能改（权限在接口上）。
-- 一致性（ADR-0004）：没有锁、没有版本校验，后写生效；这里只有取值约束（输入校验）。
ALTER TABLE projects ADD COLUMN playbook varchar(16) NOT NULL DEFAULT 'light';
ALTER TABLE projects ADD CONSTRAINT projects_playbook_valid CHECK (playbook IN ('light', 'docs'));
