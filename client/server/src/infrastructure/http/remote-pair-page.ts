import { REMOTE_PAIR_PATH, type Locale } from "@suduo/client-contracts";
import { messagesFor } from "../../i18n/messages/index.js";

/**
 * 远程访问设备配对确认页（GET /auth/pair，码有效时）：
 * 服务端直出极简 HTML（不含任何脚本），避免聊天软件链接预览在 GET 时抢先消耗一次性配对码。
 */
export function renderRemotePairPage(input: {
  code: string;
  defaultDeviceName: string;
  locale: Locale;
}): string {
  const text = messagesFor(input.locale).remoteAccess.pairPage;
  return renderPairDocument({
    locale: input.locale,
    title: text.title,
    body: `<h1>${escapeHtml(text.title)}</h1>
    <p>${escapeHtml(text.description)}</p>
    <form method="post" action="${escapeHtml(REMOTE_PAIR_PATH)}">
      <input type="hidden" name="code" value="${escapeHtml(input.code)}">
      <label for="device-name">${escapeHtml(text.deviceNameLabel)}</label>
      <input id="device-name" type="text" name="name" value="${escapeHtml(input.defaultDeviceName)}" maxlength="60" autocomplete="off">
      <button type="submit">${escapeHtml(text.submit)}</button>
    </form>`,
  });
}

/**
 * 远程访问配对码无效或已过期说明页（GET /auth/pair，码无效时）：
 * 与确认页同风格，无脚本、无表单。
 */
export function renderRemotePairInvalidPage(input: { locale: Locale }): string {
  const text = messagesFor(input.locale).remoteAccess.pairPage;
  return renderPairDocument({
    locale: input.locale,
    title: text.invalidTitle,
    body: `<h1>${escapeHtml(text.invalidTitle)}</h1>
    <p>${escapeHtml(text.invalidDescription)}</p>`,
  });
}

function renderPairDocument(input: { locale: Locale; title: string; body: string }): string {
  return `<!doctype html>
<html lang="${escapeHtml(input.locale)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="referrer" content="same-origin">
  <title>${escapeHtml(input.title)}</title>
  <style>
    :root{color-scheme:light dark;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
    *{box-sizing:border-box}
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#f5f6f8;color:#111827}
    main{width:100%;max-width:400px;background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;padding:28px 24px}
    h1{margin:0 0 10px;font-size:22px;line-height:1.3}
    p{margin:0 0 22px;font-size:14px;line-height:1.6;color:#4b5563}
    p:last-child{margin-bottom:0}
    label{display:block;font-size:13px;font-weight:600;margin-bottom:6px}
    input[type="text"]{width:100%;padding:10px 12px;font-size:16px;border:1px solid #d1d5db;border-radius:10px;background:transparent;color:inherit;margin-bottom:18px}
    button{width:100%;padding:11px 16px;font-size:16px;font-weight:600;border:0;border-radius:10px;background:#111827;color:#ffffff;cursor:pointer}
    @media (prefers-color-scheme:dark){
      body{background:#0b0f17;color:#f3f4f6}
      main{background:#111827;border-color:#263042}
      p{color:#9ca3af}
      input[type="text"]{border-color:#374151}
      button{background:#f3f4f6;color:#111827}
    }
  </style>
</head>
<body>
  <main>
    ${input.body}
  </main>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    return (
      {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      }[character] ?? character
    );
  });
}
