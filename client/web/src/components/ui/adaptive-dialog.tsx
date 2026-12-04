import type { ComponentProps } from "react";
import { useLayoutTier } from "@/ui/layout-tier";
import {
  BottomSheet,
  BottomSheetClose,
  BottomSheetContent,
  BottomSheetDescription,
  BottomSheetFooter,
  BottomSheetHeader,
  BottomSheetOverlay,
  BottomSheetPortal,
  BottomSheetTitle,
  BottomSheetTrigger,
} from "./bottom-sheet";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
} from "./dialog";

/**
 * 自适应弹窗（手机端适配技术设计 §2.3）：
 * 与 `dialog.tsx` 同名同参；电脑 / 平板渲染原 Radix Dialog（DOM 与样式不变），
 * 手机档渲染底部面板（BottomSheet）。
 */

function AdaptiveDialog(props: ComponentProps<typeof Dialog>) {
  const phone = useLayoutTier() === "phone";
  if (phone) {
    return (
      <BottomSheet
        {...(props.open === undefined ? {} : { open: props.open })}
        {...(props.defaultOpen === undefined ? {} : { defaultOpen: props.defaultOpen })}
        {...(props.onOpenChange === undefined ? {} : { onOpenChange: props.onOpenChange })}
        {...(props.modal === undefined ? {} : { modal: props.modal })}
      >
        {props.children}
      </BottomSheet>
    );
  }
  return <Dialog {...props} />;
}

function AdaptiveDialogTrigger(props: ComponentProps<typeof DialogTrigger>) {
  const phone = useLayoutTier() === "phone";
  return phone ? <BottomSheetTrigger {...props} /> : <DialogTrigger {...props} />;
}

function AdaptiveDialogPortal(props: ComponentProps<typeof DialogPortal>) {
  const phone = useLayoutTier() === "phone";
  return phone ? <BottomSheetPortal {...props} /> : <DialogPortal {...props} />;
}

function AdaptiveDialogClose(props: ComponentProps<typeof DialogClose>) {
  const phone = useLayoutTier() === "phone";
  return phone ? <BottomSheetClose {...props} /> : <DialogClose {...props} />;
}

function AdaptiveDialogOverlay(props: ComponentProps<typeof DialogOverlay>) {
  const phone = useLayoutTier() === "phone";
  return phone ? <BottomSheetOverlay {...props} /> : <DialogOverlay {...props} />;
}

function AdaptiveDialogContent({
  size = "md",
  mobileSize = "auto",
  showCloseButton = true,
  className,
  children,
  ...props
}: ComponentProps<typeof DialogContent> & {
  /** 手机档的面板高度：auto（最大 90dvh）或 full（撑满视口，如项目设置 / 新建需求）。 */
  mobileSize?: "auto" | "full";
}) {
  const phone = useLayoutTier() === "phone";
  if (phone) {
    return (
      <BottomSheetContent
        size={mobileSize}
        showCloseButton={showCloseButton}
        className={className}
        {...props}
      >
        {children}
      </BottomSheetContent>
    );
  }
  return (
    <DialogContent size={size} showCloseButton={showCloseButton} className={className} {...props}>
      {children}
    </DialogContent>
  );
}

function AdaptiveDialogHeader(props: ComponentProps<typeof DialogHeader>) {
  const phone = useLayoutTier() === "phone";
  return phone ? <BottomSheetHeader {...props} /> : <DialogHeader {...props} />;
}

function AdaptiveDialogFooter(props: ComponentProps<typeof DialogFooter>) {
  const phone = useLayoutTier() === "phone";
  return phone ? <BottomSheetFooter {...props} /> : <DialogFooter {...props} />;
}

function AdaptiveDialogTitle(props: ComponentProps<typeof DialogTitle>) {
  const phone = useLayoutTier() === "phone";
  return phone ? <BottomSheetTitle {...props} /> : <DialogTitle {...props} />;
}

function AdaptiveDialogDescription(props: ComponentProps<typeof DialogDescription>) {
  const phone = useLayoutTier() === "phone";
  return phone ? <BottomSheetDescription {...props} /> : <DialogDescription {...props} />;
}

export {
  AdaptiveDialog,
  AdaptiveDialogTrigger,
  AdaptiveDialogPortal,
  AdaptiveDialogClose,
  AdaptiveDialogOverlay,
  AdaptiveDialogContent,
  AdaptiveDialogHeader,
  AdaptiveDialogFooter,
  AdaptiveDialogTitle,
  AdaptiveDialogDescription,
};
