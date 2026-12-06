/** 远程访问（P1 隧道管理）本机接口的中文报错文案。 */
export const remoteAccess = {
  notInstalled: "未检测到可用的 cloudflared：请先安装 cloudflared 或在设置中指定可执行文件路径。",
  loginRequired: "还没有登录 Cloudflare：请先完成 Cloudflare 授权后再创建隧道。",
  noTunnel: "还没有配置远程访问隧道：请先绑定域名后再开启远程访问。",
  hostnameInvalid: "域名格式无效：请填写有效的域名（例如 su.example.com）。",
  overwriteInvalid: "overwrite 只能是 true 或 false。",
  enabledInvalid: "enabled 只能是 true 或 false。",
  installUnavailable: "这台机器上的 SuDuo 不提供一键安装 cloudflared，请手动安装后再检测。",
  cloudflaredPathInvalid: "cloudflared 路径必须是字符串或 null。",
  loginFailed: (detail: string) => `Cloudflare 登录失败：${detail}`,
  createTunnelFailed: (detail: string) => `创建隧道失败：${detail}`,
  routeDnsFailed: (detail: string) => `配置域名解析失败：${detail}`,
  keyActionInvalid: "action 只能是 regenerate、set、enable、disable 或 unpause。",
  keyRequired: "请提供访问密钥字符串。",
  keyTooShort: "访问密钥至少需要 6 位字符。",
  keyTooLong: "访问密钥最多 64 位字符。",
  keyNeedLetterAndDigit: "访问密钥必须同时包含英文字母和数字。",
  /** 远程设备扫码配对确认页与失效说明页（GET /auth/pair）。 */
  pairPage: {
    title: "配对这台设备",
    description: "配对后，这台设备可以完整使用 Mac 上的 SuDuo。",
    deviceNameLabel: "设备名称",
    submit: "配对",
    invalidTitle: "配对码已失效",
    invalidDescription:
      "配对码 5 分钟内有效、只能用一次。请在 Mac 上的 SuDuo「设置 › 远程访问」里重新点「配对新设备」，再扫新的二维码。",
  },
};
