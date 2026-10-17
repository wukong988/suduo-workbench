import type { LarkAppErrorReason } from "@suduo/client-contracts";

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
};
