import type { BrowserContext, Page } from "playwright";
import type { Locale } from "@suduo/client-contracts";
import type { GateCLark } from "../lark-fixture.js";
import type { RequirementsServiceFixture } from "../requirements-service-fixture.js";
import type { GateUiText } from "../ui-text.js";
import type { UntranslatedFinding } from "../untranslated-audit.js";

/** 验收用哪种设备（`SUDUO_GATE_DEVICE`）：desktop 是 1440×900 的全量；phone 先在电脑尺寸上做准备，再用 iPhone 尺寸跑手机步骤。 */
export type GateCDevice = "desktop" | "phone";

/** 手机尺寸的浏览器上下文（iPhone 15：393×852、触摸、移动端 UA），和电脑页面共用同一个本机服务与数据。 */
export interface GateCPhone {
  page: Page;
  context: BrowserContext;
}

export interface GateCStepContext {
  /** 这一轮按哪种界面语言验收（`SUDUO_GATE_LOCALE`，默认 zh-CN）。 */
  locale: Locale;
  device: GateCDevice;
  /** 只在 `device === "phone"` 时有：手机步骤在这里操作；电脑页面 `page` 仍在，用来核对两边看到的业务结果一致。 */
  phone: GateCPhone | null;
  /** 按 `locale` 从前端字典取出的界面文字；步骤定位按钮、标题、标签都用它。 */
  ui: GateUiText;
  /** 英文冒烟里查到漏翻的页面（untranslated-audit.ts）；整轮跑完统一判失败。 */
  untranslated: { page: string; findings: UntranslatedFinding[] }[];
  artifactRoot: string;
  projectRoot: string;
  origin: string;
  /** 被测本机服务的数据目录：本机接口的口令文件在它的 secrets/ 下（ADR-0026）；另开浏览器上下文时用它走启动链接。 */
  localDataDir: string;
  page: Page;
  browserContext: BrowserContext;
  screenshots: string[];
  pageErrors: string[];
  completedSteps: Set<string>;
  remoteProjectId: string | null;
  localProjectId: string | null;
  sessionId: string | null;
  runtimePidBeforeCrash: number | null;
  /** workspace 锁定的 codex 二进制路径；步骤需要直接调 CLI 时用它（pr12 起）。 */
  codexBin: string;
  runtimePidAfterCrash: number | null;
  requirementsFixture: RequirementsServiceFixture;
  /** 假 Lark（本机服务经 `SUDUO_LARK_DEV_ENDPOINT` 指到它；lark-board 步骤用）。 */
  lark: GateCLark;
  runCapture(
    command: string,
    args: string[],
    expectedStatus: number,
  ): { stdout: string; stderr: string };
}

export interface GateCStep {
  id: string;
  run(context: GateCStepContext): Promise<void>;
}

export function defineGateCSteps(...steps: GateCStep[]): readonly GateCStep[] {
  const ids = new Set<string>();
  for (const step of steps) {
    if (!step.id || ids.has(step.id)) {
      throw new Error(`gate-c step id must be unique and non-empty: ${step.id}`);
    }
    ids.add(step.id);
  }
  return Object.freeze(steps);
}

export async function runGateCSteps(
  context: GateCStepContext,
  steps: readonly GateCStep[],
): Promise<void> {
  for (const step of steps) {
    await step.run(context);
    context.completedSteps.add(step.id);
  }
}
