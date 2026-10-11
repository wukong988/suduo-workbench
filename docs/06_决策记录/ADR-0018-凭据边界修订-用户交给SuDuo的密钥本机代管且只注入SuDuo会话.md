---
id: ADR-0018
title: 凭据边界修订：成员主动交给 SuDuo 的密钥（自己的 API Key 与可选的自定义 API 地址、MCP 用到的第三方凭据）由本机代管、只注入 SuDuo 启动的进程；Codex 可在应用内发起官方登录；订阅登录凭据仍一律不碰
doc_type: adr
status: proposed
supersedes: []
superseded_by:
date: 2026-10-10
---

# ADR-0018: 凭据边界修订——成员交给 SuDuo 的密钥本机代管、只注入 SuDuo 会话

> 一个决策一篇，记下「为什么这么定」，防止以后反复扯 / 误改
>
> **状态**：proposed（待用户在确认 [Agent 接入与设置整合-需求](../02_需求设计/Agent接入与设置整合-需求.md) 时拍板） ｜ **拍板人**：用户（2026-10-10 对整合方向答复「你的整体方向和规划我都认可」，本 ADR 写于其后，须单独确认）。修订 [ADR-0016](ADR-0016-AI账号凭据边界-只驱动官方CLI由用户自行登录.md) 第 2、3 条，其余条款不变。

---

## 一、背景

ADR-0016 定了「SuDuo 不读取、不存储、不转发任何 AI 账号的令牌、会话或 Key……用户主动配置的 API Key 写在 CLI 自己的配置或用户自己的环境变量里，SuDuo 只告诉用户在哪配」（第 3 条），以及「登录在终端里打开官方登录命令」（第 2 条）。

2026-10-10 的审查发现这两条与现实冲突，且造成了用户可见的问题：

- **0.11.0 的 Codex「模型服务」违背第 3 条的字面**：它把服务商、模型、推理强度、上下文窗口写进用户的 `~/.codex/config.toml`，并用 `codex login --with-api-key` 把 Key 交给 Codex、顶掉原来的 ChatGPT 登录；用户终端里单独用的 Codex 也被切走。
- **Claude Code 没有任何接入入口**：没有订阅的成员只能自己改 `~/.claude/settings.json` 或 shell 环境变量，而且只读会话（评审、讨论）不读这些配置，实测会报「Not logged in」。
- **0.11.0 已有应用内 ChatGPT 登录**（Codex app-server 的 `account/login/start`，浏览器里走 OpenAI 官方页面），与第 2 条的字面不一致。

官方依据（2026-10-10 核对）：
- Anthropic 对基于 Agent SDK 的产品建议用 API Key 认证（[Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)）；`ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` 对 CLI 及包装它的 Agent SDK 都生效，环境变量里的凭据优先于订阅登录（[Authentication](https://code.claude.com/docs/en/authentication)、[LLM gateway](https://code.claude.com/docs/en/llm-gateway)）。
- 订阅登录须在 Anthropic 自己的流程里完成，第三方不得收集、存储、中转 Claude.ai 凭据或会话令牌，也不得经 Free / Pro / Max 凭据替用户转发请求（[Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)）——本 ADR 不碰订阅凭据。
- Codex app-server 的定位包括「authentication」的深度集成（[App Server](https://learn.chatgpt.com/docs/app-server)），应用内发起、浏览器里完成的 ChatGPT 登录属官方流程。

---

## 二、决策

1. **区分两类凭据**：
   - **订阅登录凭据**（Claude.ai / ChatGPT 登录得到的令牌、会话，存在各家 CLI 的钥匙串或凭据文件里）：仍按 ADR-0016——不读、不存、不转发；登录状态只用官方状态命令或接口判断。
   - **成员主动交给 SuDuo 的密钥**（在 SuDuo 界面里填的、成员自己的 API Key，可选的自定义 API 地址；MCP 用到的第三方系统令牌）：由 SuDuo 本机代管。
2. **本机代管的要求**：存本机数据目录（文件权限 600，与各家 CLI 在 Linux 上存凭据同级保护）；不上传团队服务器；不写日志、不进诊断信息与「复制诊断」；界面只显示掩码，读回接口不返回明文；成员可随时删除。桌面版可改用系统钥匙串（技术设计评估）。
3. **只注入 SuDuo 启动的进程**：通过子进程环境变量或会话级参数注入——Claude 会话的 `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`（填了地址）或 `ANTHROPIC_API_KEY`（没填地址）；Codex 线程的服务商覆盖，Key 默认经 `env_key` 指向的环境变量传给 SuDuo 启动的 app-server。SuDuo 自身不写 `~/.codex`、`~/.claude` 或任何 Agent 的配置文件，用户终端里的 CLI 不受影响。官方登录流程自己写入的凭据（如 ChatGPT 登录写 `auth.json`）不在此列。
4. **接入方式二选一**：每家 Agent 选「用 Agent 自己的登录或配置」（SuDuo 不注入）或「使用 SuDuo 保管的 Key」（SuDuo 会话用它，会盖过这家 Agent 的订阅登录）。界面显示当前生效的来源，避免成员以为在用订阅、实际在花 API 费用。
5. **Key 必须是成员自己的**：界面叫「使用 SuDuo 保管的 Key」+「自定义 API 地址（LLM 网关，可选）」，不叫「中转站」；沿用 ADR-0016 第 9 条的条款提示；SuDuo 不提供、不推荐任何转售或共用订阅的服务。
6. **登录方式（修订第 2 条）**：Codex 可在应用内发起 ChatGPT 登录（app-server `account/login/start`，浏览器里完成）；Claude Code 与 ACP 各家仍在系统终端里打开官方登录命令。两者 SuDuo 都不做账号密码或 OAuth 表单。
7. **0.11.0 写入的 Codex 配置**：只在成员点「还原」时撤销 SuDuo 写入的 `model_provider = "suduo"` 与 `[model_providers.suduo]`；同期写入的模型、推理强度、上下文窗口列给成员、由成员决定；0.11.0 把 Codex 切成 API Key 登录这一步 SuDuo 无法替成员还原，引导成员重新做 ChatGPT 登录。Key 需在 SuDuo 里重填（SuDuo 不读 Codex 的凭据文件）。
8. **仍然不做中转**：SuDuo 不提供模型网关，不替成员付费或转售用量（ADR-0016 第 4 条不变）。

---

## 三、否决的方案

| 方案 | 为什么没选 |
|------|------------|
| 维持 ADR-0016 第 3 条，只给说明 | 没订阅的成员仍然走不通；只读会话读不到用户配置的问题仍在 |
| 写进各家 CLI 自己的配置文件（0.11.0 Codex 的做法推广到 Claude） | 改到成员终端里的 CLI；Codex 还会顶掉 ChatGPT 登录 |
| 像 Tutti 那样读钥匙串里的订阅令牌判断登录 | Anthropic 原文禁止收集 / 中转 Claude.ai 凭据；`claude auth status` 已够用 |
| 密钥同步到团队服务器、团队统一下发 | 等于团队代付 / 共享额度，踩 ADR-0016 第 4 条；泄露面扩大到服务器 |

---

## 四、影响

- **好处**：没订阅的成员能用自己的 API Key 跑 Claude Code，且走的是 Anthropic 对 SDK 产品推荐的认证方式；成员终端里的 CLI 不再被 SuDuo 改动；MCP 第三方凭据「填一次、所有 Agent 可用」有了依据。
- **代价 / 风险**：SuDuo 本机开始持有密钥，泄露面增加（以 600 权限、不上云、不进日志控制）；SuDuo 保管的 Key 会盖过订阅登录，界面必须显示当前来源；「自定义 API 地址」可能被用来接转售服务，以命名与条款提示约束。
- **受影响**：Agent 接入与设置整合需求（接入、迁移）、能力层需求（第三方凭据）、技术设计（本机 Key 存储、各运行时的注入）、ADR-0016 第 2、3 条（被本篇修订）。

---

## 五、关联

| 关系 | 对象 |
|------|------|
| 修订 | [ADR-0016](ADR-0016-AI账号凭据边界-只驱动官方CLI由用户自行登录.md) 第 2、3 条 |
| 相关决策 | [ADR-0019](ADR-0019-能力层归属与按会话挂载-SuDuo托管的能力不写入Agent全局配置.md)、[ADR-0004](ADR-0004-人机协作系统的一致性边界.md) |
| 相关文档 | [Agent 接入与设置整合-需求](../02_需求设计/Agent接入与设置整合-需求.md)、[能力层与插件-需求](../02_需求设计/能力层与插件-需求.md)、[技术设计](../03_开发计划/Agent接入整合与能力层-技术设计.md) |

---

## 六、决策依据

- 2026-10-10 四路调研：设置与 Agent 盘点、Claude 接入审查、官方规范核对、Tutti 桌面版实测；规划文档独立复核（技术设计第十二节）。
- 实测：只读档 `settingSources: []` 时，用户配置里的网关不生效（报「Not logged in」）；`["user"]` 时请求到达网关（隔离目录 + 假服务，未触及用户凭据）。
