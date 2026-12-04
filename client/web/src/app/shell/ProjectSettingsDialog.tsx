import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  BookOpenIcon,
  BrainIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FolderGit2Icon,
  KeyRoundIcon,
  ScrollTextIcon,
  SlidersHorizontalIcon,
  TableIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { api, type RequirementsProjectDto } from "../../api/client.js";
import { invalidateMappingCaches } from "../mapping-cache.js";
import { classifyFailure } from "../../feedback/classify.js";
import { ConfirmDialog, InlineError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { DirectoryPicker } from "../../features/requirements/components/DirectoryPicker.js";
import { ProjectAiRulesSetting } from "../../features/collab/ProjectAiRules.js";
import { LarkBoardSetting } from "../../features/lark/board/LarkBoardSetting.js";
import { projectAccessOf } from "../../features/project-members/access.js";
import { ProjectMembersTab } from "../../features/project-members/MembersTab.js";
import { ProjectMemorySetting } from "../../features/project-memory/ProjectMemorySetting.js";
import { ProjectKnowledgeSetting } from "../../features/project-knowledge/ProjectKnowledgeSetting.js";
import { OpsAccountsTab } from "../../features/ops-accounts/OpsAccountsTab.js";
import { useCloudFeature } from "../../features/requirements/cloud-features.js";
import { requirementKeys } from "../../features/requirements/keys.js";
import { useT } from "../../i18n/provider.js";
import { useLayoutTier } from "../../ui/layout-tier.js";
import { showMessage } from "../../ui/message.js";
import { Button } from "@/components/ui/button";
import {
  AdaptiveDialog,
  AdaptiveDialogContent,
  AdaptiveDialogDescription,
  AdaptiveDialogFooter,
  AdaptiveDialogHeader,
  AdaptiveDialogTitle,
} from "@/components/ui/adaptive-dialog";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { queryKeys, settingsQuery } from "../queries.js";
import { ProjectPlaybookSetting } from "../../features/project-knowledge/ProjectPlaybookSetting.js";

/** 项目设置的分页签（项目成员与角色 4.1；需求十一节草图：常规 / 成员 / 运维账号 / 外部看板 / AI 规范）。 */
export type ProjectSettingsTabId = "general" | "members" | "ops" | "board" | "rules" | "knowledge" | "memory";

/**
 * 一个页签：加页签（如团队运维账号的「运维账号」，排在「成员」之后）就往 `projectSettingsTabs` 的数组里加一项，
 * 其余（标签、testid、切换、打开时回到第一个）不用改。页签与面板的 testid 是 `project-settings-tab` / `project-settings-panel`，
 * `data-tab` 是 `id`。
 */
interface ProjectSettingsTab {
  id: ProjectSettingsTabId;
  label: string;
  description: string;
  icon: ComponentType<{ className?: string }>;
  content: ReactNode;
}

/**
 * 项目设置（分页签）：
 * - 常规：改名、本机代码目录（更改 / 解除关联，只影响本机）、归档与恢复；
 * - 成员：名单、添加 / 改角色 / 移除（管理员）、退出项目（项目成员与角色）；
 * - 运维账号：登记、分配、查看密码、使用记录（团队运维账号）；较早的云端只提示升级；
 * - 外部看板：Lark 看板（接入 / 改对应 / 换表 / 断开）；云端不支持时不显示这个页签；
 * - AI 规范：项目 AI 规范；云端不支持时不显示。
 * - 知识库：项目本机目录里的文档（只读清点：位置、体量、按类型 / 按需求看、预览）。
 * - 记忆：这个项目在本机的记忆（只存本机，不共享）与两个开关。
 * 管理类操作（改名、归档 / 恢复、外部看板）只给管理员：成员视角置灰，旁边写「只有项目管理员可以修改」；较早的云端不区分，不置灰（K11）。
 * 名称后写生效：不带版本号直接保存；打开对话框后有别人改过名，照常保存，只在保存后说明覆盖了谁的修改（ADR-0004）。
 */
export function ProjectSettingsDialog({
  project,
  open,
  onOpenChange,
  initialTab = "general",
}: {
  project: RequirementsProjectDto | null;
  open: boolean;
  onOpenChange(open: boolean): void;
  /** 打开时停在哪个页签（缺省「常规」）。 */
  initialTab?: ProjectSettingsTabId;
}) {
  const t = useT();
  const text = t.shell.projectSettings;
  const phone = useLayoutTier() === "phone";
  const settings = useQuery(settingsQuery);
  const meId = settings.data?.session?.user.id ?? null;
  const boardSupported = useCloudFeature("external_board_v1");
  const rulesSupported = useCloudFeature("ai_collab_v1");
  const [tab, setTab] = useState<string>(initialTab);
  // 手机档两级面板：默认打开停在页签列表（null）；外部显式指明非默认页签时直达该页并可返回列表。
  const [mobileTab, setMobileTab] = useState<ProjectSettingsTabId | null>(initialTab === "general" ? null : initialTab);
  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setMobileTab(initialTab === "general" ? null : initialTab);
    }
  }, [open, initialTab]);

  if (project === null) return null;
  const access = projectAccessOf(project);
  const close = () => onOpenChange(false);
  const descriptions = text.tabs.descriptions;
  const tabs: ProjectSettingsTab[] = [
    {
      id: "general",
      label: text.tabs.general,
      description: descriptions.general,
      icon: SlidersHorizontalIcon,
      content: <GeneralSettings project={project} open={open} canManage={access.canManage} meId={meId} />,
    },
    {
      id: "members",
      label: text.tabs.members,
      description: descriptions.members,
      icon: UsersIcon,
      content: <ProjectMembersTab project={project} meId={meId} onLeft={close} />,
    },
    // 团队运维账号（需求十一节）：排在成员之后；较早的云端也显示这个页签，页内提示升级云端。
    {
      id: "ops",
      label: text.tabs.ops,
      description: descriptions.ops,
      icon: KeyRoundIcon,
      content: <OpsAccountsTab project={project} meId={meId} />,
    },
    ...(boardSupported
      ? [
          {
            id: "board" as const,
            label: text.tabs.board,
            description: descriptions.board,
            icon: TableIcon,
            content: <LarkBoardSetting projectId={project.id} onLeave={close} canManage={access.canManage} />,
          },
        ]
      : []),
    ...(rulesSupported
      ? [
          {
            id: "rules" as const,
            label: text.tabs.rules,
            description: descriptions.rules,
            icon: ScrollTextIcon,
            content: <ProjectAiRulesSetting projectId={project.id} />,
          },
        ]
      : []),
    // 项目知识库（ADR-0028 修订注记）：只读地清点本机目录里的文档；与云端版本无关，始终显示。
    {
      id: "knowledge",
      label: text.tabs.knowledge,
      description: descriptions.knowledge,
      icon: BookOpenIcon,
      content: <ProjectKnowledgeSetting projectId={project.id} />,
    },
    // 项目记忆（ADR-0028）：只存本机，与云端版本无关，始终显示。
    {
      id: "memory",
      label: text.tabs.memory,
      description: descriptions.memory,
      icon: BrainIcon,
      content: <ProjectMemorySetting projectId={project.id} onLeave={close} />,
    },
  ];
  const active = tabs.some((item) => item.id === tab) ? tab : "general";

  if (phone) {
    const activeMobileTab = mobileTab === null ? null : (tabs.find((item) => item.id === mobileTab) ?? null);
    return (
      <AdaptiveDialog open={open} onOpenChange={onOpenChange}>
        <AdaptiveDialogContent
          size="lg"
          mobileSize="full"
          showCloseButton={false}
          className="bg-background"
          data-testid="project-settings-dialog"
          data-my-role={access.myRole}
        >
          <div className="-mx-4 -mt-2 flex min-h-0 flex-1 flex-col bg-background">
            <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border bg-card px-1.5">
              {activeMobileTab !== null ? (
                <button
                  type="button"
                  aria-label={t.shell.mobile.back}
                  data-testid="project-settings-mobile-back"
                  onClick={() => setMobileTab(null)}
                  className="inline-flex min-h-11 shrink-0 items-center gap-0.5 rounded-sm px-2 text-small font-medium text-primary-text outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ChevronLeftIcon className="size-5" aria-hidden="true" />
                  <span>{t.shell.mobile.back}</span>
                </button>
              ) : (
                <span className="w-2 shrink-0" aria-hidden="true" />
              )}
              <div className="flex min-w-0 flex-1 flex-col">
                <AdaptiveDialogTitle className="truncate text-section font-semibold text-foreground">
                  {activeMobileTab === null ? text.title : activeMobileTab.label}
                </AdaptiveDialogTitle>
                {activeMobileTab === null ? (
                  <AdaptiveDialogDescription className="truncate text-caption text-subtle-foreground">
                    {project.name}
                  </AdaptiveDialogDescription>
                ) : (
                  <AdaptiveDialogDescription className="sr-only">{text.description}</AdaptiveDialogDescription>
                )}
              </div>
              <button
                type="button"
                aria-label={t.feedback.dialog.close}
                onClick={close}
                className="inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-subtle-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
              >
                <XIcon className="size-5" aria-hidden="true" />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-[calc(var(--safe-bottom)+24px)]">
              {activeMobileTab === null ? (
                <div className="flex flex-col gap-3" data-testid="project-settings-mobile-list">
                  <p className="m-0 px-1 text-caption text-muted-foreground">{text.description}</p>
                  <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
                    {tabs.map((item) => {
                      const Icon = item.icon;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          data-testid="project-settings-tab"
                          data-tab={item.id}
                          onClick={() => setMobileTab(item.id)}
                          className="flex min-h-14 w-full items-center gap-3 bg-transparent px-3.5 py-2.5 text-left outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          <Icon aria-hidden="true" className="size-4.5 shrink-0 text-muted-foreground" />
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="truncate text-body font-medium text-foreground">{item.label}</span>
                            <span className="truncate text-caption text-subtle-foreground">{item.description}</span>
                          </span>
                          <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-subtle-foreground" />
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div
                  className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4"
                  data-testid="project-settings-panel"
                  data-tab={activeMobileTab.id}
                >
                  {activeMobileTab.content}
                </div>
              )}
            </div>
          </div>
        </AdaptiveDialogContent>
      </AdaptiveDialog>
    );
  }

  return (
    <AdaptiveDialog open={open} onOpenChange={onOpenChange}>
      <AdaptiveDialogContent size="lg" mobileSize="full" data-testid="project-settings-dialog" data-my-role={access.myRole}>
        <AdaptiveDialogHeader>
          <AdaptiveDialogTitle>{text.title}</AdaptiveDialogTitle>
          <AdaptiveDialogDescription>{text.description}</AdaptiveDialogDescription>
        </AdaptiveDialogHeader>
        <Tabs value={active} onValueChange={setTab} className="flex min-h-0 flex-col gap-4">
          <TabsList aria-label={text.tabs.label}>
            {tabs.map((item) => (
              <TabsTrigger key={item.id} value={item.id} data-testid="project-settings-tab" data-tab={item.id}>
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
          {tabs.map((item) => (
            <TabsContent key={item.id} value={item.id} className="min-h-[300px]" data-testid="project-settings-panel" data-tab={item.id}>
              {item.content}
            </TabsContent>
          ))}
        </Tabs>
        <AdaptiveDialogFooter>
          <Button variant="secondary" onClick={close}>{text.done}</Button>
        </AdaptiveDialogFooter>
      </AdaptiveDialogContent>
    </AdaptiveDialog>
  );
}

/** 常规：改名（管理员）、本机代码目录（谁都能改，只影响本机）、归档与恢复（管理员）。 */
function GeneralSettings({
  project,
  open,
  canManage,
  meId,
}: {
  project: RequirementsProjectDto;
  open: boolean;
  canManage: boolean;
  meId: string | null;
}) {
  const queryClient = useQueryClient();
  const t = useT();
  const text = t.shell.projectSettings;
  const adminOnly = t.projectMembers.adminOnly;
  const [name, setName] = useState(project.name);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);
  // 打开时看到的项目：保存后拿它对照，判断期间有没有别人改过名。之后实时推来的变化不重置正在输入的名称。
  const opened = useRef<RequirementsProjectDto | null>(null);

  useEffect(() => {
    if (!open) {
      opened.current = null;
      return;
    }
    if (opened.current === null) {
      opened.current = project;
      setName(project.name);
      setFailure(null);
    }
  }, [open, project]);

  const trimmed = name.trim();

  const patch = async (body: { name: string } | { isArchived: boolean }, success: string) => {
    setSaving(true);
    setFailure(null);
    try {
      // 只用来检测、不拦截：取不到就不说明，照常保存。
      const before = "name" in body ? await api.getRequirementsProject(project.id).catch(() => null) : null;
      const saved = await api.updateRequirementsProject(project.id, body);
      const base = opened.current;
      opened.current = saved;
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects });
      const overwrote =
        before !== null && base !== null && before.version !== base.version && before.name !== base.name && before.updatedBy.id !== meId
          ? text.overwrote(before.updatedBy.displayName, before.name)
          : "";
      showMessage(`${success}${overwrote}`, "success");
      return true;
    } catch (cause) {
      setFailure(classifyFailure(cause));
      return false;
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-4" data-testid="project-settings-general">
      <form
        className="flex items-end gap-2 max-md:flex-col max-md:items-stretch"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canManage || trimmed === "" || trimmed === project.name) return;
          void patch({ name: trimmed }, text.nameSaved);
        }}
      >
        <Field label={text.nameLabel} className="flex-1" error={trimmed === "" ? text.nameEmpty : undefined}>
          <Input
            value={name}
            maxLength={120}
            disabled={!canManage}
            className="max-md:min-h-11 max-md:text-[16px]"
            onChange={(event) => setName(event.target.value)}
            data-testid="project-settings-name"
          />
        </Field>
        <Button
          type="submit"
          variant="secondary"
          className="max-md:min-h-11 max-md:w-full"
          wrapperClassName="max-md:w-full"
          loading={saving}
          disabled={!canManage || trimmed === "" || trimmed === project.name}
          {...(canManage ? {} : { disabledReason: adminOnly })}
        >
          {text.save}
        </Button>
      </form>
      {canManage ? null : (
        <p className="m-0 text-caption text-subtle-foreground" data-testid="project-settings-admin-only">{adminOnly}</p>
      )}
      {failure === null ? null : <InlineError kind={failure.kind}>{failure.message}</InlineError>}
      <Separator />
      <LocalDirectorySetting projectId={project.id} />
      <Separator />
      <ProjectPlaybookSetting project={project} canManage={canManage} />
      <Separator />
      <section className="flex items-start gap-3 max-md:flex-col max-md:items-stretch">
        <div className="flex flex-1 flex-col gap-0.5">
          <h3 className="m-0 text-small font-semibold">{project.isArchived ? text.archive.headingArchived : text.archive.heading}</h3>
          <p className="m-0 text-caption text-muted-foreground">
            {project.isArchived ? text.archive.hintArchived : text.archive.hint}
          </p>
          {canManage ? null : <p className="m-0 text-caption text-subtle-foreground">{adminOnly}</p>}
        </div>
        {project.isArchived ? (
          <Button
            variant="secondary"
            className="max-md:min-h-11 max-md:w-full"
            wrapperClassName="max-md:w-full"
            loading={saving}
            disabled={!canManage}
            {...(canManage ? {} : { disabledReason: adminOnly })}
            onClick={() => void patch({ isArchived: false }, text.archive.restored)}
            data-testid="project-settings-restore"
          >
            <ArchiveRestoreIcon />
            {text.archive.restore}
          </Button>
        ) : (
          <Button
            variant="danger-ghost"
            className="max-md:min-h-11 max-md:w-full"
            wrapperClassName="max-md:w-full"
            disabled={!canManage}
            {...(canManage ? {} : { disabledReason: adminOnly })}
            onClick={() => setConfirmArchive(true)}
            data-testid="project-settings-archive"
          >
            <ArchiveIcon />
            {text.archive.archive}
          </Button>
        )}
      </section>
      <ConfirmDialog
        open={confirmArchive}
        onOpenChange={setConfirmArchive}
        title={text.archive.confirmTitle(project.name)}
        description={text.archive.confirmDescription}
        confirmLabel={text.archive.confirm}
        onConfirm={() => void patch({ isArchived: true }, text.archive.archived)}
      />
    </div>
  );
}

function LocalDirectorySetting({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const text = useT().shell.projectSettings.localFolder;
  const mappings = useQuery({
    queryKey: requirementKeys.mappings,
    queryFn: () => api.listRequirementsMappings(),
    staleTime: 60_000,
  });
  const mapping = mappings.data?.items.find((item) => item.remoteProjectId === projectId);
  const [changing, setChanging] = useState(false);
  const [path, setPath] = useState("");
  const [valid, setValid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [confirmUnlink, setConfirmUnlink] = useState(false);

  const refresh = async () => {
    await Promise.all([
      invalidateMappingCaches(queryClient),
      queryClient.invalidateQueries({ queryKey: requirementKeys.sessions(projectId) }),
    ]);
  };

  const save = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await api.saveRequirementsMapping(projectId, path.trim());
      await refresh();
      setChanging(false);
      showMessage(text.updated, "success");
    } catch (cause) {
      setFailure(classifyFailure(cause));
    } finally {
      setBusy(false);
    }
  };

  const unlink = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await api.removeRequirementsMapping(projectId);
      await refresh();
      showMessage(text.unlinked, "success");
    } catch (cause) {
      setFailure(classifyFailure(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-start gap-3 max-md:flex-col max-md:items-stretch">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className="m-0 text-small font-semibold">{text.heading}</h3>
          {mapping === undefined ? (
            <p className="m-0 text-caption text-muted-foreground">{text.notLinked}</p>
          ) : (
            <p className="m-0 flex items-center gap-1.5 font-mono text-caption text-foreground" title={mapping.rootPath}>
              <FolderGit2Icon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
              <span className="truncate">{mapping.rootPath}</span>
            </p>
          )}
        </div>
        {changing ? null : (
          <div className="flex shrink-0 gap-1 max-md:w-full max-md:gap-2">
            <Button
              size="sm"
              variant="secondary"
              className="max-md:min-h-11 max-md:flex-1"
              onClick={() => {
                setPath(mapping?.rootPath ?? "");
                setChanging(true);
              }}
            >
              {mapping === undefined ? text.choose : text.change}
            </Button>
            {mapping === undefined ? null : (
              <Button size="sm" variant="danger-ghost" className="max-md:min-h-11" loading={busy} onClick={() => setConfirmUnlink(true)}>
                {text.unlink}
              </Button>
            )}
          </div>
        )}
      </div>
      {changing ? (
        <div className="flex flex-col gap-2">
          <DirectoryPicker value={path} onChange={setPath} onValidityChange={setValid} remoteProjectId={projectId} />
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setChanging(false)}>{text.cancel}</Button>
            <Button size="sm" variant="primary" loading={busy} disabled={!valid} disabledReason={text.pickFirst} onClick={() => void save()}>
              {text.use}
            </Button>
          </div>
        </div>
      ) : null}
      {failure === null ? null : <InlineError kind={failure.kind}>{failure.message}</InlineError>}
      <ConfirmDialog
        open={confirmUnlink}
        onOpenChange={setConfirmUnlink}
        title={text.confirmTitle}
        description={text.confirmDescription}
        confirmLabel={text.confirm}
        onConfirm={() => void unlink()}
      />
    </section>
  );
}
