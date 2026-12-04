import type { SystemOpenTarget } from "@suduo/client-contracts";
import { ChevronDownIcon, CodeIcon, FileIcon, FolderIcon, TerminalIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { isRemote } from "../app/remote.js";
import { useT } from "../i18n/provider.js";

const TARGET_META: {
  mode: SystemOpenTarget;
  testid: string;
  icon: typeof FileIcon;
}[] = [
  { mode: "open", testid: "open-with-system", icon: FileIcon },
  { mode: "reveal", testid: "reveal-in-folder", icon: FolderIcon },
  { mode: "vscode", testid: "open-in-vscode", icon: CodeIcon },
  { mode: "terminal", testid: "open-in-terminal", icon: TerminalIcon },
];

/** 「用…打开」下拉：按本机探测到的可用目标显示；一个都没有时不显示。 */
export function OpenMenu(props: {
  path: string;
  targets: SystemOpenTarget[];
  onOpen(path: string, mode: SystemOpenTarget): void;
  label?: string;
}) {
  const t = useT();
  // 远程访问时不显示「在 Mac 上打开」类入口。
  if (isRemote()) {
    return null;
  }
  const entries = TARGET_META.filter((meta) => props.targets.includes(meta.mode));
  if (entries.length === 0) {
    return null;
  }
  return (
    <AdaptiveMenu modal={false}>
      <AdaptiveMenuTrigger asChild>
        <Button size="sm" variant="ghost" data-testid="open-menu">
          {props.label ?? t.workbench.openMenu.label}
          <ChevronDownIcon />
        </Button>
      </AdaptiveMenuTrigger>
      <AdaptiveMenuContent align="end" className="w-44" title={props.label ?? t.workbench.openMenu.label}>
        {entries.map((meta) => {
          const Icon = meta.icon;
          return (
            <AdaptiveMenuItem key={meta.mode} data-testid={meta.testid} onSelect={() => props.onOpen(props.path, meta.mode)}>
              <Icon />
              {t.workbench.openMenu.targets[meta.mode]}
            </AdaptiveMenuItem>
          );
        })}
      </AdaptiveMenuContent>
    </AdaptiveMenu>
  );
}
