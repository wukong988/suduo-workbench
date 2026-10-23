import type { LarkAppErrorReason, LarkSite } from "@suduo/client-contracts";

/** Lark 账号（需求看板接入 Lark X2）：本机 Lark 接口的报错与说明。讲「以你的 Lark 身份」，不讲令牌等术语（需求 11.4）。 */
export const lark = {
  notConfigured: "还没设置 Lark 应用：先在 设置 › Lark 填写站点、App ID 和 App Secret。",
  bodyInvalid: "请求内容不对，请刷新页面后再试。",
  siteInvalid: "站点只能是 Lark 国际版或飞书。",
  appIdRequired: "请填写 App ID。",
  appIdInvalid: "App ID 不能有空格，长度不超过 128 个字符。",
  appSecretRequired: "请填写 App Secret。",
  appSecretInvalid: "App Secret 不能有空格，长度不超过 256 个字符。",
  restartInvalid: "restart 只能是 true 或 false。",
  basicOnlyInvalid: "basicOnly 只能是 true 或 false。",
  loginNotFound: "这次登录已经结束，或 SuDuo 重启过，请重新登录。",
  unreachable: (detail: string) => `连不上 Lark（${detail}），请检查网络或「网络代理」设置后再试。`,
  unexpected: (detail: string) => `Lark 没有给出可用的结果：${detail}`,
  invalidVerificationUri: "Lark 给出的授权页链接不可用，请稍后再试。",
  sessionRemoveFailed: (detail: string) => `没能删除本机保存的 Lark 登录：${detail}`,
  appError: {
    invalid_secret: "App ID 或 App Secret 不对：请找管理员核对后，在 设置 › Lark 修改。",
    app_not_found: "Lark 里找不到这个应用：请核对 App ID 和站点。",
    app_disabled: "这个应用在 Lark 里已停用：请找管理员在开发者后台启用。",
    not_available: "你不在这个应用的可用范围里：请找管理员在开发者后台把你加进可用范围。",
    refresh_disabled: "这个应用没有开启「刷新登录」：请找管理员在开发者后台开启，之后重新登录。",
  } satisfies Record<LarkAppErrorReason, string>,
  sites: {
    lark: "Lark 国际版",
    feishu: "飞书",
  } satisfies Record<LarkSite, string>,
  /** 接入与只读看板（X3）：以你的 Lark 身份读表失败时的说明（需求 11.2、11.4：讲原因与下一步，不讲令牌）。 */
  board: {
    notLoggedIn: "还没登录 Lark：用你自己的 Lark 账号登录后再试。",
    needsRelogin: "Lark 登录已过期：重新登录后再试，SuDuo 里的数据都不受影响。",
    appError: "Lark 应用有问题：请在 设置 › Lark 查看原因。",
    permission: "你在 Lark 里没有这张表（或这一行）的权限。SuDuo 以你的 Lark 身份读，能看什么以 Lark 的权限为准。",
    scopeMissing: "缺少 Lark 权限：请管理员在开发者后台为应用开通多维表格读写，之后重新登录。",
    notFound: "Lark 里找不到这张表或这一行（可能已删除，或链接不对）。",
    siteMismatch: (linkSite: string, appSite: string) =>
      `这张表在 ${linkSite}，而你设置的 Lark 应用属于 ${appSite}：请粘贴 ${appSite} 的链接，或在 设置 › Lark 换成对应站点的应用。`,
    rateLimited: "Lark 现在太忙了，请稍后再试。",
    requestFailed: (detail: string) => `Lark 没有读成功：${detail}`,
    notConfigured: "这个项目还没有接 Lark 看板。",
    urlRequired: "请粘贴 Lark 多维表格的链接。",
    linkInvalid: "认不出这个链接：请粘贴 Lark 多维表格（或知识库里的多维表格）的链接。",
    linkIsDoc: "这是 Lark 文档的链接，不是多维表格：请打开那张多维表格，复制浏览器地址栏里的链接。",
    wikiNotBase: "这个知识库页面不是多维表格：请粘贴多维表格的链接。",
    tableNotFound: "这个多维表格里找不到链接指的那张表（可能已删除，或你没有权限），请重新选择。",
    tableIdInvalid: "表 id 不对。",
    viewIdInvalid: "视图 id 不对。",
    recordIdInvalid: "行 id 不对。",
  },
  /**
   * 讨论里的改动提案（X6）：点按者本机预览、执行时给人看的说明（提案卡上「对不上的地方」与写入失败的原因），按点按者的界面语言。
   * 讲原因与下一步，不拦人（需求 4.8、11.4）。
   */
  proposal: {
    roomMissing: "找不到这条提案所属的讨论或那一行。",
    recordNotFound: "这一行在 Lark 里找不到了（可能已删除，或你没有它的权限）。",
    unknownField: (name: string) => `表里没有字段「${name}」（可能改了名、删了，或名字写错了）。`,
    unsupported: (name: string, type: string) => `字段「${name}」现在是${type}，SuDuo 写不了：请在 Lark 里改。`,
    invalidValue: (name: string, expected: string) => `字段「${name}」的值写不进去：${expected}。`,
    fieldsRequired: "提案里没有要写的字段。",
    tooMany: (limit: number) => `一次最多写 ${limit} 个字段。`,
    outOfScope: "这一行不在本项目现在接入的 Lark 表里，SuDuo 不写它：请在 Lark 里处理。",
    permission: "你的 Lark 账号没有编辑这张表（或这一行）的权限。",
    unconfirmed: (reason: string) => `结果未确认（${reason}）：请先在 Lark 里核对，再决定要不要重试。`,
    rateLimited: "Lark 现在太忙了，稍后再试。",
    failed: (reason: string) => `Lark 没有写成功：${reason}`,
    notWritten: (reason: string) => `没有写入：${reason}`,
    ambiguousField: (name: string, current: string) => `字段「${name}」对不上：提案记下的字段现在叫「${current}」，表里又另有一个「${name}」。请在 Lark 里核对后处理。`,
    decisionLocalOnly: "这里只能记「不用了」；「确认写入」请点卡片上的按钮，由 SuDuo 以你的 Lark 身份写入后记下结果。",
  },
};
