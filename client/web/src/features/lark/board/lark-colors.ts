/**
 * Lark 选项颜色：Lark 的颜色序号（0–54）→ SuDuo 的令牌（tokens.css「Lark 选项颜色」），让列、优先级、标签的颜色与 Lark 里一致。
 *
 * Lark 没有公开色板。2026-10-18 用一张真实的表对过序号 0、10、11、12、13、15、17、18、20、32 在 Lark 里的颜色，据此推出：
 * - 每 11 个一行，共 5 行，每行最后一个是灰（10、32 对上了）；
 * - 第 1 行起（11–54）每行色相依次为 红 橙 黄 青柠 绿 青 天蓝 蓝 靛 紫 灰，行越往下越深，第 2 行起是白字（32 对上了）；
 * - 第 0 行（0–10）最浅，顺序与后面的行不同：0 是蓝、10 是灰对上了，中间按 天蓝 青 绿 青柠 黄 橙 红 靛 紫 推断。
 * 没对过的序号是推断的；对不上只影响颜色，不影响内容。
 */

export type LarkHue = "red" | "orange" | "yellow" | "lime" | "green" | "turquoise" | "wathet" | "blue" | "violet" | "purple" | "neutral";

/** 颜色的深浅：soft = 第 0 行，base = 第 1 行，strong = 第 2–4 行（白字）。 */
export type LarkShade = "soft" | "base" | "strong";

const ROW_SIZE = 11;
const MAX_COLOR = 54;
const FIRST_ROW: readonly LarkHue[] = ["blue", "wathet", "turquoise", "green", "lime", "yellow", "orange", "red", "violet", "purple", "neutral"];
const OTHER_ROWS: readonly LarkHue[] = ["red", "orange", "yellow", "lime", "green", "turquoise", "wathet", "blue", "violet", "purple", "neutral"];

export function larkColor(color: number | null): { hue: LarkHue; shade: LarkShade } | null {
  if (color === null || !Number.isInteger(color) || color < 0 || color > MAX_COLOR) return null;
  const row = Math.floor(color / ROW_SIZE);
  const column = color % ROW_SIZE;
  if (row === 0) return { hue: FIRST_ROW[column]!, shade: "soft" };
  return { hue: OTHER_ROWS[column]!, shade: row === 1 ? "base" : "strong" };
}

// 类名写全（Tailwind 按源码里出现的完整类名生成样式）。
const CHIP: Readonly<Record<LarkHue, Readonly<Record<LarkShade, string>>>> = {
  red: { soft: "bg-lark-red-soft text-foreground", base: "bg-lark-red text-foreground", strong: "bg-lark-red-strong text-white" },
  orange: { soft: "bg-lark-orange-soft text-foreground", base: "bg-lark-orange text-foreground", strong: "bg-lark-orange-strong text-white" },
  yellow: { soft: "bg-lark-yellow-soft text-foreground", base: "bg-lark-yellow text-foreground", strong: "bg-lark-yellow-strong text-white" },
  lime: { soft: "bg-lark-lime-soft text-foreground", base: "bg-lark-lime text-foreground", strong: "bg-lark-lime-strong text-white" },
  green: { soft: "bg-lark-green-soft text-foreground", base: "bg-lark-green text-foreground", strong: "bg-lark-green-strong text-white" },
  turquoise: { soft: "bg-lark-turquoise-soft text-foreground", base: "bg-lark-turquoise text-foreground", strong: "bg-lark-turquoise-strong text-white" },
  wathet: { soft: "bg-lark-wathet-soft text-foreground", base: "bg-lark-wathet text-foreground", strong: "bg-lark-wathet-strong text-white" },
  blue: { soft: "bg-lark-blue-soft text-foreground", base: "bg-lark-blue text-foreground", strong: "bg-lark-blue-strong text-white" },
  violet: { soft: "bg-lark-violet-soft text-foreground", base: "bg-lark-violet text-foreground", strong: "bg-lark-violet-strong text-white" },
  purple: { soft: "bg-lark-purple-soft text-foreground", base: "bg-lark-purple text-foreground", strong: "bg-lark-purple-strong text-white" },
  neutral: { soft: "bg-lark-neutral-soft text-foreground", base: "bg-lark-neutral text-foreground", strong: "bg-lark-neutral-strong text-white" },
};

/** 选项徽标的底色与字色；没有颜色（文本字段当标签、序号超出范围）为 null，界面用描边徽标。 */
export function larkChipClass(color: number | null): string | null {
  const resolved = larkColor(color);
  return resolved === null ? null : CHIP[resolved.hue][resolved.shade];
}
