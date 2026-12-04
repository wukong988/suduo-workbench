import type { SessionCapabilitiesDto, SessionContextDto, SessionDto, SessionOpeningDto } from "@suduo/client-contracts";
import { Link } from "@tanstack/react-router";
import { DatabaseIcon, InfoIcon, PlugIcon, PuzzleIcon } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { api } from "../../api/client.js";
import type { StreamNotice } from "../../event-projection/reducer.js";
import { useT } from "../../i18n/provider.js";
import { formatRelativeTime } from "../../ui/format.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/**
 * 会话头的「会话信息」（能力层一期 C1-5a，需求 4.4）：本会话挂了哪些能力（我的 MCP、Skills，原生 / 降级）与运行提示。
 * 打开时重取一次会话详情：挂载在开回合 / 续接时才定下，工具数在 Agent 连上来列过之后才知道。
 * 旧服务端不带 capabilities、又没有运行提示时不显示按钮。
 */
export function SessionInfoButton({ session, notices }: { session: SessionDto; notices: readonly StreamNotice[] }) {
  const t = useT();
  const text = t.conversation.sessionInfo;
  const [open, setOpen] = useState(false);
  const titleId = useId();
  if (session.capabilities === undefined && session.opening === undefined && notices.length === 0) return null;
  const label = notices.length === 0 ? text.button : text.buttonWithNotices(notices.length);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      {/* 不与 Tooltip 叠两层 asChild 触发器：直接用 title。 */}
      <PopoverTrigger asChild>
        <Button size="icon-sm" variant="ghost" aria-label={label} title={text.title} className="relative" data-testid="session-info-button">
          <InfoIcon />
          {notices.length === 0 ? null : <span className="absolute top-1 right-1 size-1.5 rounded-full bg-warning" aria-hidden="true" />}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="max-h-[70vh] w-96 overflow-y-auto" aria-labelledby={titleId} data-testid="session-info-panel">
        <p id={titleId} className="m-0 mb-2 text-small font-medium text-foreground">{text.title}</p>
        {open ? <SessionInfoBody session={session} notices={notices} /> : null}
      </PopoverContent>
    </Popover>
  );
}

/** 会话信息主体（能力、开场项目知识、运维账号、运行提示）：桌面 Popover 与手机底部面板共用。 */
export function SessionInfoBody({ session, notices }: { session: SessionDto; notices: readonly StreamNotice[] }) {
  const t = useT();
  return (
    <>
      <LiveCapabilities
        sessionId={session.id}
        initial={session.capabilities}
        initialOpening={session.opening}
        readonly={session.approvalMode === "readonly"}
        // 委派的子会话、评审、并行试做：不带项目的工作规则（K3）。会话的关系建了就不变，直接用手里的，不等重取。
        subordinate={session.relation === "delegate" || session.relation === "review" || session.relation === "trial"}
      />
      <LiveOpsAccounts sessionId={session.id} />
      {notices.length === 0 ? null : (
        <section className="mt-3 border-t border-border pt-3" data-testid="session-info-notices">
          <p className="m-0 mb-2 text-caption font-medium text-muted-foreground">{t.conversation.header.noticesTitle}</p>
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {notices.map((notice) => (
              <li key={notice.id} className="text-small text-muted-foreground">{notice.text}</li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

/** 打开时重取会话详情里的能力与开场清单；取不到就用打开前的那份。 */
function LiveCapabilities({
  sessionId,
  initial,
  initialOpening,
  readonly,
  subordinate,
}: {
  sessionId: string;
  initial: SessionCapabilitiesDto | undefined;
  initialOpening: SessionOpeningDto | undefined;
  readonly: boolean;
  subordinate: boolean;
}) {
  const [capabilities, setCapabilities] = useState(initial);
  const [opening, setOpening] = useState(initialOpening);
  useEffect(() => {
    let cancelled = false;
    void api
      .getSession(sessionId)
      .then((session) => {
        if (cancelled) return;
        if (session.capabilities !== undefined) setCapabilities(session.capabilities);
        if (session.opening !== undefined) setOpening(session.opening);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [sessionId]);
  return (
    <>
      {capabilities === undefined ? null : <SessionCapabilities capabilities={capabilities} readonly={readonly} />}
      <SessionOpening opening={opening} subordinate={subordinate} />
    </>
  );
}

/**
 * 「开场带的项目知识」一节（需求「项目记忆、知识库与工作方式」4.5，KV1、KV2）：建线程那一刻开场说明里列给 Agent 的文档与记忆。
 * Agent 答偏的时候，先看它开工时手里有什么。没有记录（记录这项信息之前建的会话、讨论里的任务）写明不知道，不显示成没带。
 */
export function SessionOpening({ opening, subordinate = false }: { opening: SessionOpeningDto | undefined; subordinate?: boolean }) {
  const text = useT().conversation.sessionInfo.opening;
  const knowledge = opening?.knowledge ?? null;
  const memory = opening?.memory ?? null;
  const listed = knowledge === null ? 0 : (knowledge.entry === null ? 0 : 1) + knowledge.evergreen.length + knowledge.requirement.length;
  return (
    <section className="mt-3 flex flex-col gap-1.5 border-t border-border pt-3" data-testid="session-opening" data-known={opening === undefined ? "false" : "true"} aria-label={text.title}>
      <p className="m-0 text-caption font-medium text-muted-foreground" title={text.hint}>
        {text.title}
      </p>
      {opening === undefined ? (
        <p className="m-0 text-small text-muted-foreground">{text.unknown}</p>
      ) : (
        <>
          {knowledge === null ? (
            <p className="m-0 text-small text-muted-foreground" data-testid="session-opening-knowledge" data-state="none">{text.noKnowledge}</p>
          ) : listed === 0 ? (
            <p className="m-0 text-small text-foreground" data-testid="session-opening-knowledge" data-state="bare">{text.knowledgeBare(knowledge.total)}</p>
          ) : (
            <details data-testid="session-opening-knowledge" data-state="listed">
              <summary className="cursor-pointer text-small text-foreground">{text.knowledge(listed, knowledge.total)}</summary>
              <div className="mt-1 flex flex-col gap-1 pl-4">
                {knowledge.entry === null ? null : <OpeningList title={text.entry} items={[knowledge.entry]} more={0} />}
                {knowledge.evergreen.length === 0 ? null : <OpeningList title={text.evergreen} items={knowledge.evergreen} more={knowledge.evergreenMore} />}
                {knowledge.requirement.length === 0 ? null : <OpeningList title={text.requirement} items={knowledge.requirement} more={knowledge.requirementMore} />}
              </div>
            </details>
          )}
          {memory === null ? (
            <p className="m-0 text-small text-muted-foreground" data-testid="session-opening-memory" data-state="none">{text.noMemory}</p>
          ) : memory.names.length === 0 ? (
            <p className="m-0 text-small text-foreground" data-testid="session-opening-memory" data-state="empty">{text.memoryEmpty}</p>
          ) : (
            <details data-testid="session-opening-memory" data-state="listed">
              <summary className="cursor-pointer text-small text-foreground">{text.memory(memory.names.length, memory.total)}</summary>
              <div className="mt-1 pl-4">
                <OpeningList title={null} items={memory.names} more={Math.max(0, memory.total - memory.names.length)} />
              </div>
            </details>
          )}
          {opening.playbook === undefined ? null : subordinate ? (
            // 委派的子会话、评审、并行试做不带工作规则（项目是哪一档都一样）：照实写，不显示成「轻量」。
            <p className="m-0 text-small text-foreground" data-testid="session-opening-playbook" data-value="subordinate">
              {text.playbookSubordinate}
            </p>
          ) : (
            <p
              className={opening.playbook === null || opening.playbookCarried === true ? "m-0 text-small text-warning" : "m-0 text-small text-foreground"}
              data-testid="session-opening-playbook"
              data-value={opening.playbook ?? "unknown"}
              data-carried={opening.playbookCarried === true ? "true" : "false"}
            >
              {opening.playbook === "docs" ? text.playbookDocs : opening.playbook === "light" ? text.playbookLight : text.playbookUnknown}
              {/* 不是这一次读到的，是沿用上一次记下的：照实写（项目的档位这期间可能已经改了）。 */}
              {opening.playbookCarried === true ? text.playbookCarried : null}
            </p>
          )}
          <p className="m-0 text-caption text-subtle-foreground">{text.recordedAt(formatRelativeTime(opening.recordedAt))}</p>
        </>
      )}
    </section>
  );
}

function OpeningList({ title, items, more }: { title: string | null; items: readonly string[]; more: number }) {
  const text = useT().conversation.sessionInfo.opening;
  return (
    <div className="flex flex-col gap-0.5">
      {title === null ? null : <span className="text-caption text-subtle-foreground">{title}</span>}
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {items.map((item) => (
          <li key={item} className="truncate text-caption text-muted-foreground" title={item} data-testid="session-opening-item">
            {item}
          </li>
        ))}
        {more > 0 ? <li className="text-caption text-subtle-foreground">{text.more(more)}</li> : null}
      </ul>
    </div>
  );
}

/**
 * 「运维账号」一节（团队运维账号 4.4「会话信息：运维账号 N 个可用」）：打开时取一次会话上下文；这个会话挂了运维工具时
 * 才有 `opsAccounts`，没挂、旧会话、取不到都不显示。
 */
function LiveOpsAccounts({ sessionId }: { sessionId: string }) {
  const [context, setContext] = useState<SessionContextDto | null>(null);
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(() => api.getSessionContext(sessionId))
      .then((value) => {
        if (!cancelled) setContext(value);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [sessionId]);
  const ops = context?.opsAccounts;
  return ops === undefined ? null : <SessionOpsAccounts available={ops.available} />;
}

export function SessionOpsAccounts({ available }: { available: number | null }) {
  const text = useT().opsAccounts.sessionInfo;
  return (
    <section className="mt-3 flex flex-col gap-1 border-t border-border pt-3" data-testid="session-ops-accounts" data-available={available === null ? undefined : String(available)} aria-label={text.title}>
      <p className="m-0 flex items-center gap-1.5 text-small font-medium text-foreground">
        <DatabaseIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
        {available === null ? text.unknown : text.available(available)}
      </p>
      <p className="m-0 pl-5 text-caption text-muted-foreground">{text.hint}</p>
    </section>
  );
}

/** 「能力」一节：我的 MCP（工具数、写操作确认）、Skills（原生 / 降级）、房间与只读档的说明、空状态。 */
export function SessionCapabilities({ capabilities, readonly }: { capabilities: SessionCapabilitiesDto; readonly: boolean }) {
  const text = useT().conversation.sessionInfo.capabilities;
  const mcp = capabilities.mcp;
  const room = capabilities.skillsNote === "room" || capabilities.mcpNote === "room";
  const degraded = capabilities.skills.some((skill) => skill.support === "degraded");
  const empty = !room && mcp.length === 0 && capabilities.skills.length === 0;
  return (
    <section className="flex flex-col gap-3" data-testid="session-capabilities" aria-label={text.title}>
      <p className="m-0 text-caption font-medium text-muted-foreground">{text.title}</p>
      {room ? (
        <p className="m-0 text-small text-muted-foreground" role="note" data-testid="session-capabilities-note" data-note="room">
          {text.room}
        </p>
      ) : null}
      {mcp.length === 0 ? null : (
        <div className="flex flex-col gap-1.5">
          <p className="m-0 flex items-center gap-1.5 text-small font-medium text-foreground">
            <PlugIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
            {text.mcpTitle}
          </p>
          {capabilities.mcpPending ? (
            <p className="m-0 pl-5 text-caption text-warning" role="note" data-testid="session-capabilities-pending">
              {text.mcpPending}
            </p>
          ) : null}
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {mcp.map((item) => (
              <li
                key={item.capabilityId}
                className="flex min-w-0 flex-col pl-5"
                data-testid="session-capability-mcp"
                data-capability-id={item.capabilityId}
                data-name={item.name}
                data-tool-count={item.toolCount === null ? undefined : String(item.toolCount)}
              >
                <span className="truncate text-small text-foreground" title={`${item.name} · ${item.shortName}`}>{item.name}</span>
                <span className="text-caption text-subtle-foreground">
                  {item.toolCount === null ? text.toolCountUnknown : text.toolCount(item.toolCount, item.readCount ?? 0, item.writeCount ?? 0)}
                </span>
              </li>
            ))}
          </ul>
          <p className="m-0 pl-5 text-caption text-muted-foreground" data-testid="session-capabilities-write">
            {readonly ? text.writeReadonly : text.writeConfirm}
          </p>
        </div>
      )}
      {capabilities.skills.length === 0 ? null : (
        <div className="flex flex-col gap-1.5">
          <p className="m-0 flex items-center gap-1.5 text-small font-medium text-foreground">
            <PuzzleIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
            {text.skillsTitle}
          </p>
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {capabilities.skills.map((skill) => (
              <li
                key={skill.capabilityId}
                className="flex min-w-0 flex-col pl-5"
                data-testid="session-capability-skill"
                data-capability-id={skill.capabilityId}
                data-name={skill.name}
                data-support={skill.support}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-small text-foreground">{skill.name}</span>
                  <Badge
                    variant={skill.support === "native" ? "success" : "warning"}
                    title={skill.support === "native" ? text.nativeHint : text.degradedNote}
                  >
                    {skill.support === "native" ? text.native : text.degraded}
                  </Badge>
                </span>
                {skill.description.trim() === "" ? null : <span className="line-clamp-2 text-caption text-subtle-foreground">{skill.description}</span>}
              </li>
            ))}
          </ul>
          {degraded ? (
            <p className="m-0 pl-5 text-caption text-muted-foreground" data-testid="session-capabilities-degraded">{text.degradedNote}</p>
          ) : null}
          {capabilities.skillsNote === "readonly" ? (
            <p className="m-0 pl-5 text-caption text-warning" role="note" data-testid="session-capabilities-note" data-note="readonly">
              {text.skillsReadonly}
            </p>
          ) : null}
        </div>
      )}
      {empty ? (
        <div className="flex flex-col gap-1" data-testid="session-capabilities-empty">
          <p className="m-0 text-small text-muted-foreground">{text.empty}</p>
          <Link
            to="/settings/$section"
            params={{ section: "capabilities" }}
            className="text-small text-primary-text hover:underline"
            data-testid="session-capabilities-add"
          >
            {text.add}
          </Link>
        </div>
      ) : room ? null : (
        <p className="m-0 text-caption text-subtle-foreground">{text.footnote}</p>
      )}
    </section>
  );
}
