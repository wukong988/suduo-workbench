/**
 * 「需要我」汇总与网页推送（Web Push）的契约（手机端适配技术设计第七节 7.1 / 7.2）。
 */

export const ATTENTION_ITEM_KINDS = [
  "approval",
  "failed_turn",
  "delegation_verdict",
  "review",
  "room_mention",
  "change_proposal",
] as const;

export type AttentionItemKind = (typeof ATTENTION_ITEM_KINDS)[number];

/** 列表卡片上允许直接执行的操作（需求 R12）：低风险审批为 "approve"，其余进详情处理（null）。 */
export type AttentionDirectAction = "approve" | null;

export interface AttentionItemDto {
  /** 稳定标识，用于去重与消失跟踪。 */
  id: string;
  kind: AttentionItemKind;
  title: string;
  summary: string;
  /** 深链地址：会话 `/sessions/:id`、房间 `/p/:pid/rooms/:roomId?message=:id` 等。 */
  url: string;
  /** 出现时间（毫秒时间戳）。 */
  createdAt: number;
  sessionId?: string;
  roomId?: string;
  /** 审批项对应的本机审批 ID（卡片直接批准 / 拒绝时使用）。 */
  approvalId?: string;
  directAction: AttentionDirectAction;
}

export interface AttentionResponse {
  items: AttentionItemDto[];
  count: number;
}

/** 推送事件开关的 7 个键名（需求 7.2）。 */
export const PUSH_EVENT_KEYS = [
  "approval",
  "failed_turn",
  "delegation_verdict",
  "review",
  "room_mention",
  "change_proposal",
  "session_completed",
] as const;

export type PushEventKey = (typeof PUSH_EVENT_KEYS)[number];

export type PushEventPreferences = Record<PushEventKey, boolean>;

/** 推送事件默认开关（需求 7.2：前 6 项开，会话正常结束默认关）。 */
export const DEFAULT_PUSH_EVENT_PREFERENCES: Readonly<PushEventPreferences> = {
  approval: true,
  failed_turn: true,
  delegation_verdict: true,
  review: true,
  room_mention: true,
  change_proposal: true,
  session_completed: false,
};

export interface PushPreferences {
  events: PushEventPreferences;
  /** 锁屏隐私：只提示「有 1 件事需要你」，不显示具体内容。 */
  hideContent: boolean;
}

export interface PushVapidPublicKeyResponse {
  /** 未压缩 P-256 公钥（base64url）。 */
  publicKey: string;
}

export interface PushSubscriptionKeys {
  /** 浏览器订阅公钥（未压缩 P-256，base64url）。 */
  p256dh: string;
  /** 浏览器订阅认证密钥（16 字节，base64url）。 */
  auth: string;
}

export interface UpsertPushSubscriptionRequest {
  endpoint: string;
  keys: PushSubscriptionKeys;
  prefs?: {
    events?: Partial<PushEventPreferences>;
    hideContent?: boolean;
  };
}

export interface PushSubscriptionResponse {
  deviceId: string;
  endpoint: string;
  prefs: PushPreferences;
  createdAt: string;
  lastSuccessAt: string | null;
}

export interface PushTestResponse {
  ok: true;
  statusCode: number;
}

/** 加密后交给浏览器的推送载荷（技术设计 7.2）。 */
export interface PushNotificationPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
  badge: number;
}

export type PushErrorCode =
  | "PUSH_REMOTE_DEVICE_ONLY"
  | "PUSH_NOT_SUBSCRIBED"
  | "PUSH_SEND_FAILED";
