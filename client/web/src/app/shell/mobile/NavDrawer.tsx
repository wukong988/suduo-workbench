import { Drawer } from "vaul";
import { useT } from "../../../i18n/provider.js";
import { Sidebar } from "../Sidebar.js";

/**
 * 手机端左侧导航抽屉（手机端适配技术设计 §2.2，原型 02）：
 * 基于 vaul 从左滑出、宽 85%（上限 340px）；内容直接复用 Sidebar 展开形态。
 */
export function NavDrawer({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
}) {
  const t = useT();
  return (
    <Drawer.Root
      direction="left"
      open={open}
      onOpenChange={onOpenChange}
      shouldScaleBackground={false}
    >
      <Drawer.Portal>
        <Drawer.Overlay
          data-testid="mobile-nav-drawer-overlay"
          className="fixed inset-0 z-50 bg-scrim"
        />
        <Drawer.Content
          data-testid="mobile-nav-drawer"
          aria-describedby={undefined}
          className="fixed inset-y-0 left-0 z-50 flex h-dvh w-[85vw] max-w-[340px] flex-col border-r border-border bg-background pt-(--safe-top) pb-(--safe-bottom) shadow-dialog outline-none"
        >
          <Drawer.Title className="sr-only">{t.shell.mobile.navDrawerTitle}</Drawer.Title>
          <Sidebar
            collapsed={false}
            onToggleCollapse={() => onOpenChange(false)}
            mobileDrawer
            onNavigate={() => onOpenChange(false)}
          />
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
