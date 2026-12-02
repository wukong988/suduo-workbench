import type { JsonValue } from "@suduo/client-contracts";

/**
 * 消息里引用讨论房间的句柄（讨论与会话互通 S2，技术设计 6.1）：
 * - `suduo://room/<房间 UUID>`：讨论最近消息
 * - `suduo://room/<房间 UUID>/thread/<根消息 UUID>`：一个话题
 * - `suduo://room/<房间 UUID>/message/<消息 UUID>`：单条消息
 *
 * 输入框 @ 讨论时插入 `[讨论 · 房间名 · 话题开头](句柄)`；Agent 按句柄调 `suduo_room_read` 读取。
 */
export type RoomHandle =
  | { kind: "room"; roomId: string; uri: string }
  | { kind: "thread"; roomId: string; threadRootId: string; uri: string }
  | { kind: "message"; roomId: string; messageId: string; uri: string };

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** 整串匹配（工具参数 `handle` 校验用）。 */
const EXACT_HANDLE = new RegExp(`^suduo:\\/\\/room\\/(${UUID})(?:\\/(thread|message)\\/(${UUID}))?$`, "iu");
/** 文本内提取：房间句柄后面不能紧跟 `/` 或十六进制字符，免得把坏掉的 `/thread/not-uuid` 误认成房间句柄。 */
const INLINE_HANDLE = new RegExp(
  `suduo:\\/\\/room\\/(${UUID})(?:\\/(thread|message)\\/(${UUID})(?![0-9a-f/])|(?![0-9a-f/]))`,
  "giu",
);

function buildHandle(roomIdRaw: string, subKindRaw: string | undefined, targetIdRaw: string | undefined): RoomHandle {
  const roomId = roomIdRaw.toLowerCase();
  if (subKindRaw === undefined || targetIdRaw === undefined) {
    return { kind: "room", roomId, uri: `suduo://room/${roomId}` };
  }
  const subKind = subKindRaw.toLowerCase();
  const targetId = targetIdRaw.toLowerCase();
  if (subKind === "thread") {
    return { kind: "thread", roomId, threadRootId: targetId, uri: `suduo://room/${roomId}/thread/${targetId}` };
  }
  return { kind: "message", roomId, messageId: targetId, uri: `suduo://room/${roomId}/message/${targetId}` };
}

/** 解析单个讨论句柄字符串（不分大小写，统一转小写）；格式不对返回 null。 */
export function parseRoomHandle(input: string): RoomHandle | null {
  const match = EXACT_HANDLE.exec(input.trim());
  if (match === null) return null;
  return buildHandle(match[1]!, match[2], match[3]);
}

/** 消息内容（文字段）里引用的讨论句柄，不分大小写、去重、按出现顺序。 */
export function roomHandles(content: readonly unknown[]): RoomHandle[] {
  const handles = new Map<string, RoomHandle>();
  for (const part of content) {
    if (part === null || typeof part !== "object") continue;
    const item = part as Record<string, JsonValue>;
    if (item["type"] !== "text" || typeof item["text"] !== "string") continue;
    for (const match of item["text"].matchAll(INLINE_HANDLE)) {
      const parsed = buildHandle(match[1]!, match[2], match[3]);
      if (!handles.has(parsed.uri)) handles.set(parsed.uri, parsed);
    }
  }
  return [...handles.values()];
}
