import { Drawer } from "vaul";
import { XIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";
import { useT } from "@/i18n/provider";

/**
 * 底部面板（手机端适配技术设计 §2.3，基于 vaul）：
 * 带拖拽把手、底部安全区、默认最大高度 90dvh、内容可滚动；
 * `size="full"` 时撑满视口（用于项目设置、新建需求等大表单）。
 */
function BottomSheet({
  shouldScaleBackground = false,
  ...props
}: ComponentProps<typeof Drawer.Root>) {
  return <Drawer.Root shouldScaleBackground={shouldScaleBackground} {...props} />;
}

const BottomSheetTrigger = Drawer.Trigger;
const BottomSheetPortal = Drawer.Portal;
const BottomSheetClose = Drawer.Close;

function BottomSheetOverlay({ className, ...props }: ComponentProps<typeof Drawer.Overlay>) {
  return (
    <Drawer.Overlay
      data-slot="bottom-sheet-overlay"
      className={cn("fixed inset-0 z-60 bg-scrim", className)}
      {...props}
    />
  );
}

function BottomSheetContent({
  className,
  children,
  size = "auto",
  showHandle = true,
  showCloseButton = false,
  ...props
}: ComponentProps<typeof Drawer.Content> & {
  size?: "auto" | "full";
  showHandle?: boolean;
  showCloseButton?: boolean;
}) {
  const t = useT();
  return (
    <BottomSheetPortal>
      <BottomSheetOverlay />
      <Drawer.Content
        data-slot="bottom-sheet-content"
        data-sheet-size={size}
        className={cn(
          "fixed inset-x-0 bottom-0 z-60 flex flex-col border-t border-border bg-popover text-popover-foreground shadow-dialog outline-none",
          "pb-(--safe-bottom)",
          size === "full"
            ? "h-[calc(100dvh-var(--safe-top))] max-h-[calc(100dvh-var(--safe-top))] rounded-t-[14px]"
            : "max-h-[90dvh] rounded-t-[16px]",
          className,
        )}
        {...props}
      >
        {showHandle ? (
          <div className="flex shrink-0 justify-center pt-2.5 pb-1" aria-hidden="true">
            <span className="h-1 w-9 rounded-full bg-border-strong" />
          </div>
        ) : null}
        {showCloseButton ? (
          <Drawer.Close
            aria-label={t.feedback.dialog.close}
            className="absolute top-2.5 right-2.5 inline-flex size-11 items-center justify-center rounded-sm text-subtle-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <XIcon className="size-4.5" />
          </Drawer.Close>
        ) : null}
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 pt-2 pb-4">
          {children}
        </div>
      </Drawer.Content>
    </BottomSheetPortal>
  );
}

function BottomSheetHeader({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("flex flex-col gap-1 pr-10", className)} {...props} />;
}

function BottomSheetFooter({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("mt-2 flex items-center justify-end gap-2", className)} {...props} />;
}

function BottomSheetTitle({ className, ...props }: ComponentProps<typeof Drawer.Title>) {
  return (
    <Drawer.Title className={cn("m-0 text-section font-semibold text-foreground", className)} {...props} />
  );
}

function BottomSheetDescription({ className, ...props }: ComponentProps<typeof Drawer.Description>) {
  return <Drawer.Description className={cn("m-0 text-small text-muted-foreground", className)} {...props} />;
}

export {
  BottomSheet,
  BottomSheetTrigger,
  BottomSheetPortal,
  BottomSheetClose,
  BottomSheetOverlay,
  BottomSheetContent,
  BottomSheetHeader,
  BottomSheetFooter,
  BottomSheetTitle,
  BottomSheetDescription,
};
