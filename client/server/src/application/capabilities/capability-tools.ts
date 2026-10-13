import type { CapabilityToolRisk, JsonValue, Locale } from "@suduo/client-contracts";
import { messagesFor } from "../../i18n/messages/index.js";
import { exposedToolNames, toolRisk } from "./capability-rules.js";
import type { CapabilityStore } from "./capability-store.js";
import { describeUpstreamError, scrubSecrets, UpstreamMcpError, type UpstreamMcpPool, type UpstreamTool } from "./upstream-mcp-pool.js";

/**
 * 「我的 MCP」的工具表（能力层一期 C1-2，技术设计 D-T10 / D-T11 / D-T13）：会话经 SuDuo 工具服务看到的「我的 MCP」工具
 * = 这个会话挂的能力（令牌授予的能力编号）逐个去上游列出来，按短名加命名空间（`<短名>__<工具名>`）、按自报的只读标注
 * 判只读 / 写。调用时经 C1-1 的上游连接池转发（凭据由连接池在启动进程 / 发请求时注入，ADR-0018）。
 *
 * 上游的工具表按能力缓存（能力改过配置就作废）：调用前确认要同步判断「这个工具是只读还是写」，只能查缓存；
 * Agent 建连接时会先列一遍工具，缓存随之填上。
 */

export interface CapabilityToolEntry {
  capabilityId: string;
  /** 能力的显示名（确认卡与时间线写「我的 MCP <名>」）。 */
  capabilityName: string;
  shortName: string;
  /** 交给 Agent 的名字。 */
  exposedName: string;
  /** 上游里的原名（转发时用它）。 */
  upstreamName: string;
  risk: CapabilityToolRisk;
  tool: UpstreamTool;
}

interface CachedTools {
  /** 能力的 updated_at：改过配置（连接方式、名称）就不同，缓存作废。 */
  stamp: number;
  byExposed: Map<string, CapabilityToolEntry>;
}

export interface CapabilityToolRegistryOptions {
  store: Pick<CapabilityStore, "get" | "enabledFor" | "upstreamTarget" | "secretValues">;
  pool: Pick<UpstreamMcpPool, "listTools" | "callTool">;
  log?: (line: Record<string, unknown>) => void;
  /**
   * tools/list 里等一个上游最多多久（默认 10 秒）：Agent 连 SuDuo 工具服务有启动时限（Codex 配的 20 秒），一个启动慢的
   * 「我的 MCP」（npx 第一次要下载）不能拖得整个 SuDuo 工具服务连不上。等不到的先用上次列出的（没有就先不给），
   * 后台接着列完，之后的调用与确认就认得它了。
   */
  listWaitMs?: number;
}

const DEFAULT_LIST_WAIT_MS = 10_000;

export class CapabilityToolRegistry {
  private readonly cache = new Map<string, CachedTools>();
  /** 正在列的上游（同一个能力同时只列一次：预热与 Agent 的 tools/list 撞在一起时共用）。 */
  private readonly listing = new Map<string, Promise<CapabilityToolEntry[]>>();

  constructor(private readonly options: CapabilityToolRegistryOptions) {}

  /** 这个项目给会话挂的「我的 MCP」（能力编号，R9：没单独关掉的都算）。 */
  forProject(projectId: string): string[] {
    return this.options.store.enabledFor(projectId).filter((record) => record.kind === "mcp").map((record) => record.id);
  }

  /**
   * tools/list：挂的能力逐个去上游列（并行），列不出来的跳过并记日志（不让一个坏掉的 MCP 拖垮整个工具清单；
   * 之前列出过的照旧用缓存）。同名（极少：两个能力短名不同所以不会撞）以先出现的为准。
   */
  async list(capabilityIds: readonly string[], options: { signal?: AbortSignal } = {}): Promise<CapabilityToolEntry[]> {
    const lists = await Promise.all(capabilityIds.map((id) => this.bounded(id, options.signal)));
    const seen = new Set<string>();
    const entries: CapabilityToolEntry[] = [];
    for (const list of lists) {
      for (const entry of list) {
        if (seen.has(entry.exposedName)) continue;
        seen.add(entry.exposedName);
        entries.push(entry);
      }
    }
    return entries;
  }

  /** 同步查缓存（调用前确认用）：不在挂的能力里、或还没列过为 null。名字大小写对不上时再按不分大小写找一次（有的 Agent 报的名字是小写）。 */
  lookup(capabilityIds: readonly string[], exposedName: string): CapabilityToolEntry | null {
    for (const id of capabilityIds) {
      const entry = this.cache.get(id)?.byExposed.get(exposedName);
      if (entry !== undefined) return entry;
    }
    const lower = exposedName.toLowerCase();
    for (const id of capabilityIds) {
      for (const entry of this.cache.get(id)?.byExposed.values() ?? []) {
        if (entry.exposedName.toLowerCase() === lower) return entry;
      }
    }
    return null;
  }

  /** tools/call 前找工具：缓存里没有（Agent 没列就调、或能力改过）就列一遍再找。 */
  async resolve(capabilityIds: readonly string[], exposedName: string, signal?: AbortSignal): Promise<CapabilityToolEntry | null> {
    const cached = this.fresh(capabilityIds, exposedName);
    if (cached !== null) return cached;
    await this.list(capabilityIds, signal === undefined ? {} : { signal });
    return this.lookup(capabilityIds, exposedName);
  }

  /**
   * 转发调用，结果原样返回（content、isError、structuredContent……）。上游连不上、超时、报协议错误：如实给出说明
   * （按会话的语言，密钥值遮掉）作为 isError 的文字结果，不抛错。
   */
  async call(entry: CapabilityToolEntry, args: Record<string, unknown>, options: { signal: AbortSignal; locale: Locale }): Promise<{ result: Record<string, JsonValue>; ok: boolean; error: string | null }> {
    try {
      const target = this.options.store.upstreamTarget(entry.capabilityId);
      const result = await this.options.pool.callTool(target, entry.upstreamName, args, { signal: options.signal });
      return { result, ok: result["isError"] !== true, error: null };
    } catch (error) {
      const t = messagesFor(options.locale);
      const reason =
        error instanceof UpstreamMcpError
          ? scrubSecrets(describeUpstreamError(error, t), this.secretsOf(entry.capabilityId))
          : scrubSecrets(error instanceof Error ? error.message : String(error), this.secretsOf(entry.capabilityId));
      const text = t.toolReply.capability.upstreamFailed(entry.capabilityName, reason);
      return { result: { content: [{ type: "text", text }], isError: true }, ok: false, error: error instanceof UpstreamMcpError ? error.code : "failed" };
    }
  }

  /**
   * 这次本机服务运行里去上游列过的工具统计（会话信息用，C1-5a）：只认配置没变的（能力改过就作废）；没列过为 null。
   * 只查缓存，不去连上游。
   */
  listedStats(id: string): { total: number; read: number; write: number } | null {
    const cached = this.cache.get(id);
    if (cached === undefined || cached.stamp !== this.stampOf(id)) return null;
    let read = 0;
    for (const entry of cached.byExposed.values()) if (entry.risk === "read") read += 1;
    return { total: cached.byExposed.size, read, write: cached.byExposed.size - read };
  }

  /** 开会话签令牌时先在后台列一遍（Agent 马上会来取清单，给上游多一点启动时间）。 */
  warm(capabilityIds: readonly string[]): void {
    for (const id of capabilityIds) void this.shared(id);
  }

  /** 不带取消信号的列表共用一次；带信号的（某次 tools/list 自己的）单独列。 */
  private shared(id: string): Promise<CapabilityToolEntry[]> {
    const running = this.listing.get(id);
    if (running !== undefined) return running;
    const started = this.refresh(id, undefined).finally(() => this.listing.delete(id));
    this.listing.set(id, started);
    return started;
  }

  /** 列一个上游，最多等 listWaitMs；等不到先给上次的（配置没变才算），列的过程不打断。 */
  private async bounded(id: string, signal: AbortSignal | undefined): Promise<CapabilityToolEntry[]> {
    const refresh = signal === undefined ? this.shared(id) : this.refresh(id, signal);
    let timer: NodeJS.Timeout | null = null;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.options.listWaitMs ?? DEFAULT_LIST_WAIT_MS);
      timer.unref?.();
    });
    const result = await Promise.race([refresh, late]);
    if (timer !== null) clearTimeout(timer);
    if (result !== null) return result;
    this.log({ event: "capability.tools_list_slow", capabilityId: id });
    const cached = this.cache.get(id);
    return cached !== undefined && cached.stamp === this.stampOf(id) ? [...cached.byExposed.values()] : [];
  }

  private fresh(capabilityIds: readonly string[], exposedName: string): CapabilityToolEntry | null {
    const entry = this.lookup(capabilityIds, exposedName);
    if (entry === null) return null;
    const stamp = this.stampOf(entry.capabilityId);
    return stamp !== null && this.cache.get(entry.capabilityId)?.stamp === stamp ? entry : null;
  }

  private async refresh(id: string, signal: AbortSignal | undefined): Promise<CapabilityToolEntry[]> {
    const cached = this.cache.get(id);
    let record;
    try {
      record = this.options.store.get(id);
    } catch {
      // 能力已经删了：不再提供它的工具。
      this.cache.delete(id);
      return [];
    }
    if (record.kind !== "mcp") return [];
    try {
      const listed = await this.options.pool.listTools(this.options.store.upstreamTarget(id), signal === undefined ? {} : { signal });
      const names = exposedToolNames(record.shortName, listed.tools.map((tool) => tool.name));
      const byExposed = new Map<string, CapabilityToolEntry>();
      for (const tool of listed.tools) {
        const exposedName = names.get(tool.name);
        if (exposedName === undefined || byExposed.has(exposedName)) continue;
        byExposed.set(exposedName, {
          capabilityId: id,
          capabilityName: record.name,
          shortName: record.shortName,
          exposedName,
          upstreamName: tool.name,
          risk: toolRisk(tool),
          tool,
        });
      }
      this.cache.set(id, { stamp: record.updatedAt, byExposed });
      return [...byExposed.values()];
    } catch (error) {
      this.log({ event: "capability.tools_list_failed", capabilityId: id, code: error instanceof UpstreamMcpError ? error.code : "failed" });
      // 列不出来：之前列出过（且配置没变）的照旧给，免得一时连不上就让 Agent 以为工具没了。
      return cached !== undefined && cached.stamp === record.updatedAt ? [...cached.byExposed.values()] : [];
    }
  }

  private stampOf(id: string): number | null {
    try {
      return this.options.store.get(id).updatedAt;
    } catch {
      return null;
    }
  }

  private secretsOf(id: string): string[] {
    try {
      return this.options.store.secretValues(id);
    } catch {
      return [];
    }
  }

  private log(line: Record<string, unknown>): void {
    (this.options.log ?? ((value) => console.warn(JSON.stringify(value))))(line);
  }
}
