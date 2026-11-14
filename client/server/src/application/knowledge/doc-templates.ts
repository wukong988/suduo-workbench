import type { Locale } from "@suduo/client-contracts";

/* eslint-disable no-restricted-syntax -- 这个文件里的中文是写进用户仓库的文档模板正文（按点按时的界面语言选中英一套），不是界面文字 */

/**
 * 文档结构脚手架的模板正文（需求「项目记忆、知识库与工作方式」4.3.3）：由人在项目设置里点「生成文档结构」触发，
 * 写进项目的知识库目录，已有的文件不覆盖。文件写进用户的仓库、会被团队看到，所以中英各一套，按点按时的界面语言选。
 * 模板只给骨架与填写指引，不带任何 SuDuo 专有的流程约束。目录叫什么、排第几见 knowledge-scaffold.ts。
 */
export interface DocTemplateFile {
  /** 属于哪个分区（目录）；总览是知识库根下的一篇。 */
  section: DocTemplateSection;
  /** 文件名。 */
  file: string;
  /** 正文。总览里的 `{{TREE}}`（目录树）与 `{{ARCHITECTURE_ROW}}`（导航表里指向架构目录的一行）在生成时按实际的目录填。 */
  content: string;
}

/** 有模板的分区。目录叫什么、排第几由脚手架按勾选的结果定（knowledge-scaffold.ts）。 */
export type DocTemplateSection = "overview" | "architecture" | "requirements" | "plans" | "modules" | "lessons" | "decisions";

export interface DocScaffold {
  files: DocTemplateFile[];
}

const ZH: DocScaffold = {
  files: [
    {
      section: "overview",
      file: "00_项目总览.md",
      content: `---
title: "[项目名] 项目总览"
doc_type: project_overview
updated: YYYY-MM-DD
---

# [项目名] 项目总览

> 给人和 AI 快速摸清项目全貌——回来先读这一篇 ｜ 最后更新：YYYY-MM-DD ｜ 常青文档（跟随整个系统，没有状态）

---

## 一句话

[这个项目是什么、给谁用、解决什么问题。两三句话。]

---

## 当前版本 / 方向

- **当前版本**：[版本号，以及这一版的要点]
- **形态**：[怎么部署、由哪几部分组成]
- **不做什么**：[明确不在范围里的事]

### 当前重心

| 需求 | 状态 | 内容 |
|---|---|---|
| [需求文档链接] | [planning / delivering / delivered] | [一两句话] |

> 此表只记当前重心；需求走到哪一步以看板为准，文档头部的 \`status\` 只是文档自己的标注。

---

## 核心模块

| 模块 | 路径 | 说明 |
|------|------|------|
| [模块名] | [目录] | [它负责什么] |

---

## 技术栈

| 层 | 技术 |
|----|------|
| 语言 | |
| 前端 | |
| 后端 | |
| 存储 | |
| 测试 | |

---

## 项目约定

- **真相源**：\`{{DOCS}}\` 里的人读文档。
- **状态**：需求文档、技术设计、ADR 在 frontmatter 里有 \`status\`；常青文档（总览、架构、模块规格、接口、经验）没有生命周期状态。
- **命名**：需求的过程文档 \`<需求编号>-<主题>-<文档类型>.md\`（如 \`REQ-12-登录改版-需求.md\`）；常青文档 \`<主题>-<文档类型>.md\`；ADR 为 \`ADR-NNNN-<一句话>.md\`。
- **常用命令**：
  \`\`\`bash
  # 安装 / 构建 / 测试 / 运行
  \`\`\`

---

## 文档目录

\`\`\`
{{TREE}}
\`\`\`

读取原则：先读本篇；做某件需求时读它的需求文档与技术设计；动到某个模块时读它的架构与规格；遇到「为什么这么定」去决策记录里找。

---

## 相关文档

| 想了解 | 看 |
|--------|-----|
{{ARCHITECTURE_ROW}}| 怎么跑起来 | 仓库根 \`README.md\` |
`,
    },
    {
      section: "architecture",
      file: "_模板_架构设计.md",
      content: `---
title: "[系统 / 子系统] 架构"
doc_type: architecture
updated: YYYY-MM-DD
---

# [系统 / 子系统] 架构

> 一句话：这部分负责什么 ｜ 最后更新：YYYY-MM-DD ｜ 常青文档（跟着代码改）

---

## 一、定位与边界

- **负责**：[它做什么]
- **不负责**：[明确交给别处的事]
- **上下游**：[谁调用它、它依赖谁]

---

## 二、整体结构

\`\`\`
[结构图：模块、进程、数据流]
\`\`\`

| 部分 | 位置 | 职责 |
|------|------|------|
| | | |

---

## 三、数据与存储

[数据放在哪、谁是真相源、关键的表或文件]

---

## 四、关键流程

\`\`\`
[一两条最重要的流程：入口 → 处理 → 结果]
\`\`\`

---

## 五、约束与不变量

[必须一直成立的事，改动时要守住的]

---

## 六、相关

| 关系 | 对象 |
|------|------|
| 决策 | [ADR 链接] |
| 规格 | [模块规格链接] |
`,
    },
    {
      section: "requirements",
      file: "_模板_需求.md",
      content: `---
id: <需求编号>          # 看板上的编号，如 REQ-12、LK-12
title: "[需求名称]"
doc_type: requirement
status: drafting        # drafting 起草 → planning 规划 → delivering 交付中 → delivered 已交付；另有 deferred 暂缓 / cancelled 取消
created: YYYY-MM-DD
---

# [需求名称] 需求设计

> 一句话：这个需求要解决什么 ｜ 最后更新：YYYY-MM-DD

---

> 填写指引：从业务角度讲清「要解决啥、做成啥样、不做啥」，多用表格和图。技术怎么实现写在技术设计里。
> 简单需求填：需求描述、原话、背景与目标、功能、边界、开放问题。复杂需求再补：讨论与决策、业务规则、数据 / 接口 / 界面 / 流程 / 风险。
> 用不上的段删掉。

## 需求描述

[一到三段：要解决的问题与期望的结果]

---

## 原话

> [提出方的原始诉求，一字不改贴在这里。后面都以它为准。]

---

## 一、背景与目标

**目标对齐**：[用几行白话说清对这件事的理解，让提出的人扫一眼就能确认对不对]

**模拟示例**：[拿一个具体的人和操作，从头到尾走一遍预期结果]

- **背景**：[当前痛点]
- **目标**：[三到五条]

---

## 二、讨论与决策

### 讨论：[决策点]

- 各方观点：[…]
- **最终决策 + 理由**：[定了什么、为什么；没选什么、为什么]

---

## 三、功能 / 范围

### 3.1 [功能点]

| 项 | 说明 |
|----|------|
| 做什么 | |
| 谁用 | |
| 怎么触发 | |
| 预期结果 | |

---

## 四、业务规则

| 编号 | 规则 | 说明 |
|------|------|------|
| R1 | | |

---

## 五、边界 / 不做项

- [这次明确不做什么]

---

## 六、开放问题 / 假设

| 问题 / 假设 | 当前结论 |
|------|----------|
| | |

---

## 七、拆分预览

- [块一] ｜ [块二] ｜ [块三]

---

## 八、风险

| 风险 | 概率 | 影响 | 缓解 |
|------|------|------|------|
| | | | |

---

## 与原话的差异

[整理时相对原话做了哪些归纳、删减、新增；新增的每项写明理由]
`,
    },
    {
      section: "plans",
      file: "_模板_技术设计.md",
      content: `---
requirement_id: <需求编号>   # 对应的需求在看板上的编号
title: "[需求名称] 技术设计"
doc_type: technical_design
status: planning        # planning 规划 → delivering 交付中 → delivered 已交付
created: YYYY-MM-DD
---

# [需求名称] 技术设计

> 对应需求：[需求文档链接] ｜ 最后更新：YYYY-MM-DD

---

## 一、现状与接入点

| 现有 | 位置 | 这次怎么用 / 怎么改 |
|---|---|---|
| | | |

---

## 二、方案

[整体做法；数据模型、接口、关键流程。写到能照着实施。]

### 2.1 数据

### 2.2 接口

### 2.3 流程

---

## 三、否决的做法

| 做法 | 为什么没选 |
|------|------------|
| | |

---

## 四、分片

| 片 | 内容 | 验证 |
|---|---|---|
| 1 | | |

---

## 五、验证

- [怎么证明做对了：自动化测试、端到端、手工走查]
- [没法验证的项，写明]

---

## 六、实施记录

[实施后填：与本设计的偏差、遗留、验证结果]
`,
    },
    {
      section: "modules",
      file: "_模板_模块规格.md",
      content: `---
title: "[模块] 模块规格"
doc_type: module_spec
updated: YYYY-MM-DD
---

# [模块] 模块规格

> 一句话：这个模块对外承诺什么 ｜ 最后更新：YYYY-MM-DD ｜ 常青文档（跟着代码改）

---

## 一、职责

[做什么、不做什么]

---

## 二、对外接口

| 接口 | 输入 | 输出 | 说明 |
|------|------|------|------|
| | | | |

---

## 三、数据

[它拥有的数据、格式、生命周期]

---

## 四、规则与边界情况

| 情况 | 行为 |
|------|------|
| | |

---

## 五、测试要点

[改这个模块时必须覆盖的情况]
`,
    },
    {
      section: "lessons",
      file: "_模板_经验沉淀.md",
      content: `---
title: "[一句话说清这条经验]"
doc_type: lesson
created: YYYY-MM-DD
---

# [一句话说清这条经验]

> 踩过的坑、摸出来的做法，写给下一个遇到同样情况的人（和 AI） ｜ YYYY-MM-DD

---

## 现象

[当时看到了什么：报错、表现、在什么条件下出现]

---

## 原因

[为什么会这样]

---

## 做法

[现在怎么做；命令、配置、代码位置写具体]

---

## 适用范围

[什么时候适用、什么时候不适用；哪天可能过时]
`,
    },
    {
      section: "decisions",
      file: "_模板_ADR.md",
      content: `---
id: ADR-NNNN
title: "[一句话写清这次定了什么]"
doc_type: adr
status: proposed          # proposed 提议中 / accepted 已采纳 / superseded 已被取代 / deprecated 已废弃
supersedes: []
superseded_by:
date: YYYY-MM-DD
---

# ADR-NNNN: [一句话写清这次定了什么]

> 一个决策一篇，记下「为什么这么定」，防止以后反复争论或误改 ｜ **拍板人**：[谁定的]

---

> ADR 是决策当时的快照：写清当时的背景和理由即可，不随系统演进而改。过时了就把状态标成「已被取代」，另起一篇。

## 一、背景

[当时是什么情况、遇到什么问题、有哪些约束。有原话就贴。]

---

## 二、决策

1. [决策点]

---

## 三、否决的方案

| 方案 | 为什么没选 |
|------|------------|
| | |

---

## 四、影响

- **好处**：
- **代价 / 风险**：
- **受影响**：

---

## 五、关联

| 关系 | 对象 |
|------|------|
| 相关决策 | |
| 相关文档 | |
`,
    },
  ],
};

const EN: DocScaffold = {
  files: [
    {
      section: "overview",
      file: "00_overview.md",
      content: `---
title: "[Project] overview"
doc_type: project_overview
updated: YYYY-MM-DD
---

# [Project] overview

> The fastest way for people and AI to get the whole picture. Read this first. | Last updated: YYYY-MM-DD | Evergreen (follows the system, has no status)

---

## In one sentence

[What this project is, who it's for, and what problem it solves. Two or three sentences.]

---

## Current version and direction

- **Current version**: [version and its highlights]
- **Shape**: [how it's deployed and what it's made of]
- **Out of scope**: [what it deliberately doesn't do]

### Current focus

| Requirement | Status | Summary |
|---|---|---|
| [link to the requirement doc] | [planning / delivering / delivered] | [one or two sentences] |

> This table only tracks the current focus. Where a requirement stands is whatever the board says; the \`status\` in a document's frontmatter is only that document's own label.

---

## Core modules

| Module | Path | What it does |
|------|------|------|
| [name] | [folder] | [its responsibility] |

---

## Tech stack

| Layer | Technology |
|----|------|
| Language | |
| Frontend | |
| Backend | |
| Storage | |
| Testing | |

---

## Conventions

- **Source of truth**: the human-readable docs in \`{{DOCS}}\`.
- **Status**: requirement documents, technical designs and ADRs carry \`status\` in their frontmatter; evergreen docs (overview, architecture, module specs, API docs, lessons) have no lifecycle status.
- **Naming**: a requirement's working docs are \`<requirement-number>-<topic>-<doc-type>.md\` (for example \`REQ-12-login-redesign-requirement.md\`); evergreen docs are \`<topic>-<doc-type>.md\`; ADRs are \`ADR-NNNN-<one-line-summary>.md\`.
- **Common commands**:
  \`\`\`bash
  # install / build / test / run
  \`\`\`

---

## Docs layout

\`\`\`
{{TREE}}
\`\`\`

How to read: start with this page. When working on a requirement, read its requirement doc and technical design. When touching a module, read its architecture and spec. For "why was it decided this way", look in the decisions.

---

## Related

| To learn about | Read |
|--------|-----|
{{ARCHITECTURE_ROW}}| How to run it | \`README.md\` at the repository root |
`,
    },
    {
      section: "architecture",
      file: "_template_architecture.md",
      content: `---
title: "[System / subsystem] architecture"
doc_type: architecture
updated: YYYY-MM-DD
---

# [System / subsystem] architecture

> In one sentence: what this part is responsible for | Last updated: YYYY-MM-DD | Evergreen (changes with the code)

---

## 1. Role and boundaries

- **Responsible for**: [what it does]
- **Not responsible for**: [what is deliberately left to other parts]
- **Upstream and downstream**: [who calls it, what it depends on]

---

## 2. Structure

\`\`\`
[diagram: modules, processes, data flow]
\`\`\`

| Part | Location | Responsibility |
|------|------|------|
| | | |

---

## 3. Data and storage

[Where data lives, which copy is the source of truth, the key tables or files]

---

## 4. Key flows

\`\`\`
[the one or two flows that matter most: entry → processing → result]
\`\`\`

---

## 5. Constraints and invariants

[What must always hold, and has to be preserved by any change]

---

## 6. Related

| Relation | Target |
|------|------|
| Decisions | [ADR links] |
| Specs | [module spec links] |
`,
    },
    {
      section: "requirements",
      file: "_template_requirement.md",
      content: `---
id: <requirement number>   # the number on the board, e.g. REQ-12 or LK-12
title: "[Requirement name]"
doc_type: requirement
status: drafting        # drafting → planning → delivering → delivered; also deferred / cancelled
created: YYYY-MM-DD
---

# [Requirement name]

> In one sentence: what this requirement solves | Last updated: YYYY-MM-DD

---

> How to fill this in: explain from the business side what to solve, what done looks like, and what is out of scope. Prefer tables and diagrams. How to build it belongs in the technical design.
> Simple requirements need: Description, Original words, Background and goals, Scope, Out of scope, Open questions. Complex ones add: Discussion and decisions, Rules, and data / API / UI / flow / risks.
> Delete the sections you don't need.

## Description

[One to three paragraphs: the problem and the expected outcome]

---

## Original words

> [Paste the requester's original ask here, unchanged. Everything below answers to it.]

---

## 1. Background and goals

**Alignment**: [A few plain lines on how this is understood, so the requester can confirm at a glance]

**Walkthrough**: [Take one concrete person and action and walk through the expected result end to end]

- **Background**: [the pain today]
- **Goals**: [three to five]

---

## 2. Discussion and decisions

### Discussion: [decision point]

- Views: […]
- **Decision and why**: [what was decided and why; what was rejected and why]

---

## 3. Scope

### 3.1 [Feature]

| Item | Details |
|----|------|
| What it does | |
| Who uses it | |
| How it's triggered | |
| Expected result | |

---

## 4. Rules

| No. | Rule | Notes |
|------|------|------|
| R1 | | |

---

## 5. Out of scope

- [what this deliberately does not do]

---

## 6. Open questions and assumptions

| Question / assumption | Current answer |
|------|----------|
| | |

---

## 7. Breakdown preview

- [part one] | [part two] | [part three]

---

## 8. Risks

| Risk | Likelihood | Impact | Mitigation |
|------|------|------|------|
| | | | |

---

## Differences from the original words

[What was summarized, dropped or added relative to the original ask; give a reason for each addition]
`,
    },
    {
      section: "plans",
      file: "_template_technical-design.md",
      content: `---
requirement_id: <requirement number>   # the requirement this design belongs to
title: "[Requirement name] technical design"
doc_type: technical_design
status: planning        # planning → delivering → delivered
created: YYYY-MM-DD
---

# [Requirement name] technical design

> Requirement: [link to the requirement doc] | Last updated: YYYY-MM-DD

---

## 1. Current state and integration points

| Existing | Location | How it's used or changed |
|---|---|---|
| | | |

---

## 2. Design

[The overall approach; data model, interfaces, key flows. Detailed enough to implement from.]

### 2.1 Data

### 2.2 Interfaces

### 2.3 Flows

---

## 3. Rejected approaches

| Approach | Why not |
|------|------------|
| | |

---

## 4. Slices

| Slice | Content | Verification |
|---|---|---|
| 1 | | |

---

## 5. Verification

- [How to show it's right: automated tests, end-to-end, manual walkthrough]
- [Anything that can't be verified, stated explicitly]

---

## 6. Implementation record

[Fill in afterwards: deviations from this design, leftovers, verification results]
`,
    },
    {
      section: "modules",
      file: "_template_module-spec.md",
      content: `---
title: "[Module] spec"
doc_type: module_spec
updated: YYYY-MM-DD
---

# [Module] spec

> In one sentence: what this module promises to the outside | Last updated: YYYY-MM-DD | Evergreen (changes with the code)

---

## 1. Responsibility

[What it does and doesn't do]

---

## 2. Public interface

| Interface | Input | Output | Notes |
|------|------|------|------|
| | | | |

---

## 3. Data

[The data it owns, its format and lifecycle]

---

## 4. Rules and edge cases

| Case | Behavior |
|------|------|
| | |

---

## 5. What to test

[The cases that must be covered when this module changes]
`,
    },
    {
      section: "lessons",
      file: "_template_lesson.md",
      content: `---
title: "[The lesson in one sentence]"
doc_type: lesson
created: YYYY-MM-DD
---

# [The lesson in one sentence]

> A pitfall we hit or a practice we worked out, written for the next person (or AI) in the same spot | YYYY-MM-DD

---

## Symptom

[What was seen: the error, the behavior, under which conditions]

---

## Cause

[Why it happens]

---

## What to do

[The practice now; be specific about commands, configuration and code locations]

---

## When it applies

[When this applies and when it doesn't; what might make it obsolete]
`,
    },
    {
      section: "decisions",
      file: "_template_ADR.md",
      content: `---
id: ADR-NNNN
title: "[One sentence stating what was decided]"
doc_type: adr
status: proposed          # proposed / accepted / superseded / deprecated
supersedes: []
superseded_by:
date: YYYY-MM-DD
---

# ADR-NNNN: [One sentence stating what was decided]

> One decision per record, capturing why it was decided this way, so it isn't re-argued or undone by accident | **Decided by**: [who]

---

> An ADR is a snapshot of the decision at the time: record the background and reasons as they were, and don't revise it as the system evolves. When it's out of date, mark it superseded and write a new one.

## 1. Context

[The situation, the problem and the constraints at the time. Paste original words if there are any.]

---

## 2. Decision

1. [decision point]

---

## 3. Rejected options

| Option | Why not |
|------|------------|
| | |

---

## 4. Consequences

- **Benefits**:
- **Costs and risks**:
- **Affected**:

---

## 5. Related

| Relation | Target |
|------|------|
| Related decisions | |
| Related docs | |
`,
    },
  ],
};

const SCAFFOLDS: Record<Locale, DocScaffold> = { "zh-CN": ZH, en: EN };

export function docScaffold(locale: Locale): DocScaffold {
  return SCAFFOLDS[locale];
}
