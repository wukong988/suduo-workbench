import { randomUUID } from "node:crypto";
import {
  CHANGE_PROPOSAL_PAYLOAD_MAX_BYTES,
  CHANGE_PROPOSAL_TEXT_MAX,
  changeProposalAppliedFallback,
  type ChangeProposalDto,
  type ChangeProposalFieldDto,
  type ChangeProposalResultDto,
  type CreateChangeProposalRequest,
  type DecideChangeProposalRequest,
  type ExternalUserDto,
  type ListChangeProposalsResponse,
  type RoomMessageSystemContent,
} from "@suduo/cloud-contracts";
import { insertAuditLog } from "../../infrastructure/audit-log.js";
import type { Database, QueryExecutor } from "../../infrastructure/database.js";
import type { ChangeProposalRepository, ProposalRecord } from "../../infrastructure/rooms/change-proposal-repository.js";
import type { MessageRepository } from "../../infrastructure/rooms/message-repository.js";
import type { RoomRepository } from "../../infrastructure/rooms/room-repository.js";
import { requiredRow } from "../../infrastructure/rooms/sql.js";
import { clean } from "../ai-collab-service.js";
import { ApplicationError, notFound } from "../errors.js";
import { roomEvent, type WithEvents } from "./events.js";

/** 写库后推送要用的：提案所属项目与外部条目（`external_item.changed {what: proposals}`）。 */
export interface ProposalOutcome {
  proposal: ChangeProposalDto;
  projectId: string;
}

/** 字段名、Lark 账号名字、标题的上限（字符）。 */
const NAME_MAX = 200;
/** 失败说明、原因 code 的上限（字符）。 */
const MESSAGE_MAX = 2_000;
const CODE_MAX = 64;

/**
 * 讨论里的改动提案（需求看板接入 Lark X6；需求 4.8、R11、R12、R18；技术设计 4.4 / K7；ADR-0022）：
 * - 提出：只有这次任务的 Agent 所有者（本机在房间任务里调用，同任务回写的授权，不符为 404）；任务不在外部讨论里为 400；
 * - 决定：讨论里任何人都能追加（确认写入 / 不用了 / 写入失败），从不按当前状态拒绝；显示状态由记录推出；
 *   确认写入另在提案所在的话题里发一条系统消息「X 确认写入了 Lark · 字段」（每条 applied 一条）。
 * 一致性（ADR-0004 / K7）：不加锁、不按状态拒绝。拿掉锁最坏是同一字段被追加两次、同一行被删两次（第二次失败、无害），
 * 人能在 Lark 里自己恢复；推送让别人很快看到结果，减少重复。字符串写库前去掉 NUL、换掉孤立的代理字符；超长截断，结构不对才报参数错。
 */
export class ChangeProposalService {
  constructor(
    private readonly database: Database,
    private readonly rooms: RoomRepository,
    private readonly messages: MessageRepository,
    private readonly proposals: ChangeProposalRepository,
  ) {}

  async create(actorId: string, runId: string, raw: CreateChangeProposalRequest): Promise<WithEvents<ProposalOutcome>> {
    const operation = raw.operation;
    const recordId = operation === "create" ? null : (raw.recordId ?? null);
    if (operation !== "create" && (recordId === null || recordId === "")) invalid("recordId");
    const fields = operation === "delete" ? [] : raw.fields.map(cleanField);
    if (operation !== "delete" && fields.length === 0) invalid("fields");
    // 同一个字段只能出现一次（本机按字段名拼要写的内容，重名会互相覆盖、卡片也分不清）。
    if (new Set(fields.map((field) => field.name)).size !== fields.length) invalid("fields.name");
    const sizeBytes = Buffer.byteLength(JSON.stringify(fields), "utf8");
    if (sizeBytes > CHANGE_PROPOSAL_PAYLOAD_MAX_BYTES) {
      throw new ApplicationError(
        400,
        "VALIDATION_ERROR",
        `Change proposal is ${String(sizeBytes)} bytes; the limit is ${String(CHANGE_PROPOSAL_PAYLOAD_MAX_BYTES)} bytes`,
        { field: "fields", sizeBytes, limit: CHANGE_PROPOSAL_PAYLOAD_MAX_BYTES },
      );
    }
    const title = clip(clean(raw.title ?? "").replace(/\s+/gu, " ").trim(), NAME_MAX);
    const id = randomUUID();
    let projectId: string;
    try {
      projectId = await this.database.transaction(async (client) => {
        const context = await this.proposals.runContext(client, runId);
        if (context === null || context.ownerId !== actorId) throw notFound("Agent run");
        if (context.roomKind !== "external" || context.externalItemId === null) {
          throw new ApplicationError(400, "VALIDATION_ERROR", "Change proposals are only for discussions on an external board row", { field: "runId" });
        }
        await this.proposals.insert(client, {
          id,
          roomId: context.roomId,
          runId,
          externalItemId: context.externalItemId,
          agentId: context.agentId,
          operation,
          recordId,
          title,
          fields,
          validated: raw.validated,
        });
        const created = requiredRow((await this.proposals.find(id, client)) ?? undefined).proposal;
        await insertAuditLog(client, {
          actorId,
          projectId: context.projectId,
          requirementId: null,
          externalItemId: context.externalItemId,
          resourceType: "change_proposal",
          resourceId: id,
          action: "change_proposal.created",
          before: null,
          after: {
            proposalId: id,
            roomId: context.roomId,
            runId,
            operation,
            recordId,
            title,
            fields: fields.map((field) => field.name),
            validated: raw.validated,
            agent: { kind: created.agent.kind, ownerName: created.agent.owner.displayName, deviceName: created.agent.deviceName },
          },
        });
        return context.projectId;
      });
    } catch (error) {
      // 库里的大小兜底（jsonb 会把数字等展开，序列化后没超 32KB 的也可能超）：同样按参数错说明，不报 500。
      if (isConstraintViolation(error, "room_change_proposals_payload_size")) {
        throw new ApplicationError(400, "VALIDATION_ERROR", `Change proposal is too large; the limit is ${String(CHANGE_PROPOSAL_PAYLOAD_MAX_BYTES)} bytes`, {
          field: "fields",
          limit: CHANGE_PROPOSAL_PAYLOAD_MAX_BYTES,
        });
      }
      throw error;
    }
    const proposal = await this.require(id);
    return { value: { proposal: proposal.proposal, projectId }, events: [roomEvent.changeProposal(projectId, proposal.proposal)] };
  }

  async list(roomId: string): Promise<ListChangeProposalsResponse> {
    await this.rooms.requireRef(roomId);
    return { items: await this.proposals.listByRoom(roomId) };
  }

  async get(id: string): Promise<ChangeProposalDto> {
    return (await this.require(id)).proposal;
  }

  /**
   * 追加一条决定（K7）：从不按当前状态拒绝——已写入之后的「不用了」照样记下（显示仍是已写入，界面告知），
   * 「不用了」「写入失败」之后照样可以再确认写入。确认写入在提案所在的话题里发系统消息（每条 applied 一条）。
   */
  async decide(actorId: string, id: string, raw: DecideChangeProposalRequest): Promise<WithEvents<ProposalOutcome>> {
    const larkUser = cleanLarkUser(raw.larkUser);
    const result = cleanResult(raw.result);
    const decisionId = randomUUID();
    const outcome = await this.database.transaction(async (client) => {
      const record = await this.proposals.find(id, client);
      if (record === null) throw notFound("Change proposal");
      const proposal = record.proposal;
      await this.proposals.insertDecision(client, { id: decisionId, proposalId: id, decision: raw.decision, decidedBy: actorId, larkUser, result });
      const fieldNames = proposal.fields.map((field) => field.name);
      await insertAuditLog(client, {
        actorId,
        projectId: record.projectId,
        requirementId: null,
        externalItemId: proposal.externalItemId,
        resourceType: "change_proposal",
        resourceId: id,
        action: `change_proposal.${raw.decision}`,
        before: null,
        after: {
          proposalId: id,
          roomId: proposal.roomId,
          decisionId,
          operation: proposal.operation,
          recordId: result?.recordId ?? proposal.recordId,
          title: proposal.title,
          fields: fieldNames,
          larkUser,
          result,
        },
      });
      if (raw.decision !== "applied") return { record, messageId: null };
      const messageId = await this.postApplied(client, record, actorId, larkUser, fieldNames);
      return { record, messageId };
    });
    const updated = await this.require(id);
    const events = [roomEvent.changeProposal(updated.projectId, updated.proposal)];
    if (outcome.messageId !== null) {
      const message = requiredRow((await this.messages.getById(outcome.messageId)) ?? undefined);
      events.unshift(roomEvent.message(updated.projectId, message));
    }
    return { value: { proposal: updated.proposal, projectId: updated.projectId }, events };
  }

  /** 讨论里的系统消息「X 确认写入了 Lark · 字段」：发在提出提案的那次任务所在的话题里，作者记为点按的人（类型为系统）。 */
  private async postApplied(
    client: QueryExecutor,
    record: ProposalRecord,
    actorId: string,
    larkUser: ExternalUserDto | null,
    fields: string[],
  ): Promise<string> {
    const proposal = record.proposal;
    await this.rooms.lock(client, proposal.roomId);
    const seq = await this.rooms.allocateSeq(client, proposal.roomId);
    const actorName = await this.proposals.userName(client, actorId);
    const system: RoomMessageSystemContent = {
      kind: "change_proposal_applied",
      params: {
        proposalId: proposal.id,
        actorName,
        larkUserName: larkUser?.name ?? "",
        operation: proposal.operation,
        fields: proposal.operation === "delete" ? [] : fields,
      },
    };
    const messageId = randomUUID();
    await this.messages.insert(client, {
      id: messageId,
      roomId: proposal.roomId,
      seq,
      clientId: null,
      authorKind: "system",
      authorId: actorId,
      agentId: null,
      body: changeProposalAppliedFallback(system.params),
      mentions: [],
      threadRootId: record.threadRootId,
      system,
    });
    return messageId;
  }

  private async require(id: string): Promise<ProposalRecord> {
    const record = await this.proposals.find(id);
    if (record === null) throw notFound("Change proposal");
    return record;
  }
}

/** 字段：名字去空白、截到 200；追加的取值必须是文字；给人看的文字截到上限。取值里的字符串一并清理。 */
function cleanField(field: ChangeProposalFieldDto): ChangeProposalFieldDto {
  const name = clip(clean(field.name).trim(), NAME_MAX);
  if (name === "") invalid("fields.name");
  if (field.mode === "append" && typeof field.value !== "string") invalid("fields.value");
  return {
    fieldId: field.fieldId === null || field.fieldId === "" ? null : field.fieldId,
    name,
    mode: field.mode,
    value: cleanDeep(field.value),
    text: clip(clean(field.text), CHANGE_PROPOSAL_TEXT_MAX),
  };
}

function cleanLarkUser(value: ExternalUserDto | undefined): ExternalUserDto | null {
  if (value === undefined) return null;
  const openId = clean(value.openId).trim();
  if (openId === "") return null;
  return { openId, name: clip(clean(value.name).trim(), NAME_MAX) };
}

function cleanResult(value: ChangeProposalResultDto | undefined): ChangeProposalResultDto | null {
  if (value === undefined) return null;
  const result: ChangeProposalResultDto = {};
  if (value.code !== undefined) result.code = clip(clean(value.code).trim(), CODE_MAX);
  if (value.message !== undefined) result.message = clip(clean(value.message), MESSAGE_MAX);
  if (value.field !== undefined) result.field = clip(clean(value.field).trim(), NAME_MAX);
  if (value.recordId !== undefined) result.recordId = value.recordId;
  return Object.keys(result).length === 0 ? null : result;
}

/** 取值里所有字符串（含对象的键）去掉 NUL、换掉孤立的代理字符（jsonb 不收）。 */
function cleanDeep(value: unknown): unknown {
  if (typeof value === "string") return clean(value);
  if (Array.isArray(value)) return value.map(cleanDeep);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [clean(key), cleanDeep(item)]));
}

/** 超长截断（按字符，不切开代理对），末尾加「…」，总长不超过 max。 */
function clip(value: string, max: number): string {
  const characters = Array.from(value);
  if (characters.length <= max) return value;
  return characters.slice(0, Math.max(0, max - 1)).join("") + "…";
}

function isConstraintViolation(error: unknown, constraint: string): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "23514" && (error as { constraint?: unknown }).constraint === constraint;
}

function invalid(field: string): never {
  throw new ApplicationError(400, "VALIDATION_ERROR", `Invalid ${field}`, { field });
}
