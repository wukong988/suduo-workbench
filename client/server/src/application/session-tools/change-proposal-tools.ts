import {
  CHANGE_PROPOSAL_MAX_FIELDS,
  CHANGE_PROPOSAL_PAYLOAD_MAX_BYTES,
  CHANGE_PROPOSAL_TEXT_MAX,
  formatExternalItemNumber,
  type ChangeProposalDto,
  type ChangeProposalFieldDto,
  type ChangeProposalOperation,
  type CreateChangeProposalRequest,
} from "@suduo/cloud-contracts";
import { ApiError } from "../api-error.js";
import { LarkChangeInputError, type LarkChange, type LarkChangeExecutor } from "../lark/lark-change-executor.js";
import { larkCell } from "../../infrastructure/lark/lark-values.js";
import { failure, textResult, toolFormat, type ToolFormat, type ToolResult } from "./format.js";
import type { LarkTools } from "./lark-tools.js";
import type { ToolSessionContext } from "./requirement-tools.js";

/**
 * 讨论里的改动提案工具 `suduo_change_propose`（需求看板接入 Lark X6；需求 4.8、R11、R26；技术设计 4.4、K21；ADR-0022）：
 * 外部讨论的房间任务（所有者本机、只读档）里，Agent 给出「改哪一行、哪些字段、改成什么」，本机把它存成云端的改动提案；
 * 讨论里的人点「确认写入」时，由点按者本机以点按者本人的 Lark 身份执行。这个工具本身不写 Lark。
 *
 * 校验（输入校验，不是守卫）：所有者读得到这张表时，以所有者的身份核对字段存在、类型支持、取值能转换（改、删讨论所属的那一行时
 * 这一行在表里），不对就把说明交回 Agent；所有者读不到（没登录、没权限、连不上）时按字段名收下、标为「未校验」（K21），
 * 点按者预览时再核对。改别的行时只核对字段与取值、不读那一行（所有者的凭据只读「这一行」），也标为「未校验」。
 * 范围（ADR-0022 读的有限例外与「写只作用于接入的那张表」）：只给本项目现在接入的那张表提；讨论所属的那一行来自之前接的表、
 * 或不在本项目接过的表里时说明，不提。
 */

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const OPERATIONS: readonly ChangeProposalOperation[] = ["update", "create", "delete"];

export interface ChangeProposalToolsDependencies {
  lark: Pick<LarkTools, "unavailable" | "inRoomScope" | "config" | "problemText">;
  executor: Pick<LarkChangeExecutor, "check">;
  remote: { createChangeProposal(runId: string, input: CreateChangeProposalRequest): Promise<ChangeProposalDto> };
  log?: (line: Record<string, unknown>) => void;
}

class ProposalFailure extends Error {
  constructor(readonly result: ToolResult) {
    super("proposal failure");
  }
}

export class ChangeProposalTools {
  constructor(private readonly deps: ChangeProposalToolsDependencies) {}

  async propose(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    const text = f.t.larkTools.reply.proposal;
    try {
      const room = ctx.room;
      if (room === undefined || ctx.external === undefined) return failure(text.notRoom);
      const external = ctx.external;
      if (external === null) return failure(f.t.larkTools.reply.room.targetUnknown);
      const runId = room.runId ?? null;
      if (runId === null) return failure(text.noRun);

      const operation = parseOperation(args["operation"], f);
      const recordId = operation === "create" ? null : parseRecordId(args["record_id"], external.recordId, f);
      const raw = operation === "delete" ? {} : parseFields(args["fields"], f);

      // 范围：只给本项目现在接入的那张表提（讨论所属那一行的表）。
      const board = await this.deps.lark.config(ctx.remoteProjectId).catch((error: unknown) => {
        throw new ProposalFailure(failure(f.t.larkTools.reply.boardUnavailable(f.reasonOf(error))));
      });
      if (!(await this.deps.lark.inRoomScope(ctx.remoteProjectId, external.baseToken, external.tableId)) || board === null) {
        return failure(text.outOfScope);
      }
      if (board.baseToken !== external.baseToken || board.tableId !== external.tableId) return failure(text.oldTable);

      const change: LarkChange = { operation, baseToken: board.baseToken, tableId: board.tableId, recordId, fields: raw };
      // 所有者的凭据只读讨论所属的「这一行」（ADR-0022 读的有限例外）：改别的行时只核对字段与取值、不读那一行，提案标为未校验，
      // 由点按者预览时以自己的身份核对那一行（X6 复核 M2）。
      const otherRow = recordId !== null && recordId !== external.recordId;
      const checked = await this.validate(ctx, change, f, otherRow);
      const fields = checked?.fields ?? Object.entries(raw).map(([name, value]) => unvalidatedField(name, value));
      const title = otherRow ? "" : (checked?.title ?? (recordId !== null ? external.title : ""));
      const sizeBytes = Buffer.byteLength(JSON.stringify(fields), "utf8");
      if (sizeBytes > CHANGE_PROPOSAL_PAYLOAD_MAX_BYTES) return failure(text.tooLarge(Math.round(CHANGE_PROPOSAL_PAYLOAD_MAX_BYTES / 1024)));

      let created: ChangeProposalDto;
      try {
        created = await this.deps.remote.createChangeProposal(runId, { operation, recordId, title, fields, validated: checked !== null && !otherRow });
      } catch (error) {
        this.log({ event: "suduo.change_proposal.save_failed", sessionId: ctx.sessionId, reason: error instanceof ApiError ? error.code : error instanceof Error ? error.name : "unknown" });
        return failure(text.saveFailed(f.reasonOf(error)));
      }
      this.log({ event: "suduo.change_proposal.created", sessionId: ctx.sessionId, proposalId: created.id, operation, validated: created.validated });
      const target = targetLabel(external, recordId, title, f);
      const summary = [text.operations[operation], ...fields.map((field) => (field.mode === "append" ? text.fieldAppend(field.name) : field.name))].join(" · ");
      return textResult([text.created(target, summary), ...(created.validated ? [] : [otherRow ? text.otherRow : text.unvalidated])].join("\n"));
    } catch (error) {
      if (error instanceof ProposalFailure) return error.result;
      return failure(text.saveFailed(f.reasonOf(error)));
    }
  }

  /**
   * 以所有者的身份核对（K21）：读得到就核对字段、类型、取值（不对交回说明），记下字段 id；读不到（没登录、没权限、连不上）返回 null，
   * 按字段名收下、标为未校验。
   */
  private async validate(
    ctx: ToolSessionContext,
    change: LarkChange,
    f: ToolFormat,
    otherRow: boolean,
  ): Promise<{ fields: ChangeProposalFieldDto[]; title: string } | null> {
    if (this.deps.lark.unavailable(f, ctx) !== null) return null;
    let checked: Awaited<ReturnType<LarkChangeExecutor["check"]>>;
    try {
      checked = await this.deps.executor.check(change, { skipRow: otherRow });
    } catch (error) {
      if (error instanceof LarkChangeInputError) throw new ProposalFailure(failure(this.deps.lark.problemText(error.problem, f)));
      this.log({ event: "suduo.change_proposal.unvalidated", sessionId: ctx.sessionId, reason: error instanceof Error ? error.name : "unknown" });
      return null;
    }
    const fields = checked.intents.map(({ field, intent }): ChangeProposalFieldDto => {
      const value = change.fields[field.name];
      return intent.kind === "append"
        ? { fieldId: field.id, name: field.name, mode: "append", value: intent.text, text: clip(intent.text) }
        : { fieldId: field.id, name: field.name, mode: "set", value: value ?? null, text: clip(intent.text) };
    });
    const primary = checked.fields.find((field) => field.isPrimary);
    let title = "";
    if (primary !== undefined) {
      if (change.operation === "create") {
        const entry = checked.intents.find((candidate) => candidate.field.id === primary.id);
        title = entry === undefined ? "" : entry.intent.text;
      } else if (checked.row !== null) {
        title = larkCell(checked.row.fields[primary.name], primary)?.text ?? "";
      }
    }
    return { fields, title };
  }

  private log(line: Record<string, unknown>): void {
    this.deps.log?.(line);
  }
}

function parseOperation(value: unknown, f: ToolFormat): ChangeProposalOperation {
  if (typeof value === "string" && (OPERATIONS as readonly string[]).includes(value)) return value as ChangeProposalOperation;
  throw new ProposalFailure(failure(f.t.larkTools.reply.proposal.operationInvalid));
}

/** 改、删的目标行：没给就是讨论所属的那一行。 */
function parseRecordId(value: unknown, fallback: string, f: ToolFormat): string {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string" || !ID_PATTERN.test(value)) throw new ProposalFailure(failure(f.t.larkTools.reply.recordIdInvalid(String(value))));
  return value;
}

/** 字段：字段名 → 新值或 {append}；至少一个、至多 50 个；追加要是一段文字。 */
function parseFields(value: unknown, f: ToolFormat): Record<string, unknown> {
  const reply = f.t.larkTools.reply;
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length === 0) {
    throw new ProposalFailure(failure(reply.fieldsRequired));
  }
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).length > CHANGE_PROPOSAL_MAX_FIELDS) throw new ProposalFailure(failure(reply.fieldsTooMany(CHANGE_PROPOSAL_MAX_FIELDS)));
  for (const [name, raw] of Object.entries(fields)) {
    if (name.trim() === "") throw new ProposalFailure(failure(reply.fieldsRequired));
    const append = appendOf(raw);
    if (append !== undefined && (typeof append !== "string" || append.trim() === "")) {
      throw new ProposalFailure(failure(reply.invalidValue(name, reply.expected.appendString)));
    }
  }
  return fields;
}

/** 追加（`{ "append": "…" }`，只有这一个键）：追加的那段；不是追加为 undefined。 */
function appendOf(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === "append" ? (value as { append: unknown }).append : undefined;
}

/** 未校验的字段：按字段名收下，取值原样；给人看的文字按原样拼。 */
function unvalidatedField(name: string, value: unknown): ChangeProposalFieldDto {
  const append = appendOf(value);
  if (typeof append === "string") return { fieldId: null, name, mode: "append", value: append, text: clip(append) };
  return { fieldId: null, name, mode: "set", value: value ?? null, text: clip(valueText(value)) };
}

function valueText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(", ");
  const link = (value as { link?: unknown }).link;
  if (typeof link === "string") return link;
  return JSON.stringify(value);
}

function clip(text: string): string {
  const characters = Array.from(text);
  return characters.length <= CHANGE_PROPOSAL_TEXT_MAX ? text : `${characters.slice(0, CHANGE_PROPOSAL_TEXT_MAX - 1).join("")}…`;
}

/** 交回 Agent 的目标行：「LK-12「注册流程简化」」；别的行写行 id，新建写「新的一行」。 */
function targetLabel(external: NonNullable<ToolSessionContext["external"]>, recordId: string | null, title: string, f: ToolFormat): string {
  if (recordId === null) return title === "" ? f.t.larkTools.reply.proposal.newRow : f.targetLabel("", title).trim();
  if (recordId === external.recordId) {
    const code = external.number === null ? "" : formatExternalItemNumber("lark", external.number);
    return f.targetLabel(code, title === "" ? external.title : title).trim();
  }
  return title === "" ? recordId : `${f.targetLabel("", title).trim()} · ${recordId}`;
}
