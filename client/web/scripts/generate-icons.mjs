import { existsSync, mkdirSync, readFileSync, copyFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

/**
 * 用 Playwright 把 public/favicon.svg 栅格化成 PWA / iOS 主屏幕所需 PNG 图标（手机端适配 §2.9）：
 * - public/icons/apple-touch-icon.png（180×180，满底方图，由 iOS 系统裁圆角）
 * - public/apple-touch-icon.png（同上，供 iOS 根路径默认探测）
 * - public/icons/icon-192.png（192×192）
 * - public/icons/icon-512.png（512×512）
 * - public/icons/icon-512-maskable.png（512×512，满底 + 12% 安全留白，适配 maskable 裁切）
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const publicDir = resolve(__dirname, "../public");
const iconsDir = resolve(publicDir, "icons");
const svgPath = resolve(publicDir, "favicon.svg");
const svgSource = readFileSync(svgPath, "utf8");

mkdirSync(iconsDir, { recursive: true });

const PREFERRED_CHROME = "/Volumes/Sue-SSD/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executablePath = existsSync(PREFERRED_CHROME) ? PREFERRED_CHROME : undefined;

const browser = await chromium.launch({
  headless: true,
  ...(executablePath === undefined ? {} : { executablePath }),
});

try {
  const specs = [
    { file: "apple-touch-icon.png", size: 180, background: "#3451D1", paddingRatio: 0.04, square: true },
    { file: "icon-192.png", size: 192, background: "transparent", paddingRatio: 0, square: false },
    { file: "icon-512.png", size: 512, background: "transparent", paddingRatio: 0, square: false },
    { file: "icon-512-maskable.png", size: 512, background: "#3451D1", paddingRatio: 0.14, square: true },
  ];

  for (const spec of specs) {
    const page = await browser.newPage({
      viewport: { width: spec.size, height: spec.size },
      deviceScaleFactor: 1,
    });
    const svgForRender = spec.square
      ? svgSource.replace(/rx="14\.5"/, 'rx="0"')
      : svgSource;
    const pad = Math.round(spec.size * spec.paddingRatio);
    const inner = spec.size - pad * 2;
    await page.setContent(`<!doctype html>
      <html>
        <head>
          <style>
            html, body {
              margin: 0;
              padding: 0;
              width: ${spec.size}px;
              height: ${spec.size}px;
              background: ${spec.background};
              display: flex;
              align-items: center;
              justify-content: center;
              overflow: hidden;
            }
            svg {
              width: ${inner}px;
              height: ${inner}px;
              display: block;
            }
          </style>
        </head>
        <body>${svgForRender}</body>
      </html>`);
    const outPath = resolve(iconsDir, spec.file);
    await page.screenshot({
      path: outPath,
      omitBackground: spec.background === "transparent",
    });
    await page.close();
    console.log(`Generated ${outPath} (${spec.size}x${spec.size})`);
  }

  copyFileSync(resolve(iconsDir, "apple-touch-icon.png"), resolve(publicDir, "apple-touch-icon.png"));
  console.log(`Copied ${resolve(publicDir, "apple-touch-icon.png")}`);
} finally {
  await browser.close();
}
