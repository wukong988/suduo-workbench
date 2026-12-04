import {
  REQUIREMENT_STATUSES,
  type RequirementStatus,
} from "@suduo/cloud-contracts";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuShortcut,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Spinner } from "@/components/ui/spinner";
import { StatusIcon } from "@/components/ui/status-icon";
import { cn } from "@/lib/utils";
import { requirementStatusLabel } from "../../../ui/requirement-status.js";
import { useT } from "../../../i18n/provider.js";

/** 菜单项里的状态图标语义色（压过 AdaptiveMenuItem 默认的 `[&_svg]:text-muted-foreground`）。 */
export const STATUS_MENU_ICON_COLOR: Record<RequirementStatus, string> = {
  draft: "text-status-draft!",
  in_refinement: "text-status-refine!",
  ready_for_development: "text-status-todo!",
  in_development: "text-status-dev!",
  in_testing: "text-status-test!",
  completed: "text-status-done!",
  on_hold: "text-status-hold!",
};

/**
 * 需求状态选项列表：供 StatusMenu 与手机端行操作二级面板复用，保持顺序、图标与文案一致。
 */
export function StatusMenuItems({
  status,
  onPick,
  showShortcuts = true,
}: {
  status: RequirementStatus;
  onPick(next: RequirementStatus): void;
  showShortcuts?: boolean;
}) {
  return (
    <>
      {REQUIREMENT_STATUSES.map((item, index) => (
        <AdaptiveMenuItem
          key={item}
          onSelect={() => onPick(item)}
        >
          <StatusIcon status={item} aria-hidden="true" className={STATUS_MENU_ICON_COLOR[item]} />
          <span data-status-option={item} className={cn("flex-1", item === status && "font-semibold")}>
            {requirementStatusLabel(item)}
          </span>
          {item === status ? <CheckIcon className="size-4 text-primary-text!" /> : null}
          {showShortcuts ? <AdaptiveMenuShortcut>{index + 1}</AdaptiveMenuShortcut> : null}
        </AdaptiveMenuItem>
      ))}
    </>
  );
}

/**
 * 需求状态菜单：七个状态按流程顺序排列，数字键 1–7 直接选择。
 * 触发器由调用方决定外观（看板卡片、速览面板、详情属性栏各不相同）。
 * 电脑 / 平板渲染下拉菜单，手机档经 AdaptiveMenu 渲染底部面板。
 * 保存中触发器只标记 aria-disabled、不真正禁用，焦点不会因此丢失；选当前状态不重复提交。
 */
export function StatusMenu({
  status,
  onChange,
  pending = false,
  disabled = false,
  trigger,
  align = "start",
  title,
}: {
  status: RequirementStatus;
  onChange(next: RequirementStatus): void;
  pending?: boolean;
  disabled?: boolean;
  trigger?: ReactNode;
  align?: "start" | "end";
  /** 手机档底部面板标题（缺省「修改状态」）。 */
  title?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const pick = (next: RequirementStatus) => {
    setOpen(false);
    if (next !== status) onChange(next);
  };
  return (
    <AdaptiveMenu open={open} onOpenChange={(next) => setOpen(next && !pending)}>
      <AdaptiveMenuTrigger asChild disabled={disabled} aria-disabled={pending || undefined}>
        {trigger ?? (
          <button
            type="button"
            aria-label={t.requirements.statusMenu.triggerLabel(requirementStatusLabel(status), pending)}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-small font-medium text-foreground outline-none",
              "hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 aria-disabled:opacity-60 data-[state=open]:bg-muted",
            )}
          >
            {pending ? <Spinner size="sm" className="text-subtle-foreground" /> : <StatusIcon status={status} aria-hidden="true" />}
            {requirementStatusLabel(status)}
            <ChevronDownIcon className="size-3.5 text-subtle-foreground" />
          </button>
        )}
      </AdaptiveMenuTrigger>
      <AdaptiveMenuContent
        align={align}
        title={title ?? t.requirements.mobile.changeStatus}
        className="w-52"
        onKeyDown={(event) => {
          const index = Number(event.key) - 1;
          const next = REQUIREMENT_STATUSES[index];
          if (next !== undefined && !event.metaKey && !event.ctrlKey && !event.altKey) {
            event.preventDefault();
            pick(next);
          }
        }}
      >
        <StatusMenuItems status={status} onPick={pick} />
      </AdaptiveMenuContent>
    </AdaptiveMenu>
  );
}
