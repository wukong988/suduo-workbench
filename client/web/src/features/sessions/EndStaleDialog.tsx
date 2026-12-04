import type { SessionListItemDto, SessionPinDto } from "@suduo/client-contracts";
import { useRef, useState } from "react";
import { useT } from "../../i18n/provider.js";
import type { SessionUiStatus } from "../../ui/session-status.js";
import { Button } from "@/components/ui/button";
import {
  AdaptiveDialog as Dialog,
  AdaptiveDialogContent as DialogContent,
  AdaptiveDialogDescription as DialogDescription,
  AdaptiveDialogFooter as DialogFooter,
  AdaptiveDialogHeader as DialogHeader,
  AdaptiveDialogTitle as DialogTitle,
} from "@/components/ui/adaptive-dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { staleGeneralSessions, type SessionMarks } from "./session-list.js";

/** 可选的天数（会话列表已结束分栏 4.3）。 */
const STALE_DAYS = [7, 30] as const;

/**
 * 把一段时间没动的普通会话标为已结束（会话列表已结束分栏 4.3、R6）：选 7 / 30 天，先写会标几个；
 * 卡住、搁置、置顶的，和运行中、等你确认、上一轮失败的不动。0 个时按钮置灰。
 */
export function EndStaleDialog({
  open,
  onOpenChange,
  items,
  marks,
  pins,
  statusOf,
  onConfirm,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  items: readonly SessionListItemDto[];
  marks: SessionMarks | undefined;
  pins: readonly SessionPinDto[];
  statusOf(item: SessionListItemDto): SessionUiStatus;
  onConfirm(targets: SessionListItemDto[]): void;
}) {
  const t = useT();
  const text = t.conversation.list.ended.stale;
  const [days, setDays] = useState<(typeof STALE_DAYS)[number]>(30);
  // 确认后焦点由列表放（「已结束」分栏名）：关对话框时不还给原来的「⋯」，它可能已经跟着组没了。
  const confirmed = useRef(false);
  // 对话框开着才数；开着期间列表刷新，数也跟着变。
  const targets = open ? staleGeneralSessions(items, { days, now: Date.now(), marks, pins, statusOf }) : [];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        size="sm"
        data-testid="session-end-stale-dialog"
        onOpenAutoFocus={() => {
          confirmed.current = false;
        }}
        onCloseAutoFocus={(event) => {
          if (confirmed.current) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>{text.title}</DialogTitle>
          <DialogDescription>{text.description}</DialogDescription>
        </DialogHeader>
        <RadioGroup
          aria-label={text.daysLabel}
          value={String(days)}
          onValueChange={(value) => setDays(value === "7" ? 7 : 30)}
          className="gap-2.5"
          data-testid="session-end-stale-days"
        >
          {STALE_DAYS.map((value) => (
            <label key={value} className="flex cursor-pointer items-center gap-2 text-small text-foreground">
              <RadioGroupItem value={String(value)} />
              {text.days(value)}
            </label>
          ))}
        </RadioGroup>
        <p className="m-0 text-small text-muted-foreground" aria-live="polite" data-testid="session-end-stale-count">
          {targets.length === 0 ? text.none : text.count(targets.length)}
        </p>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            {t.feedback.dialog.cancel}
          </Button>
          <Button variant="primary" disabled={targets.length === 0} onClick={() => {
              confirmed.current = true;
              onConfirm(targets);
            }}
            data-testid="session-end-stale-confirm"
          >
            {text.confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
