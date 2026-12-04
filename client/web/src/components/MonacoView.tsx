import { Suspense, lazy } from "react";
import type { MonacoSurfaceProps } from "./MonacoImpl.js";
import { Spinner } from "@/components/ui/spinner";
import { useT } from "../i18n/provider.js";
import { useLayoutTier } from "../ui/layout-tier.js";
import { MobileDiffView } from "./MobileDiffView.js";
import { MobileCodeView } from "./MobileCodeView.js";

// Monaco 数 MB：首屏不加载，首次打开 diff/文本预览时才拉独立 chunk；手机档完全不加载。
const MonacoSurface = lazy(() => import("./MonacoImpl.js"));

export function MonacoView(props: MonacoSurfaceProps) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  if (phone) {
    if (props.mode === "diff") {
      return <MobileDiffView mode="diff" original={props.original} modified={props.modified} path={props.path} />;
    }
    return <MobileCodeView text={props.text} path={props.path} revealLine={props.revealLine ?? null} />;
  }
  return (
    <Suspense
      fallback={
        <div className="flex items-center gap-2 p-6 text-small text-subtle-foreground" role="status">
          <Spinner size="sm" />
          {t.workbench.viewer.loading}
        </div>
      }
    >
      <MonacoSurface {...props} />
    </Suspense>
  );
}
