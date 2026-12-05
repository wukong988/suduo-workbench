import { resolve } from "node:path";
import type { Page } from "playwright";
import type { GateCPhone, GateCStep, GateCStepContext } from "./types.js";

/** 手机步骤拿手机页面；不是手机模式时直接失败（步骤只登记在手机步骤组里）。 */
export function phoneOf(context: GateCStepContext): GateCPhone {
  if (context.phone === null) throw new Error("手机步骤需要 SUDUO_GATE_DEVICE=phone");
  return context.phone;
}

/** 手机页面截图（文件名统一加 phone- 前缀，和电脑截图放在同一个产物目录）。 */
export async function capturePhone(context: GateCStepContext, name: string): Promise<void> {
  const file = `phone-${name}`;
  // 等底部面板的进出场动画走完再截，免得截到两层面板交替的中间帧。
  await phoneOf(context)
    .page.waitForFunction(
      () =>
        document
          .getAnimations()
          // 转圈之类无限循环的动画不算。
          .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
          .every((animation) => animation.playState !== "running"),
      undefined,
      { timeout: 3_000 },
    )
    .catch(() => undefined);
  await phoneOf(context).page.screenshot({ path: resolve(context.artifactRoot, file), fullPage: false });
  context.screenshots.push(file);
}

/** 手机上页面不能横向溢出（出现左右滚动就是哪里还按电脑宽度排）。 */
export async function assertNoHorizontalOverflow(page: Page, where: string): Promise<void> {
  const overflow = await page.evaluate(() => {
    const width = window.innerWidth;
    const offenders: string[] = [];
    if (document.documentElement.scrollWidth > width + 1) {
      for (const element of Array.from(document.querySelectorAll<HTMLElement>("body *"))) {
        const rect = element.getBoundingClientRect();
        if (rect.width > 0 && rect.right > width + 1 && getComputedStyle(element).position !== "fixed") {
          const id = element.getAttribute("data-testid");
          offenders.push(id === null ? element.tagName.toLowerCase() : `[data-testid=${id}]`);
          if (offenders.length >= 5) break;
        }
      }
    }
    return { scrollWidth: document.documentElement.scrollWidth, width, offenders };
  });
  if (overflow.scrollWidth > overflow.width + 1) {
    throw new Error(
      `${where}：手机页面横向溢出（scrollWidth ${String(overflow.scrollWidth)} > ${String(overflow.width)}），超出的元素：${overflow.offenders.join("、")}`,
    );
  }
}

/** 用抽屉里的导航去某个一级页面，返回后抽屉应已收起。 */
async function navigateViaDrawer(page: Page, hrefSuffix: string): Promise<void> {
  await page.getByTestId("mobile-topbar-menu").click();
  const drawer = page.getByTestId("mobile-nav-drawer");
  await drawer.waitFor({ timeout: 10_000 });
  await drawer.locator(`a[href$="${hrefSuffix}"]`).first().click();
  await drawer.waitFor({ state: "hidden", timeout: 10_000 });
}

/**
 * 手机外壳（手机端适配 M0 / M6）：顶栏、抽屉导航到每个一级页面、全局搜索页、铃铛进「需要我」。
 * 每个页面都检查：手机外壳在、没有电脑侧栏、没有横向溢出；标题跟着页面变。
 */
export const phoneShellStep: GateCStep = {
  id: "phone-shell",
  async run(context) {
    const { page } = phoneOf(context);
    const projectId = context.remoteProjectId;
    if (projectId === null) throw new Error("phone-shell 需要 v2-user-path 建好的远程项目");

    await page.goto(context.origin + "/my", { waitUntil: "domcontentloaded" });
    await page.getByTestId("mobile-shell").waitFor({ timeout: 30_000 });
    await page.getByTestId("mobile-topbar").waitFor();
    if ((await page.getByTestId("app-nav").count()) !== 0) {
      throw new Error("手机上不应渲染电脑侧栏（抽屉没打开时）");
    }
    await assertNoHorizontalOverflow(page, "我的工作");
    await capturePhone(context, "01-my-work.png");

    const pages: Array<{ suffix: string; path: RegExp; name: string }> = [
      { suffix: `/p/${projectId}/requirements`, path: new RegExp(`/p/${projectId}/requirements$`), name: "需求" },
      { suffix: `/p/${projectId}/rooms`, path: new RegExp(`/p/${projectId}/rooms`), name: "讨论" },
      { suffix: "/sessions", path: /\/sessions/, name: "会话" },
      { suffix: `/p/${projectId}/overview`, path: new RegExp(`/p/${projectId}/overview`), name: "概览" },
      { suffix: "/settings", path: /\/settings/, name: "设置" },
      { suffix: "/my", path: /\/my$/, name: "我的工作" },
    ];
    let index = 2;
    for (const target of pages) {
      await navigateViaDrawer(page, target.suffix);
      await page.waitForURL((url) => target.path.test(url.pathname), { timeout: 15_000 });
      await page.getByTestId("mobile-topbar-title").waitFor({ timeout: 15_000 });
      await assertNoHorizontalOverflow(page, target.name);
      await capturePhone(context, `${String(index).padStart(2, "0")}-${target.name}.png`);
      index += 1;
    }

    // 全局搜索：顶栏搜索进全屏搜索页，返回回到原页面。
    await page.getByTestId("mobile-topbar-search").click();
    await page.getByTestId("mobile-search-page").waitFor({ timeout: 10_000 });
    await assertNoHorizontalOverflow(page, "搜索");
    await capturePhone(context, `${String(index).padStart(2, "0")}-搜索.png`);
    index += 1;
    await page.goBack();
    await page.waitForURL((url) => url.pathname === "/my", { timeout: 10_000 });

    // 铃铛进「需要我」。
    await page.getByTestId("mobile-topbar-attention").click();
    await page.waitForURL((url) => url.pathname === "/attention", { timeout: 10_000 });
    await assertNoHorizontalOverflow(page, "需要我");
    await capturePhone(context, `${String(index).padStart(2, "0")}-需要我.png`);
  },
};
