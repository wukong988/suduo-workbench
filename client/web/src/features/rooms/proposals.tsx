import { queryOptions, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { AgentRunSummaryDto, ChangeProposalDto, ListChangeProposalsResponse, RoomDto } from "@suduo/cloud-contracts";
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { api, ApiClientError } from "../../api/client.js";
import { reportFailure } from "../../feedback/report.js";
import { currentLocale } from "../../i18n/locale.js";
import { messagesFor } from "../../i18n/messages/index.js";
import { showMessage } from "../../ui/message.js";
import { invalidateLarkData, larkKeys } from "../lark/connection.js";
import { roomKeys } from "./keys.js";

/**
 * 讨论里的改动提案（需求看板接入 Lark X6；需求 4.8、11.2、11.3；技术设计 4.4、K7）的数据层：
 * - 列表按讨论取（只有外部讨论有），推送 `room.change_proposal` 直接写缓存，任务完成（`room.run` 带回答消息）时补上回答消息 id；
 * - 卡片挂在 Agent 的回答下（`replyMessageId`），回答出来之前挂在任务卡上；
 * - 确认写入在本机以你本人的 Lark 身份执行；你的 Lark 用不了时本机报 LARK_* 错误码、不记决定，卡片换成就地登录。
 * 决定只追加、谁点谁写（K7）：这里不按提案的当前状态拦任何操作，只把结果显示出来。
 */

const EMPTY: readonly ChangeProposalDto[] = [];

/** 这些错误要你自己登录 / 设置 Lark：卡片换成就地登录，不弹失败提示。 */
const SIGN_IN_CODES = new Set(["LARK_NOT_CONFIGURED", "LARK_NOT_LOGGED_IN", "LARK_NEEDS_RELOGIN", "LARK_APP_ERROR"]);

export function isLarkSignInError(cause: unknown): boolean {
  return cause instanceof ApiClientError && SIGN_IN_CODES.has(cause.code);
}

export function changeProposalsQuery(roomId: string) {
  return queryOptions({
    queryKey: roomKeys.proposals(roomId),
    queryFn: async ({ signal }): Promise<ListChangeProposalsResponse> => {
      try {
        return await api.listChangeProposals(roomId, { signal });
      } catch (cause) {
        // 还没有改动提案的云端（X6 之前）：当作没有提案。
        if (cause instanceof ApiClientError && cause.status === 404) return { items: [] };
        throw cause;
      }
    },
    staleTime: 30_000,
  });
}

/** 推送来的提案（新建或有了新决定）：写进这个讨论的提案列表。列表还没取过就不管（打开时会取）。 */
export function upsertProposal(queryClient: QueryClient, proposal: ChangeProposalDto): void {
  const key = roomKeys.proposals(proposal.roomId);
  const data = queryClient.getQueryData<ListChangeProposalsResponse>(key);
  if (data === undefined) return;
  const index = data.items.findIndex((item) => item.id === proposal.id);
  // 决定只追加：本机执行的回包可能比推送晚到，决定条数更少的是旧样子，不拿它盖新的。
  if (index !== -1 && data.items[index]!.decisions.length > proposal.decisions.length) return;
  const items = index === -1 ? [...data.items, proposal] : data.items.map((item, at) => (at === index ? { ...proposal, replyMessageId: proposal.replyMessageId ?? item.replyMessageId } : item));
  queryClient.setQueryData<ListChangeProposalsResponse>(key, { ...data, items });
}

/** 任务完成了（带回答消息）：这次任务的提案改挂到回答下面。 */
export function applyRunToProposals(queryClient: QueryClient, run: AgentRunSummaryDto): void {
  if (run.replyMessageId === null) return;
  const key = roomKeys.proposals(run.roomId);
  const data = queryClient.getQueryData<ListChangeProposalsResponse>(key);
  if (data === undefined || !data.items.some((item) => item.runId === run.id && item.replyMessageId !== run.replyMessageId)) return;
  queryClient.setQueryData<ListChangeProposalsResponse>(key, {
    ...data,
    items: data.items.map((item) => (item.runId === run.id ? { ...item, replyMessageId: run.replyMessageId } : item)),
  });
}

interface ProposalsContextValue {
  room: RoomDto;
  byReply: ReadonlyMap<string, readonly ChangeProposalDto[]>;
  byRun: ReadonlyMap<string, readonly ChangeProposalDto[]>;
}

const ProposalsContext = createContext<ProposalsContextValue | null>(null);

function group(items: readonly ChangeProposalDto[], key: (item: ChangeProposalDto) => string | null): Map<string, ChangeProposalDto[]> {
  const map = new Map<string, ChangeProposalDto[]>();
  for (const item of items) {
    const value = key(item);
    if (value === null) continue;
    const list = map.get(value);
    if (list === undefined) map.set(value, [item]);
    else list.push(item);
  }
  return map;
}

/** 讨论的提案（只有外部讨论取）：消息与任务卡按回答消息 / 任务找自己的那几张卡。 */
export function ChangeProposalsProvider({ room, children }: { room: RoomDto; children: ReactNode }) {
  const external = room.kind === "external";
  const query = useQuery({ ...changeProposalsQuery(room.id), enabled: external });
  const items = query.data?.items ?? EMPTY;
  const value = useMemo<ProposalsContextValue | null>(
    () => (external ? { room, byReply: group(items, (item) => item.replyMessageId), byRun: group(items, (item) => item.runId) } : null),
    [external, room, items],
  );
  return <ProposalsContext.Provider value={value}>{children}</ProposalsContext.Provider>;
}

/** 挂在这条回答下的提案（不是外部讨论、或不是回答时为空）。 */
export function useReplyProposals(messageId: string): { room: RoomDto | null; proposals: readonly ChangeProposalDto[] } {
  const context = useContext(ProposalsContext);
  return { room: context?.room ?? null, proposals: context?.byReply.get(messageId) ?? EMPTY };
}

/** 这次任务提出的提案。 */
export function useRunProposals(runId: string): { room: RoomDto | null; proposals: readonly ChangeProposalDto[] } {
  const context = useContext(ProposalsContext);
  return { room: context?.room ?? null, proposals: context?.byRun.get(runId) ?? EMPTY };
}

/** 以你本人的 Lark 身份读这一行的当前内容（展开时才取）。 */
export function proposalPreviewQuery(proposalId: string) {
  return queryOptions({
    queryKey: roomKeys.proposalPreview(proposalId),
    queryFn: () => api.previewChangeProposal(proposalId),
    staleTime: 15_000,
    retry: false,
  });
}

/**
 * 确认写入（以你本人的 Lark 身份）。写成了 / 失败都会作为一条决定回来，直接写缓存；没记到云端时如实提示，不要再点。
 * 你的 Lark 用不了时重取连接状态，卡片换成就地登录（不弹失败提示）。失败不自动重试，重试由人点。
 */
export function useApplyProposal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (proposal: ChangeProposalDto) => api.applyChangeProposal(proposal.id),
    onSuccess: (response, proposal) => {
      const text = messagesFor(currentLocale()).rooms.proposal;
      if (response.proposal !== null) upsertProposal(queryClient, response.proposal);
      else void queryClient.invalidateQueries({ queryKey: roomKeys.proposals(proposal.roomId) });
      void queryClient.invalidateQueries({ queryKey: roomKeys.proposalPreview(proposal.id) });
      // 写进了 Lark（或写过、结果说不准）：这一行的详情、看板、其他提案的预览都可能变了，整组重读（X7 复核 M3）。
      void invalidateLarkData(queryClient);
      if (response.outcome === "applied") {
        if (response.recorded) showMessage(text.appliedToast, "success");
        else showMessage(text.notRecorded, "warning");
      } else {
        showMessage(text.failedToast(response.message ?? text.failure.other), "warning");
      }
    },
    onError: (cause) => {
      if (isLarkSignInError(cause)) {
        void queryClient.invalidateQueries({ queryKey: larkKeys.connection });
        return;
      }
      reportFailure(cause, { surface: "action", title: messagesFor(currentLocale()).rooms.proposal.applyFailed });
    },
  });
}

/** 不用了：追加一条决定（已写入之后点也只是记下，K7）。 */
export function useDismissProposal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (proposal: ChangeProposalDto) => api.decideChangeProposal(proposal.id, { decision: "dismissed" }),
    onSuccess: (proposal) => upsertProposal(queryClient, proposal),
    onError: (cause) => reportFailure(cause, { surface: "action", title: messagesFor(currentLocale()).rooms.proposal.dismissFailed }),
  });
}
