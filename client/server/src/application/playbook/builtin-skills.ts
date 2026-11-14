/* eslint-disable no-restricted-syntax -- 这个文件里的中文是内置流程 Skill 的正文（给 Agent 读的做法说明，按会话语言选中英一份），不是界面文字 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locale } from "@suduo/cloud-contracts";
import { docScaffold, type DocTemplateSection } from "../knowledge/doc-templates.js";

/**
 * 内置的四个流程 Skill（需求「项目记忆、知识库与工作方式」K3，4.3.2）：写需求文档、写技术方案、写决策记录、交付收尾。
 * 项目的工作方式是「文档驱动」时挂到会话上（SkillMountService）。正文是做法说明，文档模板复用脚手架的那一份。
 * 只放结构性的做法（原话照录、决策带理由、不做项、开放问题、和原话的出入）；各项目自己的设计原则写在项目 AI 规范里。
 *
 * 落盘位置：能力库的 Skill 根目录下的保留目录（`suduo-playbook-…`）。Codex 的根目录是连接级登记的，放在同一个根下面
 * 才能按线程逐个开关；第一次有「文档驱动」的会话要挂时才写出来，之后内容变了就覆盖（这些目录是 SuDuo 自己的）。
 */

export type BuiltinSkillId = "requirement" | "design" | "decision" | "wrap-up";

export interface BuiltinSkill {
  /** 挂载清单里的编号（不是能力库里的条目）。 */
  id: string;
  locale: Locale;
  /** 目录名，也是 SKILL.md 里的 name。 */
  name: string;
  description: string;
  /** 目录（绝对路径）。 */
  dir: string;
  /** SKILL.md 的全文。 */
  content: string;
}

const PREFIX = "suduo-playbook";

interface SkillText {
  description: string;
  /** 正文（不含头部与模板）。 */
  body: string;
  /** 附在最后的模板来自哪个分区；没有模板为 null。 */
  template: DocTemplateSection | null;
  templateHeading: string;
}

const TEXT: Record<Locale, Record<BuiltinSkillId, SkillText>> = {
  "zh-CN": {
    requirement: {
      description: "把一件需求写成需求文档：原话照录、讨论与决策带理由、范围与不做项、开放问题、和原话的出入。用户要你写需求、梳理需求、出需求文档，或者一件事不小、该先写清楚再动手时用。",
      templateHeading: "## 模板",
      template: "requirements",
      body: `# 写需求文档

中等及以上的需求，动手实施之前先写这篇，用户确认了再做。

## 步骤

1. **先查有没有现成的**：用知识库工具搜这条需求已有的文档和相关的决策记录。有就在它上面改，不另起一篇。
2. **没说清的先问用户**：范围、业务规则、不做什么。这些由用户定，你给推荐，不要自己替用户定。
3. **按下面的模板写**，几条硬要求：
   - 「原话」一节把用户的原话照录，不改写、不概括；你的理解另起一节写。
   - 每个决策写清楚：最终怎么定的、理由、没选的方案为什么没选。
   - 「不做项」写明这一次不做什么。
   - 「开放问题」列出还没定的，每条给出你的倾向。
   - 最后写「和原话的出入」：你主动加的、收窄的、换了说法的，逐条列出来。
4. **放对地方**：文件放在知识库的需求目录下，文件名带需求编号；文档头部写上需求编号（id）、类型（doc_type: requirement）、状态（status）。
5. **写完停下**：告诉用户文档在哪，请用户确认；确认之前不要开始实施。
`,
    },
    design: {
      description: "给一件复杂的需求写技术方案：现状与接入点、关键决定与没选的方案、分片、怎么验证。需求文档已经确认、实现涉及多处改动或有不好回头的技术决定时用。",
      templateHeading: "## 模板",
      template: "plans",
      body: `# 写技术方案

复杂的需求在需求文档确认之后、动手之前写这篇，用户确认了再实施。

## 步骤

1. **先读**：这条需求的需求文档、会动到的模块的架构与规格、相关的决策记录。用知识库工具按需读，不要整篇读大文档。
2. **看代码里的现状**：要接在哪、现在是怎么做的、有哪些已有的做法可以沿用。写进「现状与接入点」，带上文件路径。
3. **把关键决定单独列出来**：每个决定写选了什么、没选什么、为什么。影响大、不好回头的决定请用户拍板，你给推荐。
4. **分片**：能独立交付、独立验证的一块算一片；写清每片做什么、先后顺序。
5. **写清怎么验证**：跑哪些检查、哪些要实际走一遍、哪些没法验证。
6. **放对地方**：文件放在知识库的开发计划目录下，文件名带需求编号；文档头部写上关联的需求编号（requirement_id）与类型（doc_type: technical_design）。
7. **写完停下**：告诉用户文档在哪，请用户确认；确认之前不要开始实施。实施过程中发现方案要改，先改文档再改代码。
`,
    },
    decision: {
      description: "把一个以后还要遵守的决定写成决策记录：背景、决定、后果、被取代时怎么标。定下了影响面大、以后容易被重新争论的事情时用。",
      templateHeading: "## 模板",
      template: "decisions",
      body: `# 写决策记录

值得写的是这样的决定：以后的工作还要遵守它，而且过一阵子很可能有人问「当时为什么这么定」。一次性的实现细节不用写。

## 步骤

1. **先查**：用知识库工具搜有没有讲同一件事的决策记录。有的话，是补充它，还是写一篇新的来取代它，问用户。
2. **按下面的模板写**：
   - 背景写当时面对的情况和约束，不写结论。
   - 决定写成能照着做的话，一条一件事。
   - 后果写好的和不好的两面，以及这个决定管到哪、不管哪。
   - 没选的方案和原因写下来——这是以后最常被问到的。
3. **编号与位置**：放在知识库的决策记录目录下，编号接着已有的往下排；文档头部写类型（doc_type: adr）与状态（status）。
4. **取代旧的**：新的决定取代了旧的，就把旧那篇的状态改成已被取代，并在两篇里互相指明。旧的不删。
5. 写之前把打算写的要点先说给用户听，用户同意了再落到文件里。
`,
    },
    "wrap-up": {
      description: "一条需求做完之后把文档收尾：改文档状态、更新受影响的常青文档、沉淀决策、整理这条需求的记忆与结论笔记。先列出打算做的事，用户逐项确认后再动手。",
      templateHeading: "",
      template: null,
      body: `# 交付收尾

一条需求做完了，知识库要跟上：不收尾，下一个接手的人和 Agent 读到的就是过时的东西。

**先不要改任何东西**：查清楚，把打算做的事按下面四项列出来，等用户逐项确认后再动手。

1. **文档状态**：找出知识库里这条需求的文档（需求、技术方案等），哪些的状态要改成已交付。
2. **常青文档**：这条需求改动了什么；项目总览、架构、模块规格、接口文档里哪些段落要跟着更新（写出是哪篇、哪一节）。
3. **决策**：过程中定下的、以后还要遵守的决定，哪些值得写成决策记录，各用一句话说明。
4. **记忆与结论**：这条需求的项目记忆里，哪些已经过时可以删、哪些并进结论笔记、哪些其实跨需求都用得上（去掉需求标签留着）；结论笔记要不要补上最终结论。

用户确认、你改完之后：列出这一次改了哪些文件，提醒用户把知识库的改动提交并推送（推上去同事的 Agent 才读得到）。你不要自己提交、推送。
`,
    },
  },
  en: {
    requirement: {
      description:
        "Write a request up as a requirement document: the request verbatim, discussions and decisions with reasons, scope and non-goals, open questions, and where it departs from the request. Use it when the user asks you to write or work out a requirement, or when something is big enough to be written down before building.",
      templateHeading: "## Template",
      template: "requirements",
      body: `# Write a requirement document

For medium and larger requirements, write this before implementing, and implement only after the user confirms.

## Steps

1. **Check for an existing one first**: search the knowledge base for this requirement's documents and related decision records. If one exists, edit it instead of starting a new one.
2. **Ask about anything unclear**: scope, business rules, what is out of scope. These are the user's call; give a recommendation, don't decide for them.
3. **Follow the template below**, with these hard rules:
   - Quote the user's request verbatim in its own section; don't rewrite or summarize it. Put your reading of it in a separate section.
   - For each decision, state what was decided, why, and why the other options weren't chosen.
   - List what is not being done this time under non-goals.
   - List what is still open, each with your leaning.
   - End with where the document departs from the request: what you added, narrowed or rephrased, one item each.
4. **Put it in the right place**: the knowledge base's requirements folder, with the requirement number in the file name; in the frontmatter give the requirement number (id), the type (doc_type: requirement) and the status.
5. **Stop when it's written**: tell the user where the document is and ask for confirmation. Don't start implementing before that.
`,
    },
    design: {
      description:
        "Write the technical design for a complex requirement: current state and entry points, key decisions and the options not chosen, slices, and how to verify. Use it once the requirement document is confirmed and the work touches several places or involves decisions that are hard to undo.",
      templateHeading: "## Template",
      template: "plans",
      body: `# Write a technical design

For a complex requirement, write this after the requirement document is confirmed and before building; implement only after the user confirms.

## Steps

1. **Read first**: this requirement's requirement document, the architecture and specs of the modules you will touch, and related decision records. Use the knowledge base tools and read what you need; don't read large documents in full.
2. **Look at the current code**: where this plugs in, how it works today, and which existing approaches can be reused. Put it under current state and entry points, with file paths.
3. **List the key decisions separately**: for each, what was chosen, what wasn't, and why. High-impact or hard-to-undo decisions are the user's call; give a recommendation.
4. **Slice the work**: a slice is something that can be delivered and verified on its own. Say what each slice does and in what order.
5. **Say how it will be verified**: which checks to run, what has to be walked through for real, and what can't be verified.
6. **Put it in the right place**: the knowledge base's plans folder, with the requirement number in the file name; in the frontmatter give the related requirement number (requirement_id) and the type (doc_type: technical_design).
7. **Stop when it's written**: tell the user where the document is and ask for confirmation. If the design has to change during implementation, change the document first, then the code.
`,
    },
    decision: {
      description:
        "Write a decision that will have to be followed later as a decision record: context, decision, consequences, and how to mark it when it is superseded. Use it when something far-reaching has been settled that is likely to be argued about again.",
      templateHeading: "## Template",
      template: "decisions",
      body: `# Write a decision record

Worth recording: a decision that later work has to follow, and that someone will probably ask about ("why did we do it this way?"). One-off implementation details don't need one.

## Steps

1. **Check first**: search the knowledge base for a decision record on the same subject. If there is one, ask the user whether to extend it or write a new one that supersedes it.
2. **Follow the template below**:
   - Context describes the situation and constraints at the time, not the conclusion.
   - The decision is written so it can be followed, one thing per item.
   - Consequences cover both the good and the bad, and what the decision does and doesn't cover.
   - Write down the options not chosen and why; this is what gets asked about most later.
3. **Number and place**: the knowledge base's decisions folder, numbered after the existing ones; in the frontmatter give the type (doc_type: adr) and the status.
4. **Superseding**: when a new decision replaces an old one, mark the old record as superseded and have the two point at each other. Don't delete the old one.
5. Before writing, tell the user the points you plan to record, and write the file once they agree.
`,
    },
    "wrap-up": {
      description:
        "Wrap up the documents once a requirement is done: update document statuses, update the evergreen documents it affected, record decisions, and tidy this requirement's memories and conclusion notes. List what you plan to do first, and act only after the user confirms each item.",
      templateHeading: "",
      template: null,
      body: `# Wrap up

When a requirement is done, the knowledge base has to catch up. Without a wrap-up, the next person and the next agent read stale material.

**Don't change anything yet**: look into it, list what you plan to do under the four items below, and wait for the user to confirm each one before acting.

1. **Document statuses**: find this requirement's documents in the knowledge base (requirement, technical design and so on) and say which should be marked as delivered.
2. **Evergreen documents**: what this requirement changed, and which sections of the project overview, architecture, module specs and API docs need to be updated to match (name the document and the section).
3. **Decisions**: which decisions made along the way still have to be followed later and are worth writing down as decision records, with one sentence each.
4. **Memories and conclusions**: among this requirement's project memories, which are outdated and can be deleted, which should be merged into the conclusion notes, and which are useful across requirements (keep them without the requirement tag); and whether the conclusion notes need the final conclusion added.

After the user confirms and you have made the changes: list the files you changed and remind the user to commit and push the knowledge base changes (teammates' agents can read them only once they are pushed). Don't commit or push yourself.
`,
    },
  },
};

const IDS: readonly BuiltinSkillId[] = ["requirement", "design", "decision", "wrap-up"];
const LOCALES: readonly Locale[] = ["zh-CN", "en"];
const SUFFIX: Record<Locale, string> = { "zh-CN": "zh", en: "en" };

/** 全部内置 Skill（两种语言各四个）在这个根目录下的样子。不碰磁盘。 */
export function builtinSkills(skillsRoot: string): BuiltinSkill[] {
  return LOCALES.flatMap((locale) =>
    IDS.map((id) => {
      const text = TEXT[locale][id];
      const name = `${PREFIX}-${id}-${SUFFIX[locale]}`;
      const template = text.template === null ? undefined : docScaffold(locale).files.find((file) => file.section === text.template);
      // 模板原样附在后面：用四个反引号围起来，模板自己的代码块（三个反引号）不会提前把它关上。
      const appendix = template === undefined ? "" : `\n${text.templateHeading}\n\n\`\`\`\`markdown\n${template.content.trimEnd()}\n\`\`\`\`\n`;
      return {
        id: `builtin:${name}`,
        locale,
        name,
        description: text.description,
        dir: join(skillsRoot, name),
        // 说明用带引号的写法（JSON 的字符串也是合法的 YAML）：英文说明里有「冒号 + 空格」，不加引号头部就不是合法的 YAML。
        content: `---\nname: ${name}\ndescription: ${JSON.stringify(text.description)}\n---\n\n${text.body}${appendix}`,
      };
    }),
  );
}

/**
 * 目录里的标记文件：这个目录是 SuDuo 写出来的内置 Skill。内置的和用户装的 Skill 在同一个根目录下，只按名字认会认错——
 * 早先装的同名 Skill、大小写不敏感的文件系统上只差大小写的目录（`SUDUO-PLAYBOOK-…`）都会被当成自己的而覆盖。
 * 所以只有带标记的目录才会被改写、才算内置的；不带标记的是用户的东西，一个字节都不动。
 */
const MARKER = ".suduo-builtin";

/** 这个目录是不是 SuDuo 自己写出来的内置 Skill。 */
export function ownsBuiltinDir(dir: string): boolean {
  return existsSync(join(dir, MARKER));
}

/**
 * 把内置 Skill 写到根目录下的保留目录里：没有就建（带上标记），是自己写的而内容和这一版不一样就改写。目录已经在、
 * 却不带标记的不动。返回被别的东西占着、没写成的名字。
 */
export function ensureBuiltinSkills(skillsRoot: string): string[] {
  const taken: string[] = [];
  for (const skill of builtinSkills(skillsRoot)) {
    const file = join(skill.dir, "SKILL.md");
    if (existsSync(skill.dir) && !ownsBuiltinDir(skill.dir)) {
      // 空目录（上一次建到一半）可以接着用；里面有东西的是别人的。
      if (readdirSync(skill.dir).length > 0) {
        taken.push(skill.name);
        continue;
      }
    }
    if (ownsBuiltinDir(skill.dir) && existsSync(file) && readFileSync(file, "utf8") === skill.content) continue;
    mkdirSync(skill.dir, { recursive: true });
    writeFileSync(join(skill.dir, MARKER), "SuDuo built-in workflow skill. Managed by SuDuo; edits are overwritten.\n", "utf8");
    writeFileSync(file, skill.content, "utf8");
  }
  return taken;
}

const RESERVED: ReadonlySet<string> = new Set(LOCALES.flatMap((locale) => IDS.map((id) => `${PREFIX}-${id}-${SUFFIX[locale]}`)));

/** 是不是内置 Skill 的保留目录名：安装 Skill 时避开（同名的换个后缀），免得之后被内置的那份覆盖。 */
export function isBuiltinSkillName(name: string): boolean {
  return RESERVED.has(name);
}
