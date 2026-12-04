import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { MyRoomSessionDto, SessionDto } from "@suduo/client-contracts";
import { formatRequirementNumber, type RoomDto, type RoomMessageDto } from "@suduo/cloud-contracts";
import { CheckIcon, MessagesSquareIcon, PlusIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  AdaptiveDialog,
  AdaptiveDialogContent,
  AdaptiveDialogDescription,
  AdaptiveDialogFooter,
  AdaptiveDialogHeader,
  AdaptiveDialogTitle,
} from "@/components/ui/adaptive-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { api } from "../../../api/client.js";
import { classifyFailure } from "../../../feedback/classify.js";
import { InlineError, RegionError } from "../../../feedback/components/index.js";
import type { Failure } from "../../../feedback/types.js";
import { currentLocale } from "../../../i18n/locale.js";
import { messagesFor, type Messages } from "../../../i18n/messages/index.js";
import { useT } from "../../../i18n/provider.js";
import { formatClock } from "../../../ui/format.js";
import { isUsable, localAgentsQuery, needsAttention, preferredAgent } from "../../agents/queries.js";
import {
  queuePendingDraft,
  roomLinkText,
  roomMessageHandle,
  topicPreviewText,
} from "../../sessions/session-links.js";
import { roomKeys } from "../keys.js";
import { messageAuthorName } from "../model.js";
import { myRoomSessionsQuery } from "../queries.js";

/**
 * 讨论消息「发到我的会话…」与「引用到会话」（讨论与会话互通 A2 / A3）：
 * 列出本机这个项目的主会话（已归档的置灰）+ 最后一项「新会话」，选好后写入待用草稿并跳转到目标会话。
 */

/** A2 预填文字：话题根消息填话题句柄标签，其他消息填消息句柄标签，后面加一个空格。 */
export function sendToSessionPrefill(
  room: Pick<RoomDto, "id" | "name">,
  message: RoomMessageDto,
  t: Messages = messagesFor(currentLocale()),
): string {
  const isThreadRoot = message.threadRootId === null && message.thread !== null && message.thread.replyCount > 0;
  const topic = topicPreviewText(message.body);
  const link = roomLinkText(
    {
      roomId: room.id,
      roomName: room.name,
      ...(topic === "" ? {} : { topic }),
      ...(isThreadRoot ? { threadRootId: message.id } : { messageId: message.id }),
    },
    t,
  );
  return `${link} `;
}

/** A3 选中引用预填文字：选中原文每行加 `> `，最后一行写来源与原消息句柄，后面空一行。 */
export function quoteToSessionPrefill(
  room: Pick<RoomDto, "id" | "name">,
  message: RoomMessageDto,
  selectedText: string,
  t: Messages = messagesFor(currentLocale()),
): string {
  const quoted = selectedText
    .replace(/\r\n?/gu, "\n")
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  const author = messageAuthorName(message, t);
  const roomName = room.name.replace(/[\r\n]+/gu, " ").trim();
  const time = formatClock(message.createdAt);
  const handle = roomMessageHandle(room.id, message.id);
  const attribution = t.rooms.selection.quoteAttribution(author, roomName, time, handle);
  return `${quoted}\n${attribution}\n\n`;
}

/** 判断选区落在哪条讨论消息的正文里：同一条返回 single，跨多条返回 multiple（D5），落在消息外返回 null。 */
export function resolveRoomMessageSelection(
  range: Range,
  container: HTMLElement,
  messages: readonly RoomMessageDto[],
): { kind: "single"; message: RoomMessageDto } | { kind: "multiple" } | null {
  const closestAttr = (node: Node, selector: string, attr: string): string | null => {
    const element = node instanceof Element ? node : node.parentElement;
    return element?.closest<HTMLElement>(selector)?.getAttribute(attr) ?? null;
  };
  const startBody = closestAttr(range.startContainer, "[data-room-message-body]", "data-message-id");
  const endBody = closestAttr(range.endContainer, "[data-room-message-body]", "data-message-id");
  const startMsg = closestAttr(range.startContainer, "[data-testid='room-message']", "data-message-id");
  const endMsg = closestAttr(range.endContainer, "[data-testid='room-message']", "data-message-id");

  if (startBody !== null && startBody === endBody) {
    const found = messages.find((item) => item.id === startBody);
    return found === undefined ? null : { kind: "single", message: found };
  }
  if ((startMsg !== null || endMsg !== null) && startMsg !== endMsg) {
    return { kind: "multiple" };
  }
  if (startMsg === null && endMsg === null) {
    const bodies = [...container.querySelectorAll<HTMLElement>("[data-room-message-body]")].filter((body) =>
      rangeIntersectsElement(range, body),
    );
    if (bodies.length > 1) return { kind: "multiple" };
    if (bodies.length === 1) {
      const id = bodies[0]?.getAttribute("data-message-id");
      const found = id == null ? undefined : messages.find((item) => item.id === id);
      return found === undefined ? null : { kind: "single", message: found };
    }
  }
  if (startMsg !== null && startMsg === endMsg && (startBody !== null || endBody !== null)) {
    const found = messages.find((item) => item.id === startMsg);
    return found === undefined ? null : { kind: "single", message: found };
  }
  return null;
}

function rangeIntersectsElement(range: Range, element: HTMLElement): boolean {
  if (typeof range.intersectsNode === "function") return range.intersectsNode(element);
  const nodeRange = element.ownerDocument.createRange();
  nodeRange.selectNodeContents(element);
  return (
    range.compareBoundaryPoints(Range.END_TO_START, nodeRange) < 0 &&
    range.compareBoundaryPoints(Range.START_TO_END, nodeRange) > 0
  );
}

/**
 * 选「＋ 新会话…」后弹出的对话框：挑一家本机可用的 Agent，需求讨论建这条需求的需求会话、
 * 其他讨论建项目会话；RoomComposer（@ 新会话）与 SendToSessionDialog（发到/引用到新会话）共用。
 */
export function NewRoomSessionDialog({
  room,
  purpose,
  onClose,
  onCreated,
}: {
  room: RoomDto;
  purpose: "mention" | "send";
  onClose(): void;
  onCreated(session: SessionDto): Promise<void> | void;
}) {
  const t = useT();
  const sharedText = t.rooms.mention.newSessionDialog;
  const purposeText = purpose === "mention" ? sharedText : t.rooms.sendToSession.newSessionDialog;
  const queryClient = useQueryClient();
  const agentList = useQuery(localAgentsQuery);
  const agents = useMemo(() => (agentList.data?.agents ?? []).filter((agent) => agent.runtimeAvailable), [agentList.data]);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<Failure | null>(null);

  useEffect(() => {
    if (selectedAgentId !== null || agentList.data === undefined) return;
    const preferred = preferredAgent(agentList.data.agents, agentList.data.defaultAgentId);
    if (preferred !== null) setSelectedAgentId(preferred.id);
  }, [agentList.data, selectedAgentId]);

  const selected = agents.find((agent) => agent.id === selectedAgentId) ?? null;
  const canSubmit = !creating && selected !== null && isUsable(selected);
  const description =
    room.requirement !== null
      ? purposeText.requirementDescription(formatRequirementNumber(room.requirement.number))
      : purposeText.projectDescription;

  const submit = async () => {
    if (!canSubmit || selected === null) return;
    setCreating(true);
    setError(null);
    try {
      const session =
        room.requirement !== null
          ? await api.createRequirementsSession(room.requirement.id, { agentId: selected.id })
          : await api.createRequirementsProjectSession(room.projectId, { agentId: selected.id });
      void queryClient.invalidateQueries({ queryKey: roomKeys.mySessions(room.id) });
      await onCreated(session);
    } catch (cause) {
      setError(classifyFailure(cause));
    } finally {
      setCreating(false);
    }
  };

  return (
    <AdaptiveDialog open onOpenChange={(next) => { if (!next && !creating) onClose(); }}>
      <AdaptiveDialogContent size="sm" data-testid="new-session-mention-dialog" data-purpose={purpose}>
        <AdaptiveDialogHeader>
          <AdaptiveDialogTitle>{purposeText.title}</AdaptiveDialogTitle>
          <AdaptiveDialogDescription>{description}</AdaptiveDialogDescription>
        </AdaptiveDialogHeader>
        <div className="flex flex-col gap-2">
          {agentList.isPending ? (
            <div className="flex flex-col gap-2" aria-busy="true" aria-label={sharedText.loading}>
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
            </div>
          ) : agentList.isError ? (
            <RegionError
              kind={classifyFailure(agentList.error).kind}
              message={sharedText.loadFailed(classifyFailure(agentList.error).message)}
              busy={agentList.isFetching}
              onRetry={() => void agentList.refetch()}
            />
          ) : agents.length === 0 ? (
            <p className="m-0 text-small text-subtle-foreground">{sharedText.noUsable}</p>
          ) : (
            <div role="radiogroup" aria-label={sharedText.agentLabel} className="flex flex-col gap-1">
              {agents.map((agent) => {
                const usable = isUsable(agent);
                const checked = selectedAgentId === agent.id;
                const statusLabel =
                  usable && !needsAttention(agent)
                    ? null
                    : agent.enabled
                      ? t.agents.section.status[agent.status]
                      : t.agents.section.reason.disabled;
                return (
                  <button
                    key={agent.id}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    disabled={!usable || creating}
                    data-testid="new-session-agent-option"
                    data-agent-id={agent.id}
                    className={cn(
                      "flex h-9 items-center gap-2 rounded-md border px-3 text-left text-small outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11",
                      checked ? "border-primary bg-primary-soft text-foreground" : "border-border bg-card text-foreground hover:bg-muted",
                      !usable && "cursor-not-allowed text-subtle-foreground opacity-60 hover:bg-card",
                    )}
                    onClick={() => setSelectedAgentId(agent.id)}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {statusLabel === null ? agent.displayName : sharedText.agentNotReady(agent.displayName, statusLabel)}
                    </span>
                    {checked ? <CheckIcon className="size-4 shrink-0 text-primary" aria-hidden="true" /> : null}
                  </button>
                );
              })}
            </div>
          )}
          {error === null ? null : <InlineError kind={error.kind}>{sharedText.createFailed(error.message)}</InlineError>}
        </div>
        <AdaptiveDialogFooter>
          <Button type="button" variant="secondary" className="max-md:min-h-11" disabled={creating} onClick={onClose}>
            {sharedText.cancel}
          </Button>
          <Button
            type="button"
            variant="primary"
            className="max-md:min-h-11"
            disabled={!canSubmit}
            loading={creating}
            data-testid="new-session-mention-submit"
            onClick={() => void submit()}
          >
            {purposeText.submit}
          </Button>
        </AdaptiveDialogFooter>
      </AdaptiveDialogContent>
    </AdaptiveDialog>
  );
}

/** 选一个已有会话（或新建会话），写入预填文字并跳转到那个会话。 */
export function SendToSessionDialog({
  room,
  mode,
  prefill,
  onClose,
}: {
  room: RoomDto;
  mode: "send" | "quote";
  prefill: string;
  onClose(): void;
}) {
  const t = useT();
  const text = t.rooms.sendToSession;
  const navigate = useNavigate();
  const sessionsQuery = useQuery(myRoomSessionsQuery(room.id));
  const [creatingNew, setCreatingNew] = useState(false);

  const commit = (sessionId: string) => {
    queuePendingDraft(sessionId, prefill);
    onClose();
    void navigate({ to: "/sessions/$sessionId", params: { sessionId } });
  };

  if (creatingNew) {
    return (
      <NewRoomSessionDialog
        room={room}
        purpose="send"
        onClose={() => setCreatingNew(false)}
        onCreated={(session) => commit(session.id)}
      />
    );
  }

  const items = sessionsQuery.data?.items ?? [];

  return (
    <AdaptiveDialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <AdaptiveDialogContent size="sm" data-testid="send-to-session-dialog" data-mode={mode}>
        <AdaptiveDialogHeader>
          <AdaptiveDialogTitle>{mode === "quote" ? text.quoteTitle : text.title}</AdaptiveDialogTitle>
          <AdaptiveDialogDescription>{text.description}</AdaptiveDialogDescription>
        </AdaptiveDialogHeader>
        <div className="flex max-h-72 flex-col gap-1 overflow-y-auto" role="listbox" aria-label={text.listLabel}>
          {sessionsQuery.isPending ? (
            <div className="flex flex-col gap-2" aria-busy="true" aria-label={text.loading}>
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
            </div>
          ) : sessionsQuery.isError ? (
            <RegionError
              kind={classifyFailure(sessionsQuery.error).kind}
              message={text.loadFailed(classifyFailure(sessionsQuery.error).message)}
              busy={sessionsQuery.isFetching}
              onRetry={() => void sessionsQuery.refetch()}
            />
          ) : (
            <>
              {items.length === 0 ? (
                <p className="m-0 px-1 py-2 text-small text-subtle-foreground">{text.empty}</p>
              ) : (
                items.map((item) => (
                  <SessionOptionRow key={item.sessionId} item={item} onSelect={() => commit(item.sessionId)} />
                ))
              )}
              <button
                type="button"
                role="option"
                aria-selected={false}
                data-testid="send-to-session-new"
                className="mt-1 flex min-h-9 w-full items-center gap-2 rounded-md border border-dashed border-border px-3 py-1.5 text-left text-small font-medium text-primary-text outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
                onClick={() => setCreatingNew(true)}
              >
                <PlusIcon className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{text.newSession}</span>
              </button>
            </>
          )}
        </div>
        <AdaptiveDialogFooter>
          <Button type="button" variant="secondary" className="max-md:min-h-11" onClick={onClose}>
            {text.cancel}
          </Button>
        </AdaptiveDialogFooter>
      </AdaptiveDialogContent>
    </AdaptiveDialog>
  );
}

function SessionOptionRow({ item, onSelect }: { item: MyRoomSessionDto; onSelect(): void }) {
  const t = useT();
  const archived = item.archived || item.state === "archived" || item.state === "deleted";
  const scope =
    item.requirement?.number != null
      ? t.rooms.mention.sessionScope.requirement(item.requirement.number)
      : t.rooms.mention.sessionScope.project;
  const metaParts = [scope];
  if (archived) metaParts.push(t.rooms.mention.mySessionNote.archived);
  return (
    <button
      type="button"
      role="option"
      aria-selected={false}
      aria-disabled={archived}
      disabled={archived}
      data-testid="send-to-session-option"
      data-session-id={item.sessionId}
      data-archived={archived ? "true" : "false"}
      className={cn(
        "flex min-h-9 w-full items-center gap-2 rounded-md border border-border bg-card px-3 py-1.5 text-left text-small outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11",
        archived
          ? "cursor-not-allowed text-subtle-foreground opacity-60"
          : "text-foreground hover:bg-muted",
      )}
      onClick={onSelect}
    >
      <MessagesSquareIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate font-medium">{item.title}</span>
      <span className="shrink-0 text-caption text-subtle-foreground">{metaParts.join(" · ")}</span>
    </button>
  );
}
