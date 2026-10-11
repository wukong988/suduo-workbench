---
id: ADR-0019
title: 能力层归属与按会话挂载：成员 / 团队跨 Agent 复用的 MCP、Skills（二期起插件）由 SuDuo 托管，开会话时按各家会话级通道自动挂载，不写入 Agent 全局配置；Agent 自带配置原样生效
doc_type: adr
status: proposed
supersedes: []
superseded_by:
date: 2026-10-10
---

# ADR-0019: 能力层归属与按会话挂载

> 一个决策一篇，记下「为什么这么定」，防止以后反复扯 / 误改
>
> **状态**：proposed（待用户在确认 [能力层与插件-需求](../02_需求设计/能力层与插件-需求.md) 时拍板） ｜ **拍板人**：用户（问题原话 2026-10-10「基于suduo的skills、mcp或者其他配置，是基于suduo还是基于具体的agent……如何界定 suduo统一承载还是agent独自承载？」；同日「你的整体方向和规划我都认可」，本 ADR 写于其后，须单独确认）。

---

## 一、背景

SuDuo 0.11.0 接了 Codex、Claude Code 与六家 ACP Agent，但设置里的「Skills」「MCP」只作用于 Codex：Skills 装进 `~/.codex/skills`，MCP 写进 Codex 配置；Claude 只收到一句「读这个路径照做」，ACP 各家什么都拿不到。2026-10-08 用户提出插件机制，要「快速集成开源、自有系统」，并否掉了「Codex 插件外壳」的定位（「太薄弱」）。2026-10-10 用户问：这些配置由 SuDuo 统一承载还是各 Agent 各自承载，要自动适配挂载还是每家各装一遍。

2026-10-08 五家 Agent 实测（技术设计第十二节）给出了可行通道：Codex 可按线程注入 MCP（续接须重传）、可登记额外 Skill 目录（连接级）；Claude 经 SDK 传 `mcpServers` 与本地插件目录（只认 `skills/`）；ACP 在 `session/new` 传 MCP，但三家都不能由 SuDuo 指定 Skill 目录。

---

## 二、决策

1. **归属按三问判断**：
   - 跟 AI 账号凭据有关 → Agent 承载（ADR-0016 / 0018）。
   - 属于团队 / 项目，或成员希望所有 Agent 都能用 → SuDuo 承载。
   - 没有跨 Agent 的公共格式（hooks、各家权限规则文件、各家插件市场）→ 留给 Agent。MCP（协议）、Skills（SKILL.md）有公共格式，由 SuDuo 统一。
2. **SuDuo 托管的能力存在 SuDuo 自己的目录**，开会话时经各家「本次会话专用」的通道挂载：MCP 经 SuDuo 本机工具服务转发（ADR-0015 的服务扩展为也服务成员的 MCP 与二期的插件）；Skills 在 Codex 登记额外目录、在 Claude 生成本地插件目录、在 ACP 降级为「列出 / 读取 Skill」工具加会话开头的目录。
3. **SuDuo 自身不写 Agent 全局配置与用户仓库**：不写 `~/.codex`、`~/.claude`、各家 ACP 配置目录、项目里的 `.agents/` / `.claude/` 等。过渡例外：能力层一期上线前沿用的 0.11.0 Skills / MCP 页（写 Codex 配置），一期起作为「Codex 自带」保留并在页头如实说明。
4. **Agent 自带配置原样生效**：成员在 CLI 里配的 MCP、Skills、说明文件照常加载，SuDuo 不复制、不修改（读取展示与导入以后再做）。
5. **支持程度如实标注**：每项能力对每家 Agent 标「原生 / 降级」，按 Agent 版本实测维护。
6. **插件是能力的打包单位（二期）**：格式用 Agent Plugins 1.0 + `dev.suduo` 扩展；插件属于团队与项目，与用哪个 Agent 无关。

---

## 三、否决的方案

| 方案 | 为什么没选 |
|------|------------|
| 装进每家 Agent 的全局目录 | 改到成员终端里的 CLI；与成员同名项冲突；卸载 / 升级多处同步；每接一家 Agent 多一套安装逻辑 |
| 写进项目仓库的 `.agents/skills/` | 改成员仓库，影响 SuDuo 之外的使用 |
| 每家 Agent 各自配置（SuDuo 不托管） | 能力无法沉淀，换 Agent 就丢；同一个第三方系统要在每家 Agent 里各登录一次 |
| 插件 = Codex 插件的外壳 | 绑死一家 Agent（用户 10-08 否决） |
| 改 Agent 的主目录（`CLAUDE_CONFIG_DIR` / `CODEX_HOME` 等）来注入 | 会让 Agent 找不到成员自己的登录状态，与 ADR-0016「复用本机登录」冲突 |

---

## 四、影响

- **好处**：一处安装、所有 Agent 自动可用；换 Agent、加 Agent 能力一次到位；成员终端里的 CLI 不受影响。
- **代价 / 风险**：要为每家 Agent 维护挂载方式与支持矩阵；ACP 的 Skills 只能降级；MCP 转发层一期只转发工具调用。
- **受影响**：设置里的 Skills / MCP 改为「能力」页；ADR-0015 的本机工具服务扩展为能力层骨架；0.11.0 经 SuDuo 装进 `~/.codex` 的 Skills 与 MCP 显示为「Codex 自带」。

---

## 五、关联

| 关系 | 对象 |
|------|------|
| 相关决策 | [ADR-0015](ADR-0015-会话工具改由SuDuo本机MCP服务提供-对所有Agent一致.md)、[ADR-0018](ADR-0018-凭据边界修订-用户交给SuDuo的密钥本机代管且只注入SuDuo会话.md)、[ADR-0020](ADR-0020-工具写操作确认前移到调用之前.md)、[ADR-0009](ADR-0009-房间共享Agent的数据边界.md) |
| 相关文档 | [能力层与插件-需求](../02_需求设计/能力层与插件-需求.md)、[技术设计](../03_开发计划/Agent接入整合与能力层-技术设计.md) |

---

## 六、决策依据

- 2026-10-08 插件机制讨论与五家 Agent 实测（Codex 0.159.2 / Claude SDK 0.3.293 + CLI 2.1.284 / Qwen 0.25 / Gemini 0.63 / Kimi Code 2.1.1）。
- 2026-10-10 设置盘点：Skills、MCP 对 Claude 与 ACP 静默不生效或只半生效；规划文档独立复核后收窄一期范围。
