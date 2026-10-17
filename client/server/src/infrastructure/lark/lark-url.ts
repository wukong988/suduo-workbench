import type { LarkLinkKind, LarkLinkTarget, LarkSite } from "@suduo/client-contracts";

/**
 * Lark / 飞书链接的解析（需求看板接入 Lark X3；技术设计 4.1、K14）：接入看板时粘贴的表链接、行里链接字段的文档链接。
 * 只看域名与路径，不发请求：
 * - 域名 `*.larksuite.com` → Lark 国际版；`*.feishu.cn`、`*.larkoffice.com`（飞书的另一个域名）→ 飞书；其余认不出（site 为 null）；
 * - 路径 `/base/<token>?table=&view=` 是多维表格，`/wiki/<token>`（可带 `?table=&view=`）是知识库节点，`/docx/<token>` 是文档；
 * - 认不出的链接给 `kind: "unknown"`，由调用方说明「链接认不出」（输入校验，不是守卫）。
 */
export interface ParsedLarkLink {
  site: LarkSite | null;
  kind: LarkLinkKind;
  /** base / wiki / docx 的 token；认不出时为空串。 */
  token: string;
  tableId: string | null;
  viewId: string | null;
  /** 去掉查询串与片段的链接（`https://x.larksuite.com/base/<token>`）；认不出时为空串。 */
  linkBase: string;
}

const TOKEN = /^[A-Za-z0-9_-]{1,128}$/u;
const ID = /^[A-Za-z0-9_-]{1,64}$/u;

export function larkSiteOfHost(host: string): LarkSite | null {
  const name = host.toLowerCase().replace(/\.$/u, "");
  if (name === "larksuite.com" || name.endsWith(".larksuite.com")) return "lark";
  if (name === "feishu.cn" || name.endsWith(".feishu.cn")) return "feishu";
  if (name === "larkoffice.com" || name.endsWith(".larkoffice.com")) return "feishu";
  return null;
}

export function parseLarkLink(input: string): ParsedLarkLink {
  const unknown: ParsedLarkLink = { site: null, kind: "unknown", token: "", tableId: null, viewId: null, linkBase: "" };
  const trimmed = input.trim();
  if (trimmed === "") return unknown;
  let url: URL;
  try {
    // 粘贴时常常漏掉协议头。
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return unknown;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return unknown;
  const site = larkSiteOfHost(url.hostname);
  const segments = url.pathname.split("/").filter((segment) => segment !== "");
  const [head, token] = segments;
  const kind: LarkLinkKind = head === "base" ? "base" : head === "wiki" ? "wiki" : head === "docx" ? "docx" : "unknown";
  if (site === null || kind === "unknown" || token === undefined || !TOKEN.test(token)) return { ...unknown, site };
  const tableId = url.searchParams.get("table");
  const viewId = url.searchParams.get("view");
  return {
    site,
    kind,
    token,
    tableId: tableId !== null && ID.test(tableId) ? tableId : null,
    viewId: viewId !== null && ID.test(viewId) ? viewId : null,
    linkBase: `${url.protocol}//${url.host}/${head}/${token}`,
  };
}

/**
 * 行里一个链接指向哪里（详情里「Lark 文档」用文档图标、其余用链接图标）。只看域名与路径的开头。
 */
export function larkLinkTarget(link: string): LarkLinkTarget {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return "web";
  }
  if (larkSiteOfHost(url.hostname) === null) return "web";
  const head = url.pathname.split("/").find((segment) => segment !== "") ?? "";
  if (head === "docx" || head === "docs" || head === "doc") return "lark_doc";
  if (head === "wiki") return "lark_wiki";
  if (head === "base") return "lark_base";
  return "lark_other";
}

/**
 * 一行没有自己的链接（读不到 Lark、锚点也没给）时退而求其次的表链接：去 Lark 里找这张表（需求 R27「需求卡有标题与链接」）。
 * 租户子域名不知道，用站点的通用域名。
 */
export function larkTableFallbackUrl(site: LarkSite, baseToken: string, tableId: string): string {
  const host = site === "feishu" ? "https://www.feishu.cn" : "https://www.larksuite.com";
  return `${host}/base/${encodeURIComponent(baseToken)}?table=${encodeURIComponent(tableId)}`;
}
