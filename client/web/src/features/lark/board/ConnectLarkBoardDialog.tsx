import { useQueryClient } from "@tanstack/react-query";
import { larkTableUrl, type LarkFieldDto, type LarkInspectDto, type LarkMappingSlot } from "@suduo/client-contracts";
import type { ExternalFieldMapping, ProjectExternalBoardDto } from "@suduo/cloud-contracts";
import { CheckCircle2Icon, CheckIcon, ChevronDownIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { api } from "../../../api/client.js";
import { classifyFailure } from "../../../feedback/classify.js";
import { FormDialog, InlineError } from "../../../feedback/components/index.js";
import type { Failure } from "../../../feedback/types.js";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { AdaptiveDialogFooter } from "@/components/ui/adaptive-dialog";
import { AdaptiveMenu, AdaptiveMenuContent, AdaptiveMenuItem, AdaptiveMenuTrigger } from "@/components/ui/adaptive-menu";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { useT } from "../../../i18n/provider.js";
import { showMessage } from "../../../ui/message.js";
import { invalidateLarkData, larkKeys, useLarkConnection } from "../connection.js";
import { LarkGate } from "../LarkGate.js";
import { LarkCard, LarkOptionChip } from "./LarkCard.js";
import { LARK_CONNECTION_CODES } from "./LarkStates.js";
import { assigneeKindOf, fieldCandidates, mappingComplete, previewRecord, sameMapping } from "./model.js";

/** 接入（新接一张表）、改字段对应（同一张表）、换表（重新粘贴链接）。 */
export type ConnectLarkBoardMode = "connect" | "edit" | "change";

/** Select 里「不对应 / 不按视图」的值（Radix 的选项不能是空串）。 */
const NONE = "__none__";


/** 字段对应里只留这张表里还在的字段（改对应时去掉已被删的）。 */
function sanitizeMapping(mapping: ExternalFieldMapping, fields: readonly LarkFieldDto[]): ExternalFieldMapping {
  const has = (id: string | null) => id !== null && fields.some((field) => field.id === id);
  return {
    title: has(mapping.title) ? mapping.title : "",
    column: has(mapping.column) ? mapping.column : "",
    priority: has(mapping.priority) ? mapping.priority : null,
    assignee: has(mapping.assignee) ? mapping.assignee : null,
    tags: mapping.tags.filter(has),
    links: mapping.links.filter(has),
    sections: mapping.sections.filter(has),
  };
}

/**
 * 接入 Lark 看板（需求 4.2，线框「项目设置 › Lark 看板」）：① 粘贴链接 →「识别」（以你的身份读多维表格、表、视图；没指明表时选表）
 * ② 字段对应（自动猜、可改）+ 前 3 行的卡片预览 ③「接入」（写进团队服务器的项目配置）。没登录 Lark 时就地登录。
 * 改字段对应：用已接的表自动识别一次，保留现有对应（已被删的字段去掉）。
 */
export function ConnectLarkBoardDialog({
  open,
  onOpenChange,
  projectId,
  mode,
  current,
  onSaved,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  projectId: string;
  mode: ConnectLarkBoardMode;
  current: ProjectExternalBoardDto | null;
  onSaved(mode: ConnectLarkBoardMode): void;
}) {
  const t = useT();
  const text = t.larkBoard.connect;
  const queryClient = useQueryClient();
  const connection = useLarkConnection();
  const ready = connection.data?.kind === "signed_in";
  const [url, setUrl] = useState("");
  const [result, setResult] = useState<LarkInspectDto | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [inspectError, setInspectError] = useState<Failure | null>(null);
  const [viewId, setViewId] = useState<string | null>(null);
  const [mapping, setMapping] = useState<ExternalFieldMapping | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<Failure | null>(null);
  const autoInspected = useRef(false);

  const editing = mode === "edit" && current !== null;

  const inspect = async (link: string, tableId?: string) => {
    if (link.trim() === "") return;
    setInspecting(true);
    setInspectError(null);
    setSaveError(null);
    try {
      const next = await api.larkInspect({ url: link.trim(), ...(tableId === undefined ? {} : { tableId }) });
      setResult(next);
      if (next.table === null) {
        setMapping(null);
        setViewId(null);
        return;
      }
      const sameTable = current !== null && current.baseToken === next.baseToken && current.tableId === next.table.id;
      if (editing && sameTable) {
        setMapping(sanitizeMapping(current.fieldMapping, next.fields));
        setViewId(current.viewId !== null && next.views.some((view) => view.id === current.viewId) ? current.viewId : null);
      } else {
        setMapping(next.guessedMapping);
        setViewId(next.viewId);
      }
    } catch (cause) {
      const failure = classifyFailure(cause);
      setResult(null);
      setMapping(null);
      setInspectError(failure);
      if (LARK_CONNECTION_CODES.has(failure.code ?? "")) void queryClient.invalidateQueries({ queryKey: larkKeys.connection });
    } finally {
      setInspecting(false);
    }
  };

  // 打开时回到初始状态；改字段对应时填上已接的表。
  useEffect(() => {
    if (!open) {
      autoInspected.current = false;
      return;
    }
    setResult(null);
    setMapping(null);
    setViewId(null);
    setInspectError(null);
    setSaveError(null);
    setUrl(mode === "edit" && current !== null ? current.url : "");
    // 只在打开的那一刻初始化：之后云端推来的配置变化不打断正在改的内容。
  }, [open]);

  // 改字段对应：登录可用后自动识别一次已接的表。
  useEffect(() => {
    if (!open || !editing || !ready || autoInspected.current) return;
    autoInspected.current = true;
    void inspect(current.url, current.tableId);
  });

  const table = result?.table ?? null;
  const fields = result?.fields ?? [];
  const singleSelects = fieldCandidates(fields, "column");
  const complete = table !== null && mappingComplete(mapping);
  const dirty = editing
    ? mapping !== null && (!sameMapping(mapping, current.fieldMapping) || viewId !== current.viewId)
    : url.trim() !== "" || result !== null;

  const save = async () => {
    if (result === null || table === null || !mappingComplete(mapping)) return;
    setSaving(true);
    setSaveError(null);
    try {
      const saved = await api.putExternalBoard(projectId, {
        source: "lark",
        site: result.site,
        baseToken: result.baseToken,
        tableId: table.id,
        viewId,
        url: larkTableUrl(result.linkBase, table.id, viewId),
        tableName: table.name.trim() === "" ? table.id : table.name,
        fieldMapping: mapping,
      });
      // 接入、改对应、换表：以 Lark 身份读到的一切整组重读（X7 复核 M3）。
      await invalidateLarkData(queryClient);
      onOpenChange(false);
      onSaved(mode);
      // 分列字段或表换了：团队原来指定的「哪几列算结束」不再作数、被清掉了——告诉人一声（ADR-0004：改了什么要告知）。
      if (current?.fieldMapping.endedColumns !== undefined && saved.fieldMapping.endedColumns === undefined) showMessage(text.endedCleared, "warning");
    } catch (cause) {
      setSaveError(classifyFailure(cause));
    } finally {
      setSaving(false);
    }
  };

  const setSlot = <K extends LarkMappingSlot>(slot: K, value: ExternalFieldMapping[K]) =>
    setMapping((previous) => (previous === null ? previous : { ...previous, [slot]: value }));

  const viewName = viewId === null ? null : (result?.views.find((view) => view.id === viewId)?.name ?? null);
  const title = mode === "edit" ? text.editTitle : mode === "change" ? text.changeTitle : text.title;

  return (
    <FormDialog open={open} onOpenChange={onOpenChange} title={title} description={text.description} size="lg" hasUnsavedChanges={dirty && !saving}>
      <div className="flex flex-col gap-5" data-testid="lark-connect-dialog">
        <LarkGate connection={connection.data} purpose="connect" variant="inline" onSignedIn={() => void inspect(url, table?.id)}>
          {null}
        </LarkGate>

        <section className="flex flex-col gap-2.5" aria-labelledby="lark-connect-step1">
          <h3 id="lark-connect-step1" className="m-0 text-small font-semibold">{text.step1}</h3>
          <form
            className="flex items-end gap-2 max-md:flex-col max-md:items-stretch"
            onSubmit={(event) => {
              event.preventDefault();
              void inspect(url);
            }}
          >
            <Field label={text.linkLabel} className="flex-1">
              <Input value={url} placeholder={text.linkPlaceholder} className="max-md:min-h-11 max-md:text-[16px]" onChange={(event) => setUrl(event.target.value)} data-testid="lark-connect-url" />
            </Field>
            <Button
              type="submit"
              variant={ready && table === null ? "primary" : "secondary"}
              className="max-md:min-h-11 max-md:w-full"
              wrapperClassName="max-md:w-full"
              loading={inspecting}
              disabled={!ready || url.trim() === ""}
              disabledReason={!ready ? text.loginFirst : text.inspectFirst}
              data-testid="lark-connect-inspect"
            >
              {text.inspect}
            </Button>
          </form>
          <p className="m-0 text-caption text-subtle-foreground">{text.linkHint}</p>
          {inspectError === null ? null : <InlineError kind={inspectError.kind}>{text.inspectFailed(inspectError.message)}</InlineError>}
          {result?.missingTableId == null ? null : (
            <Banner tone="warning" data-testid="lark-connect-missing-table">
              {text.missingTable}
            </Banner>
          )}
          {result === null ? null : (
            <p className="m-0 flex items-center gap-1.5 text-small" data-testid="lark-connect-recognized">
              <CheckCircle2Icon className="size-4 shrink-0 text-success" aria-hidden="true" />
              <span className="min-w-0">{text.recognized(result.baseName, table?.name ?? null, viewName)}</span>
            </p>
          )}
          {result === null ? null : (
            <div className="grid grid-cols-2 gap-x-4 gap-y-3 max-md:grid-cols-1">
              {result.tables.length <= 1 && table !== null ? null : (
                <Field label={text.tableLabel} {...(table === null ? { hint: text.pickTable } : {})}>
                  <Select value={table?.id ?? ""} onValueChange={(tableId) => void inspect(url, tableId)}>
                    <SelectTrigger size="sm" data-testid="lark-connect-table">
                      <SelectValue placeholder={text.tablePlaceholder} />
                    </SelectTrigger>
                    <SelectContent>
                      {result.tables.map((candidate) => (
                        <SelectItem key={candidate.id} value={candidate.id}>
                          {candidate.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              )}
              {table === null ? null : (
                <Field label={text.viewLabel}>
                  <Select value={viewId ?? NONE} onValueChange={(value) => setViewId(value === NONE ? null : value)}>
                    <SelectTrigger size="sm" data-testid="lark-connect-view">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>{text.noView}</SelectItem>
                      {result.views.map((view) => (
                        <SelectItem key={view.id} value={view.id}>
                          {view.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              )}
            </div>
          )}
        </section>

        {table === null || mapping === null || result === null ? null : (
          <section className="flex flex-col gap-3" aria-labelledby="lark-connect-step2" data-testid="lark-connect-mapping">
            <h3 id="lark-connect-step2" className="m-0 text-small font-semibold">{text.step2}</h3>
            {singleSelects.length === 0 ? <Banner tone="warning">{text.noSingleSelect}</Banner> : null}
            <div className="grid grid-cols-2 gap-x-4 gap-y-3 max-md:grid-cols-1">
              <SlotSelect slot="title" fields={fields} value={mapping.title} required onChange={(value) => setSlot("title", value ?? "")} />
              <SlotSelect slot="column" fields={fields} value={mapping.column} required onChange={(value) => setSlot("column", value ?? "")} />
              <SlotSelect slot="priority" fields={fields} value={mapping.priority} onChange={(value) => setSlot("priority", value)} />
              <SlotSelect slot="assignee" fields={fields} value={mapping.assignee} onChange={(value) => setSlot("assignee", value)} />
              <SlotMulti slot="tags" fields={fields} value={mapping.tags} onChange={(value) => setSlot("tags", value)} />
              <SlotMulti slot="links" fields={fields} value={mapping.links} onChange={(value) => setSlot("links", value)} />
              <SlotMulti slot="sections" fields={fields} value={mapping.sections} onChange={(value) => setSlot("sections", value)} />
            </div>
            <div className="flex flex-col gap-2">
              <h4 className="m-0 text-caption font-semibold text-muted-foreground">{text.preview}</h4>
              {result.preview.length === 0 ? (
                <p className="m-0 text-caption text-subtle-foreground">{text.previewEmpty}</p>
              ) : (
                // 预览只是看效果：卡片不可聚焦、不进读屏（字段对应的选择已经说清楚了）。
                <div className="flex gap-3 overflow-x-auto pb-1" data-testid="lark-connect-preview" aria-hidden="true">
                  {result.preview.map((row) => {
                    const card = previewRecord(row, mapping);
                    const columnName = card.columnName ?? t.larkBoard.column.empty;
                    return (
                      <div key={row.recordId} className="flex w-[208px] shrink-0 flex-col gap-1.5">
                        <span className="flex min-w-0 px-1 text-caption font-semibold text-muted-foreground">
                          {card.columnName === null ? (
                            <span className="truncate">{columnName}</span>
                          ) : (
                            <LarkOptionChip option={{ name: card.columnName, color: card.columnColor }} className="max-w-full" />
                          )}
                        </span>
                        <LarkCard
                          record={card}
                          columnName={columnName}
                          anchor={null}
                          assigneeKind={assigneeKindOf(fields, mapping)}
                          tabIndex={-1}
                          className="pointer-events-none"
                        />
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        )}

        {table === null || mapping === null ? null : (
          <section className="flex flex-col gap-1.5" aria-labelledby="lark-connect-step3">
            <h3 id="lark-connect-step3" className="m-0 text-small font-semibold">{text.step3}</h3>
            <p className="m-0 text-caption text-muted-foreground">{text.confirmNote}</p>
          </section>
        )}
        {saveError === null ? null : <InlineError kind={saveError.kind}>{saveError.message}</InlineError>}
      </div>
      <AdaptiveDialogFooter className="max-md:flex-col-reverse max-md:items-stretch">
        <Button type="button" className="max-md:min-h-11" onClick={() => onOpenChange(false)}>
          {text.cancel}
        </Button>
        {/* 每个对话框只有一个主要按钮：没登录时是「用 Lark 登录」，识别前是「识别」，识别后是「接入」。 */}
        <Button
          type="button"
          variant={ready && table !== null ? "primary" : "secondary"}
          className="max-md:min-h-11 max-md:w-full"
          wrapperClassName="max-md:w-full"
          loading={saving}
          disabled={!complete || !ready}
          disabledReason={!ready ? text.loginFirst : table === null ? text.inspectFirst : text.requiredHint}
          onClick={() => void save()}
          data-testid="lark-connect-save"
        >
          {mode === "edit" ? text.save : text.connect}
        </Button>
      </AdaptiveDialogFooter>
    </FormDialog>
  );
}

function SlotSelect({
  slot,
  fields,
  value,
  required = false,
  onChange,
}: {
  slot: "title" | "column" | "priority" | "assignee";
  fields: readonly LarkFieldDto[];
  value: string | null;
  required?: boolean;
  onChange(value: string | null): void;
}) {
  const text = useT().larkBoard.connect;
  const candidates = fieldCandidates(fields, slot);
  return (
    <Field label={text.slots[slot]} hint={text.slotHints[slot]} required={required}>
      <Select value={value === null ? (required ? "" : NONE) : value} onValueChange={(next) => onChange(next === NONE ? null : next)}>
        <SelectTrigger size="sm" data-testid="lark-map-select" data-lark-slot={slot}>
          <SelectValue placeholder={text.pick} />
        </SelectTrigger>
        <SelectContent>
          {required ? null : <SelectItem value={NONE}>{text.none}</SelectItem>}
          {candidates.map((field) => (
            <SelectItem key={field.id} value={field.id}>
              {field.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

/** 多选的字段对应（模块 / 标签、链接、分段文字）：下拉里点选，菜单不关。 */
function SlotMulti({
  slot,
  fields,
  value,
  onChange,
}: {
  slot: "tags" | "links" | "sections";
  fields: readonly LarkFieldDto[];
  value: readonly string[];
  onChange(value: string[]): void;
}) {
  const t = useT();
  const text = t.larkBoard.connect;
  const labelId = useId();
  const valueId = useId();
  const hintId = useId();
  const candidates = fieldCandidates(fields, slot);
  const names = value.map((id) => fields.find((field) => field.id === id)?.name).filter((name): name is string => name !== undefined);
  return (
    <div className="flex flex-col gap-1.5" data-slot="field">
      <span id={labelId} className="text-small font-medium text-foreground">
        {text.slots[slot]}
      </span>
      <AdaptiveMenu modal={false}>
        <AdaptiveMenuTrigger asChild>
          <button
            type="button"
            aria-labelledby={`${labelId} ${valueId}`}
            aria-describedby={hintId}
            data-testid="lark-map-multi"
            data-lark-slot={slot}
            className={cn(
              "flex h-(--ctl-h-sm) w-full items-center justify-between gap-2 rounded-sm border border-input bg-card px-2.5 text-small text-foreground outline-none max-md:min-h-11",
              "hover:border-border-strong focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-primary-soft",
            )}
          >
            <span id={valueId} className={cn("truncate", names.length === 0 && "text-subtle-foreground")}>
              {names.length === 0 ? text.pickSome : names.join(t.lark.listSeparator)}
            </span>
            <ChevronDownIcon className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
          </button>
        </AdaptiveMenuTrigger>
        <AdaptiveMenuContent align="start" title={text.slots[slot]} className="max-h-72 w-(--radix-dropdown-menu-trigger-width) overflow-y-auto">
          {candidates.map((field) => {
            const selected = value.includes(field.id);
            return (
              <AdaptiveMenuItem
                key={field.id}
                onSelect={(event) => {
                  event.preventDefault();
                  onChange(selected ? value.filter((id) => id !== field.id) : [...value, field.id]);
                }}
              >
                <span className="flex-1 truncate">{field.name}</span>
                {selected ? <CheckIcon className="size-4 text-primary-text!" /> : null}
              </AdaptiveMenuItem>
            );
          })}
        </AdaptiveMenuContent>
      </AdaptiveMenu>
      <p id={hintId} className="m-0 text-caption text-subtle-foreground">
        {text.slotHints[slot]}
      </p>
    </div>
  );
}
