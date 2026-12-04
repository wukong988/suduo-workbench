import { REQUIREMENT_PRIORITIES, type RequirementPriority } from "@suduo/cloud-contracts";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuSeparator,
  AdaptiveMenuShortcut,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { PriorityIcon } from "@/components/ui/priority-icon";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { requirementPriorityLabel } from "../../../ui/requirement-priority.js";
import { useT } from "../../../i18n/provider.js";

/** 菜单里的顺序与数字键：1 紧急 … 4 低，0 无优先级。 */
const OPTIONS: ReadonlyArray<{ value: RequirementPriority | null; key: string }> = [
  ...REQUIREMENT_PRIORITIES.map((value, index) => ({ value, key: String(index + 1) })),
  { value: null, key: "0" },
];

/** 手机端列表与详情属性摘要共用的优先级徽标色板（只用 tokens.css 语义变量）。 */
export function priorityBadgeClass(priority: RequirementPriority): string {
  switch (priority) {
    case "urgent":
    case "high":
      return "bg-danger-soft text-danger";
    case "medium":
      return "bg-warning-soft text-warning";
    case "low":
      return "bg-muted text-muted-foreground";
  }
}

/** 需求优先级选项列表：供 PriorityMenu 与手机端行操作二级面板复用。 */
export function PriorityMenuItems({
  priority,
  onPick,
  showShortcuts = true,
}: {
  priority: RequirementPriority | null;
  onPick(next: RequirementPriority | null): void;
  showShortcuts?: boolean;
}) {
  return (
    <>
      {OPTIONS.map((option) => (
        <PriorityOption
          key={option.key}
          option={option}
          current={priority}
          onPick={onPick}
          showShortcuts={showShortcuts}
        />
      ))}
    </>
  );
}

/**
 * 需求优先级菜单：紧急 / 高 / 中 / 低 / 无，数字键 1–4、0 直接选择。
 * 触发器由调用方决定外观（新建对话框、速览面板、详情属性栏各不相同）；用法同 StatusMenu。
 * 电脑 / 平板渲染下拉菜单，手机档经 AdaptiveMenu 渲染底部面板。
 */
export function PriorityMenu({
  priority,
  onChange,
  pending = false,
  disabled = false,
  trigger,
  align = "start",
  title,
}: {
  priority: RequirementPriority | null;
  onChange(next: RequirementPriority | null): void;
  pending?: boolean;
  disabled?: boolean;
  trigger?: ReactNode;
  align?: "start" | "end";
  /** 手机档底部面板标题（缺省「修改优先级」）。 */
  title?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const pick = (next: RequirementPriority | null) => {
    setOpen(false);
    if (next !== priority) onChange(next);
  };
  const label = requirementPriorityLabel(priority, t);
  return (
    <AdaptiveMenu open={open} onOpenChange={(next) => setOpen(next && !pending)}>
      <AdaptiveMenuTrigger asChild disabled={disabled} aria-disabled={pending || undefined}>
        {trigger ?? (
          <button
            type="button"
            data-testid="priority-menu-trigger"
            aria-label={t.requirements.priorityMenu.triggerLabel(label, pending)}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-small font-medium text-foreground outline-none",
              "hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 aria-disabled:opacity-60 data-[state=open]:bg-muted",
              priority === null && "text-subtle-foreground",
            )}
          >
            {pending ? <Spinner size="sm" className="text-subtle-foreground" /> : <PriorityIcon priority={priority} aria-hidden="true" />}
            {label}
            <ChevronDownIcon className="size-3.5 text-subtle-foreground" />
          </button>
        )}
      </AdaptiveMenuTrigger>
      <AdaptiveMenuContent
        align={align}
        title={title ?? t.requirements.mobile.changePriority}
        className="w-48"
        onKeyDown={(event) => {
          const option = OPTIONS.find((item) => item.key === event.key);
          if (option !== undefined && !event.metaKey && !event.ctrlKey && !event.altKey) {
            event.preventDefault();
            pick(option.value);
          }
        }}
      >
        <PriorityMenuItems priority={priority} onPick={pick} />
      </AdaptiveMenuContent>
    </AdaptiveMenu>
  );
}

function PriorityOption({
  option,
  current,
  onPick,
  showShortcuts,
}: {
  option: { value: RequirementPriority | null; key: string };
  current: RequirementPriority | null;
  onPick(next: RequirementPriority | null): void;
  showShortcuts: boolean;
}) {
  const t = useT();
  return (
    <>
      {option.value === null ? <AdaptiveMenuSeparator /> : null}
      <AdaptiveMenuItem onSelect={() => onPick(option.value)}>
        <PriorityIcon priority={option.value} aria-hidden="true" />
        <span
          data-priority-option={option.value ?? "none"}
          className={cn("flex-1", option.value === current && "font-semibold")}
        >
          {requirementPriorityLabel(option.value, t)}
        </span>
        {option.value === current ? <CheckIcon className="size-4 text-primary-text!" /> : null}
        {showShortcuts ? <AdaptiveMenuShortcut>{option.key}</AdaptiveMenuShortcut> : null}
      </AdaptiveMenuItem>
    </>
  );
}
