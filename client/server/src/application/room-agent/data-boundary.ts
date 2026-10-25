import { isSameOrWithin } from "../../infrastructure/platform/real-path.js";
import type { ErrorText } from "../api-error.js";

/**
 * 讨论里的任务读不到 SuDuo 数据目录（ADR-0026 R1 / R4）在这个项目目录里做不做得到：
 * Codex（权限配置）与 Claude Code（拒读规则）按路径拒读，不受项目目录影响；标准 ACP 的 Agent（OpenCode）只会禁止访问
 * 项目以外的目录——项目目录包含数据目录（或在数据目录里）时挡不住，返回原因，这次不执行。
 */
export function roomDataBoundaryProblem(
  agent: { id: string; displayName: string; channel: string } | undefined,
  projectRoot: string,
  deniedDirs: readonly string[],
): ErrorText | null {
  if (agent === undefined || agent.channel !== "acp") return null;
  const covered = deniedDirs.find((dir) => dir !== "" && (isSameOrWithin(dir, projectRoot) || isSameOrWithin(projectRoot, dir)));
  return covered === undefined ? null : (t) => t.room.agentCannotHideDataDir(agent.displayName, covered);
}
