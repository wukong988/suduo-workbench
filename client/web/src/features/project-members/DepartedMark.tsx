import { useT } from "../../i18n/provider.js";
import { useLeftMember } from "./queries.js";

/**
 * 负责人已不在项目里（项目成员与角色 4.6：名下需求的负责人不自动清空，人决定改给谁）：名字照样显示，旁边标「已不在项目里」。
 * 成员名单读到了才标；读不到（旧云端、离线）不标。
 */
export function DepartedMark({ projectId, userId }: { projectId: string; userId: string | null | undefined }) {
  const t = useT();
  const left = useLeftMember(projectId, userId);
  if (!left) return null;
  return (
    <span className="ml-1 shrink-0 text-caption text-subtle-foreground" data-testid="assignee-left-project">
      {t.projectMembers.leftProject}
    </span>
  );
}
