import type { Locale, RuntimeToolOutputItem } from "@suduo/client-contracts";
import {
  formatExternalItemNumber,
  formatRequirementNumber,
  type ExternalSource,
  type RequirementDto,
  type UserSummaryDto,
} from "@suduo/cloud-contracts";
import { messagesFor } from "../../i18n/messages/index.js";
import { ApiError, IndeterminateOperationError, renderText } from "../api-error.js";

/**
 * 挂载目标的短代号（需求看板接入 Lark X4；技术设计 K4）：SuDuo 需求是「REQ-n」，外部看板的一行是来源前缀加编号（Lark 为「LK-n」）。
 * 本机文件夹、试做分支、工具文字、会话读取里的标签都用它，不再写死「REQ-」。
 */
export type TargetCodeInput = { kind: "requirement"; number: number } | { kind: "external"; source: ExternalSource; number: number };

export function formatTargetCode(target: TargetCodeInput): string {
  return target.kind === "requirement" ? formatRequirementNumber(target.number) : formatExternalItemNumber(target.source, target.number);
}

/** 单次工具结果的文本上限：代码模式下整串都会进模型上下文，太长就让模型翻页或看文件。 */
export const TOOL_TEXT_LIMIT = 12_000;

/**
 * 回包里的一项。`verbatim`：里面是用户数据（如项目记忆的正文），经 MCP 下发时不改写其中的工具名
 * （`mcpToolText` 只该动 SuDuo 自己的说明文字；用户数据被改写后再「读出、整理、写回」就会把改写的结果存进去）。
 */
export type ToolOutputItem = RuntimeToolOutputItem & { verbatim?: true };

/** 工具执行结果：成功与否 + 交回给模型的内容。 */
export interface ToolResult {
  success: boolean;
  contentItems: ToolOutputItem[];
}

/** 工具结果的文字。超过 `TOOL_TEXT_LIMIT` 的部分在回包时按会话语言截断（`limitToolResult`）。 */
export function textResult(text: string, success = true): ToolResult {
  return { success, contentItems: [{ type: "inputText", text }] };
}

/**
 * 回包前按会话语言截断超长的文字（「…（以下省略）」/「… (truncated)」）。所有工具结果都经过这里。运维工具的结果由执行器按
 * 自己的上限截过（团队运维账号 K20：结果总长 256 KB），传更大的 limit。
 */
export function limitToolResult(result: ToolResult, f: ToolFormat, limit: number = TOOL_TEXT_LIMIT): ToolResult {
  return {
    ...result,
    contentItems: result.contentItems.map((item) =>
      item.type === "inputText" ? { ...item, text: wellFormed(f.truncate(item.text, limit)) } : item,
    ),
  };
}

/** 只有一半的代理对（截取时把一个字切开留下的）。 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu;

/**
 * 交给 Agent 的文字里不留半个代理对：文档、评论等用户内容被按位置截取时可能把一个表情切成两半，下游按 JSON 解析或转成
 * UTF-8 时会报错或变成乱码。换成替换符（U+FFFD）。
 */
export function wellFormed(text: string): string {
  return text.replace(LONE_SURROGATE, "\uFFFD");
}

/** 整段是用户数据的文字结果：原样交回，不改写里面的工具名。 */
export function verbatimResult(text: string, success = true): ToolResult {
  return { success, contentItems: [{ type: "inputText", text, verbatim: true }] };
}

export function failure(text: string): ToolResult {
  return textResult(text, false);
}

/** 需求状态名，按会话的语言（`locale` 必填，免得漏传时悄悄退回中文）。 */
export function statusLabel(status: RequirementDto["status"], locale: Locale): string {
  const labels: Readonly<Record<string, string>> = messagesFor(locale).common.requirementStatus;
  return labels[status] ?? status;
}

/** 本机时区的「2026-09-30 14:32」。 */
export function formatTime(value: string | number): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value);
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes}B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)}KB`;
  }
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

/**
 * 按会话语言绑定的工具文字辅助（中英双语 S7）：给 Codex 的工具回包、需求卡、房间开场一律用它，
 * `locale` 取会话的语言（`ToolSessionContext.locale` / 开场函数的 `input.locale`）。
 */
export function toolFormat(locale: Locale) {
  const t = messagesFor(locale);
  const text = t.toolText;
  const reason = (error: unknown): string => {
    if (error instanceof ApiError) {
      if (error.statusCode === 401 || error.code === "AUTH_REQUIRED" || error.code === "AUTH_INVALID") {
        return text.reason.notSignedIn;
      }
      // 项目成员与角色（ADR-0024）：管理类操作对成员 403。「已不在这个项目里」由工具服务失败后问一次项目判断（非成员云端一律回不存在）。
      if (error.code === "PROJECT_ADMIN_REQUIRED") {
        return text.reason.adminRequired;
      }
      if (error.statusCode === 404) {
        return text.reason.notFound;
      }
      if (error.statusCode === 503) {
        return text.reason.unreachable(error.render(t));
      }
      return error.render(t);
    }
    if (error instanceof IndeterminateOperationError) {
      return renderText(error.text, t);
    }
    if (error instanceof Error) {
      return error.message;
    }
    return String(error);
  };
  return {
    locale,
    /** 本机服务字典（工具文字之外的条目，如需求状态名）。 */
    t,
    /** 截到 `limit` 个位置；切点落在一个字（代理对）中间时少取一位，不留半个。 */
    truncate: (value: string, limit: number): string => {
      if (value.length <= limit) return value;
      const end = limit > 0 && (value.charCodeAt(limit - 1) & 0xfc00) === 0xd800 ? limit - 1 : limit;
      return value.slice(0, end) + text.truncatedSuffix;
    },
    /** 三态里的「查不到」：`what` 由调用方按同一语言给出。 */
    unavailable: (what: string, error: unknown): ToolResult => failure(text.unavailable(what, reason(error))),
    reasonOf: reason,
    requirementLabel: (requirement: Pick<RequirementDto, "number" | "title">): string =>
      text.requirementLabel(formatRequirementNumber(requirement.number), requirement.title),
    /** 「LK-12「标题」」（任意挂载目标的短代号 + 标题）。 */
    targetLabel: (code: string, title: string): string => text.requirementLabel(code, title),
    statusLabel: (status: RequirementDto["status"]): string => statusLabel(status, locale),
    /** 优先级名；无优先级（或旧版需求服务没给）时为「无」。 */
    priorityLabel: (priority: RequirementDto["priority"]): string =>
      priority === null || priority === undefined ? text.noPriority : t.common.requirementPriority[priority],
    userName: (user: UserSummaryDto | null | undefined): string => user?.displayName ?? text.unassigned,
    evidenceNote: text.evidenceNote,
  };
}

export type ToolFormat = ReturnType<typeof toolFormat>;
