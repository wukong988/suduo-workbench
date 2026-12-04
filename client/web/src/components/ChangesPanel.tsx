import type { SystemOpenTarget } from "@suduo/client-contracts";
import { ChevronLeftIcon, ChevronRightIcon, FileDiffIcon, PanelRightCloseIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { WorkspaceChange } from "../api/client.js";
import { DiffStat } from "../features/sessions/stream/TurnView.js";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { EnvPanel } from "./EnvPanel.js";
import { useT } from "../i18n/provider.js";
import { useLayoutTier } from "../ui/layout-tier.js";
import { cn } from "@/lib/utils";

/**
 * 会话检查面板（需求 §4.5；主理会话成员栏 R4）：成员 / 改动 / 需求 / 环境 / 文件 五个标签。
 * - 成员：组内会话的主理与执行 Agent 及其任务（由调用方按组内会话条件传入）；
 * - 改动：相对会话开始前新建、修改、删除的文件，点开看 diff；
 * - 需求：关联需求 / Lark 行的完整内容（由调用方传入）；
 * - 环境：目录、分支、检查点时间线与恢复；
 * - 文件：项目文件树，点开预览。
 */
export type SidePanelTab = "members" | "changes" | "requirement" | "env" | "files";

export const SIDE_PANEL_TABS: readonly SidePanelTab[] = ["members", "changes", "requirement", "env", "files"];

/**
 * 打开会话时默认显示哪个标签（会话右栏需求完整内容 4.4；主理会话成员栏 R4.2）：标签记在浏览器里、跨会话沿用。
 * - 组内会话（groupSession 为 true）在这个会话里没点过别的标签时，默认显示「成员」；
 * - 不是组内会话时，记下的「成员」退回「改动」；
 * - 记的是「需求」、而这个会话确定没有关联需求 / Lark 行（linked 为 false）时显示「改动」，记的值不变；
 * - 还不知道（会话上下文在读或读不到，linked 为 null）时照常显示「需求」——读不到要在那里说原因、给重试。
 * 只管默认：在这个会话里点过的标签照点的显示（调用方负责）。
 */
export function shownSidePanelTab(stored: SidePanelTab, linked: boolean | null, groupSession = false): SidePanelTab {
  if (groupSession) return "members";
  if (stored === "members") return "changes";
  return stored === "requirement" && linked === false ? "changes" : stored;
}

/** 长路径中间省略：尽量保留开头目录与完整文件名，供手机档改动列表、文件树、查看器头部共用。 */
export function truncateMiddlePath(path: string, maxChars = 36): string {
  if (path.length <= maxChars || maxChars < 8) return path;
  const slash = path.lastIndexOf("/");
  if (slash > 0) {
    const fileName = path.slice(slash + 1);
    // 文件名本身还能放进尾部预算时，保留开头若干字符 + /…/ + 完整文件名。
    const prefixBudget = maxChars - fileName.length - 3;
    if (prefixBudget >= 3) {
      const prefix = path.slice(0, prefixBudget).replace(/\/+$/, "");
      return `${prefix}/…/${fileName}`;
    }
  }
  const head = Math.max(4, Math.floor((maxChars - 1) * 0.45));
  const tail = maxChars - 1 - head;
  return `${path.slice(0, head)}…${path.slice(path.length - tail)}`;
}

const GROUPS = ["created", "modified", "deleted"] as const;

export function ChangesPanel(props: {
  membersPanel?: ReactNode;
  /** 成员数（主理 1 + 执行 Agent 数）；未给或为 0 时不显示数字。 */
  membersCount?: number;
  fileTree?: ReactNode;
  requirementPanel?: ReactNode;
  tab?: SidePanelTab;
  onTabChange?(tab: SidePanelTab): void;
  changes: WorkspaceChange[];
  additions: number;
  deletions: number;
  projectId: string;
  projectRoot: string;
  /** 会话在独立工作目录里干活时的目录：「环境」标签只说明，不给原目录的检查点与还原。 */
  isolatedPath?: string;
  running: boolean;
  openTargets: SystemOpenTarget[];
  onOpen(path: string): void;
  onCollapse(): void;
  onSystemOpen(path: string, mode: SystemOpenTarget): void;
  onError(message: string): void;
}) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const [innerTab, setInnerTab] = useState<SidePanelTab>("changes");
  const tab = props.tab ?? innerTab;
  const setTab = (next: SidePanelTab) => {
    setInnerTab(next);
    props.onTabChange?.(next);
  };
  const showingMembers = tab === "members" && props.membersPanel !== undefined;
  const effectivePhoneTab: SidePanelTab =
    tab === "members" && props.membersPanel === undefined
      ? "changes"
      : tab === "requirement" && props.requirementPanel === undefined
        ? "changes"
        : tab === "files" && props.fileTree === undefined
          ? "changes"
          : tab;

  if (phone) {
    const mobile = t.conversation.runtime.mobileViewer;
    return (
      <aside className="flex h-full min-h-0 flex-col bg-background" aria-label={t.workbench.inspector.label}>
        {/* 手机档全屏检查面板顶栏：返回会话 + 标题（原型 12） */}
        <header className="shrink-0 border-b border-border bg-card pt-(--safe-top)">
          <div className="flex h-12 items-center gap-1 px-2 [@media(max-height:480px)]:h-10">
            <button
              type="button"
              onClick={props.onCollapse}
              data-testid="mobile-inspector-back"
              aria-label={t.workbench.viewer.back}
              className="inline-flex min-h-11 min-w-11 shrink-0 items-center gap-0.5 rounded-sm pr-2 pl-1 text-body font-medium text-foreground outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronLeftIcon className="size-5 shrink-0" aria-hidden="true" />
              <span>{mobile.backToSession}</span>
            </button>
            <h1 className="m-0 min-w-0 flex-1 truncate text-section font-semibold text-foreground">
              {t.workbench.inspector.label}
            </h1>
          </div>
        </header>

        <Tabs
          value={effectivePhoneTab}
          onValueChange={(value) => setTab(value as SidePanelTab)}
          className="flex min-h-0 flex-1 flex-col gap-0"
        >
          {/* 横向标签栏：仅列出当前会话可用的标签（原型 12） */}
          <div className="shrink-0 overflow-x-auto border-b border-border bg-card px-2">
            <TabsList className="flex h-11 w-full min-w-max items-stretch gap-0 border-0">
              {props.membersPanel === undefined ? null : (
                <TabsTrigger
                  value="members"
                  data-testid="side-tab-members"
                  className="h-11 min-h-11 flex-1 shrink-0 px-3 text-body data-[state=active]:border-primary data-[state=active]:text-primary-text"
                >
                  {t.collab.members.tab}
                  {props.membersCount !== undefined && props.membersCount > 0 ? (
                    <span className="ml-1 text-caption opacity-80" data-testid="side-tab-members-count">
                      {props.membersCount}
                    </span>
                  ) : null}
                </TabsTrigger>
              )}
              <TabsTrigger
                value="changes"
                data-testid="side-tab-changes"
                className="h-11 min-h-11 flex-1 shrink-0 px-3 text-body data-[state=active]:border-primary data-[state=active]:text-primary-text"
              >
                {t.workbench.inspector.tabs.changes}
                {props.changes.length > 0 ? (
                  <span className="ml-1 text-caption opacity-80">{props.changes.length}</span>
                ) : null}
              </TabsTrigger>
              {props.fileTree === undefined ? null : (
                <TabsTrigger
                  value="files"
                  data-testid="side-tab-files"
                  className="h-11 min-h-11 flex-1 shrink-0 px-3 text-body data-[state=active]:border-primary data-[state=active]:text-primary-text"
                >
                  {t.workbench.inspector.tabs.files}
                </TabsTrigger>
              )}
              {props.requirementPanel === undefined ? null : (
                <TabsTrigger
                  value="requirement"
                  data-testid="side-tab-requirement"
                  className="h-11 min-h-11 flex-1 shrink-0 px-3 text-body data-[state=active]:border-primary data-[state=active]:text-primary-text"
                >
                  {t.workbench.inspector.tabs.requirement}
                </TabsTrigger>
              )}
              <TabsTrigger
                value="env"
                data-testid="side-tab-env"
                className="h-11 min-h-11 flex-1 shrink-0 px-3 text-body data-[state=active]:border-primary data-[state=active]:text-primary-text"
              >
                {t.workbench.inspector.tabs.env}
              </TabsTrigger>
            </TabsList>
          </div>

          <TabsContent
            value={effectivePhoneTab}
            className={cn(
              "mt-0 min-h-0 flex-1 bg-background",
              showingMembers ? "flex flex-col overflow-hidden" : "overflow-y-auto",
            )}
          >
            {showingMembers ? (
              props.membersPanel
            ) : effectivePhoneTab === "requirement" && props.requirementPanel !== undefined ? (
              <div className="px-3.5 py-3 pb-[max(20px,var(--safe-bottom))]">{props.requirementPanel}</div>
            ) : effectivePhoneTab === "files" && props.fileTree !== undefined ? (
              <div className="px-3.5 py-3 pb-[max(20px,var(--safe-bottom))]" data-testid="side-file-tree">
                <div className="overflow-hidden rounded-md border border-border bg-card">{props.fileTree}</div>
              </div>
            ) : effectivePhoneTab === "env" && props.isolatedPath !== undefined ? (
              <p className="m-0 px-4 py-4 text-small break-all text-muted-foreground" data-testid="env-isolated">
                {t.workbench.inspector.isolated(props.isolatedPath)}
              </p>
            ) : effectivePhoneTab === "env" ? (
              <div className="px-3.5 py-3 pb-[max(20px,var(--safe-bottom))]">
                <EnvPanel
                  projectId={props.projectId}
                  projectRoot={props.projectRoot}
                  additions={props.additions}
                  deletions={props.deletions}
                  changedFiles={props.changes.length}
                  refreshKey={`${String(props.changes.length)}|${String(props.additions)}|${props.running ? "r" : "i"}`}
                  running={props.running}
                  openTargets={props.openTargets}
                  onSystemOpen={props.onSystemOpen}
                  onError={props.onError}
                />
              </div>
            ) : (
              <ChangeList
                changes={props.changes}
                additions={props.additions}
                deletions={props.deletions}
                onOpen={props.onOpen}
                phone
              />
            )}
          </TabsContent>
        </Tabs>
      </aside>
    );
  }

  return (
    <aside className="flex h-full min-h-0 flex-col" aria-label={t.workbench.inspector.label}>
      <Tabs value={tab} onValueChange={(value) => setTab(value as SidePanelTab)} className="flex min-h-0 flex-1 flex-col gap-0">
        <div className="flex h-[52px] shrink-0 items-center gap-1 border-b border-border pr-2 pl-3">
          {/*
            面板最窄 320px：英文多个标签放不下默认间距。标签之间用可收缩的间隔代替固定 gap（宽度够时仍是 20px），
            间隔收到最小后，只让「需求」「环境」两个长标签截断，短标签与收起按钮始终完整。
          */}
          <TabsList className="h-full min-w-0 gap-0 border-0">
            {props.membersPanel === undefined ? null : (
              <>
                <TabsTrigger value="members" data-testid="side-tab-members" className="shrink-0">
                  {t.collab.members.tab}
                  {props.membersCount !== undefined && props.membersCount > 0 ? (
                    <span className="ml-1 text-subtle-foreground" data-testid="side-tab-members-count">{props.membersCount}</span>
                  ) : null}
                </TabsTrigger>
                <TabGap />
              </>
            )}
            <TabsTrigger value="changes" data-testid="side-tab-changes" className="shrink-0">
              {t.workbench.inspector.tabs.changes}{props.changes.length > 0 ? <span className="ml-1 text-subtle-foreground">{props.changes.length}</span> : null}
            </TabsTrigger>
            {props.requirementPanel === undefined ? null : (
              <>
                <TabGap />
                <TabsTrigger value="requirement" data-testid="side-tab-requirement" className="min-w-0">
                  <span className="truncate">{t.workbench.inspector.tabs.requirement}</span>
                </TabsTrigger>
              </>
            )}
            <TabGap />
            <TabsTrigger value="env" data-testid="side-tab-env" className="min-w-0">
              <span className="truncate">{t.workbench.inspector.tabs.env}</span>
            </TabsTrigger>
            {props.fileTree === undefined ? null : (
              <>
                <TabGap />
                <TabsTrigger value="files" data-testid="side-tab-files" className="shrink-0">{t.workbench.inspector.tabs.files}</TabsTrigger>
              </>
            )}
          </TabsList>
          <div className="flex-1" />
          <Button size="icon-sm" variant="ghost" aria-label={t.workbench.inspector.collapse} title={t.workbench.inspector.collapseTitle} onClick={props.onCollapse}>
            <PanelRightCloseIcon />
          </Button>
        </div>
        {/* 只渲染当前标签的面板；面板与标签按钮互相关联（aria-controls / aria-labelledby）。 */}
        <TabsContent value={tab} className={cn("mt-0 min-h-0 flex-1", showingMembers ? "flex flex-col overflow-hidden" : "overflow-y-auto")}>
          {showingMembers ? (
            props.membersPanel
          ) : tab === "requirement" && props.requirementPanel !== undefined ? (
            <div className="p-4">{props.requirementPanel}</div>
          ) : tab === "files" && props.fileTree !== undefined ? (
            <div className="p-1.5" data-testid="side-file-tree">{props.fileTree}</div>
          ) : tab === "env" && props.isolatedPath !== undefined ? (
            <p className="m-0 p-4 text-small break-all text-muted-foreground" data-testid="env-isolated">
              {t.workbench.inspector.isolated(props.isolatedPath)}
            </p>
          ) : tab === "env" ? (
            <div className="p-4">
              <EnvPanel
                projectId={props.projectId}
                projectRoot={props.projectRoot}
                additions={props.additions}
                deletions={props.deletions}
                changedFiles={props.changes.length}
                refreshKey={`${String(props.changes.length)}|${String(props.additions)}|${props.running ? "r" : "i"}`}
                running={props.running}
                openTargets={props.openTargets}
                onSystemOpen={props.onSystemOpen}
                onError={props.onError}
              />
            </div>
          ) : (
            <ChangeList changes={props.changes} additions={props.additions} deletions={props.deletions} onOpen={props.onOpen} />
          )}
        </TabsContent>
      </Tabs>
    </aside>
  );
}

/** 手机档紧凑增删统计：仅显示非零侧（新建文件只显 +N，不冗余显示 -0，对照原型 12）。 */
function MobileDiffStat({ additions, deletions }: { additions: number; deletions: number }) {
  const showAdd = additions > 0 || deletions === 0;
  const showDel = deletions > 0;
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-caption font-semibold tabular-nums">
      {showAdd ? <span className="text-diff-add-fg">+{additions}</span> : null}
      {showDel ? <span className="text-diff-del-fg">−{deletions}</span> : null}
    </span>
  );
}

/** 标签之间的间隔：默认 20px（原 gap-5），空间不够时几乎由它独自收缩，最小 4px。 */
function TabGap() {
  return <span aria-hidden="true" className="w-5 min-w-1 [flex-shrink:100000]" />;
}

function ChangeList({
  changes,
  additions,
  deletions,
  onOpen,
  phone = false,
}: {
  changes: WorkspaceChange[];
  additions: number;
  deletions: number;
  onOpen(path: string): void;
  phone?: boolean;
}) {
  const t = useT();
  const text = t.workbench.changes;
  if (changes.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
        <FileDiffIcon className="size-5 text-subtle-foreground" aria-hidden="true" />
        <p className="m-0 text-small text-muted-foreground">{text.emptyTitle}</p>
        <p className="m-0 text-caption text-subtle-foreground">{text.emptyDescription}</p>
      </div>
    );
  }
  if (phone) {
    return (
      <div className="flex flex-col gap-3 px-3.5 py-3 pb-[max(20px,var(--safe-bottom))]" data-testid="change-list">
        {GROUPS.map((kind) => {
          const items = changes.filter((change) => change.kind === kind);
          if (items.length === 0) return null;
          const groupAdds = items.reduce((sum, item) => sum + item.additions, 0);
          const groupDels = items.reduce((sum, item) => sum + item.deletions, 0);
          return (
            <section key={kind} className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2 px-0.5 pt-1">
                <h3 className="m-0 text-small font-semibold text-muted-foreground">
                  {t.conversation.runtime.mobileViewer.groupHeading(text.kind[kind], items.length)}
                </h3>
                <MobileDiffStat additions={groupAdds} deletions={groupDels} />
              </div>
              <ul className="m-0 flex list-none flex-col divide-y divide-border overflow-hidden rounded-md border border-border bg-card p-0">
                {items.map((change) => (
                  <li key={change.path}>
                    <button
                      type="button"
                      className="flex min-h-12 w-full items-center justify-between gap-2.5 px-3 py-2 text-left outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                      data-testid="change-item"
                      title={change.path}
                      onClick={() => onOpen(change.path)}
                    >
                      <span className="min-w-0 flex-1 truncate font-mono text-small font-semibold text-foreground">
                        {truncateMiddlePath(change.path, 30)}
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1.5">
                        <MobileDiffStat additions={change.additions} deletions={change.deletions} />
                        <ChevronRightIcon className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3 p-3" data-testid="change-list">
      <div className="flex items-center gap-2 px-1 text-small">
        <span className="font-medium text-foreground">{text.summary(changes.length)}</span>
        <DiffStat additions={additions} deletions={deletions} />
      </div>
      {GROUPS.map((kind) => {
        const items = changes.filter((change) => change.kind === kind);
        if (items.length === 0) return null;
        return (
          <section key={kind} className="flex flex-col gap-0.5">
            <h3 className="m-0 px-1 text-caption font-medium text-subtle-foreground">
              {text.kind[kind]} {items.length}
            </h3>
            <ul className="m-0 flex list-none flex-col p-0">
              {items.map((change) => (
                <li key={change.path}>
                  <button
                    type="button"
                    className="flex h-8 w-full items-center gap-2 rounded-sm px-1.5 text-left text-small outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                    data-testid="change-item"
                    title={change.path}
                    onClick={() => onOpen(change.path)}
                  >
                    <span className="w-8 shrink-0 text-caption text-subtle-foreground">{text.tag[kind]}</span>
                    <span className="min-w-0 flex-1 truncate font-mono text-caption text-foreground" dir="rtl">
                      <bdi>{change.path}</bdi>
                    </span>
                    <DiffStat additions={change.additions} deletions={change.deletions} />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
