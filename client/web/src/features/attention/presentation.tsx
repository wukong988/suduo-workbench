import type { AttentionItemKind } from "@suduo/client-contracts";
import {
  AlertTriangleIcon,
  AtSignIcon,
  ClipboardCheckIcon,
  FileDiffIcon,
  HandIcon,
  ScanSearchIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { Messages } from "../../i18n/messages/index.js";

export type AttentionTone = "warning" | "danger" | "primary";

export const ATTENTION_RAIL_CLASS: Record<AttentionTone, string> = {
  warning: "bg-warning",
  danger: "bg-danger",
  primary: "bg-primary",
};

export const ATTENTION_PILL_CLASS: Record<AttentionTone, string> = {
  warning: "bg-warning-soft text-warning",
  danger: "bg-danger-soft text-danger",
  primary: "bg-primary-soft text-primary-text",
};

export function attentionKindTone(kind: AttentionItemKind): AttentionTone {
  switch (kind) {
    case "approval":
      return "warning";
    case "failed_turn":
      return "danger";
    case "delegation_verdict":
    case "review":
    case "room_mention":
    case "change_proposal":
      return "primary";
  }
}

export function attentionKindLabel(kind: AttentionItemKind, t: Messages): string {
  return t.myWork.attention.kinds[kind];
}

export function AttentionKindIcon({ kind, className }: { kind: AttentionItemKind; className?: string }): ReactNode {
  const tone = attentionKindTone(kind);
  const colorClass =
    tone === "warning" ? "text-warning" : tone === "danger" ? "text-danger" : "text-primary-text";
  const merged = cn("size-4 shrink-0", colorClass, className);
  switch (kind) {
    case "approval":
      return <HandIcon className={merged} aria-hidden="true" />;
    case "failed_turn":
      return <AlertTriangleIcon className={merged} aria-hidden="true" />;
    case "delegation_verdict":
      return <ClipboardCheckIcon className={merged} aria-hidden="true" />;
    case "review":
      return <ScanSearchIcon className={merged} aria-hidden="true" />;
    case "room_mention":
      return <AtSignIcon className={merged} aria-hidden="true" />;
    case "change_proposal":
      return <FileDiffIcon className={merged} aria-hidden="true" />;
  }
}
