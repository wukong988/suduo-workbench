/**
 * 首启向导里跳过的事（需求 §4.2 / Agent 接入整合 4.9）：留在「我的工作」顶部当清单，做完就消失。
 * 这里只记「要盯着哪几件事」，不记当时的结论：每一项的状态在「我的工作」里按现在的情况实时算（A3，D7——不再是首启时的快照）。
 * - runtime：完成页的本机环境检查（Node、Git、本机服务）没全通过；
 * - agent：向导里选了、但离开「完成接入」时还没就绪的 Agent；
 * - mapping：「稍后再关联」代码目录（关联成功后清掉；我的工作也会按已有关联自动认为完成）。
 * 只是本机的提醒，存 localStorage；读到不认识的内容一律丢弃。旧版存的 codex / model / network / sandbox
 * （只针对 Codex 的环境检查结论，A3 起不再记）一并丢弃，旧版的 runtime 项按新的方式实时检查。
 */
export type SetupPendingItem = { key: "runtime" } | { key: "mapping" } | { key: "agent"; agentId: string };

const STORAGE_KEY = "suduo.setup.pending";
/** 向导第 2 步选了哪几家 Agent（第 3 步「完成接入」按它列出）。 */
const AGENTS_KEY = "suduo.setup.agents";
const AGENT_ID = /^[a-z0-9][a-z0-9-]{1,31}$/;

export function readSetupPending(): SetupPendingItem[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((item: unknown): SetupPendingItem[] => {
      if (typeof item !== "object" || item === null) return [];
      const { key, agentId } = item as { key?: unknown; agentId?: unknown };
      if (key === "mapping" || key === "runtime") return [{ key }];
      if (key === "agent" && typeof agentId === "string" && AGENT_ID.test(agentId)) return [{ key, agentId }];
      return [];
    });
  } catch {
    return [];
  }
}

function write(items: readonly SetupPendingItem[]): void {
  try {
    if (items.length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    // 存储不可用：这份提醒只是锦上添花，丢了不影响使用。
  }
}

/** 本机环境检查要不要留到「我的工作」（完成页按检查结果调用）。 */
export function recordRuntimePending(pending: boolean): void {
  const rest = readSetupPending().filter((item) => item.key !== "runtime");
  write(pending ? [{ key: "runtime" }, ...rest] : rest);
}

/** 离开「完成接入」时还没就绪的 Agent：整组替换。 */
export function recordAgentsPending(agentIds: readonly string[]): void {
  const rest = readSetupPending().filter((item) => item.key !== "agent");
  const agents = agentIds.map((agentId): SetupPendingItem => ({ key: "agent", agentId }));
  write([...rest.filter((item) => item.key === "runtime"), ...agents, ...rest.filter((item) => item.key === "mapping")]);
}

export function recordMappingPending(pending: boolean): void {
  const rest = readSetupPending().filter((item) => item.key !== "mapping");
  write(pending ? [...rest, { key: "mapping" }] : rest);
}

export function clearSetupPending(): void {
  write([]);
}

/** 向导第 2 步选的 Agent；没选过（或读不到）为 null。 */
export function readSetupAgents(): string[] | null {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(AGENTS_KEY) ?? "null");
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string" && AGENT_ID.test(id)) : null;
  } catch {
    return null;
  }
}

export function rememberSetupAgents(agentIds: readonly string[]): void {
  try {
    localStorage.setItem(AGENTS_KEY, JSON.stringify(agentIds));
  } catch {
    // 存不了：第 3 步按默认 Agent 列出。
  }
}
