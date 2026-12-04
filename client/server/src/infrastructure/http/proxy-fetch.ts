import { fetch as undiciFetch, ProxyAgent, type Dispatcher } from "undici";
import { inheritUnsetProxySettings, isNoProxyTarget } from "../../application/proxy-connectivity-service.js";
import type { ProxySettings } from "../../application/proxy-settings.js";

/**
 * 通用出网代理 fetch（Lark 与网页推送共用）：本机服务自己的 fetch 默认不走代理，
 * 需要跟随「网络代理」设置的出网请求通过这里按目标地址选 undici ProxyAgent；
 * 设置为空的项沿用本机服务进程继承的环境变量（同网络检查）。
 * 用 undici 自带的 fetch 配它自己的 dispatcher，避免和 Node 内置 fetch 的 dispatcher 版本不配。
 *
 * 选代理：https 目标依次看 HTTPS 代理、其他连接的代理（ALL_PROXY）、HTTP 代理，
 * 取第一个 http / https 代理；遵守「不走代理的地址」。不支持 SOCKS 时直连并标出 socksUnsupported。
 */
export interface ProxyChoice {
  proxy: URL | null;
  /** 配了代理，但只有 SOCKS 的：这次直连。 */
  socksUnsupported: boolean;
}

export interface ProxyFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | Buffer;
  redirect?: "error" | "follow" | "manual";
  signal?: AbortSignal;
}

/** fetch 响应里用得到的部分（undici 的 Response 与 Node 内置的都满足）。 */
export interface ProxyResponseLike {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type ProxyFetch = (url: string, init?: ProxyFetchInit) => Promise<ProxyResponseLike>;

export function chooseProxy(target: URL, settings: ProxySettings): ProxyChoice {
  if (isNoProxyTarget(target, settings.noProxy)) return { proxy: null, socksUnsupported: false };
  const candidates =
    target.protocol === "https:"
      ? [settings.httpsProxy, settings.allProxy, settings.httpProxy]
      : [settings.httpProxy, settings.allProxy];
  let sawSocks = false;
  for (const raw of candidates) {
    if (raw === "") continue;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    if (url.protocol === "http:" || url.protocol === "https:") return { proxy: url, socksUnsupported: false };
    if (url.protocol.startsWith("socks")) sawSocks = true;
  }
  return { proxy: null, socksUnsupported: sawSocks };
}

/** 按当前代理设置为每个请求挑 dispatcher；同一个代理地址复用同一个 ProxyAgent。 */
export class ProxyFetchClient {
  private readonly agents = new Map<string, ProxyAgent>();

  constructor(
    /** 「网络代理」里保存的值（空项按进程环境补，见 inheritUnsetProxySettings）。 */
    private readonly settings: () => ProxySettings,
  ) {}

  readonly fetch: ProxyFetch = async (url, init = {}) => {
    const choice = chooseProxy(new URL(url), this.effective());
    const dispatcher: Dispatcher | undefined = choice.proxy === null ? undefined : this.agent(choice.proxy);
    return await undiciFetch(url, { ...init, ...(dispatcher === undefined ? {} : { dispatcher }) });
  };

  /** 访问这个地址时是不是「只配了 SOCKS、只好直连」。 */
  socksUnsupported(target: string): boolean {
    return chooseProxy(new URL(target), this.effective()).socksUnsupported;
  }

  async close(): Promise<void> {
    const agents = [...this.agents.values()];
    this.agents.clear();
    await Promise.allSettled(agents.map((agent) => agent.close()));
  }

  private effective(): ProxySettings {
    return inheritUnsetProxySettings(this.settings());
  }

  private agent(proxy: URL): ProxyAgent {
    const key = proxy.toString();
    let agent = this.agents.get(key);
    if (agent === undefined) {
      agent = new ProxyAgent(key);
      this.agents.set(key, agent);
    }
    return agent;
  }
}
