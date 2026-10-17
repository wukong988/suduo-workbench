import { fetch as undiciFetch, ProxyAgent, type Dispatcher } from "undici";
import { inheritUnsetProxySettings, isNoProxyTarget } from "../../application/proxy-connectivity-service.js";
import type { ProxySettings } from "../../application/proxy-settings.js";
import type { LarkFetch } from "./lark-http.js";

/**
 * Lark 请求的出网代理（需求看板接入 Lark X2，技术设计第九节）：本机服务自己的 fetch 原本不走代理（代理只注入子进程），
 * Lark 请求按「网络代理」设置建 undici 的 ProxyAgent；设置为空的项沿用本机服务进程继承的环境变量（同网络检查）。
 * 用 undici 自带的 fetch 配它自己的 dispatcher，不把 npm 版的 dispatcher 交给 Node 内置 fetch（两边版本不配）。
 *
 * 选代理：https 目标依次看 HTTPS 代理、其他连接的代理（ALL_PROXY）、HTTP 代理（与 undici 的环境变量约定一致），
 * 取第一个 http / https 代理；遵守「不走代理的地址」。一期不支持 SOCKS：能用的只有 SOCKS 时不走代理，并告诉设置页说明。
 */
export interface LarkProxyChoice {
  proxy: URL | null;
  /** 配了代理，但只有 SOCKS 的：这次直连。 */
  socksUnsupported: boolean;
}

export function chooseLarkProxy(target: URL, settings: ProxySettings): LarkProxyChoice {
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
export class LarkDispatchers {
  private readonly agents = new Map<string, ProxyAgent>();

  constructor(
    /** 「网络代理」里保存的值（空项按进程环境补，见 inheritUnsetProxySettings）。 */
    private readonly settings: () => ProxySettings,
  ) {}

  readonly fetch: LarkFetch = async (url, init) => {
    const choice = chooseLarkProxy(new URL(url), this.effective());
    const dispatcher: Dispatcher | undefined = choice.proxy === null ? undefined : this.agent(choice.proxy);
    return await undiciFetch(url, { ...init, ...(dispatcher === undefined ? {} : { dispatcher }) });
  };

  /** 访问这个地址时是不是「只配了 SOCKS、只好直连」（设置 › Lark 里说明）。 */
  socksUnsupported(target: string): boolean {
    return chooseLarkProxy(new URL(target), this.effective()).socksUnsupported;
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
