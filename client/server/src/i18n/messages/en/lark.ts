import type { lark as zh } from "../zh-CN/lark.js";

/** English for the Lark account (external board X2). */
export const lark: typeof zh = {
  notConfigured: "No Lark app is set up yet. Enter the region, App ID and App Secret in Settings › Lark first.",
  bodyInvalid: "The request isn't valid. Refresh the page and try again.",
  siteInvalid: "The region must be Lark (international) or Feishu.",
  appIdRequired: "Enter the App ID.",
  appIdInvalid: "The App ID can't contain spaces and must be at most 128 characters.",
  appSecretRequired: "Enter the App Secret.",
  appSecretInvalid: "The App Secret can't contain spaces and must be at most 256 characters.",
  restartInvalid: "restart must be true or false.",
  loginNotFound: "This sign-in has ended, or SuDuo has restarted. Sign in again.",
  unreachable: (detail: string) => `Couldn't reach Lark (${detail}). Check your network or the Network proxy settings and try again.`,
  unexpected: (detail: string) => `Lark didn't return a usable result: ${detail}`,
  invalidVerificationUri: "The authorization link from Lark isn't usable. Try again later.",
  sessionRemoveFailed: (detail: string) => `Couldn't delete the Lark sign-in saved on this computer: ${detail}`,
  appError: {
    invalid_secret: "The App ID or App Secret is wrong. Check them with your admin, then change them in Settings › Lark.",
    app_not_found: "Lark can't find this app. Check the App ID and the region.",
    app_disabled: "This app is disabled in Lark. Ask your admin to enable it in the developer console.",
    not_available: "You're not in this app's availability scope. Ask your admin to add you in the developer console.",
    refresh_disabled: "This app doesn't have refreshing sign-ins turned on. Ask your admin to turn it on in the developer console, then sign in again.",
  },
};
