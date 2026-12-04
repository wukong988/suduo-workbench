import { Toaster as SonnerToaster } from "sonner";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { useLayoutTier } from "@/ui/layout-tier";
import { currentResolvedTheme, type ResolvedTheme } from "@/ui/theme";

/**
 * 全局提示宿主（sonner）。
 * - 电脑 / 平板：位置右下，宽 360，最多同时 3 条；
 * - 手机档（§2.5）：位置顶部居中，整宽 `calc(100vw - 24px)`，偏移顶部安全区，最多 2 条。
 * 样式完全走语义令牌，跟随亮暗主题；调用方统一通过 ui/message.tsx 的 showMessage()，不直接依赖 sonner。
 */
function Toaster() {
  const [theme, setTheme] = useState<ResolvedTheme>(() => currentResolvedTheme());
  const phone = useLayoutTier() === "phone";
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(currentResolvedTheme()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  const phoneOffset = { top: "calc(var(--safe-top) + 12px)", left: 12, right: 12 };
  return (
    <SonnerToaster
      theme={theme}
      position={phone ? "top-center" : "bottom-right"}
      visibleToasts={phone ? 2 : 3}
      gap={8}
      offset={phone ? phoneOffset : 20}
      {...(phone ? { mobileOffset: phoneOffset } : {})}
      toastOptions={{
        unstyled: true,
        classNames: {
          toast: cn(
            "group flex items-start gap-2.5 rounded-md bg-popover px-3.5 py-3 text-small text-popover-foreground shadow-overlay",
            phone ? "w-[calc(100vw-24px)]" : "w-[360px]",
          ),
          title: "font-medium text-foreground",
          description: "text-muted-foreground",
          icon: "mt-px flex shrink-0 items-center [&_svg]:size-4",
          success: "[&_[data-icon]]:text-success",
          error: "[&_[data-icon]]:text-danger",
          warning: "[&_[data-icon]]:text-warning",
          info: "[&_[data-icon]]:text-primary-text",
          actionButton:
            "ml-auto shrink-0 rounded-sm px-2 py-1 text-small font-medium text-primary-text hover:bg-popover-hover",
          cancelButton: "shrink-0 rounded-sm px-2 py-1 text-small text-muted-foreground hover:bg-popover-hover",
          closeButton: "text-subtle-foreground",
        },
      }}
    />
  );
}

export { Toaster };
