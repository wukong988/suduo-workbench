import { CheckIcon, LockKeyholeIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { useT } from "../../../i18n/provider.js";
import { settingAnchorId, type SettingsSectionId } from "../sections.js";

/**
 * 设置页的行式布局（需求 §4.7）：每组一个标题 + 说明，下面一行一项——左边标题与说明，右边控件。
 * 保存语义靠控件形态区分：开关 / 单选即时生效并在原位显示「已保存」；多字段表单用底部保存条。
 */

export function SettingsSection({
  id,
  title,
  breadcrumb,
  description,
  badge,
  actions,
  children,
}: {
  id: SettingsSectionId;
  /** 不用分组名做标题时（AI Agent 下某家的详情页用 Agent 的名字）。 */
  title?: ReactNode;
  /** 标题上方的返回路径（详情页回到分组）。 */
  breadcrumb?: ReactNode;
  description?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const sectionTitle = useT().settings.sections[id];
  return (
    <section aria-labelledby={`settings-${id}-title`} className="flex flex-col" data-testid={`settings-group-${id}`}>
      <header className="mb-2 flex flex-col gap-1 max-md:mb-2 max-md:gap-2">
        {breadcrumb}
        <div className="flex min-h-8 flex-wrap items-center gap-2.5 max-md:min-h-0 max-md:gap-2">
          <h2 id={`settings-${id}-title`} className="m-0 text-page font-semibold text-foreground max-md:sr-only">
            {title ?? sectionTitle}
          </h2>
          {badge}
          {actions === undefined ? null : (
            <div className="ml-auto flex items-center gap-2 max-md:ml-0 max-md:w-full max-md:flex-wrap max-md:[&>a]:min-h-11 max-md:[&>button]:min-h-11">
              {actions}
            </div>
          )}
        </div>
        {description === undefined ? null : <p className="m-0 text-small text-muted-foreground max-md:px-1 max-md:text-caption">{description}</p>}
      </header>
      {children}
    </section>
  );
}

/**
 * 分组里的一块（详情页的「状态与安装」「接入」「权限」等）：小标题 + 说明，下面照常是一行一项。
 * `id` 同时是块的锚点（`#codex-access` 这类地址能直接落到块上）。
 */
export function SettingsBlock({
  id,
  title,
  description,
  badge,
  actions,
  children,
  ...rest
}: {
  id: string;
  title: ReactNode;
  description?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
} & Omit<ComponentProps<"section">, "id" | "title" | "children">) {
  return (
    <section
      id={settingAnchorId(id)}
      aria-labelledby={`${settingAnchorId(id)}-title`}
      className="mt-6 flex scroll-mt-6 flex-col max-md:mt-5"
      {...rest}
    >
      <header className="flex flex-col gap-1 border-b border-border pb-2 max-md:border-b-0 max-md:px-1 max-md:pb-1">
        <div className="flex min-h-7 flex-wrap items-center gap-2.5 max-md:min-h-6 max-md:gap-2">
          <h3
            id={`${settingAnchorId(id)}-title`}
            className="m-0 text-section font-semibold text-foreground max-md:text-caption max-md:font-medium max-md:text-subtle-foreground"
          >
            {title}
          </h3>
          {badge}
          {actions === undefined ? null : (
            <div className="ml-auto flex items-center gap-2 max-md:[&>a]:min-h-11 max-md:[&>button]:min-h-11">{actions}</div>
          )}
        </div>
        {description === undefined ? null : <p className="m-0 text-small text-muted-foreground max-md:text-caption">{description}</p>}
      </header>
      {children}
    </section>
  );
}

export const rowLabelId = (anchor: string) => `${settingAnchorId(anchor)}-label`;
export const rowDescId = (anchor: string) => `${settingAnchorId(anchor)}-desc`;

export function SettingsRow({
  anchor,
  title,
  description,
  htmlFor,
  status,
  stacked = false,
  aliases,
  children,
  className,
}: {
  anchor: string;
  /** 眼下不显示的几行的锚点：搜到它们时落到这一行（如「接入方式」替没选到的那种方式下的行，A2）。 */
  aliases?: readonly string[];
  title: ReactNode;
  description?: ReactNode;
  /** 控件是单个输入框时，标题渲染成它的 <label>。 */
  htmlFor?: string;
  /** 标题旁的原位状态（已保存 / 锁定等）。 */
  status?: ReactNode;
  /** 控件较宽（单选卡片、列表）时上下排列。 */
  stacked?: boolean;
  children?: ReactNode;
  className?: string;
}) {
  const TitleTag = htmlFor === undefined ? "span" : "label";
  return (
    <div
      id={settingAnchorId(anchor)}
      data-setting-row={anchor}
      {...(aliases === undefined || aliases.length === 0 ? {} : { "data-setting-aliases": aliases.join(" ") })}
      className={cn(
        "scroll-mt-6 border-b border-border py-[18px] last:border-b-0 data-[flash=true]:animate-flash",
        stacked
          ? "flex flex-col gap-3 max-md:mt-4 max-md:gap-2 max-md:border-b-0 max-md:py-0"
          : "grid grid-cols-1 gap-3 @xl:grid-cols-[200px_minmax(0,1fr)] @xl:gap-7 max-md:mt-2.5 max-md:min-h-11 max-md:grid-cols-1 max-md:rounded-lg max-md:border max-md:border-border max-md:bg-card max-md:px-4 max-md:py-3.5 max-md:last:border-b",
        className,
      )}
    >
      <div className={cn("flex min-w-0 flex-col gap-0.5", stacked && "max-md:px-1")}>
        <div className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1 max-md:min-h-5">
          <TitleTag
            id={rowLabelId(anchor)}
            {...(htmlFor === undefined ? {} : { htmlFor })}
            className={cn(
              "text-body font-medium text-foreground",
              stacked && "max-md:text-caption max-md:font-medium max-md:text-subtle-foreground",
            )}
          >
            {title}
          </TitleTag>
          {status}
        </div>
        {description === undefined ? null : (
          <p id={rowDescId(anchor)} className={cn("m-0 text-small text-muted-foreground", stacked && "max-md:text-caption")}>
            {description}
          </p>
        )}
      </div>
      {children === undefined ? null : (
        <div
          className={cn(
            "flex min-w-0 flex-col justify-center gap-2",
            "max-md:[&_input:not([type=checkbox]):not([type=radio])]:min-h-11 max-md:[&_input:not([type=checkbox]):not([type=radio])]:text-[16px]",
            "max-md:[&_textarea]:text-[16px]",
            "max-md:[&_[data-slot=select-trigger]]:min-h-11 max-md:[&_[data-slot=select-trigger]]:w-full",
          )}
        >
          {children}
        </div>
      )}
    </div>
  );
}

/** 行列表的外框：用于代码目录、Skills、MCP、诊断等「一行一个对象」的列表。 */
export function ItemList({ label, className, ...rest }: ComponentProps<"ul"> & { label: string }) {
  return (
    <ul
      aria-label={label}
      className={cn("m-0 list-none overflow-hidden rounded-md border border-border p-0 max-md:rounded-lg max-md:bg-card", className)}
      {...rest}
    />
  );
}

export function ItemRow({ className, ...rest }: ComponentProps<"li">) {
  return (
    <li
      className={cn(
        "flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2.5 last:border-b-0 max-md:min-h-12 max-md:px-3.5 max-md:py-3",
        className,
      )}
      {...rest}
    />
  );
}

export type SaveState = "idle" | "saving" | "saved";

/**
 * 即时生效控件的原位反馈：保存中显示「正在保存…」，成功后「已保存」停留 2 秒；
 * 失败时回到 idle（失败提示与回滚由调用方的 mutation 负责）。
 */
export function useSaveIndicator(): [SaveState, (work: Promise<unknown> | (() => void)) => void] {
  const [state, setState] = useState<SaveState>("idle");
  const timer = useRef<number | null>(null);
  const token = useRef(0);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  const track = useCallback((work: Promise<unknown> | (() => void)) => {
    const current = ++token.current;
    if (timer.current !== null) window.clearTimeout(timer.current);
    const done = () => {
      if (current !== token.current) return;
      setState("saved");
      timer.current = window.setTimeout(() => setState("idle"), 2_000);
    };
    if (typeof work === "function") {
      work();
      done();
      return;
    }
    setState("saving");
    work.then(done, () => {
      if (current === token.current) setState("idle");
    });
  }, []);
  return [state, track];
}

export function SaveStatus({ state }: { state: SaveState }) {
  const text = useT().settings.saveStatus;
  return (
    <span aria-live="polite" className="inline-flex items-center">
      {state === "saving" ? (
        <span className="inline-flex items-center gap-1 text-caption text-subtle-foreground">
          <Spinner size="sm" />
          {text.saving}
        </span>
      ) : null}
      {state === "saved" ? (
        <span className="inline-flex items-center gap-1 text-caption text-success" data-testid="settings-saved-flash">
          <CheckIcon aria-hidden="true" className="size-3.5" />
          {text.saved}
        </span>
      ) : null}
    </span>
  );
}

/** 被管理员限制的设置：说清是谁限制的、该找谁，而不是只把控件灰掉。 */
export function LockNote({ children }: { children: ReactNode }) {
  return (
    <p className="m-0 flex items-start gap-1.5 text-small text-warning" data-testid="settings-lock-reason">
      <LockKeyholeIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

const PILL_TONE = {
  success: "bg-success-soft text-success",
  warning: "bg-warning-soft text-warning",
  danger: "bg-danger-soft text-danger",
  neutral: "bg-muted text-muted-foreground",
} as const;

/** 分组标题旁的状态胶囊（已连接 / 未配置 / 有提醒）。 */
export function StatusPill({ tone, children }: { tone: keyof typeof PILL_TONE; children: ReactNode }) {
  return (
    <span
      className={cn("inline-flex h-[22px] items-center gap-1.5 rounded-full px-2 text-caption font-medium", PILL_TONE[tone])}
      data-tone={tone}
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {children}
    </span>
  );
}

/** 首次读取时的骨架：按行式布局画。 */
export function SectionSkeleton({ rows = 3, label }: { rows?: number; label: string }) {
  return (
    <div aria-busy="true" aria-label={label} className="flex flex-col">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="grid grid-cols-1 gap-3 border-b border-border py-[18px] last:border-b-0 @xl:grid-cols-[200px_minmax(0,1fr)] @xl:gap-7">
          <div className="flex flex-col gap-2">
            <Skeleton className="h-3.5 w-24" />
            <Skeleton className="h-3 w-40" />
          </div>
          <Skeleton className="h-8 w-full max-w-80" />
        </div>
      ))}
    </div>
  );
}
