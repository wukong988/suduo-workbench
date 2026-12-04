import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { CapabilityDto, CapabilityListDto, CapabilityProjectOverrideDto } from "@suduo/client-contracts";
import { useMemo } from "react";
import { Button } from "@/components/ui/button";
import {
  AdaptiveDialog,
  AdaptiveDialogContent,
  AdaptiveDialogDescription,
  AdaptiveDialogFooter,
  AdaptiveDialogHeader,
  AdaptiveDialogTitle,
} from "@/components/ui/adaptive-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { api } from "../../../../api/client.js";
import { projectsQuery } from "../../../../app/queries.js";
import { EmptyState, RegionError } from "../../../../feedback/components/index.js";
import { reportFailure } from "../../../../feedback/report.js";
import { useT } from "../../../../i18n/provider.js";
import { ItemList, ItemRow, SaveStatus, useSaveIndicator } from "../../components/kit.js";
import { settingsKeys, workspaceMappingsQuery } from "../../queries.js";
import { useQueryFailure } from "../../use-query-failure.js";
import { disabledProjectCount, enabledIn, hiddenDisabledCount, nextOverrides, projectOptions, withCapability, withProjects } from "./capability-logic.js";

const PROJECTS_MUTATION_KEY = ["settings", "capabilities", "projects"] as const;

/** 一次改动：某个项目开 / 关，或「全部项目启用」。 */
export type ProjectsChange = { projectId: string; enabled: boolean } | "all";

function applyChange(overrides: readonly CapabilityProjectOverrideDto[], change: ProjectsChange): CapabilityProjectOverrideDto[] {
  return change === "all" ? [] : nextOverrides({ allProjects: true, overrides: [...overrides] }, change.projectId, change.enabled);
}

function overridesOf(list: CapabilityListDto | undefined, id: string): CapabilityProjectOverrideDto[] {
  return list?.items.find((item) => item.id === id)?.projects.overrides ?? [];
}

/**
 * 按项目启用（R9、D9）的写入。变量只记「哪个项目开 / 关」，不记整组：
 * - 先改界面（在最新的缓存上算这次改动）；
 * - 同一个 scope 串行发出，每次发之前在最新的缓存上重算整组（PUT 是整组替换，不会被晚到的旧整组盖掉）；
 * - 失败时只把这一个项目退回去（「全部项目启用」失败则重读），再提示「没能保存 · 重试」，重试同样在最新状态上重算；
 * - 只有最后一个还在路上的写缓存，其余由它带上。
 */
export function useSetCapabilityProjects() {
  const queryClient = useQueryClient();
  const t = useT();
  const isLast = () => queryClient.isMutating({ mutationKey: PROJECTS_MUTATION_KEY }) <= 1;
  const mutation = useMutation({
    mutationKey: PROJECTS_MUTATION_KEY,
    scope: { id: "settings-capability-projects" },
    mutationFn: ({ id, change }: { id: string; change: ProjectsChange }) =>
      api.setCapabilityProjects(id, { overrides: applyChange(overridesOf(queryClient.getQueryData<CapabilityListDto>(settingsKeys.capabilities), id), change) }),
    onMutate: async ({ id, change }) => {
      await queryClient.cancelQueries({ queryKey: settingsKeys.capabilities });
      const before = overridesOf(queryClient.getQueryData<CapabilityListDto>(settingsKeys.capabilities), id);
      queryClient.setQueryData<CapabilityListDto>(settingsKeys.capabilities, (list) => withProjects(list, id, applyChange(overridesOf(list, id), change)));
      return { wasEnabled: change === "all" ? null : !before.some((item) => item.projectId === change.projectId && !item.enabled) };
    },
    onError: (cause, variables, context) => {
      const { id, change } = variables;
      if (change === "all" || context?.wasEnabled == null) {
        void queryClient.invalidateQueries({ queryKey: settingsKeys.capabilities });
      } else {
        const wasEnabled = context.wasEnabled;
        queryClient.setQueryData<CapabilityListDto>(settingsKeys.capabilities, (list) =>
          withProjects(list, id, applyChange(overridesOf(list, id), { projectId: change.projectId, enabled: wasEnabled })),
        );
      }
      reportFailure(cause, {
        surface: "action",
        id: `capability-projects-${id}`,
        title: t.settingsCapabilities.saveFailed,
        retry: () => mutation.mutate(variables),
      });
    },
    onSuccess: (next) => {
      if (isLast()) queryClient.setQueryData<CapabilityListDto>(settingsKeys.capabilities, (list) => withCapability(list, next));
    },
  });
  return mutation;
}

/**
 * 「在哪些项目启用」：默认全部项目（之后新关联的也启用）；逐个项目开关即时生效。
 * 列的是关联了代码目录的项目；单独关掉了、但不在列表里的（例如关联在别的需求服务上）照原样保留，「全部项目启用」一并恢复。
 */
export function CapabilityProjectsDialog({ capability, onOpenChange }: { capability: CapabilityDto | null; onOpenChange(open: boolean): void }) {
  const t = useT();
  const text = t.settingsCapabilities.projects;
  const navigate = useNavigate();
  const mappings = useQuery({ ...workspaceMappingsQuery, enabled: capability !== null });
  const remote = useQuery({ ...projectsQuery, enabled: capability !== null });
  const failure = useQueryFailure(mappings);
  const setProjects = useSetCapabilityProjects();
  const [saved, track] = useSaveIndicator();
  const options = useMemo(() => projectOptions(mappings.data ?? [], remote.data), [mappings.data, remote.data]);

  const save = (change: ProjectsChange) => {
    if (capability === null) return;
    track(setProjects.mutateAsync({ id: capability.id, change }));
  };

  const projects = capability?.projects ?? { allProjects: true, overrides: [] };
  const off = disabledProjectCount(projects);
  const hidden = hiddenDisabledCount(projects, options);

  return (
    <AdaptiveDialog open={capability !== null} onOpenChange={onOpenChange}>
      <AdaptiveDialogContent size="md" data-testid="capability-projects-dialog">
        <AdaptiveDialogHeader>
          <AdaptiveDialogTitle>{text.title(capability?.name ?? "")}</AdaptiveDialogTitle>
          <AdaptiveDialogDescription>{text.description}</AdaptiveDialogDescription>
        </AdaptiveDialogHeader>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-small text-foreground" data-testid="capability-projects-state">
            {off === 0 ? text.stateAll : text.stateSome(off)}
          </span>
          <SaveStatus state={saved} />
          <Button
            className="ml-auto"
            type="button"
            size="sm"
            variant="secondary"
            disabled={projects.overrides.length === 0}
            data-testid="capability-projects-all"
            onClick={() => save("all")}
          >
            {text.enableAll}
          </Button>
        </div>
        {mappings.isPending ? (
          <div className="flex flex-col gap-2" aria-busy="true" aria-label={text.loading}>
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : mappings.isError ? (
          <RegionError
            kind={failure?.kind ?? "unknown"}
            message={text.loadFailed(failure?.message ?? "")}
            busy={mappings.isFetching}
            onRetry={() => void mappings.refetch()}
          />
        ) : options.length === 0 ? (
          <EmptyState
            kind="prerequisite"
            size="inline"
            title={text.empty}
            action={{
              label: text.emptyAction,
              onClick: () => {
                onOpenChange(false);
                void navigate({ to: "/settings/$section", params: { section: "workspace" } });
              },
            }}
          />
        ) : (
          <ItemList label={text.listLabel} data-testid="capability-project-list">
            {options.map((option) => (
              <ItemRow key={option.id} className="min-h-11 py-1.5" data-testid="capability-project-row" data-project-id={option.id}>
                <span className="min-w-0 flex-1 truncate text-small text-foreground" title={option.name}>
                  {option.name}
                </span>
                <Switch
                  aria-label={text.toggle(option.name)}
                  checked={enabledIn(projects, option.id)}
                  data-testid="capability-project-switch"
                  onCheckedChange={(checked) => save({ projectId: option.id, enabled: checked })}
                />
              </ItemRow>
            ))}
          </ItemList>
        )}
        {hidden > 0 ? <p className="m-0 text-caption text-subtle-foreground">{text.hiddenOff(hidden)}</p> : null}
        <AdaptiveDialogFooter>
          <Button type="button" className="max-md:min-h-11 max-md:w-full" onClick={() => onOpenChange(false)}>
            {text.done}
          </Button>
        </AdaptiveDialogFooter>
      </AdaptiveDialogContent>
    </AdaptiveDialog>
  );
}
