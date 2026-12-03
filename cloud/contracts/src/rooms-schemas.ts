import { SHARED_ITEM_TITLE_MAX } from "./ai-collab.js";
import {
  CHANGE_PROPOSAL_DECISIONS,
  CHANGE_PROPOSAL_MAX_FIELDS,
  CHANGE_PROPOSAL_OPERATIONS,
  CHANGE_PROPOSAL_TEXT_MAX,
} from "./change-proposals.js";
import { EXTERNAL_TOKEN_PATTERN } from "./external-boards.js";
import {
  AGENT_KIND_PATTERN,
  AGENT_RUN_STATUSES,
  AGENT_SHARE_DURATIONS,
  ROOM_LIST_TARGETS,
  ROOM_SHARE_CARD_KINDS,
  ROOM_SHARE_CARD_SESSION_LABEL_MAX,
} from "./rooms.js";

/**
 * 项目聊天房间与共享 Agent 的请求 JSON Schema（远程需求服务的 Fastify 校验用）。
 * 与 `rooms.ts` 的请求类型一一对应；服务端 ajv 开启了类型强转（查询串里的数字可直接用）。
 */

const uuid = { type: "string", format: "uuid" } as const;
/** 消息里的 @（发消息、分享卡片的附言共用）。 */
const mentionsSchema = {
  type: "array",
  maxItems: 50,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["kind"],
    properties: {
      kind: { type: "string", enum: ["user", "agent", "session", "all"] },
      id: uuid,
    },
  },
} as const;
const seq = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
/** 执行过程（`EventEnvelope[]`）：服务端不解析，只原样存取。 */
const runEvents = { type: "array", maxItems: 20_000 } as const;
/**
 * 任务进度 / 原因的 code 与参数（中英双语技术设计 §4.3）。只限长度、不限取值：
 * 新版本客户端加的 code，老云端照样收下转发，前端认不出就显示兜底文字（ADR-0004：不为此拒收）。
 */
const runTextCode = { type: "string", minLength: 1, maxLength: 64 } as const;
const runTextParams = {
  type: "object",
  maxProperties: 16,
  // 用类型数组而不是 anyOf：Fastify 的 ajv 开着 coerceTypes，anyOf 会在第一个分支把数字强转成字符串
  //（{ read: 6 } 存成 { read: "6" }）；类型数组只在哪个都不符时才转换，数字与字符串都原样保留。maxLength 只作用于字符串。
  additionalProperties: { type: ["string", "number"], maxLength: 2_000 },
} as const;

export const ROOM_MESSAGE_PAGE_DEFAULT_LIMIT = 50;
export const ROOM_MESSAGE_PAGE_MAX_LIMIT = 200;
export const ROOM_MESSAGE_SEARCH_DEFAULT_LIMIT = 20;
export const ROOM_MESSAGE_SEARCH_MAX_LIMIT = 50;
/** 单条消息正文上限（与数据库约束一致）。 */
export const ROOM_MESSAGE_BODY_MAX_LENGTH = 100_000;

/** 外部系统的标识（行 id、字段 id）。 */
const externalId = { type: "string", pattern: EXTERNAL_TOKEN_PATTERN } as const;

/**
 * 改动提案的一个字段（X6）。`value` 不写类型：Agent 给的取值原样存（字符串、数字、布尔、数组、对象都行），写入时再按字段类型转换；
 * 不写类型也避开了 ajv 的类型强转。整条提案的大小（32KB）由服务端按序列化后的字节数判断。
 */
const changeProposalField = {
  type: "object",
  additionalProperties: false,
  required: ["fieldId", "name", "mode", "value", "text"],
  properties: {
    fieldId: { type: ["string", "null"], pattern: EXTERNAL_TOKEN_PATTERN },
    name: { type: "string", minLength: 1, maxLength: 200 },
    mode: { type: "string", enum: ["set", "append"] },
    value: {},
    text: { type: "string", maxLength: CHANGE_PROPOSAL_TEXT_MAX },
  },
} as const;

export const REQUIREMENTS_V2_ROOM_SCHEMAS = {
  createRequirementRoom: {
    type: "object",
    additionalProperties: false,
    properties: {
      name: { type: "string", minLength: 1, maxLength: 120 },
      memberIds: { type: "array", maxItems: 200, items: uuid },
    },
  },
  /** 外部条目上建讨论：与需求房间同一形状（需求看板接入 Lark X5）。 */
  createExternalItemRoom: {
    type: "object",
    additionalProperties: false,
    properties: {
      name: { type: "string", minLength: 1, maxLength: 120 },
      memberIds: { type: "array", maxItems: 200, items: uuid },
    },
  },
  /** 项目房间列表：缺省 requirement（与外部看板之前一致，老客户端不带这个参数）。 */
  listProjectRooms: {
    type: "object",
    additionalProperties: false,
    properties: {
      targets: { type: "string", enum: ROOM_LIST_TARGETS },
    },
  },
  updateRoom: {
    type: "object",
    additionalProperties: false,
    anyOf: [{ required: ["name"] }, { required: ["archived"] }],
    properties: {
      name: { type: "string", minLength: 1, maxLength: 120 },
      archived: { type: "boolean" },
    },
  },
  addRoomMembers: {
    type: "object",
    additionalProperties: false,
    properties: {
      userIds: { type: "array", maxItems: 200, items: uuid },
    },
  },
  markRoomRead: {
    type: "object",
    additionalProperties: false,
    required: ["upToSeq"],
    properties: {
      upToSeq: seq,
    },
  },
  listRoomMessages: {
    type: "object",
    additionalProperties: false,
    properties: {
      after: seq,
      before: seq,
      threadRootId: uuid,
      limit: { type: "integer", minimum: 1, maximum: ROOM_MESSAGE_PAGE_MAX_LIMIT },
    },
  },
  searchRoomMessages: {
    type: "object",
    additionalProperties: false,
    required: ["q"],
    properties: {
      q: { type: "string", minLength: 1, maxLength: 200 },
      limit: { type: "integer", minimum: 1, maximum: ROOM_MESSAGE_SEARCH_MAX_LIMIT },
      before: seq,
    },
  },
  sendRoomMessage: {
    type: "object",
    additionalProperties: false,
    required: ["clientId", "body"],
    properties: {
      clientId: { type: "string", minLength: 1, maxLength: 120 },
      body: { type: "string", maxLength: ROOM_MESSAGE_BODY_MAX_LENGTH },
      mentions: mentionsSchema,
      // 用类型联合而不是 anyOf：ajv 类型强转会先把 null 转成空串。
      threadRootId: { type: ["string", "null"], format: "uuid" },
      fileIds: { type: "array", maxItems: 20, items: uuid },
    },
  },
  /** 讨论里发布会话分享卡片（讨论与会话互通 S3a）：内容的结构与大小由服务端按种类再查。 */
  publishRoomShareCard: {
    type: "object",
    additionalProperties: false,
    required: ["clientId", "body", "card"],
    properties: {
      clientId: { type: "string", minLength: 1, maxLength: 120 },
      body: { type: "string", maxLength: ROOM_MESSAGE_BODY_MAX_LENGTH },
      // 附言里的 @（人、共享 Agent、共享会话、所有人），规则同发消息。
      mentions: mentionsSchema,
      // 用类型联合而不是 anyOf：ajv 类型强转会先把 null 转成空串。
      threadRootId: { type: ["string", "null"], format: "uuid" },
      card: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "title", "content", "sessionLabel", "agentKind", "roundFrom", "roundTo"],
        properties: {
          kind: { type: "string", enum: ROOM_SHARE_CARD_KINDS },
          // 标题与会话名超长由服务端截断，这里只挡明显不对的（大于上限很多）。
          title: { type: "string", minLength: 1, maxLength: SHARED_ITEM_TITLE_MAX * 4 },
          content: { type: "object" },
          sessionLabel: { type: "string", minLength: 1, maxLength: ROOM_SHARE_CARD_SESSION_LABEL_MAX * 4 },
          agentKind: { type: "string", pattern: AGENT_KIND_PATTERN },
          roundFrom: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
          roundTo: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
        },
      },
    },
  },
  roomFileContentQuery: {
    type: "object",
    additionalProperties: false,
    properties: {
      disposition: { type: "string", enum: ["inline", "attachment"] },
    },
  },
  registerAgent: {
    type: "object",
    additionalProperties: false,
    required: ["deviceKey", "deviceName"],
    properties: {
      deviceKey: { type: "string", minLength: 1, maxLength: 120 },
      deviceName: { type: "string", minLength: 1, maxLength: 120 },
      kind: { type: "string", pattern: AGENT_KIND_PATTERN },
    },
  },
  agentHeartbeat: {
    type: "object",
    additionalProperties: false,
    required: ["browserActive"],
    properties: {
      browserActive: { type: "boolean" },
    },
  },
  openAgentShare: {
    type: "object",
    additionalProperties: false,
    required: ["agentId", "duration"],
    properties: {
      agentId: uuid,
      duration: { type: "string", enum: AGENT_SHARE_DURATIONS },
      expiresAt: { type: "string", format: "date-time" },
    },
  },
  openSessionShare: {
    type: "object",
    additionalProperties: false,
    required: ["agentId", "clientKey", "name", "listed", "duration"],
    properties: {
      agentId: uuid,
      clientKey: { type: "string", minLength: 1, maxLength: 64 },
      name: { type: "string", minLength: 1, maxLength: 120 },
      // 用类型联合而不是 anyOf：ajv 类型强转会先把 null 转成空串。
      requirementId: { type: ["string", "null"], format: "uuid" },
      listed: { type: "boolean" },
      duration: { type: "string", enum: AGENT_SHARE_DURATIONS },
      expiresAt: { type: "string", format: "date-time" },
    },
  },
  updateSessionShare: {
    type: "object",
    additionalProperties: false,
    anyOf: [{ required: ["name"] }, { required: ["duration"] }, { required: ["listed"] }],
    properties: {
      name: { type: "string", minLength: 1, maxLength: 120 },
      duration: { type: "string", enum: AGENT_SHARE_DURATIONS },
      expiresAt: { type: "string", format: "date-time" },
      listed: { type: "boolean" },
    },
  },
  closeSessionShare: {
    type: "object",
    additionalProperties: false,
    properties: {
      reason: { type: "string", enum: ["closed", "session_gone"] },
    },
  },
  createAgentShareRequest: {
    type: "object",
    additionalProperties: false,
    required: ["agentId"],
    properties: {
      agentId: uuid,
    },
  },
  resolveAgentShareRequest: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["accept", "ignore"] },
      duration: { type: "string", enum: AGENT_SHARE_DURATIONS },
      expiresAt: { type: "string", format: "date-time" },
    },
  },
  listAgentRuns: {
    type: "object",
    additionalProperties: false,
    properties: {
      agentId: uuid,
      status: { type: "string", enum: AGENT_RUN_STATUSES },
    },
  },
  agentRunProgress: {
    type: "object",
    additionalProperties: false,
    required: ["progress"],
    properties: {
      progress: { type: "string", maxLength: 2_000 },
      progressCode: runTextCode,
      progressParams: runTextParams,
      contextCode: runTextCode,
      contextParams: runTextParams,
      events: runEvents,
    },
  },
  completeAgentRun: {
    type: "object",
    additionalProperties: false,
    required: ["replyBody", "summary", "events"],
    properties: {
      replyBody: { type: "string", minLength: 1, maxLength: ROOM_MESSAGE_BODY_MAX_LENGTH },
      summary: { type: "string", maxLength: 2_000 },
      contextCode: runTextCode,
      contextParams: runTextParams,
      events: runEvents,
    },
  },
  /** 房间任务提出改动提案（X6）。 */
  createChangeProposal: {
    type: "object",
    additionalProperties: false,
    required: ["operation", "fields", "validated"],
    properties: {
      operation: { type: "string", enum: CHANGE_PROPOSAL_OPERATIONS },
      // 用类型联合而不是 anyOf：ajv 类型强转会先把 null 转成空串。
      recordId: { type: ["string", "null"], pattern: EXTERNAL_TOKEN_PATTERN },
      title: { type: "string", maxLength: 10_000 },
      fields: { type: "array", maxItems: CHANGE_PROPOSAL_MAX_FIELDS, items: changeProposalField },
      validated: { type: "boolean" },
    },
  },
  /** 追加一条决定（X6）。 */
  decideChangeProposal: {
    type: "object",
    additionalProperties: false,
    required: ["decision"],
    properties: {
      decision: { type: "string", enum: CHANGE_PROPOSAL_DECISIONS },
      larkUser: {
        type: "object",
        additionalProperties: false,
        required: ["openId", "name"],
        properties: {
          openId: { type: "string", minLength: 1, maxLength: 128 },
          name: { type: "string", maxLength: 200 },
        },
      },
      result: {
        type: "object",
        additionalProperties: false,
        properties: {
          code: { type: "string", minLength: 1, maxLength: 64 },
          message: { type: "string", maxLength: 2_000 },
          field: { type: "string", maxLength: 200 },
          recordId: externalId,
        },
      },
    },
  },
  finishAgentRun: {
    type: "object",
    additionalProperties: false,
    required: ["status", "reason"],
    properties: {
      status: { type: "string", enum: ["failed", "stopped"] },
      reason: { type: "string", maxLength: 2_000 },
      reasonCode: runTextCode,
      reasonParams: runTextParams,
      contextCode: runTextCode,
      contextParams: runTextParams,
      events: runEvents,
    },
  },
} as const;
