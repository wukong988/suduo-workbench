import type { RoomMessageDto } from "@suduo/cloud-contracts";
import { MoreHorizontalIcon } from "lucide-react";
import type { ReactNode } from "react";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Button } from "@/components/ui/button";
import { useT } from "../../../i18n/provider.js";
import type { Messages } from "../../../i18n/messages/index.js";
import { draftKey, updateDraft } from "../drafts.js";
import { messageAuthorName } from "../model.js";

/**
 * 手机端讨论卡片复用工具：
 * - 多于 2 个操作按钮时，超出部分收进「更多」（AdaptiveMenu 底部面板）；
 * - 将某条消息引用到当前房间 / 话题的输入框草稿。
 */
export interface PhoneOverflowAction {
  id: string;
  label: string;
  icon?: ReactNode;
  variant?: "default" | "danger";
  disabled?: boolean;
  onSelect(): void;
}

export function PhoneCardMoreMenu({
  actions,
  title,
}: {
  actions: readonly PhoneOverflowAction[];
  title?: string;
}) {
  const t = useT();
  if (actions.length === 0) return null;
  return (
    <AdaptiveMenu>
      <AdaptiveMenuTrigger asChild>
        <Button
          size="sm"
          variant="secondary"
          className="min-h-11 min-w-11 shrink-0 px-3"
          aria-label={t.rooms.card.moreActions}
          data-testid="room-card-more"
        >
          <MoreHorizontalIcon className="size-4" aria-hidden="true" />
          <span>{t.rooms.card.more}</span>
        </Button>
      </AdaptiveMenuTrigger>
      <AdaptiveMenuContent align="end" title={title ?? t.rooms.card.moreActions}>
        {actions.map((item) => (
          <AdaptiveMenuItem
            key={item.id}
            {...(item.variant === undefined ? {} : { variant: item.variant })}
            {...(item.disabled === undefined ? {} : { disabled: item.disabled })}
            onSelect={item.onSelect}
          >
            {item.icon}
            {item.label}
          </AdaptiveMenuItem>
        ))}
      </AdaptiveMenuContent>
    </AdaptiveMenu>
  );
}

/** 把消息正文按引用块格式写入对应房间 / 话题的草稿，便于在手机端「引用到输入框」。 */
export function quoteMessageIntoDraft(
  message: RoomMessageDto,
  threadRootId: string | null,
  t: Messages,
): void {
  const body = message.body.replace(/\r\n?/gu, "\n").trim();
  if (body === "") return;
  const author = messageAuthorName(message, t);
  const lines = body.split("\n");
  const quoted = [
    `> ${t.rooms.requirementRooms.lastMessage(author, lines[0] ?? "")}`,
    ...lines.slice(1).map((line) => `> ${line}`),
  ].join("\n");
  const key = draftKey(message.roomId, threadRootId);
  updateDraft(key, (current) => {
    const existing = current.text;
    const prefix = existing.trim() === "" ? `${quoted}\n\n` : `${existing.trimEnd()}\n\n${quoted}\n\n`;
    return { ...current, text: prefix };
  });
}
