import type { SessionCapabilitiesDto, SessionMcpCapabilityDto } from "@suduo/client-contracts";
import type { ToolTokenRegistry } from "../../infrastructure/mcp/tool-tokens.js";
import type { CapabilityRecord, CapabilityStore } from "./capability-store.js";
import type { CapabilityToolRegistry } from "./capability-tools.js";
import type { SkillMountService, SkillMountSession } from "./skill-mount.js";

/**
 * 会话信息里的「我的 MCP」（能力层一期 C1-5a，需求 4.4、R7）：本会话挂了哪些我的 MCP、各有几个只读 / 写工具。
 *
 * 挂了哪些 = 本会话当前工具令牌授予的能力编号（C1-2：建线程 / 续接签令牌时按本项目启用算，房间会话为空）；这次本机服务运行里
 * 还没签过令牌（会话还没开过回合、或本机服务重启后还没续接）时按现在的能力库与项目启用算，即下次开回合会挂的。
 * 工具数优先用这次运行里去上游列过的（配置没变），否则用最近一次「测试」记下的统计；都没有给 null。
 * 只给名称、短名与统计，不含任何凭据（R6）。读能力库出错不拦会话详情，只是这一节为空。
 */

export interface SessionMcpSession {
  id: string;
  projectId: string;
  kind?: "normal" | "room_task";
}

export interface SessionMcpSources {
  /** 本会话当前令牌授予的我的 MCP（能力编号）；这次运行里没签过令牌为 null。 */
  grantedIds(sessionId: string): readonly string[] | null;
  /** 本项目启用的我的 MCP（C1-2 签令牌时用的同一规则，R9）。 */
  forProject(projectId: string): readonly string[];
  /** 能力记录；已经删了为 null。 */
  get(id: string): CapabilityRecord | null;
  /** 这次运行里去上游列过的工具统计（配置没变的）；没列过为 null。 */
  listedStats(id: string): { total: number; read: number; write: number } | null;
  log?: (line: Record<string, unknown>) => void;
}

export function sessionMcpCapabilities(
  session: SessionMcpSession,
  sources: SessionMcpSources,
): Pick<SessionCapabilitiesDto, "mcp" | "mcpNote"> {
  if (session.kind === "room_task") return { mcp: [], mcpNote: "room" };
  try {
    const ids = sources.grantedIds(session.id) ?? (typeof session.projectId === "string" ? sources.forProject(session.projectId) : []);
    const mcp: SessionMcpCapabilityDto[] = [];
    for (const id of new Set(ids)) {
      const record = sources.get(id);
      if (record === null || record.kind !== "mcp") continue;
      const stats = sources.listedStats(id) ?? record.mcp?.tools ?? null;
      mcp.push({
        capabilityId: record.id,
        name: record.name,
        shortName: record.shortName,
        toolCount: stats?.total ?? null,
        readCount: stats?.read ?? null,
        writeCount: stats?.write ?? null,
      });
    }
    mcp.sort((left, right) => left.name.localeCompare(right.name));
    return { mcp, mcpNote: null };
  } catch (error) {
    (sources.log ?? ((line) => console.warn(JSON.stringify(line))))({
      event: "session.capabilities_failed",
      sessionId: session.id,
      message: error instanceof Error ? error.message : String(error),
    });
    return { mcp: [], mcpNote: null };
  }
}

/**
 * 会话详情的「本会话挂了哪些能力」（SessionService.setCapabilities 用）：Skills（C1-3，最近一次挂载的）+ 我的 MCP（上面）。
 */
export function sessionCapabilitiesProvider(deps: {
  skills: Pick<SkillMountService, "sessionCapabilities">;
  tokens: Pick<ToolTokenRegistry, "grantFor">;
  tools: Pick<CapabilityToolRegistry, "forProject" | "listedStats">;
  store: Pick<CapabilityStore, "get">;
  log?: (line: Record<string, unknown>) => void;
}): (session: SkillMountSession & SessionMcpSession) => SessionCapabilitiesDto {
  const sources: SessionMcpSources = {
    grantedIds: (sessionId) => {
      const grant = deps.tokens.grantFor(sessionId);
      return grant === null ? null : (grant.capabilityIds ?? []);
    },
    forProject: (projectId) => deps.tools.forProject(projectId),
    get: (id) => {
      try {
        return deps.store.get(id);
      } catch {
        // 能力已经删了（令牌是删之前签的）：不列。
        return null;
      }
    },
    listedStats: (id) => deps.tools.listedStats(id),
    ...(deps.log === undefined ? {} : { log: deps.log }),
  };
  return (session) => ({ ...deps.skills.sessionCapabilities(session), ...sessionMcpCapabilities(session, sources) });
}
