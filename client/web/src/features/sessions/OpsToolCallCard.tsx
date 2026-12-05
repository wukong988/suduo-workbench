import type { ApprovalDecision, OpsToolCallPreviewDto, ToolCallConfirmationDto } from "@suduo/client-contracts";
import { AlertTriangleIcon, DatabaseIcon, InfoIcon, ShieldAlertIcon, TerminalSquareIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { cn } from "@/lib/utils";
import { useT } from "../../i18n/provider.js";
import { EnvironmentBadge, KindBadge } from "../ops-accounts/badges.js";
import { lineCount, opsTargetLabel, statementSegments, type StatementSegment } from "../ops-accounts/logic.js";

/** 卡片刚出现的一小会儿按钮不可点（与其他工具确认卡一致：上一张卡上的连击不落到这张）。 */
const ARM_DELAY_MS = 400;
/** 代码块不滚动时大约显示得下的行数（量不到高度时按行数判断要不要提示「向下滚动查看全部」）。 */
const VISIBLE_LINES = 12;

/** 语句分段渲染：看不见的字符（控制、零宽、文字方向控制）显式标成 ⟨U+XXXX⟩，本身不输出（不让它改变显示）。 */
function Segments({ segments }: { segments: readonly StatementSegment[] }) {
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === "text" ? (
          <span key={index}>{segment.text}</span>
        ) : (
          <span
            key={index}
            className="mx-px rounded-xs bg-danger-soft px-0.5 font-sans text-[10px] font-semibold text-danger"
            title={segment.code}
            data-testid="ops-card-hidden-char"
            data-code={segment.code}
          >
            {`⟨${segment.code}⟩`}
          </span>
        ),
      )}
    </>
  );
}

/**
 * 运维工具的确认卡（团队运维账号 4.4、D4、十一节草图；技术设计 4.7、K17）：
 * - 三种：首次使用生产账号（同意 / 拒绝；写明查询结果会交给 Agent 和模型服务，之后本会话查询不再问）、非生产写
 *   （同意 / 完全同意 / 拒绝）、生产写（每次都问，不提供「完全同意」，写明「生产环境的写操作每次都会询问」）；
 * - 头部说明谁想做什么，账号行写名称、类型、环境徽标（生产醒目）、主机与库或用户，备注原样；
 * - 语句或命令放在代码块里；太长时本机服务只给了开头与结尾，中间醒目写明省略了多少字（执行的仍是完整内容，由人决定，ADR-0004）。
 * 只能点按钮确认（不响应回车），Esc 是拒绝（与其他写工具卡一致）。
 */
export function OpsToolCallCard({
  card,
  ops,
  agentName,
  executing,
  position,
  deciding,
  allowForSession,
  phone = false,
  dangerous = false,
  onDecide,
}: {
  card: ToolCallConfirmationDto;
  ops: OpsToolCallPreviewDto;
  agentName: string | null;
  executing: boolean;
  position: number | null;
  deciding: ApprovalDecision | null;
  /** 卡上的选项里有「完全同意」，而且本机服务说这张卡提供（只有非生产写）。 */
  allowForSession: boolean;
  phone?: boolean;
  dangerous?: boolean;
  onDecide(decision: "accept" | "acceptForSession" | "decline"): void;
}) {
  const t = useT();
  const text = t.opsAccounts.card;
  const toolCall = t.conversation.approval.toolCall;
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setArmed(true), ARM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  const busy = deciding !== null || executing || !armed;
  const account = ops.account;
  const prod = account.environment === "prod";
  const firstUse = ops.cardKind === "prod_first_use";
  const prodWrite = ops.cardKind === "prod_write";
  const title = firstUse
    ? text.titleFirstUse(agentName)
    : ops.tool === "ssh_exec"
      ? text.titleSsh(agentName)
      : ops.tool === "mysql_execute"
        ? text.titleMysqlWrite(agentName)
        : text.titleMysqlQuery(agentName);
  const Icon = firstUse ? ShieldAlertIcon : account.kind === "ssh" ? TerminalSquareIcon : DatabaseIcon;
  const target = opsTargetLabel(account.kind, account);
  // 太长时按本机服务单独给的头、尾、省略字数渲染；不解析 statement 里的文字（语句里本来就可能有长得像省略标记的东西）。
  const clipped = ops.statementClipped === true && ops.statementHead !== undefined && ops.statementTail !== undefined ? { head: ops.statementHead, tail: ops.statementTail, omitted: ops.statementOmittedChars ?? null } : null;
  const headSegments = statementSegments(clipped === null ? ops.statement : clipped.head);
  const tailSegments = clipped === null ? null : statementSegments(clipped.tail);
  const hiddenCount = headSegments.hiddenCount + (tailSegments?.hiddenCount ?? 0);
  const lines = lineCount(clipped === null ? ops.statement : clipped.head) + (clipped === null ? 0 : lineCount(clipped.tail));
  const statementRef = useRef<HTMLPreElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  useLayoutEffect(() => {
    const element = statementRef.current;
    setOverflowing(element !== null && element.scrollHeight > element.clientHeight + 1);
  }, [ops.statement, ops.statementHead, ops.statementTail]);
  const showLines = overflowing || lines > VISIBLE_LINES;
  const withSession = allowForSession && !prodWrite && !firstUse;
  return (
    <>
      <header className="flex items-center gap-2 px-3.5 pt-3 text-small">
        <Icon className={cn("size-4 shrink-0", prod ? "text-danger" : "text-warning")} aria-hidden="true" />
        <span className="min-w-0 font-medium break-words text-foreground" data-testid="tool-call-title">
          {title}
        </span>
        {position === null ? null : (
          <span className="ml-auto shrink-0 text-caption text-subtle-foreground" aria-label={t.conversation.approval.position(position)}>
            1/{position}
          </span>
        )}
      </header>
      <div className="flex flex-col gap-2 px-3.5 pt-1.5">
        <p className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 text-small text-muted-foreground" data-testid="ops-card-account">
          <span className="font-medium text-foreground">{account.name}</span>
          <KindBadge kind={account.kind} />
          <EnvironmentBadge environment={account.environment} />
          {account.kind === "mysql" && account.readOnly ? <span className="text-caption">{t.opsAccounts.row.readOnly}</span> : null}
          <span className="min-w-0 truncate font-mono text-caption" title={target}>{target}</span>
        </p>
        {account.note.trim() === "" ? null : (
          <p className="m-0 text-small break-words whitespace-pre-wrap text-foreground" data-testid="ops-card-note">{text.note(account.note)}</p>
        )}
        {firstUse ? (
          <p className="m-0 flex items-start gap-1.5 text-small text-foreground" role="note" data-testid="ops-card-first-use">
            <InfoIcon className="mt-0.5 size-3.5 shrink-0 text-danger" aria-hidden="true" />
            <span>{text.firstUse(account.name)}</span>
          </p>
        ) : null}
        <div className="overflow-hidden rounded-sm border border-border">
          <div className="bg-muted px-2 py-1 text-caption font-medium text-subtle-foreground">{account.kind === "ssh" ? text.statementCommand : text.statementSql}</div>
          <pre
            ref={statementRef}
            className="m-0 max-h-60 overflow-auto border-t border-border bg-code-bg px-2.5 py-2 font-mono text-caption break-words whitespace-pre-wrap text-foreground"
            data-testid="ops-card-statement"
          >
            <Segments segments={headSegments.segments} />
            {clipped === null || tailSegments === null ? null : (
              <>
                <span className="my-1 block rounded-xs bg-warning-soft px-1.5 py-0.5 text-center font-sans font-medium text-warning" data-testid="ops-card-clipped-marker">
                  {clipped.omitted === null ? text.clippedUnknown : text.clippedMarker(clipped.omitted)}
                </span>
                <Segments segments={tailSegments.segments} />
              </>
            )}
          </pre>
          {showLines ? (
            <p className="m-0 border-t border-border px-2 py-1 text-caption text-subtle-foreground" role="note" data-testid="ops-card-lines">
              {text.lines(lines)}
            </p>
          ) : null}
        </div>
        {hiddenCount === 0 ? null : (
          <p className="m-0 flex items-start gap-1.5 text-small font-medium text-danger" role="note" data-testid="ops-card-hidden">
            <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            {text.hiddenChars(hiddenCount)}
          </p>
        )}
        {ops.statementClipped === true ? (
          <p className="m-0 flex items-start gap-1.5 text-small font-medium text-warning" role="note" data-testid="ops-card-clipped">
            <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            {clipped === null || clipped.omitted === null ? text.clippedUnknown : text.clipped(clipped.omitted)}
          </p>
        ) : null}
        {card.channel === "fallback" ? (
          <p className="m-0 flex items-center gap-1.5 text-small text-foreground" role="note" data-testid="tool-call-fallback">
            <InfoIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            {toolCall.fallback}
          </p>
        ) : null}
      </div>
      {withSession ? (
        <p className="m-0 px-3.5 pt-2 text-caption text-muted-foreground" data-testid="ops-card-full-consent">
          {toolCall.acceptForSessionHint}
        </p>
      ) : null}
      <footer className="flex flex-wrap items-center gap-2 px-3.5 py-3">
        <span className={cn("min-w-0 flex-1 basis-40 text-caption", prodWrite ? "font-medium text-danger" : "text-subtle-foreground", phone && "basis-full")} data-testid="ops-card-footnote">
          {prodWrite ? text.prodWrite : firstUse ? text.firstUseWarning : text.writeWarning}
          {phone ? null : (
            <span className="invisible font-normal text-subtle-foreground group-focus/dock:visible" aria-hidden="true">
              {" "}· <Kbd>Esc</Kbd> {toolCall.decline}
            </span>
          )}
        </span>
        <Button variant="secondary" size={phone ? "md" : "sm"} className={phone ? "h-11 flex-1" : undefined} loading={deciding === "decline"} disabled={busy} data-testid="approval-decline" onClick={() => onDecide("decline")}>
          {toolCall.decline}
        </Button>
        {withSession ? (
          <Button
            variant="secondary"
            size={phone ? "md" : "sm"}
            // 手机上做成拒绝 / 批准下面的一整行（对齐电脑的「完全同意」，手机端对等修复 F2）。
            className={phone ? "order-last h-11 basis-full" : undefined}
            loading={deciding === "acceptForSession"}
            disabled={busy}
            title={toolCall.acceptForSessionHint}
            data-testid="approval-accept-session"
            onClick={() => onDecide("acceptForSession")}
          >
            {toolCall.acceptForSession}
          </Button>
        ) : null}
        <Button
          variant={prod || dangerous ? "danger" : "primary"}
          size={phone ? "md" : "sm"}
          className={phone ? "h-11 flex-1" : undefined}
          loading={deciding === "accept" || executing}
          disabled={busy}
          data-testid="approval-accept"
          onClick={() => onDecide("accept")}
        >
          {toolCall.accept}
        </Button>
      </footer>
    </>
  );
}
