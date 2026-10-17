import type { SessionListItemDto } from "@suduo/client-contracts";
import type { RoomDto } from "@suduo/cloud-contracts";
import { useCallback, useSyncExternalStore } from "react";
import type { BoardSource } from "../lark/board/model.js";
import { useBoardSource } from "../lark/board/queries.js";

/**
 * 讨论、会话列表跟着当前看板（需求看板接入 Lark X5，需求 D3 / 4.10、R14）：SuDuo 看板下显示项目讨论与挂在 SuDuo 需求上的，
 * Lark 看板下显示项目讨论与挂在 Lark 行上的；没挂需求的会话、项目讨论两边都显示；可以切「全部」。
 * 「全部」是这个标签页里的个人选择（按项目、按列表各记各的），不写进地址；当前看板跟需求页的切换走（本机记住的那个）。
 * 侧栏的讨论未读不受影响：讨论一律按全部取（targets=all），两个看板都算。
 */
export type BoardScope = "board" | "all";

/** 讨论 / 会话属于哪个看板：both = 两边都显示（项目讨论、没挂需求的会话）。 */
export type BoardMembership = BoardSource | "both";

export function roomBoard(room: Pick<RoomDto, "kind">): BoardMembership {
  return room.kind === "external" ? "lark" : room.kind === "requirement" ? "suduo" : "both";
}

export function sessionBoard(item: Pick<SessionListItemDto, "requirement" | "externalItem">): BoardMembership {
  if (item.externalItem != null) return "lark";
  return item.requirement != null ? "suduo" : "both";
}

export function inBoard(membership: BoardMembership, board: BoardSource): boolean {
  return membership === "both" || membership === board;
}

const scopes = new Map<string, BoardScope>();
const listeners = new Set<() => void>();

function scopeKey(list: "rooms" | "sessions", projectId: string): string {
  return `${list}:${projectId}`;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 仅供测试复位。 */
export function resetBoardScopes(): void {
  scopes.clear();
  for (const listener of listeners) listener();
}

export interface BoardScopeState {
  /** 当前看板（没接 Lark 看板的项目一律是 SuDuo 看板）。 */
  board: BoardSource;
  scope: BoardScope;
  setScope(scope: BoardScope): void;
  /** 这一条在不在现在的筛选里。 */
  matches(membership: BoardMembership): boolean;
  /**
   * 要不要显示「当前看板 ｜ 全部」：项目接了 Lark 看板，或列表里有挂在 Lark 行上的（断开后它们仍在「全部」里，需求 4.11）。
   * 由调用方按列表内容再判断一次（见 `showScopeToggle`）。
   */
  larkAvailable: boolean;
}

/** 讨论或会话列表的看板筛选。projectId 为空串时（还没选项目）当作 SuDuo 看板、不筛。 */
export function useBoardScope(list: "rooms" | "sessions", projectId: string): BoardScopeState {
  const source = useBoardSource(projectId, undefined);
  const key = scopeKey(list, projectId);
  const scope = useSyncExternalStore(subscribe, () => scopes.get(key) ?? "board", () => "board" as BoardScope);
  const setScope = useCallback(
    (next: BoardScope) => {
      scopes.set(key, next);
      for (const listener of listeners) listener();
    },
    [key],
  );
  const board = source.source;
  const matches = useCallback((membership: BoardMembership) => scope === "all" || inBoard(membership, board), [board, scope]);
  return { board, scope, setScope, matches, larkAvailable: source.available };
}

/** 列表上要不要显示「当前看板 ｜ 全部」切换。 */
export function showScopeToggle(state: Pick<BoardScopeState, "larkAvailable">, memberships: readonly BoardMembership[]): boolean {
  return state.larkAvailable || memberships.some((membership) => membership === "lark");
}
