import { useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useT } from "../../i18n/provider.js";
import { CommandSearchPanel } from "./CommandSearchPanel.js";
import { setCommandPaletteOpen, useCommandPaletteOpen } from "./shell-actions.js";

/** ⌘K 命令面板：电脑端放在对话框里；主体抽到 CommandSearchPanel 供手机 /search 页复用。 */
export function CommandPalette({ onToggleSidebar }: { onToggleSidebar(): void }) {
  const open = useCommandPaletteOpen();
  const t = useT();
  const [query, setQuery] = useState("");

  const close = () => {
    setCommandPaletteOpen(false);
    setQuery("");
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? setCommandPaletteOpen(true) : close())}>
      <DialogContent
        showCloseButton={false}
        size="md"
        className="top-[18vh] translate-y-0 gap-0 overflow-hidden p-0"
        aria-describedby={undefined}
      >
        <DialogTitle className="sr-only">{t.shell.commandPalette.title}</DialogTitle>
        <CommandSearchPanel
          variant="dialog"
          enabled={open}
          query={query}
          onQueryChange={setQuery}
          onToggleSidebar={onToggleSidebar}
          onDone={close}
        />
      </DialogContent>
    </Dialog>
  );
}
