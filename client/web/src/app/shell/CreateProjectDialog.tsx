import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { api } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { InlineError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { Button } from "@/components/ui/button";
import {
  AdaptiveDialog,
  AdaptiveDialogContent,
  AdaptiveDialogDescription,
  AdaptiveDialogFooter,
  AdaptiveDialogHeader,
  AdaptiveDialogTitle,
} from "@/components/ui/adaptive-dialog";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { useT } from "../../i18n/provider.js";
import { rememberProjectId } from "../project-context.js";
import { queryKeys } from "../queries.js";

/** 新建项目：外壳级对话框，没有任何项目时也能用。创建后直接进入新项目的需求页。 */
export function CreateProjectDialog({ open, onOpenChange }: { open: boolean; onOpenChange(open: boolean): void }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const t = useT();
  const text = t.shell.createProject;
  const [name, setName] = useState("");
  const [error, setError] = useState<Failure | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [touched, setTouched] = useState(false);
  const trimmed = name.trim();

  const submit = async () => {
    setTouched(true);
    if (trimmed === "" || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const project = await api.createRequirementsProject({ name: trimmed });
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects });
      rememberProjectId(project.id);
      onOpenChange(false);
      setName("");
      setTouched(false);
      await navigate({ to: "/p/$projectId/requirements", params: { projectId: project.id } });
    } catch (cause) {
      setError(classifyFailure(cause));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AdaptiveDialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) {
          setError(null);
          setTouched(false);
        }
      }}
    >
      <AdaptiveDialogContent size="sm">
        <AdaptiveDialogHeader>
          <AdaptiveDialogTitle>{text.title}</AdaptiveDialogTitle>
          <AdaptiveDialogDescription>{text.description}</AdaptiveDialogDescription>
        </AdaptiveDialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Field label={text.nameLabel} error={touched && trimmed === "" ? text.nameRequired : undefined}>
            <Input
              autoFocus
              value={name}
              maxLength={100}
              placeholder={text.namePlaceholder}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          {error === null ? null : <InlineError kind={error.kind}>{error.message}</InlineError>}
          <AdaptiveDialogFooter>
            <Button type="button" onClick={() => onOpenChange(false)}>
              {text.cancel}
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              {text.submit}<Kbd className="max-md:hidden">⏎</Kbd>
            </Button>
          </AdaptiveDialogFooter>
        </form>
      </AdaptiveDialogContent>
    </AdaptiveDialog>
  );
}
