import type { CapabilityDto, InstallSkillCapabilityRequest } from "@suduo/client-contracts";
import { CircleCheckIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { api } from "../../../../api/client.js";
import { FormDialog, InlineError } from "../../../../feedback/components/index.js";
import { reportFailure } from "../../../../feedback/report.js";
import { FEEDBACK_TIMING_MS } from "../../../../feedback/routes.js";
import type { Failure } from "../../../../feedback/types.js";
import { useT } from "../../../../i18n/provider.js";
import { DirectoryPicker } from "../../../requirements/components/DirectoryPicker.js";
import { arrayBufferToBase64, formatBytes, SKILL_ZIP_MAX_BYTES } from "./capability-logic.js";

type SkillSource = InstallSkillCapabilityRequest["source"];

interface SkillDraft {
  source: SkillSource;
  folder: string;
  zip: File | null;
  gitUrl: string;
  gitRef: string;
  gitSubdir: string;
}

const EMPTY: SkillDraft = { source: "folder", folder: "", zip: null, gitUrl: "", gitRef: "", gitSubdir: "" };

/**
 * 添加 Skill（需求 4.3）：本地目录、zip 上传（≤ 30 MiB）、git 地址（可选分支 / 标签、子目录）。
 * 装好后在对话框里显示名称、说明与正文预览（同名时能力名带了序号，如实说明）。
 */
export function SkillInstallDialog({
  open,
  onOpenChange,
  onInstalled,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  onInstalled(capability: CapabilityDto): void;
}) {
  const t = useT();
  const text = t.settingsCapabilities.skillForm;
  const [draft, setDraft] = useState<SkillDraft>(EMPTY);
  const [installed, setInstalled] = useState<CapabilityDto | null>(null);
  const [installing, setInstalling] = useState(false);
  const [still, setStill] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const sourceLabelId = useId();

  // 每次打开都从空白开始。
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) {
      setDraft(EMPTY);
      setInstalled(null);
      setAttempted(false);
      setFailure(null);
    }
  }

  useEffect(() => {
    if (!installing) {
      setStill(false);
      return;
    }
    const timer = window.setTimeout(() => setStill(true), FEEDBACK_TIMING_MS.stillProcessing);
    return () => window.clearTimeout(timer);
  }, [installing]);

  const set = <K extends keyof SkillDraft>(field: K, value: SkillDraft[K]) => {
    setDraft((current) => ({ ...current, [field]: value }));
    setFailure(null);
  };

  const errors: Partial<Record<"folder" | "zip" | "gitUrl", string>> = {};
  if (draft.source === "folder" && draft.folder.trim() === "") errors.folder = text.folderRequired;
  if (draft.source === "zip") {
    if (draft.zip === null) errors.zip = text.zipRequired;
    else if (draft.zip.size > SKILL_ZIP_MAX_BYTES) errors.zip = text.zipTooLarge(formatBytes(draft.zip.size));
  }
  if (draft.source === "git" && draft.gitUrl.trim() === "") errors.gitUrl = text.gitUrlRequired;
  const shown = attempted ? errors : {};
  const dirty = installed === null && (draft.folder !== "" || draft.zip !== null || draft.gitUrl !== "" || draft.gitRef !== "" || draft.gitSubdir !== "");

  const requestBody = async (): Promise<InstallSkillCapabilityRequest | null> => {
    if (draft.source === "folder") return { source: "folder", path: draft.folder.trim() };
    if (draft.source === "git") {
      const ref = draft.gitRef.trim();
      const subdir = draft.gitSubdir.trim();
      return { source: "git", url: draft.gitUrl.trim(), ...(ref === "" ? {} : { ref }), ...(subdir === "" ? {} : { subdir }) };
    }
    const file = draft.zip;
    if (file === null) return null;
    try {
      return { source: "zip", fileName: file.name, dataBase64: arrayBufferToBase64(await file.arrayBuffer()) };
    } catch {
      setFailure({ kind: "validation", status: null, code: null, message: text.zipReadFailed, details: null, cause: null });
      return null;
    }
  };

  const submit = async () => {
    setAttempted(true);
    if (Object.keys(errors).length > 0) {
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      return;
    }
    setInstalling(true);
    setFailure(null);
    try {
      const body = await requestBody();
      if (body === null) return;
      const capability = await api.installSkillCapability(body);
      setInstalled(capability);
      onInstalled(capability);
    } catch (cause) {
      const reported = reportFailure(cause, { surface: "field", title: t.settingsCapabilities.installFailed });
      if (reported.route.outlet === "field") setFailure(reported.failure);
    } finally {
      setInstalling(false);
    }
  };

  return (
    <FormDialog open={open} onOpenChange={onOpenChange} size="lg" title={text.title} description={text.description} hasUnsavedChanges={dirty}>
      {installed !== null ? (
        <InstalledSkill capability={installed} onDone={() => onOpenChange(false)} />
      ) : (
        <form
          ref={formRef}
          className="flex flex-col gap-4"
          data-testid="capability-skill-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="flex flex-col gap-1.5">
            <span id={sourceLabelId} className="text-small font-medium text-foreground">
              {text.source}
            </span>
            <SegmentedControl
              aria-labelledby={sourceLabelId}
              data-testid="capability-skill-source"
              value={draft.source}
              options={[
                { value: "folder", label: text.sources.folder },
                { value: "zip", label: text.sources.zip },
                { value: "git", label: text.sources.git },
              ]}
              onValueChange={(value) => set("source", value)}
            />
          </div>

          {draft.source === "folder" ? (
            <div className="flex flex-col gap-1.5" data-testid="capability-skill-folder">
              <DirectoryPicker value={draft.folder} onChange={(path) => set("folder", path)} purpose="read" />
              {shown.folder === undefined ? null : (
                <p role="alert" className="m-0 text-caption text-danger">
                  {shown.folder}
                </p>
              )}
              <p className="m-0 text-caption text-subtle-foreground">{text.folderHint}</p>
            </div>
          ) : null}

          {draft.source === "zip" ? (
            <Field label={text.zip} required error={shown.zip} hint={text.zipHint}>
              <Input
                type="file"
                accept=".zip,application/zip"
                data-testid="capability-skill-zip"
                className="cursor-pointer file:mr-2 file:border-0 file:bg-transparent file:text-small file:font-medium"
                onChange={(event) => set("zip", event.target.files?.[0] ?? null)}
              />
            </Field>
          ) : null}
          {draft.source === "zip" && draft.zip !== null ? (
            <p className="m-0 -mt-2 font-mono text-caption text-muted-foreground" data-testid="capability-skill-zip-chosen">
              {text.zipChosen(draft.zip.name, formatBytes(draft.zip.size))}
            </p>
          ) : null}

          {draft.source === "git" ? (
            <>
              <Field label={text.gitUrl} required error={shown.gitUrl}>
                <Input
                  data-testid="capability-skill-git-url"
                  className="font-mono"
                  placeholder="https://github.com/acme/skills.git"
                  value={draft.gitUrl}
                  onChange={(event) => set("gitUrl", event.target.value)}
                />
              </Field>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label={text.optionalField(text.gitRef)}>
                  <Input data-testid="capability-skill-git-ref" className="font-mono" placeholder="main" value={draft.gitRef} onChange={(event) => set("gitRef", event.target.value)} />
                </Field>
                <Field label={text.optionalField(text.gitSubdir)} hint={text.gitSubdirHint}>
                  <Input
                    data-testid="capability-skill-git-subdir"
                    className="font-mono"
                    placeholder="skills/commit-style"
                    value={draft.gitSubdir}
                    onChange={(event) => set("gitSubdir", event.target.value)}
                  />
                </Field>
              </div>
              <p className="m-0 text-caption text-subtle-foreground">{text.gitHint}</p>
            </>
          ) : null}

          {still ? (
            <p className="m-0 text-caption text-subtle-foreground" role="status">
              {text.stillWorking}
            </p>
          ) : null}
          {failure === null ? null : <InlineError kind={failure.kind}>{failure.message}</InlineError>}

          <div className="flex justify-end gap-2">
            <Button type="button" disabled={installing} onClick={() => onOpenChange(false)}>
              {text.cancel}
            </Button>
            <Button type="submit" variant="primary" loading={installing} data-testid="capability-skill-submit">
              {text.install}
            </Button>
          </div>
        </form>
      )}
    </FormDialog>
  );
}

/** 装好之后：名称、说明、正文预览（能力名与 SKILL.md 的 name 不同 = 同名加了序号）。 */
function InstalledSkill({ capability, onDone }: { capability: CapabilityDto; onDone(): void }) {
  const text = useT().settingsCapabilities.skillForm;
  const list = useT().settingsCapabilities.list;
  const skill = capability.skill;
  return (
    <div className="flex flex-col gap-3" data-testid="capability-skill-installed">
      <p className="m-0 flex items-center gap-2 text-body font-medium text-success" role="status">
        <CircleCheckIcon aria-hidden="true" className="size-4" />
        {text.installed(capability.name)}
      </p>
      {skill !== null && skill.skillName !== capability.name ? (
        <p className="m-0 text-small text-muted-foreground">{text.renamed(capability.name)}</p>
      ) : null}
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-small">
        <dt className="text-muted-foreground">{text.skillName}</dt>
        <dd className="m-0 font-mono text-foreground">{skill?.skillName ?? capability.name}</dd>
        <dt className="text-muted-foreground">{text.skillDescription}</dt>
        <dd className="m-0 text-foreground">{skill?.description === undefined || skill.description === "" ? list.noDescription : skill.description}</dd>
      </dl>
      <div className="flex flex-col gap-1.5">
        <span className="text-small font-medium text-foreground">{text.preview}</span>
        <SkillPreview text={skill?.preview ?? ""} label={list.previewLabel(capability.name)} />
      </div>
      <div className="flex justify-end">
        <Button type="button" variant="primary" autoFocus onClick={onDone}>
          {text.done}
        </Button>
      </div>
    </div>
  );
}

/** 正文预览（SKILL.md frontmatter 之后的前若干行，原样显示）。 */
export function SkillPreview({ text, label }: { text: string; label: string }) {
  const empty = useT().settingsCapabilities.list.previewEmpty;
  return (
    <pre
      aria-label={label}
      tabIndex={0}
      className="m-0 max-h-60 overflow-auto rounded-md bg-muted px-3 py-2 font-mono text-caption whitespace-pre-wrap text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid="capability-skill-preview"
    >
      {text.trim() === "" ? empty : text}
    </pre>
  );
}
