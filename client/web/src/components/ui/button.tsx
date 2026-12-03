import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { useEffect, useRef, useState, type ComponentProps, type MouseEvent, type ReactNode } from "react";
import { useTouchDevice } from "@/app/touch";
import { cn } from "@/lib/utils";
import { Popover, PopoverAnchor, PopoverContent } from "./popover";
import { Spinner } from "./spinner";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./tooltip";

/**
 * 按钮（技术设计 §5.1）。
 * - 变体：primary（每处最多一个）/ secondary / ghost / danger / danger-ghost / link。
 *   旧名 default / outline / destructive 仍可用，分别等同 primary / secondary / danger。
 * - 尺寸跟随密度令牌：sm 28 / md 32 / lg 36（紧凑档各减 4）。
 * - loading：前置加载圈 + aria-busy，期间点击无效。
 * - disabledReason：禁用时悬停说明原因（触屏上点按打开、点别处关闭），避免"按不动又不知道为什么"。
 */
const buttonVariants = cva(
  [
    "relative inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-sm font-medium no-underline select-none",
    "transition-[background-color,border-color,color,box-shadow] duration-(--dur-fast)",
    "outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card",
    "disabled:cursor-not-allowed disabled:opacity-45 aria-disabled:cursor-not-allowed aria-disabled:opacity-45",
    "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  ].join(" "),
  {
    variants: {
      variant: {
        primary: "bg-primary text-primary-foreground hover:bg-primary-hover",
        secondary: "border border-border-strong bg-card text-foreground hover:bg-muted",
        ghost: "text-muted-foreground hover:bg-muted hover:text-foreground",
        danger: "bg-destructive text-destructive-foreground hover:brightness-95",
        "danger-ghost": "text-danger hover:bg-danger-soft",
        link: "h-auto! px-0! text-primary-text underline-offset-4 hover:underline",
        default: "bg-primary text-primary-foreground hover:bg-primary-hover",
        outline: "border border-border-strong bg-card text-foreground hover:bg-muted",
        destructive: "bg-destructive text-destructive-foreground hover:brightness-95",
      },
      size: {
        sm: "h-(--ctl-h-sm) px-2.5 text-caption",
        md: "h-(--ctl-h) px-3 text-small",
        lg: "h-(--ctl-h-lg) px-4 text-body",
        icon: "size-(--ctl-h) p-0",
        "icon-sm": "size-(--ctl-h-sm) p-0",
        default: "h-(--ctl-h) px-3 text-small",
      },
    },
    defaultVariants: { variant: "secondary", size: "md" },
  },
);

type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>["variant"]>;

const PRIMARY_LIKE: ReadonlySet<ButtonVariant> = new Set(["primary", "default"]);

function Button({
  className,
  variant,
  size,
  asChild = false,
  loading = false,
  disabledReason,
  wrapperClassName,
  disabled,
  children,
  onClick,
  ...props
}: ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
    loading?: boolean;
    disabledReason?: ReactNode;
    /** 带 disabledReason 时外层包装元素的类名（例如 w-full / flex-1）。 */
    wrapperClassName?: string;
  }) {
  const [reasonOpen, setReasonOpen] = useState(false);
  const touch = useTouchDevice();
  const wrapperRef = useRef<HTMLSpanElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const hasDisabledReason = disabledReason !== undefined && disabledReason !== null;
  const reasonVisible = Boolean(disabled) && reasonOpen;

  useEffect(() => {
    if (!disabled && reasonOpen) setReasonOpen(false);
  }, [disabled, reasonOpen]);

  // 触屏上点按提示之外的区域时关闭提示（同时监听 pointerdown 与 click，兼顾真机触摸与单测）。
  useEffect(() => {
    if (!touch || !reasonVisible) return;
    const closeIfOutside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (wrapperRef.current?.contains(target) || contentRef.current?.contains(target)) return;
      setReasonOpen(false);
    };
    document.addEventListener("pointerdown", closeIfOutside);
    document.addEventListener("click", closeIfOutside);
    return () => {
      document.removeEventListener("pointerdown", closeIfOutside);
      document.removeEventListener("click", closeIfOutside);
    };
  }, [touch, reasonVisible]);

  const Comp = asChild ? Slot : "button";
  const resolvedVariant: ButtonVariant = variant ?? "secondary";
  const button = (
    <Comp
      aria-busy={loading || undefined}
      data-loading={loading || undefined}
      data-variant={PRIMARY_LIKE.has(resolvedVariant) ? "primary" : resolvedVariant}
      className={cn(
        buttonVariants({ variant, size, className }),
        loading && "cursor-progress",
        hasDisabledReason && "touch:disabled:pointer-events-none",
      )}
      disabled={asChild ? undefined : disabled}
      onClick={
        loading
          ? (event: MouseEvent<HTMLButtonElement>) => event.preventDefault()
          : onClick
      }
      {...props}
    >
      {asChild ? (
        children
      ) : (
        <>
          {loading ? <Spinner /> : null}
          {children}
        </>
      )}
    </Comp>
  );
  if (hasDisabledReason) {
    // 传了禁用原因就始终保留同一层包装：禁用 / 可用切换时按钮 DOM 不重建，焦点与引用不丢。
    // 提示始终受控：只有禁用时才可能打开，恢复可用时立即收起。
    if (touch) {
      return (
        <Popover
          open={reasonVisible}
          onOpenChange={(next) => setReasonOpen(Boolean(disabled) && next)}
        >
          <PopoverAnchor asChild>
            <span
              ref={wrapperRef}
              className={cn("inline-flex", wrapperClassName)}
              tabIndex={disabled ? 0 : undefined}
              onClick={() => {
                if (disabled) setReasonOpen((open) => !open);
              }}
            >
              {button}
            </span>
          </PopoverAnchor>
          <PopoverContent
            ref={contentRef}
            align="center"
            role="tooltip"
            className="z-90 w-auto max-w-[280px] rounded-sm border-0 bg-foreground px-2 py-1.5 text-caption text-background shadow-overlay"
            onPointerDownOutside={(event) => {
              const target = event.target;
              if (target instanceof Node && wrapperRef.current?.contains(target)) {
                event.preventDefault();
              }
            }}
          >
            {disabledReason}
          </PopoverContent>
        </Popover>
      );
    }
    return (
      <TooltipProvider>
        <Tooltip open={reasonVisible} onOpenChange={setReasonOpen}>
          <TooltipTrigger asChild>
            <span className={cn("inline-flex", wrapperClassName)} tabIndex={disabled ? 0 : undefined}>
              {button}
            </span>
          </TooltipTrigger>
          <TooltipContent>{disabledReason}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }
  return button;
}

export { Button, buttonVariants };
