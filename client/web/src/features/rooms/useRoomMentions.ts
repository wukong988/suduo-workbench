import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { RoomDto, RoomMentionInput, UserSummaryDto } from "@suduo/cloud-contracts";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { api } from "../../api/client.js";
import { settingsQuery } from "../../app/queries.js";
import { isTouchDevice, shouldSubmitOnEnter } from "../../app/touch.js";
import { useT } from "../../i18n/provider.js";
import { isPhone } from "../../ui/layout-tier.js";
import { showMessage } from "../../ui/message.js";
import { useCloudFeature } from "../requirements/cloud-features.js";
import { collectMentions, type PickedMention } from "./drafts.js";
import { roomKeys } from "./keys.js";
import { agentName, buildMentionCandidates, type MentionCandidate } from "./model.js";
import {
  agentsQuery,
  membersQuery,
  myRoomSessionsQuery,
  roomSessionSharesQuery,
  shareRequestsQuery,
  sharesQuery,
  useMentionSessionTarget,
  useRequestShare,
} from "./queries.js";
import { candidateSelectable, optionId } from "./components/MentionPicker.js";

/**
 * 讨论输入框与分享对话框附言共用的 @ 逻辑：
 * 触发检测 → 拉取候选（成员 / Agent / 共享会话 / 我的会话，带 session_shares_v1 门控）→
 * 键盘导航与选择（未共享 Agent 申请共享、我的会话先取 shareId、＋ 新会话走 NewRoomSessionDialog）→
 * 插入正文并记录已选 → 发送时通过 `collect()` 收集仍在正文里的 mentions。
 */

// 「@」前面不能是字母数字（免得把邮箱当成 @）；中文后面直接打 @ 也能弹候选。
export const MENTION_TRIGGER = /(?:^|[^A-Za-z0-9_.@])@([^\s@]{0,32})$/;

interface PickerState {
  /** 「@」在正文里的位置。 */
  start: number;
  query: string;
  index: number;
}

interface MentionAnchor {
  start: number;
  end: number;
  triggerSlice: string;
}

export interface MentionTextValue {
  text: string;
  picked: PickedMention[];
}

export type MentionUpdateReason = "input" | "mention";

export interface UseRoomMentionsOptions {
  /** 当前讨论；为 null 或已归档时不拉取候选、不弹 @ 面板。 */
  room: RoomDto | null;
  /** 候选列表的 listbox id（同时用于 aria-controls）。 */
  listboxId: string;
  /** 当前输入框文字。 */
  text: string;
  /** 当前已选中的 @ 记录。 */
  picked: readonly PickedMention[];
  /** 函数式更新 text 与 picked，避免异步插入 @（如 mentionSessionTarget / 新建会话）读到旧闭包。 */
  onUpdate(updater: (current: MentionTextValue) => MentionTextValue, reason: MentionUpdateReason): void;
  /** 按 Enter（非 Shift+Enter）且未被候选列表消费时的回调（例如 RoomComposer 发送消息）。 */
  onEnterSubmit?(): void;
  /** 是否禁用 @ 功能（如讨论已归档或正在提交）。 */
  disabled?: boolean;
  /** 随内容自动调整高度的最大像素；不传则保持普通 textarea 高度。 */
  autoGrowMaxHeight?: number;
}

export interface MentionPickerBinding {
  id: string;
  candidates: readonly MentionCandidate[];
  activeIndex: number;
  loading: boolean;
  onPick(candidate: MentionCandidate): void;
  onHover(index: number): void;
  /** 手机上候选面板的关闭键。 */
  onClose?(): void;
}

export interface MentionTextareaBinding {
  value: string;
  role: "combobox";
  "aria-expanded": boolean;
  "aria-autocomplete": "list";
  "aria-controls": string;
  "aria-activedescendant": string | undefined;
  onChange(event: ChangeEvent<HTMLTextAreaElement>): void;
  onSelect(event: SyntheticEvent<HTMLTextAreaElement>): void;
  onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void;
  onBlur(): void;
}

export interface RoomMentionsController {
  me: UserSummaryDto | null;
  room: RoomDto | null;
  listboxId: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  pickerOpen: boolean;
  pickerProps: MentionPickerBinding | null;
  textareaProps: MentionTextareaBinding;
  newSessionDialogOpen: boolean;
  closeNewSessionDialog(): void;
  handleNewSessionCreated(session: { id: string; title: string }): Promise<void>;
  insertAtTrigger(): void;
  closePicker(): void;
  collect(body?: string): RoomMentionInput[];
}

export function useRoomMentions({
  room,
  listboxId,
  text,
  picked,
  onUpdate,
  onEnterSubmit,
  disabled = false,
  autoGrowMaxHeight,
}: UseRoomMentionsOptions): RoomMentionsController {
  const t = useT();
  const composerText = t.rooms.composer;
  const queryClient = useQueryClient();
  const roomId = room?.id ?? "";
  const active = !disabled && room !== null && room.archivedAt === null;

  const settings = useQuery(settingsQuery).data;
  const meUser = settings?.session?.user ?? null;
  const me: UserSummaryDto | null = meUser === null ? null : { id: meUser.id, displayName: meUser.displayName };
  const sessionSharesSupported = useCloudFeature("session_shares_v1");

  const members = useQuery({ ...membersQuery(roomId), enabled: active });
  const agents = useQuery({ ...agentsQuery, enabled: active });
  const shares = useQuery({ ...sharesQuery(roomId), enabled: active });
  const requests = useQuery({ ...shareRequestsQuery(roomId), enabled: active });
  const sessionShares = useQuery({ ...roomSessionSharesQuery(roomId), enabled: active && sessionSharesSupported });
  const mySessions = useQuery({ ...myRoomSessionsQuery(roomId), enabled: active && sessionSharesSupported });
  const requestShare = useRequestShare(roomId);
  const mentionSession = useMentionSessionTarget(roomId);

  const [picker, setPicker] = useState<PickerState | null>(null);
  const [newSessionAnchor, setNewSessionAnchor] = useState<MentionAnchor | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const roomIdRef = useRef<string>(roomId);

  // 切换讨论或变为不可用时关闭候选列表与新建会话弹窗，避免跨讨论误插。
  useEffect(() => {
    roomIdRef.current = roomId;
    setPicker(null);
    setNewSessionAnchor(null);
  }, [roomId]);

  useEffect(() => {
    if (!active) {
      setPicker(null);
      setNewSessionAnchor(null);
    }
  }, [active]);

  const requestedAgentIds = useMemo(
    () =>
      new Set(
        (requests.data?.items ?? [])
          .filter((item) => item.requester.id === me?.id && item.status === "pending")
          .map((item) => item.agent.id),
      ),
    [requests.data, me?.id],
  );

  const candidates = useMemo(
    () =>
      picker === null || !active
        ? []
        : buildMentionCandidates(
            {
              members: members.data?.items ?? [],
              agents: agents.data?.items ?? [],
              shares: shares.data?.items ?? [],
              requestedAgentIds,
              meId: me?.id ?? null,
              query: picker.query,
              sessionSharesEnabled: sessionSharesSupported,
              sessionShares: sessionShares.data?.items ?? [],
              mySessions: mySessions.data?.items ?? [],
            },
            t,
          ),
    [
      picker,
      active,
      members.data,
      agents.data,
      shares.data,
      requestedAgentIds,
      me?.id,
      sessionSharesSupported,
      sessionShares.data,
      mySessions.data,
      t,
    ],
  );

  // 可选：输入框随内容长高；插入 @ 后把光标放到插入内容之后。
  useEffect(() => {
    const element = textareaRef.current;
    if (element === null) return;
    if (autoGrowMaxHeight !== undefined) {
      element.style.height = "auto";
      element.style.height = `${String(Math.min(element.scrollHeight, autoGrowMaxHeight))}px`;
    }
    if (pendingCaret.current !== null) {
      element.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = null;
    }
  }, [text, autoGrowMaxHeight]);

  const syncPicker = (value: string, caret: number) => {
    if (!active) {
      setPicker(null);
      return;
    }
    const match = MENTION_TRIGGER.exec(value.slice(0, caret));
    if (match === null) {
      setPicker(null);
      return;
    }
    const query = match[1] ?? "";
    const start = caret - query.length - 1;
    setPicker((current) =>
      current !== null && current.start === start && current.query === query ? current : { start, query, index: 0 },
    );
  };

  const insertPickedMention = (anchor: MentionAnchor, mention: PickedMention) => {
    const insert = `@${mention.text} `;
    let nextCaret = anchor.start + insert.length;
    onUpdate((current) => {
      if (current.text.slice(anchor.start, anchor.end) === anchor.triggerSlice) {
        nextCaret = anchor.start + insert.length;
        return {
          text: `${current.text.slice(0, anchor.start)}${insert}${current.text.slice(anchor.end)}`,
          picked: [...current.picked, mention],
        };
      }
      const needsSpace = current.text.length > 0 && !/\s$/.test(current.text);
      const appended = `${current.text}${needsSpace ? " " : ""}${insert}`;
      nextCaret = appended.length;
      return { text: appended, picked: [...current.picked, mention] };
    }, "mention");
    pendingCaret.current = nextCaret;
    textareaRef.current?.focus();
  };

  const pick = (candidate: MentionCandidate) => {
    if (picker === null || room === null || !active) return;
    if (!candidateSelectable(candidate)) return;
    if (candidate.kind === "agent" && candidate.availability === "unshared") {
      // 未共享：选中 = 向所有者申请共享（不插入，@ 了也只会「离线，未执行」）。
      // 离线但已共享的照常插入：发出后消息下显示「离线，未执行」，之后可重试。
      setPicker(null);
      requestShare.mutate(candidate.id, {
        onSuccess: () =>
          showMessage(composerText.shareRequested(candidate.agent.owner.displayName, agentName(candidate.agent, t)), "success"),
      });
      return;
    }
    const element = textareaRef.current;
    const caret = element?.selectionStart ?? text.length;
    const end = Math.max(caret, picker.start);
    const anchor: MentionAnchor = { start: picker.start, end, triggerSlice: text.slice(picker.start, end) };
    setPicker(null);
    if (candidate.kind === "my_session") {
      // 尚未在讨论里共享的本机会话：先调本机接口建不列出的共享、拿共享 ID 再插入。
      const originRoomId = room.id;
      mentionSession.mutate(candidate.id, {
        onSuccess: (target) => {
          if (roomIdRef.current !== originRoomId) return;
          const name = target.share.name.trim() === "" ? candidate.text : target.share.name;
          insertPickedMention(anchor, { kind: "session", id: target.shareId, text: name });
        },
      });
      return;
    }
    if (candidate.kind === "new_session") {
      setNewSessionAnchor(anchor);
      return;
    }
    const mention: PickedMention = { kind: candidate.kind, id: candidate.id, text: candidate.text };
    insertPickedMention(anchor, mention);
  };

  const onChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const value = event.target.value;
    onUpdate((current) => ({ ...current, text: value }), "input");
    syncPicker(value, event.target.selectionStart);
  };

  const onSelect = (event: SyntheticEvent<HTMLTextAreaElement>) => {
    const target = event.currentTarget;
    if (target.selectionStart === target.selectionEnd) syncPicker(target.value, target.selectionStart);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const composing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (composing) return; // 拼音输入的回车是选字，不发送也不选候选
    if (picker !== null) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const count = candidates.length;
        if (count > 0) {
          const delta = event.key === "ArrowDown" ? 1 : -1;
          setPicker({ ...picker, index: (picker.index + delta + count) % count });
        }
        return;
      }
      // 当前项能选才拦下回车 / Tab；不能选的（自己没共享的、已申请过的）不吞回车，照常发送。
      const candidate = candidates[picker.index];
      if ((event.key === "Enter" || event.key === "Tab") && candidate !== undefined && candidateSelectable(candidate)) {
        event.preventDefault();
        pick(candidate);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setPicker(null);
        return;
      }
    }
    if (onEnterSubmit !== undefined && shouldSubmitOnEnter(event, isTouchDevice() || isPhone())) {
      event.preventDefault();
      onEnterSubmit();
    }
  };

  const onBlur = () => {
    setPicker(null);
  };

  const insertAtTrigger = () => {
    if (!active) return;
    const element = textareaRef.current;
    const caret = element?.selectionStart ?? text.length;
    const needsSpace = caret > 0 && !/\s$/.test(text.slice(0, caret));
    const insert = `${needsSpace ? " " : ""}@`;
    const next = `${text.slice(0, caret)}${insert}${text.slice(caret)}`;
    pendingCaret.current = caret + insert.length;
    onUpdate((current) => ({ ...current, text: next }), "mention");
    setPicker({ start: caret + insert.length - 1, query: "", index: 0 });
    element?.focus();
  };

  const handleNewSessionCreated = async (session: { id: string; title: string }) => {
    if (room === null || newSessionAnchor === null) return;
    const originRoomId = room.id;
    const anchor = newSessionAnchor;
    const target = await api.mentionSessionTarget(originRoomId, session.id);
    void queryClient.invalidateQueries({ queryKey: roomKeys.sessionShares(originRoomId) });
    setNewSessionAnchor(null);
    if (roomIdRef.current !== originRoomId) return;
    const name = target.share.name.trim() === "" ? session.title : target.share.name;
    insertPickedMention(anchor, { kind: "session", id: target.shareId, text: name });
  };

  const activeCandidate = picker === null ? undefined : candidates[picker.index];
  const pickerProps: MentionPickerBinding | null =
    picker === null
      ? null
      : {
          id: listboxId,
          candidates,
          activeIndex: picker.index,
          loading: members.isPending || agents.isPending,
          onPick: pick,
          onHover: (index) => setPicker({ ...picker, index }),
          onClose: () => setPicker(null),
        };

  return {
    me,
    room,
    listboxId,
    textareaRef,
    pickerOpen: picker !== null,
    pickerProps,
    textareaProps: {
      value: text,
      role: "combobox",
      "aria-expanded": picker !== null,
      "aria-autocomplete": "list",
      "aria-controls": listboxId,
      "aria-activedescendant": picker === null || activeCandidate === undefined ? undefined : optionId(listboxId, picker.index),
      onChange,
      onSelect,
      onKeyDown,
      onBlur,
    },
    newSessionDialogOpen: newSessionAnchor !== null,
    closeNewSessionDialog: () => setNewSessionAnchor(null),
    handleNewSessionCreated,
    insertAtTrigger,
    closePicker: () => setPicker(null),
    collect: (body: string = text) => collectMentions(body, picked),
  };
}
