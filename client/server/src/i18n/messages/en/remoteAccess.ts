import type { remoteAccess as zh } from "../zh-CN/remoteAccess.js";

/** English messages for remote access tunnel management. */
export const remoteAccess: typeof zh = {
  notInstalled: "cloudflared was not found. Install cloudflared or specify its executable path in settings.",
  loginRequired: "Cloudflare sign-in is required before creating a tunnel.",
  noTunnel: "No remote access tunnel is configured yet. Bind a hostname before enabling remote access.",
  hostnameInvalid: "Invalid hostname. Enter a valid domain name such as su.example.com.",
  overwriteInvalid: "overwrite must be true or false.",
  enabledInvalid: "enabled must be true or false.",
  installUnavailable: "One-click cloudflared install is not available here. Install cloudflared manually, then detect again.",
  cloudflaredPathInvalid: "cloudflared path must be a string or null.",
  loginFailed: (detail: string) => `Cloudflare sign-in failed: ${detail}`,
  createTunnelFailed: (detail: string) => `Failed to create tunnel: ${detail}`,
  routeDnsFailed: (detail: string) => `Failed to configure DNS route: ${detail}`,
  keyActionInvalid: "action must be regenerate, set, enable, disable, or unpause.",
  keyRequired: "Access key must be a string.",
  keyTooShort: "Access key must be at least 6 characters.",
  keyTooLong: "Access key must be at most 64 characters.",
  keyNeedLetterAndDigit: "Access key must include both letters and numbers.",
  pairPage: {
    title: "Pair this device",
    description: "Once paired, this device can use SuDuo on your Mac with full access.",
    deviceNameLabel: "Device name",
    submit: "Pair",
    invalidTitle: "Pairing code expired",
    invalidDescription:
      "Pairing codes are valid for 5 minutes and can only be used once. Open Settings › Remote access in SuDuo on your Mac, click Pair new device, and scan the new QR code.",
  },
};
