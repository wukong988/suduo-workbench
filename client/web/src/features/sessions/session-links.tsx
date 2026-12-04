import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import type { SessionDto, SessionLinkDto, SessionLinksDto, SessionStartOptions } from "@suduo/client-contracts";
import { CornerDownRightIcon, HashIcon, MessagesSquareIcon } from "lucide-react";
import { Fragment, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api, ApiClientError } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { InlineError } from "../../feedback/components/index.js";
import {
  parseRoomHandle,
  roomReadTitle,
  sessionReadViewLabel,
  type ParsedRoomHandle,
  type RoomReadRef,
  type SessionReadRef,
} from "../../event-projection/suduo-tools.js";
import { currentLocale } from "../../i18n/locale.js";
import { messagesFor, type Messages } from "../../i18n/messages/index.js";
import { useT } from "../../i18n/provider.js";
import { Button } from "@/components/ui/button";
import {
  AdaptiveDialog as Dialog,
  AdaptiveDialogContent as DialogContent,
  AdaptiveDialogDescription as DialogDescription,
  AdaptiveDialogFooter as DialogFooter,
  AdaptiveDialogHeader as DialogHeader,
  AdaptiveDialogTitle as DialogTitle,
} from "@/components/ui/adaptive-dialog";
import { localAgentsKey } from "../agents/queries.js";
import { StartOptions } from "../agents/StartOptions.js";

/**
 * 会话之间的关系（多 Agent 协作 S7，需求 4.1 / 4.2；讨论与会话互通 S2）：消息里引用别的会话与讨论句柄、
 * Agent 读取会话与讨论的步骤、「交给另一个 Agent 接着做」与两边互相显示的接续关系。
 */

const REFERENCE_LINK =
  /\[([^\]\n]*)\]\((suduo:\/\/(?:session\/[0-9a-f-]{36}|room\/[A-Za-z0-9_-]+(?:\/(?:thread|message)\/[A-Za-z0-9_-]+)?))\)|(suduo:\/\/(?:session\/[0-9a-f-]{36}|room\/[A-Za-z0-9_-]+(?:\/(?:thread|message)\/[A-Za-z0-9_-]+)?))/giu;
const SESSION_HANDLE_EXACT = /^suduo:\/\/session\/([0-9a-f-]{36})$/iu;
const ROOM_TOPIC_MAX_CHARS = 30;

/** 插进输入框的会话引用：`[标题](suduo://session/<ID>)`（标题里的方括号去掉，免得截断链接）。 */
export function sessionLinkText(session: { id: string; title: string }): string {
  const title = session.title.replace(/[[\]\n]/gu, " ").trim() || session.id.slice(0, 8);
  return `[${title}](suduo://session/${session.id})`;
}

/** 房间句柄：`suduo://room/<房间 ID>`。 */
export function roomHandle(roomId: string): string {
  return `suduo://room/${roomId}`;
}

/** 话题句柄：`suduo://room/<房间 ID>/thread/<根消息 ID>`。 */
export function roomThreadHandle(roomId: string, threadRootId: string): string {
  return `suduo://room/${roomId}/thread/${threadRootId}`;
}

/** 单条消息句柄：`suduo://room/<房间 ID>/message/<消息 ID>`。 */
export function roomMessageHandle(roomId: string, messageId: string): string {
  return `suduo://room/${roomId}/message/${messageId}`;
}

/** 提取讨论消息正文的开头一行（去方括号、压空白、截断），用于话题标签与读取步骤。 */
export function topicPreviewText(body: string, maxChars: number = ROOM_TOPIC_MAX_CHARS): string {
  const firstLine = body
    .split(/\r?\n/u)
    .map((line) => line.replace(/[[\]]/gu, " ").replace(/\s+/gu, " ").trim())
    .find((line) => line !== "");
  if (firstLine === undefined) return "";
  return firstLine.length > maxChars ? `${firstLine.slice(0, maxChars)}…` : firstLine;
}

/** 插进输入框的讨论引用：`[讨论 · 房间名 · 话题开头](句柄)`（标题里的方括号去掉）。 */
export function roomLinkText(
  target: {
    roomId: string;
    roomName: string;
    topic?: string | null;
    threadRootId?: string | null;
    messageId?: string | null;
  },
  t: Messages = messagesFor(currentLocale()),
): string {
  const roomName = target.roomName.replace(/[[\]\r\n]/gu, " ").replace(/\s+/gu, " ").trim() || target.roomId.slice(0, 8);
  const rawTopic = target.topic == null ? "" : topicPreviewText(target.topic);
  const label = t.sessionLinks.roomChip.label(roomName, rawTopic === "" ? null : rawTopic);
  const handle =
    target.threadRootId != null && target.threadRootId !== ""
      ? roomThreadHandle(target.roomId, target.threadRootId)
      : target.messageId != null && target.messageId !== ""
        ? roomMessageHandle(target.roomId, target.messageId)
        : roomHandle(target.roomId);
  return `[${label}](${handle})`;
}

/** 一个会话的详情（会话名、Agent 名）：读取步骤、会话标签共用，取不到时不报错。 */
function useSessionInfo(sessionId: string) {
  return useQuery({
    queryKey: ["session-info", sessionId],
    queryFn: () => api.getSession(sessionId),
    staleTime: 60_000,
    retry: false,
  });
}

/** 一个讨论房间的详情（项目 ID、房间名）：讨论标签与读取步骤按需使用，取不到时不报错。 */
function useRoomInfo(roomId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["room-info", roomId],
    queryFn: () => api.getRoom(roomId),
    staleTime: 60_000,
    retry: false,
    enabled,
  });
}

/** 一条讨论消息（取话题开头）：读取步骤按需使用，取不到时不报错。 */
function useRoomMessageInfo(roomId: string, messageId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ["room-message-info", roomId, messageId ?? ""],
    queryFn: () => api.getRoomMessage(roomId, messageId!),
    staleTime: 60_000,
    retry: false,
    enabled: enabled && messageId !== null,
  });
}

/** 时间线上 Agent 读另一个会话的步骤：「读取了 Claude Code ·「导出接口」· 最近 3 轮」。 */
export function SessionReadTitle({ read }: { read: SessionReadRef }) {
  const t = useT();
  const info = useSessionInfo(read.sessionId);
  const view = sessionReadViewLabel(read, t);
  const session = info.data;
  return (
    <span data-testid="session-read-title" data-session-id={read.sessionId}>
      {session === undefined
        ? t.sessionLinks.read.pending(view)
        : t.sessionLinks.read.title(session.agent?.displayName ?? session.agentId, session.title, view)}
    </span>
  );
}

/** 时间线上 Agent 读讨论的步骤：「读取了讨论 · 订单中心 · 导出慢」或「读取了讨论 · 最近消息」。 */
export function RoomReadTitle({
  read,
  roomNames,
}: {
  read: RoomReadRef;
  /** 已知的项目房间名表（房间 ID → 房间名）；命中时不再单独发请求。 */
  roomNames?: ReadonlyMap<string, string>;
}) {
  const t = useT();
  const knownName = roomNames?.get(read.roomId);
  const roomInfo = useRoomInfo(read.roomId, knownName === undefined);
  const needTopic = read.targetId !== null && (read.view === "thread" || read.view === "message");
  const messageInfo = useRoomMessageInfo(read.roomId, read.targetId, needTopic);
  const roomName = knownName ?? roomInfo.data?.name ?? null;
  const topic = messageInfo.data === undefined ? null : topicPreviewText(messageInfo.data.body);
  return (
    <span data-testid="room-read-title" data-room-id={read.roomId}>
      {roomReadTitle(read, { roomName, topic }, t)}
    </span>
  );
}

/** 消息正文：会话引用与讨论引用换成可点的标签，其余文字原样。 */
export function TextWithSessionLinks({ text, remoteProjectId = null }: { text: string; remoteProjectId?: string | null }): ReactNode {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(REFERENCE_LINK)) {
    const index = match.index;
    if (index > last) parts.push(text.slice(last, index));
    const linkLabel = match[1] ?? null;
    const handle = match[2] ?? match[3] ?? "";
    const sessionMatch = SESSION_HANDLE_EXACT.exec(handle);
    if (sessionMatch !== null && sessionMatch[1] !== undefined) {
      const id = sessionMatch[1].toLowerCase();
      parts.push(<SessionChip key={`${String(index)}-s-${id}`} sessionId={id} fallbackTitle={linkLabel} />);
    } else {
      const room = parseRoomHandle(handle);
      if (room !== null) {
        parts.push(
          <RoomChip
            key={`${String(index)}-r-${room.roomId}-${room.targetId ?? ""}`}
            parsed={room}
            label={linkLabel}
            remoteProjectId={remoteProjectId}
          />,
        );
      } else {
        parts.push(match[0]);
      }
    }
    last = index + match[0].length;
  }
  if (parts.length === 0) return text;
  if (last < text.length) parts.push(text.slice(last));
  return parts.map((part, index) => <Fragment key={index}>{part}</Fragment>);
}

function SessionChip({ sessionId, fallbackTitle }: { sessionId: string; fallbackTitle: string | null }) {
  const t = useT();
  const info = useSessionInfo(sessionId);
  const title = info.data?.title ?? fallbackTitle ?? sessionId.slice(0, 8);
  const agent = info.data?.agent?.displayName ?? null;
  return (
    <Link
      to="/sessions/$sessionId"
      params={{ sessionId }}
      className="mx-0.5 inline-flex max-w-full items-center gap-1 rounded-xs bg-primary-soft px-1.5 align-baseline text-caption text-primary-text no-underline hover:underline"
      title={t.sessionLinks.chip.open(title)}
      data-testid="session-chip"
      data-session-id={sessionId}
    >
      <MessagesSquareIcon className="size-3 shrink-0" aria-hidden="true" />
      <span className="truncate">{agent === null ? title : `${agent} · ${title}`}</span>
    </Link>
  );
}

function RoomChip({
  parsed,
  label,
  remoteProjectId,
}: {
  parsed: ParsedRoomHandle;
  label: string | null;
  remoteProjectId: string | null;
}) {
  const t = useT();
  const trimmedLabel = label !== null && label.trim() !== "" ? label.trim() : null;
  const knownProject = remoteProjectId !== null && remoteProjectId !== "" ? remoteProjectId : null;
  const roomInfo = useRoomInfo(parsed.roomId, knownProject === null || trimmedLabel === null);
  const projectId = knownProject ?? roomInfo.data?.projectId ?? null;
  const display =
    trimmedLabel ??
    (roomInfo.data !== undefined
      ? t.sessionLinks.roomChip.label(roomInfo.data.name, null)
      : t.sessionLinks.roomChip.fallback(parsed.roomId.slice(0, 8)));
  const chipClass =
    "mx-0.5 inline-flex max-w-full items-center gap-1 rounded-xs bg-primary-soft px-1.5 align-baseline text-caption text-primary-text no-underline hover:underline";
  const threadAttrs =
    parsed.targetKind === "thread" && parsed.targetId !== null ? { "data-thread-id": parsed.targetId } : {};

  if (projectId === null) {
    return (
      <span
        className={chipClass}
        data-testid="room-chip"
        data-room-id={parsed.roomId}
        data-room-kind={parsed.targetKind}
        {...threadAttrs}
      >
        <HashIcon className="size-3 shrink-0" aria-hidden="true" />
        <span className="truncate">{display}</span>
      </span>
    );
  }

  return (
    <Link
      to="/p/$projectId/rooms/$roomId"
      params={{ projectId, roomId: parsed.roomId }}
      {...(parsed.targetKind === "thread" && parsed.targetId !== null ? { search: { thread: parsed.targetId } } : {})}
      className={chipClass}
      title={t.sessionLinks.roomChip.open(display)}
      data-testid="room-chip"
      data-room-id={parsed.roomId}
      data-room-kind={parsed.targetKind}
      {...threadAttrs}
    >
      <HashIcon className="size-3 shrink-0" aria-hidden="true" />
      <span className="truncate">{display}</span>
    </Link>
  );
}

/** 会话页顶部：接续自哪个会话、被哪些会话接着做（需求 4.2「两个会话互相显示」）。 */
export function SessionLinksBar({ links }: { links: SessionLinksDto | undefined }) {
  const t = useT();
  const text = t.sessionLinks.banner;
  if (links === undefined || (links.continuedFrom === null && links.continuedBy.length === 0)) return null;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-border px-5 py-1.5 text-caption text-muted-foreground" data-testid="session-links-bar">
      {links.continuedFrom === null ? null : (
        <span className="inline-flex min-w-0 items-center gap-1" data-testid="session-continued-from">
          <CornerDownRightIcon className="size-3 shrink-0" aria-hidden="true" />
          {text.continuedFrom}
          <LinkedSession link={links.continuedFrom} />
        </span>
      )}
      {links.continuedBy.length === 0 ? null : (
        <span className="inline-flex min-w-0 flex-wrap items-center gap-1" data-testid="session-continued-by">
          {text.continuedBy}
          {links.continuedBy.map((link) => (
            <LinkedSession key={link.id} link={link} />
          ))}
        </span>
      )}
    </div>
  );
}

function LinkedSession({ link }: { link: SessionLinkDto }) {
  const text = useT().sessionLinks.banner;
  const label = text.session(link.agentName, link.title);
  if (link.state === "deleted") return <span className="text-subtle-foreground">{label}{text.deleted}</span>;
  return (
    <Link to="/sessions/$sessionId" params={{ sessionId: link.id }} className="truncate text-primary-text hover:underline">
      {label}
    </Link>
  );
}

// ---------- 交给另一个 Agent 接着做 ----------

/** 新会话或目标会话打开时要预填的草稿（接着做、发到我的会话、选中引用放进来，会话页取走一次）。 */
const pendingDrafts = new Map<string, string>();
const pendingDraftListeners = new Set<(sessionId: string) => void>();

/** 把新增内容接到已有草稿后面（不覆盖已有内容；引用块另起一行，行内标签隔开一个空格）。 */
export function appendDraftText(existing: string, addition: string): string {
  if (existing === "") return addition;
  if (addition === "") return existing;
  if (addition.startsWith("> ")) {
    return existing.endsWith("\n") ? `${existing}${addition}` : `${existing}\n${addition}`;
  }
  return /\s$/u.test(existing) ? `${existing}${addition}` : `${existing} ${addition}`;
}

/** 写入某个会话的待用预填草稿（已存在待用草稿时接在后面），并通知正在展示该会话的页面。 */
export function queuePendingDraft(sessionId: string, text: string): void {
  const existing = pendingDrafts.get(sessionId);
  pendingDrafts.set(sessionId, existing === undefined ? text : appendDraftText(existing, text));
  for (const listener of pendingDraftListeners) listener(sessionId);
}

/** 订阅待用草稿到达事件（目标会话当前已经打开时立刻接进输入框）。 */
export function subscribePendingDraft(listener: (sessionId: string) => void): () => void {
  pendingDraftListeners.add(listener);
  return () => {
    pendingDraftListeners.delete(listener);
  };
}

export function takePendingDraft(sessionId: string): string | null {
  const draft = pendingDrafts.get(sessionId) ?? null;
  pendingDrafts.delete(sessionId);
  return draft;
}

/** 选 Agent / 权限 / 模型后开新会话，跳过去并预填「接着 @原会话 继续：」（不自动发出）。 */
export function ContinueSessionDialog({
  session,
  open,
  onOpenChange,
  projectRoot = null,
}: {
  session: SessionDto;
  open: boolean;
  onOpenChange(open: boolean): void;
  /** 会话干活的目录（提示卡查 Gemini 的目录信任用；普通会话没有 workspacePath，用项目目录）。 */
  projectRoot?: string | null;
}) {
  const t = useT();
  const text = t.sessionLinks.continue;
  const navigate = useNavigate();
  const [options, setOptions] = useState<(SessionStartOptions & { agentId: string }) | null>(null);
  const [creating, setCreating] = useState(false);
  // 同步的「正在建」标记：「仍然开工」与「开工」连点也只建一个（state 要等重绘才生效）。
  const creatingRef = useRef(false);
  // 会话页的部分外壳与测试不包 QueryClientProvider（对话框关着时也挂着）：没有就不刷新列表。
  const queryClient = useContext(QueryClientContext);
  const [error, setError] = useState<ReturnType<typeof classifyFailure> | null>(null);
  // 重新打开时不带上次的错误。
  useEffect(() => {
    if (open) setError(null);
  }, [open]);
  const start = async (chosen: (SessionStartOptions & { agentId: string }) | null = options) => {
    if (chosen === null || creatingRef.current) return;
    creatingRef.current = true;
    setCreating(true);
    setError(null);
    try {
      const created = await api.continueSession(session.id, chosen);
      pendingDrafts.set(created.id, text.prefill(sessionLinkText(session)));
      onOpenChange(false);
      await navigate({ to: "/sessions/$sessionId", params: { sessionId: created.id } });
    } catch (cause) {
      setError(classifyFailure(cause));
      // 没装、或 Agent 自己拒绝建会话（ACP 没登录）：重取列表，提示卡按最新状态给下一步（A3 复核）。
      if (cause instanceof ApiClientError && cause.code === "AGENT_NOT_READY") void queryClient?.invalidateQueries({ queryKey: localAgentsKey });
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (creating ? undefined : onOpenChange(next))}>
      <DialogContent size="md" data-testid="continue-session-dialog">
        <DialogHeader>
          <DialogTitle>{text.title}</DialogTitle>
          <DialogDescription>{text.description(session.title)}</DialogDescription>
        </DialogHeader>
        {open ? (
          <StartOptions
            onChange={setOptions}
            onNavigate={() => onOpenChange(false)}
            avoidAgentId={session.agentId}
            projectPath={session.workspacePath ?? projectRoot}
            starting={creating}
            // 提示卡的「仍然开工」（A3）：选中的 Agent 没就绪也照样开。
            onStartAnyway={(chosen) => void start(chosen)}
          />
        ) : null}
        {error === null ? null : <InlineError kind={error.kind}>{text.failed(error.message)}</InlineError>}
        <DialogFooter>
          <Button variant="secondary" disabled={creating} onClick={() => onOpenChange(false)}>
            {t.feedback.dialog.close}
          </Button>
          <Button variant="primary" disabled={options === null} loading={creating} data-testid="continue-session-start" onClick={() => void start()}>
            {text.start}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
