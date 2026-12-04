import type { ProxySettings } from "../../application/proxy-settings.js";
import { chooseProxy, ProxyFetchClient, type ProxyChoice } from "../http/proxy-fetch.js";
import type { LarkFetch } from "./lark-http.js";

/**
 * Lark 请求的出网代理（需求看板接入 Lark X2）：底层已泛化到 `infrastructure/http/proxy-fetch.ts`
 * 与网页推送共用，这里保留原导出与行为不变。
 */
export type LarkProxyChoice = ProxyChoice;

export function chooseLarkProxy(target: URL, settings: ProxySettings): LarkProxyChoice {
  return chooseProxy(target, settings);
}

/** 按当前代理设置为每个请求挑 dispatcher；同一个代理地址复用同一个 ProxyAgent。 */
export class LarkDispatchers {
  private readonly client: ProxyFetchClient;

  constructor(
    /** 「网络代理」里保存的值（空项按进程环境补，见 inheritUnsetProxySettings）。 */
    settings: () => ProxySettings,
    client?: ProxyFetchClient,
  ) {
    this.client = client ?? new ProxyFetchClient(settings);
  }

  readonly fetch: LarkFetch = (url, init) => this.client.fetch(url, init);

  /** 访问这个地址时是不是「只配了 SOCKS、只好直连」（设置 › Lark 里说明）。 */
  socksUnsupported(target: string): boolean {
    return this.client.socksUnsupported(target);
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
