import type { ComponentProps } from "react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

/**
 * 交给 SuDuo 保管的密钥（Agent 的 Key、MCP 的凭据）的输入框。
 *
 * 不用密码框：浏览器会把同源登录表单存下的密码自动填进来（覆盖已存的密钥），提交后还会提示「保存密码」，
 * 把第三方密钥存进浏览器的密码管理器；密码框上的 autocomplete="off" 会被忽略。所以浏览器支持
 * `-webkit-text-security`（Chromium、Safari、桌面版）时用普通文本框 + 圆点遮挡；不支持时才退回密码框，
 * 并用 autocomplete="new-password"（不填已存的登录密码）。两种都请常见的密码管理器扩展忽略这个框。
 */
export type SecretMask = "css" | "password";

export function textSecuritySupported(): boolean {
  try {
    return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("-webkit-text-security", "disc");
  } catch {
    return false;
  }
}

/** 文本框里的字显示成圆点（只在支持的浏览器里生效，见 textSecuritySupported）。 */
const MASK_CLASS = "[-webkit-text-security:disc]";

const IGNORE_PASSWORD_MANAGERS = {
  "data-1p-ignore": "",
  "data-lpignore": "true",
  "data-bwignore": "",
  "data-form-type": "other",
} as const;

const NO_ASSIST = { spellCheck: false, autoCapitalize: "off", autoCorrect: "off" } as const;

/** 单行的密钥输入框（`data-secret-mask` 标明用的哪种遮挡）。 */
export function SecretInput({ className, ...props }: Omit<ComponentProps<"input">, "type" | "autoComplete">) {
  const mask: SecretMask = textSecuritySupported() ? "css" : "password";
  return (
    <Input
      {...props}
      {...IGNORE_PASSWORD_MANAGERS}
      {...NO_ASSIST}
      type={mask === "css" ? "text" : "password"}
      autoComplete={mask === "css" ? "off" : "new-password"}
      data-secret-mask={mask}
      className={cn(mask === "css" && MASK_CLASS, className)}
    />
  );
}

/**
 * 可以多行的值（环境变量：私钥之类）。masked 时遮挡成圆点；浏览器不支持遮挡时调用方应改用 SecretInput（见 textSecuritySupported）。
 */
export function MultilineValue({ masked, className, ...props }: ComponentProps<"textarea"> & { masked: boolean }) {
  return (
    <Textarea
      rows={1}
      {...props}
      {...IGNORE_PASSWORD_MANAGERS}
      {...NO_ASSIST}
      autoComplete="off"
      data-secret-mask={masked ? "css" : undefined}
      className={cn("min-h-(--ctl-h) py-1.5 text-small [field-sizing:content] max-h-40", masked && MASK_CLASS, className)}
    />
  );
}
