import { useEffect, useState } from "react";
import type { RequirementsProjectDto } from "../../api/client.js";
import { useProjects } from "../project-context.js";
import type { ProjectSettingsTabId } from "./ProjectSettingsDialog.js";

/**
 * 项目设置对话框管的是哪个项目、停在哪个页签：只管打开时的那个项目——当前项目中途变了（例如我被移出、项目从列表里没了）
 * 不跟着换成别的项目；它从列表里没了就关掉，免得之后这个项目回到列表时对话框自己又弹出来。
 */
export function useProjectSettingsTarget() {
  const projects = useProjects();
  const [open, setOpen] = useState(false);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [tab, setTab] = useState<ProjectSettingsTabId>("general");
  const project = projectId === null ? null : (projects.data?.find((item) => item.id === projectId) ?? null);
  useEffect(() => {
    if (open && projects.data !== undefined && project === null) setOpen(false);
  }, [open, projects.data, project]);
  return {
    project,
    open: open && project !== null,
    tab,
    setOpen,
    openFor(target: RequirementsProjectDto | null, nextTab: ProjectSettingsTabId = "general") {
      setProjectId(target?.id ?? null);
      setTab(nextTab);
      setOpen(true);
    },
  };
}
