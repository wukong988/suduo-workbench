---
id: suduo-requirement-agy-cli-001
title: 支持 Google Antigravity CLI（agy）
doc_type: requirement
status: delivered
updated: 2026-11-27
---

# 支持 Google Antigravity CLI（agy）

> 在现有多 Agent（ACP）架构下新增 Google Antigravity CLI（`agy`）接入，覆盖检测、登录、模型与思考档位选择、SuDuo 工具调用前确认与只读评审。

---

## 一、背景与目标

团队日常不使用 `gemini` CLI，实际使用的是 Google **Antigravity CLI**（命令名 `agy`）。`agy` 原生提供开放的 Agent Client Protocol（`agy acp`），支持流式消息与思考摘要、会话级 Streamable HTTP MCP、模型与思考档位配置项（`model` / `thought_level`）及会话续接（`session/load`）。

本需求在 `suduo-workbench` 已有的多 Agent 配置表与 `AcpRuntime` 上接入 `Antigravity CLI`（`id: "agy"`），不改动 `Codex`、`Claude Code` 等其他 Agent 的名称与现有行为。

---

## 二、业务规则与协议适配（基于 `agy 1.5.18` 实测）

1. **Agent 目录与可执行文件查找（R1）**：
   - `AGENT_CATALOG` 与前端 `KNOWN_AGENTS` 新增 `id: "agy"`（显示名 `Antigravity CLI`，厂商 `Google`，通道 `acp`）；原有的 `Gemini CLI` 保留以兼容公开版多 Agent 列表，用户可在设置页单独停用。
   - 自动查找除 `PATH` 与 `~/.local/bin` 外，在 macOS 上额外检查 `/Applications/Antigravity.app/Contents/Resources/app/bin` 与 `~/Applications/Antigravity.app/Contents/Resources/app/bin`；终端登录命令为 `agy auth login`。
2. **沙箱启动与四档模式映射（R2）**：
   - 默认以 `agy acp --sandbox` 启动，使命令默认在 Antigravity 自带沙箱内执行、越界时经 `session/request_permission` 交由 SuDuo 处理。
   - `agy 1.5.18` 报告的模式列表为 `["default", "accept-edits", "auto", "plan"]`，SuDuo 四档映射为：`readonly` → `plan`、`ask` → `default`、`auto` → `accept-edits`、`full` → `auto`。
   - **只读档（评审会话等）**：启动时额外附加 `--agent research --include-default-customizations=false`，从子进程侧移除文件改写与命令执行工具、排除用户全局 MCP 与自定义扩展，同时保留 SuDuo 会话级 HTTP MCP（`readOnlyCapable: true`）；跨档位切换时自动重启进程并经 `session/load` 续接。
3. **讨论共享白名单与拒读目录（R3，遵循 ADR-0026）**：
   - 讨论（房间）可共享白名单维持 `ROOM_SHAREABLE_AGENT_IDS = ["codex", "claude-code"]` 不变；`agy` 的配置与会话数据目录（`~/.gemini/antigravity`、`~/.gemini/antigravity-cli`）已随 `~/.gemini` 纳入讨论任务整目录拒读清单。
4. **SuDuo 工具识别与写操作调用前确认（R4，遵循 ADR-0020）**：
   - `agy 1.5.18` 在 `initialize` 回包中未声明 `agentCapabilities.mcpCapabilities.http: true`，但实测在 `session/new` 与 `session/load` 中原生支持 Streamable HTTP MCP；通过 `acp-profiles.ts` 的 `mcpHttp: true` 显式启用下发并避免误报工具不可用警告。
   - `agy` 调用 SuDuo MCP 工具时，条目与权限请求中的工具名为 `mcp_suduo_<工具>`（标题 `Run mcp_suduo_<工具>` 或 `_meta.toolName = "mcp:suduo:<工具>"`），翻译器与权限守卫均严格识别为 SuDuo 工具。
   - `agy` 在权限请求的 `rawInput` 中会附带自身展示字段 `toolSummary`，而在向 `/mcp` 发起 `tools/call` 时会剥离该字段；`AcpRuntime` 在生成确认卡与登记参数绑定通行票（如删除 Lark 行、运维写操作）前统一剥离 `toolSummary`，避免确认卡噪音与二次确认。
5. **模型与思考档位（R5）**：
   - 复用 ACP 会话配置项 `model` 与 `thought_level`（`off / low / medium / high`）；前端词表补齐 `off`（「不推理」/ `No reasoning`）。
