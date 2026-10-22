import { CheckIcon, XIcon } from "lucide-react";
import { sessionStatusLabel, type SessionUiStatus } from "../../ui/session-status.js";
import { cn } from "@/lib/utils";

/**
 * 会话状态标记（技术设计 §3.2）：形状 + 颜色双编码。
 * 运行中 强调色实心点、慢而轻地呼吸；等你确认 警告色实心点明暗闪烁、外加一圈淡光晕（会话列表按来源分组与置顶 4.6，
 * 让它成为列表里最显眼的）；失败 危险色叉；已完成 成功色对勾；空闲 空心圆。
 * 系统开了「减少动态效果」时都不动（全局样式统一关掉动画），等你确认仍靠外圈光晕与运行中区分。
 */
export function SessionStatusDot({ status, className }: { status: SessionUiStatus; className?: string }) {
  const label = sessionStatusLabel(status);
  const box = cn("relative inline-flex size-3.5 shrink-0 items-center justify-center", className);
  switch (status) {
    case "running":
      return (
        <span className={box} role="img" aria-label={label} data-status="running">
          <span className="size-2 animate-breathe-soft rounded-full bg-primary" />
        </span>
      );
    case "approval":
      return (
        <span className={box} role="img" aria-label={label} data-status="approval">
          <span className="absolute size-3.5 rounded-full border border-warning/50 bg-warning-soft" />
          <span className="relative size-2 animate-blink rounded-full bg-warning" />
        </span>
      );
    case "error":
      return (
        <span className={box} role="img" aria-label={label}>
          <XIcon className="size-3.5 text-danger" strokeWidth={2.5} />
        </span>
      );
    case "completed":
      return (
        <span className={box} role="img" aria-label={label}>
          <CheckIcon className="size-3.5 text-success" strokeWidth={2.5} />
        </span>
      );
    case "idle":
      return (
        <span className={box} role="img" aria-label={label}>
          <span className="size-2 rounded-full border-[1.5px] border-subtle-foreground" />
        </span>
      );
  }
}
