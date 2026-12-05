import { Check, ChevronLeft, ChevronRight, XIcon } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useId,
  useMemo,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Slot } from "@radix-ui/react-slot";
import { Drawer } from "vaul";
import { cn } from "@/lib/utils";
import { useT } from "@/i18n/provider";
import { useLayoutTier } from "@/ui/layout-tier";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./dropdown-menu";
import { SheetLayerContext, sheetLayerZIndex, useSheetLayer } from "./sheet-layer";

/**
 * 自适应菜单（手机端适配技术设计 §2.3）：
 * 与 `dropdown-menu.tsx` 同名同参；电脑 / 平板渲染原 Radix DropdownMenu（DOM 与样式不变），
 * 手机档渲染底部操作面板（每行 ≥ 48px，Sub 展开为面板内的下一级并带返回）。
 */

interface PhoneMenuContextValue {
  open: boolean;
  setOpen(next: boolean): void;
  activeSub: { id: string; title: ReactNode } | null;
  openSub(id: string, title: ReactNode): void;
  closeSub(): void;
  submenuHost: HTMLDivElement | null;
  setSubmenuHost(el: HTMLDivElement | null): void;
}

const PhoneMenuContext = createContext<PhoneMenuContextValue | null>(null);
const PhoneSubContext = createContext<string | null>(null);
const PhoneRadioContext = createContext<{
  value?: string | undefined;
  onValueChange?: ((value: string) => void) | undefined;
} | null>(null);

function AdaptiveMenu({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  modal,
  children,
  ...rest
}: ComponentProps<typeof DropdownMenu>) {
  const phone = useLayoutTier() === "phone";
  const depth = useSheetLayer();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const [activeSub, setActiveSub] = useState<{ id: string; title: ReactNode } | null>(null);
  const [submenuHost, setSubmenuHost] = useState<HTMLDivElement | null>(null);

  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      if (!next) setActiveSub(null);
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );
  const openSub = useCallback((id: string, title: ReactNode) => setActiveSub({ id, title }), []);
  const closeSub = useCallback(() => setActiveSub(null), []);

  const ctx = useMemo<PhoneMenuContextValue>(
    () => ({ open, setOpen, activeSub, openSub, closeSub, submenuHost, setSubmenuHost }),
    [open, setOpen, activeSub, openSub, closeSub, submenuHost],
  );

  if (!phone) {
    return (
      <DropdownMenu
        {...(controlledOpen === undefined ? {} : { open: controlledOpen })}
        defaultOpen={defaultOpen}
        {...(onOpenChange === undefined ? {} : { onOpenChange })}
        {...(modal === undefined ? {} : { modal })}
        {...rest}
      >
        {children}
      </DropdownMenu>
    );
  }

  // 手机上的菜单一律是模态底部面板（带遮罩、不点穿）：调用方为电脑下拉菜单传的 modal={false} 不适用。
  // 已在别的底部面板里时用 NestedRoot，点菜单项不会把外层面板当成「点到外面」关掉。
  return (
    <PhoneMenuContext.Provider value={ctx}>
      {depth > 0 ? (
        <Drawer.NestedRoot open={open} onOpenChange={setOpen}>
          {children}
        </Drawer.NestedRoot>
      ) : (
        <Drawer.Root open={open} onOpenChange={setOpen} shouldScaleBackground={false} modal>
          {children}
        </Drawer.Root>
      )}
    </PhoneMenuContext.Provider>
  );
}

function AdaptiveMenuTrigger(props: ComponentProps<typeof DropdownMenuTrigger>) {
  const phone = useLayoutTier() === "phone";
  if (!phone) return <DropdownMenuTrigger {...props} />;
  return <Drawer.Trigger {...props} />;
}

function AdaptiveMenuGroup({ children, ...props }: ComponentProps<typeof DropdownMenuGroup>) {
  const phone = useLayoutTier() === "phone";
  if (!phone) return <DropdownMenuGroup {...props}>{children}</DropdownMenuGroup>;
  return (
    <div role="group" className="flex flex-col" {...props}>
      {children}
    </div>
  );
}

function AdaptiveMenuPortal({ children, ...props }: ComponentProps<typeof DropdownMenuPortal>) {
  const phone = useLayoutTier() === "phone";
  if (!phone) return <DropdownMenuPortal {...props}>{children}</DropdownMenuPortal>;
  return <>{children}</>;
}

function AdaptiveMenuContent({
  className,
  children,
  title,
  subtitle,
  sideOffset,
  align,
  side,
  ...props
}: ComponentProps<typeof DropdownMenuContent> & {
  /** 手机档底部面板顶部标题（可选；电脑档忽略）。 */
  title?: string;
  /** 手机档底部面板副标题（可选；电脑档忽略）。 */
  subtitle?: string;
}) {
  const phone = useLayoutTier() === "phone";
  const menu = useContext(PhoneMenuContext);
  const depth = useSheetLayer();
  const t = useT();

  if (!phone) {
    return (
      <DropdownMenuContent
        className={className}
        {...(sideOffset === undefined ? {} : { sideOffset })}
        {...(align === undefined ? {} : { align })}
        {...(side === undefined ? {} : { side })}
        {...props}
      >
        {children}
      </DropdownMenuContent>
    );
  }

  const activeSub = menu?.activeSub ?? null;
  const layerStyle = depth > 0 ? { zIndex: sheetLayerZIndex(depth) } : undefined;

  return (
    <Drawer.Portal>
      <Drawer.Overlay className="fixed inset-0 z-60 bg-scrim" {...(layerStyle === undefined ? {} : { style: layerStyle })} />
      <Drawer.Content
        data-slot="adaptive-menu-sheet"
        {...(layerStyle === undefined ? {} : { style: layerStyle })}
        className={cn(
          "fixed inset-x-0 bottom-0 z-60 flex max-h-[90dvh] flex-col rounded-t-[16px] border-t border-border bg-popover text-popover-foreground shadow-dialog outline-none",
          "pb-(--safe-bottom)",
        )}
      >
        <div className="flex shrink-0 justify-center pt-2.5 pb-1" aria-hidden="true">
          <span className="h-1 w-9 rounded-full bg-border-strong" />
        </div>
        {activeSub !== null ? (
          <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 pb-2">
            <button
              type="button"
              aria-label={t.shell.mobile.back}
              data-testid="adaptive-menu-sub-back"
              onClick={() => menu?.closeSub()}
              className="inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronLeft className="size-5" />
            </button>
            <Drawer.Title className="m-0 min-w-0 flex-1 truncate text-section font-semibold text-foreground">
              {activeSub.title}
            </Drawer.Title>
          </div>
        ) : title !== undefined ? (
          <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 pt-1 pb-3">
            <div className="min-w-0 flex-1">
              <Drawer.Title className="m-0 truncate text-section font-semibold text-foreground">
                {title}
              </Drawer.Title>
              {subtitle === undefined ? null : (
                <Drawer.Description className="m-0 mt-0.5 truncate text-caption text-subtle-foreground">
                  {subtitle}
                </Drawer.Description>
              )}
            </div>
            <Drawer.Close
              aria-label={t.feedback.dialog.close}
              className="inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-subtle-foreground hover:bg-muted hover:text-foreground"
            >
              <XIcon className="size-4.5" />
            </Drawer.Close>
          </div>
        ) : (
          <Drawer.Title className="sr-only">{t.shell.mobile.menuTitle}</Drawer.Title>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1.5">
          <SheetLayerContext.Provider value={depth + 1}>
            <div role="menu" className={cn("flex flex-col", activeSub !== null && "hidden")}>
              {children}
            </div>
            {activeSub !== null ? (
              <div ref={(el) => menu?.setSubmenuHost(el)} role="menu" className="flex flex-col" />
            ) : null}
          </SheetLayerContext.Provider>
        </div>
      </Drawer.Content>
    </Drawer.Portal>
  );
}

function AdaptiveMenuItem({
  className,
  variant = "default",
  disabled,
  onSelect,
  onClick,
  asChild,
  children,
  ...props
}: ComponentProps<typeof DropdownMenuItem>) {
  const phone = useLayoutTier() === "phone";
  const menu = useContext(PhoneMenuContext);

  if (!phone) {
    return (
      <DropdownMenuItem
        className={className}
        variant={variant}
        {...(disabled === undefined ? {} : { disabled })}
        {...(onSelect === undefined ? {} : { onSelect })}
        {...(onClick === undefined ? {} : { onClick })}
        {...(asChild === undefined ? {} : { asChild })}
        {...props}
      >
        {children}
      </DropdownMenuItem>
    );
  }

  const forwardedTestId = (props as Record<string, unknown>)["data-testid"];
  const testIdSpread = typeof forwardedTestId === "string" ? { "data-testid": forwardedTestId } : {};
  // asChild（菜单项本身是链接）时把行的样式与点击合到子元素上，不再渲染 <button><a> 嵌套。
  const Comp = asChild === true ? Slot : "button";

  return (
    <Comp
      {...(asChild === true ? {} : { type: "button" as const, disabled })}
      {...(asChild === true && disabled === true ? { "aria-disabled": true } : {})}
      role="menuitem"
      data-variant={variant}
      data-slot="adaptive-menu-item"
      title={props.title}
      {...testIdSpread}
      onClick={(event) => {
        if (disabled) {
          event.preventDefault();
          return;
        }
        onClick?.(event as unknown as Parameters<NonNullable<typeof onClick>>[0]);
        const synthetic = new Event("select", { cancelable: true });
        onSelect?.(synthetic);
        if (!synthetic.defaultPrevented) {
          menu?.setOpen(false);
        }
      }}
      className={cn(
        "flex min-h-12 w-full items-center gap-3 px-4 py-2.5 text-left text-body text-foreground outline-none transition-colors active:bg-muted disabled:pointer-events-none disabled:opacity-45",
        "[&_svg]:pointer-events-none [&_svg]:size-4.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
        variant === "danger" && "text-danger [&_svg]:text-danger!",
        className,
      )}
    >
      {children}
    </Comp>
  );
}

function AdaptiveMenuLabel({ className, children, ...props }: ComponentProps<typeof DropdownMenuLabel>) {
  const phone = useLayoutTier() === "phone";
  if (!phone) {
    return (
      <DropdownMenuLabel className={className} {...props}>
        {children}
      </DropdownMenuLabel>
    );
  }
  return (
    <div className={cn("px-4 pt-2.5 pb-1 text-caption font-medium text-subtle-foreground", className)}>
      {children}
    </div>
  );
}

function AdaptiveMenuSeparator({ className, ...props }: ComponentProps<typeof DropdownMenuSeparator>) {
  const phone = useLayoutTier() === "phone";
  if (!phone) return <DropdownMenuSeparator className={className} {...props} />;
  return <div role="separator" className={cn("my-1.5 h-px bg-border", className)} />;
}

function AdaptiveMenuShortcut(props: ComponentProps<typeof DropdownMenuShortcut>) {
  const phone = useLayoutTier() === "phone";
  if (phone) return null;
  return <DropdownMenuShortcut {...props} />;
}

function AdaptiveMenuSub({ children, ...props }: ComponentProps<typeof DropdownMenuSub>) {
  const phone = useLayoutTier() === "phone";
  const subId = useId();
  if (!phone) return <DropdownMenuSub {...props}>{children}</DropdownMenuSub>;
  return <PhoneSubContext.Provider value={subId}>{children}</PhoneSubContext.Provider>;
}

function AdaptiveMenuSubTrigger({
  className,
  disabled,
  children,
  ...props
}: ComponentProps<typeof DropdownMenuSubTrigger>) {
  const phone = useLayoutTier() === "phone";
  const menu = useContext(PhoneMenuContext);
  const subId = useContext(PhoneSubContext);

  if (!phone) {
    return (
      <DropdownMenuSubTrigger
        className={className}
        {...(disabled === undefined ? {} : { disabled })}
        {...props}
      >
        {children}
      </DropdownMenuSubTrigger>
    );
  }

  const forwardedTestId = (props as Record<string, unknown>)["data-testid"];
  const testIdSpread = typeof forwardedTestId === "string" ? { "data-testid": forwardedTestId } : {};

  return (
    <button
      type="button"
      role="menuitem"
      aria-haspopup="menu"
      disabled={disabled}
      data-slot="adaptive-menu-sub-trigger"
      {...testIdSpread}
      onClick={() => {
        if (disabled || subId === null) return;
        menu?.openSub(subId, children);
      }}
      className={cn(
        "flex min-h-12 w-full items-center gap-3 px-4 py-2.5 text-left text-body text-foreground outline-none transition-colors active:bg-muted disabled:pointer-events-none disabled:opacity-45",
        "[&_svg]:pointer-events-none [&_svg]:size-4.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
        className,
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-3">{children}</span>
      <ChevronRight className="ml-auto size-4 text-subtle-foreground" />
    </button>
  );
}

function AdaptiveMenuSubContent({ children, ...props }: ComponentProps<typeof DropdownMenuSubContent>) {
  const phone = useLayoutTier() === "phone";
  const menu = useContext(PhoneMenuContext);
  const subId = useContext(PhoneSubContext);

  if (!phone) {
    return <DropdownMenuSubContent {...props}>{children}</DropdownMenuSubContent>;
  }

  if (menu === null || subId === null || menu.activeSub?.id !== subId || menu.submenuHost === null) {
    return null;
  }
  return createPortal(<>{children}</>, menu.submenuHost);
}

function AdaptiveMenuRadioGroup({
  value,
  onValueChange,
  children,
  ...props
}: ComponentProps<typeof DropdownMenuRadioGroup>) {
  const phone = useLayoutTier() === "phone";
  const ctx = useMemo(() => ({ value, onValueChange }), [value, onValueChange]);
  if (!phone) {
    return (
      <DropdownMenuRadioGroup
        {...(value === undefined ? {} : { value })}
        {...(onValueChange === undefined ? {} : { onValueChange })}
        {...props}
      >
        {children}
      </DropdownMenuRadioGroup>
    );
  }
  return (
    <PhoneRadioContext.Provider value={ctx}>
      <div role="group" className="flex flex-col">
        {children}
      </div>
    </PhoneRadioContext.Provider>
  );
}

function AdaptiveMenuRadioItem({
  value,
  disabled,
  className,
  children,
  ...props
}: ComponentProps<typeof DropdownMenuRadioItem>) {
  const phone = useLayoutTier() === "phone";
  const menu = useContext(PhoneMenuContext);
  const radio = useContext(PhoneRadioContext);

  if (!phone) {
    return (
      <DropdownMenuRadioItem
        value={value}
        {...(disabled === undefined ? {} : { disabled })}
        className={className}
        {...props}
      >
        {children}
      </DropdownMenuRadioItem>
    );
  }

  const checked = radio?.value === value;
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      disabled={disabled}
      data-slot="adaptive-menu-radio-item"
      onClick={() => {
        if (disabled) return;
        radio?.onValueChange?.(value);
        menu?.setOpen(false);
      }}
      className={cn(
        "flex min-h-12 w-full items-center gap-3 px-4 py-2.5 text-left text-body text-foreground outline-none transition-colors active:bg-muted disabled:pointer-events-none disabled:opacity-45",
        "[&_svg]:pointer-events-none [&_svg]:size-4.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
        className,
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-3">{children}</span>
      {checked ? <Check className="ml-auto size-4.5 text-primary-text!" /> : null}
    </button>
  );
}

export {
  AdaptiveMenu,
  AdaptiveMenuTrigger,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuLabel,
  AdaptiveMenuSeparator,
  AdaptiveMenuShortcut,
  AdaptiveMenuGroup,
  AdaptiveMenuPortal,
  AdaptiveMenuSub,
  AdaptiveMenuSubContent,
  AdaptiveMenuSubTrigger,
  AdaptiveMenuRadioGroup,
  AdaptiveMenuRadioItem,
};
