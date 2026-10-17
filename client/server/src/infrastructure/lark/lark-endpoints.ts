import type { LarkSite } from "@suduo/client-contracts";

/**
 * Lark 国际版与飞书的接口地址（技术设计十二 12.5，核对自官方命令行 `@larksuite/cli`）：
 * open 是开放接口（user_info、多维表格、文档），accounts 是登录与令牌（设备授权、令牌、续期、撤销）。
 * 租户子域名的表也走 open.larksuite.com（12.1 已实测）。
 */
export interface LarkEndpoints {
  open: string;
  accounts: string;
}

const ENDPOINTS: Readonly<Record<LarkSite, LarkEndpoints>> = {
  lark: { open: "https://open.larksuite.com", accounts: "https://accounts.larksuite.com" },
  feishu: { open: "https://open.feishu.cn", accounts: "https://accounts.feishu.cn" },
};

export function larkEndpoints(site: LarkSite): LarkEndpoints {
  return ENDPOINTS[site];
}

/** 开发者后台里这个应用的页面（开通权限、发布版本、开启刷新都在这里）。 */
export function larkConsoleUrl(site: LarkSite, appId: string): string {
  return `${ENDPOINTS[site].open}/app/${encodeURIComponent(appId)}`;
}
