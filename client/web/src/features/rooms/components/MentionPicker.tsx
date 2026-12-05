import { agentKindName } from "@suduo/cloud-contracts";
import { BotIcon, MessageSquareIcon, MessageSquarePlusIcon, UsersIcon, XIcon } from "lucide-react";
import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import { useLayoutTier } from "../../../ui/layout-tier.js";
import { useT } from "../../../i18n/provider.js";
import { UserAvatar } from "../../requirements/components/UserAvatar.js";
import { agentAvailabilityNote, agentLabel, sessionShareDisplayName, type MentionCandidate } from "../model.js";
import { AgentAvatar } from "./MessageItem.js";

/**
 * @ 选择框（需求十一、讨论与会话互通 C2）：人、Agent、会话、我的会话（只有你看得到）四组；
 * 不可用的 Agent 置灰并说明原因（离线 / 未共享 → 申请共享）；已归档的「我的会话」置灰不能选；
 * 离线但已共享到本房间的 Agent 或会话置灰标「离线」仍可选（模拟示例第 8 步 / R11），当前项是它时底部提示不会执行、之后可重试。
 * 焦点留在输入框里，用 aria-activedescendant 指向当前项；↑↓ 选择、回车确认、Esc 关闭。
 */
export function optionId(listboxId: string, index: number): string {
  return `${listboxId}-option-${index}`;
}

/**
 * 这个候选能不能选。已共享到本房间的 Agent / 会话离线也能选（插入 @，服务端记一条「离线，未执行」的任务）；
 * 未共享且可以申请的 Agent 选中 = 申请共享（不插入）；自己的没共享、已申请过的不能选；已归档的「我的会话」不能选。
 */
export function candidateSelectable(candidate: MentionCandidate): boolean {
  if (candidate.kind === "my_session") return !candidate.archived;
  if (candidate.kind !== "agent") return true;
  if (candidate.availability === "available" || candidate.availability === "offline") return true;
  return !candidate.mine && !candidate.requested;
}

function isOfflineTarget(candidate: MentionCandidate | undefined): boolean {
  return (
    (candidate?.kind === "agent" && candidate.availability === "offline") ||
    (candidate?.kind === "session" && candidate.availability === "offline")
  );
}

export function MentionPicker({
  id,
  candidates,
  activeIndex,
  loading,
  placement = "top",
  onPick,
  onHover,
  onClose,
}: {
  id: string;
  candidates: readonly MentionCandidate[];
  activeIndex: number;
  loading: boolean;
  placement?: "top" | "bottom";
  onPick(candidate: MentionCandidate): void;
  onHover(index: number): void;
  onClose?(): void;
}) {
  const t = useT();
  // 手机：有标题栏与关闭键；离线说明常显（没有悬停与方向键，高亮项一直停在第一个；手机端对等修复 F5）。
  const phone = useLayoutTier() === "phone";
  const text = t.rooms.mention;
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const active = document.getElementById(optionId(id, activeIndex));
    if (active !== null && listRef.current?.contains(active) === true && typeof active.scrollIntoView === "function") {
      active.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, id]);

  const people = candidates.filter((candidate) => candidate.kind === "user" || candidate.kind === "all");
  const agents = candidates.filter((candidate) => candidate.kind === "agent");
  const sessions = candidates.filter((candidate) => candidate.kind === "session");
  const mySessions = candidates.filter((candidate) => candidate.kind === "my_session" || candidate.kind === "new_session");
  const indexOf = (candidate: MentionCandidate) => candidates.indexOf(candidate);
  const hintId = `${id}-hint`;
  const showOfflineHint = phone ? candidates.some((candidate) => isOfflineTarget(candidate)) : isOfflineTarget(candidates[activeIndex]);

  const renderPrimaryText = (candidate: MentionCandidate): string => {
    switch (candidate.kind) {
      case "agent":
        return agentLabel(candidate.agent, t);
      case "all":
        return text.everyone;
      case "session":
        return sessionShareDisplayName(candidate.share.agent, candidate.share.name, t);
      case "my_session":
        return `${agentKindName(candidate.session.agentId)} · ${candidate.session.title}`;
      case "new_session":
        return text.newSession;
      case "user":
        return candidate.text;
    }
  };

  const renderSecondaryText = (candidate: MentionCandidate): string => {
    switch (candidate.kind) {
      case "user":
        return candidate.online ? text.online : "";
      case "all":
        return text.everyoneNote;
      case "agent":
        return agentAvailabilityNote(candidate, t);
      case "session": {
        const status = candidate.availability === "available" ? text.agentNote.available : text.agentNote.offline;
        const scope =
          candidate.share.requirement === null ? null : text.sessionScope.requirement(candidate.share.requirement.number);
        return scope === null ? status : `${scope} · ${status}`;
      }
      case "my_session": {
        const scope =
          candidate.session.requirement?.number != null
            ? text.sessionScope.requirement(candidate.session.requirement.number)
            : text.sessionScope.project;
        const state = candidate.archived ? text.mySessionNote.archived : text.mySessionNote.unshared;
        return `${scope} · ${state}`;
      }
      case "new_session":
        return "";
    }
  };

  const renderOption = (candidate: MentionCandidate) => {
    const index = indexOf(candidate);
    const selectable = candidateSelectable(candidate);
    const usable =
      candidate.kind === "agent"
        ? candidate.availability === "available"
        : candidate.kind === "session"
          ? candidate.availability === "available"
          : candidate.kind === "my_session"
            ? !candidate.archived
            : true;
    const offline = isOfflineTarget(candidate);
    const availability =
      candidate.kind === "agent" || candidate.kind === "session"
        ? candidate.availability
        : candidate.kind === "my_session" && candidate.archived
          ? "archived"
          : "available";
    return (
      <div
        key={`${candidate.kind}:${candidate.id ?? candidate.kind}`}
        id={optionId(id, index)}
        role="option"
        aria-selected={index === activeIndex}
        aria-disabled={selectable ? undefined : "true"}
        aria-describedby={offline && index === activeIndex ? hintId : undefined}
        title={offline ? text.offlineHint : undefined}
        data-testid="mention-option"
        data-kind={candidate.kind}
        data-availability={availability}
        className={cn(
          "flex h-9 cursor-pointer items-center gap-2 rounded-sm px-2 text-small text-foreground max-md:min-h-11 max-md:px-3",
          index === activeIndex && "bg-popover-hover",
          !usable && "text-subtle-foreground",
          !selectable && "cursor-not-allowed",
        )}
        // 按下时不让输入框失焦（失焦会收起面板）；手机在抬起后的 click 才选，滚动列表不会误选。
        onMouseDown={(event) => {
          event.preventDefault();
          if (!phone) onPick(candidate);
        }}
        onPointerDown={(event) => {
          if (phone) event.preventDefault();
        }}
        onClick={() => {
          if (phone) onPick(candidate);
        }}
        onMouseEnter={() => onHover(index)}
      >
        {candidate.kind === "user" ? (
          <span className="relative">
            <UserAvatar user={candidate.user} />
            {candidate.online ? <span className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-success ring-2 ring-popover" aria-hidden="true" /> : null}
          </span>
        ) : candidate.kind === "all" ? (
          <UsersIcon className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
        ) : candidate.kind === "agent" ? (
          <span className={cn(!usable && "opacity-50")}>
            <AgentAvatar owner={candidate.agent.owner} size="md" />
          </span>
        ) : candidate.kind === "session" ? (
          <span className={cn(!usable && "opacity-50")}>
            <AgentAvatar owner={candidate.share.agent.owner} size="md" />
          </span>
        ) : candidate.kind === "my_session" ? (
          <MessageSquareIcon className={cn("size-4 shrink-0 text-subtle-foreground", !usable && "opacity-50")} aria-hidden="true" />
        ) : (
          <MessageSquarePlusIcon className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
        )}
        <span className="min-w-0 flex-1 truncate">{renderPrimaryText(candidate)}</span>
        <span className="shrink-0 text-caption text-subtle-foreground">{renderSecondaryText(candidate)}</span>
      </div>
    );
  };

  return (
    <div
      className={cn(
        "absolute z-30 flex flex-col overflow-hidden rounded-md border border-border bg-popover shadow-3",
        placement === "bottom"
          ? "right-0 top-[calc(100%+6px)] left-0"
          : "right-2 bottom-[calc(100%+6px)] left-2 max-md:right-0 max-md:bottom-full max-md:left-0 max-md:rounded-none max-md:rounded-t-lg max-md:border-x-0",
      )}
      data-testid="mention-picker"
    >
      {phone && onClose !== undefined ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-border pl-3">
          <span className="min-w-0 flex-1 truncate text-caption font-medium text-subtle-foreground">{text.listLabel}</span>
          <button
            type="button"
            aria-label={t.feedback.dialog.close}
            data-testid="mention-picker-close"
            onPointerDown={(event) => event.preventDefault()}
            onClick={onClose}
            className="inline-flex size-11 shrink-0 items-center justify-center text-subtle-foreground outline-none active:bg-muted"
          >
            <XIcon className="size-4" aria-hidden="true" />
          </button>
        </div>
      ) : null}
      <div ref={listRef} id={id} role="listbox" aria-label={text.listLabel} className="max-h-72 overflow-y-auto p-1">
        {people.length > 0 ? (
          <div role="group" aria-label={text.people} data-testid="mention-group" data-group="people">
            <div className="px-2 pt-1 pb-0.5 text-caption font-medium text-subtle-foreground" aria-hidden="true">{text.people}</div>
            {people.map(renderOption)}
          </div>
        ) : null}
        {agents.length > 0 ? (
          <div role="group" aria-label={text.agents} data-testid="mention-group" data-group="agents">
            <div className="flex items-center gap-1 px-2 pt-1.5 pb-0.5 text-caption font-medium text-subtle-foreground" aria-hidden="true">
              <BotIcon className="size-3" />
              {text.agents}
            </div>
            {agents.map(renderOption)}
          </div>
        ) : null}
        {sessions.length > 0 ? (
          <div role="group" aria-label={text.sessions} data-testid="mention-group" data-group="sessions">
            <div className="flex items-center gap-1 px-2 pt-1.5 pb-0.5 text-caption font-medium text-subtle-foreground" aria-hidden="true">
              <MessageSquareIcon className="size-3" />
              {text.sessions}
            </div>
            {sessions.map(renderOption)}
          </div>
        ) : null}
        {mySessions.length > 0 ? (
          <div role="group" aria-label={text.mySessions} data-testid="mention-group" data-group="my_sessions">
            <div className="px-2 pt-1.5 pb-0.5 text-caption font-medium text-subtle-foreground" aria-hidden="true">{text.mySessions}</div>
            {mySessions.map(renderOption)}
          </div>
        ) : null}
        {candidates.length === 0 ? (
          <div className="px-2 py-2 text-small text-subtle-foreground" role="presentation">
            {loading ? text.loading : text.noMatch}
          </div>
        ) : null}
      </div>
      {showOfflineHint ? (
        <p id={hintId} className="m-0 border-t border-border px-3 py-1.5 text-caption text-subtle-foreground">
          {text.offlineHint}
        </p>
      ) : null}
    </div>
  );
}
