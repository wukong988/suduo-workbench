import { Link } from "@tanstack/react-router";
import { ArrowRightIcon } from "lucide-react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { useT } from "../../../../i18n/provider.js";

/**
 * 0.11.0 的 Skills、MCP 两页（能力 › Codex 自带，D10）的页头说明：写入 Codex 的配置，只对 Codex 生效；
 * 想让各家 Agent 都能用，去「我的能力」添加。
 */
export function CodexOnlyNote({ page }: { page: "skills" | "mcp" }) {
  const text = useT().settingsCapabilities.codexOnly;
  return (
    <Banner
      tone="info"
      className="mt-2 mb-1"
      data-testid="codex-only-note"
      actions={
        <Button asChild size="sm" variant="ghost">
          <Link to="/settings/$section" params={{ section: "capabilities" }} data-testid="codex-only-link">
            {text.link}
            <ArrowRightIcon />
          </Link>
        </Button>
      }
    >
      {text[page]}
    </Banner>
  );
}
