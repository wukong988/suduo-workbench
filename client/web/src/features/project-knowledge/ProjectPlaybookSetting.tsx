import type { ProjectPlaybook } from "@suduo/cloud-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, type RequirementsProjectDto } from "../../api/client.js";
import { queryKeys } from "../../app/queries.js";
import { classifyFailure } from "../../feedback/classify.js";
import { InlineError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { currentLocale } from "../../i18n/locale.js";
import { useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import { SegmentedControl } from "@/components/ui/segmented-control";

/**
 * 项目的工作方式（需求「项目记忆、知识库与工作方式」K3，4.3）：团队的约定，项目里设一次、所有成员的会话都按这一档。
 * 轻量 = 记忆 + 知识库（缺省）；文档驱动 = 另加一段工作规则与四个流程 Skill。只有项目管理员能改；已经开着的会话不变，
 * 新开的会话（和线程重建之后）才按新的。团队服务器比较早、没有这一项时不给改，提示升级。
 * 内置规则的全文可以点开看，第一版不能改——团队自己的补充写在项目 AI 规范里。
 */
export function ProjectPlaybookSetting({ project, canManage }: { project: RequirementsProjectDto; canManage: boolean }) {
  const t = useT();
  const text = t.projectKnowledge.playbook;
  const queryClient = useQueryClient();
  const locale = currentLocale();
  const info = useQuery({ queryKey: ["playbook-info", locale], queryFn: () => api.getPlaybookInfo(), staleTime: Infinity });
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const supported = project.playbook !== undefined;
  const value: ProjectPlaybook = project.playbook ?? "light";
  const locked = !canManage || !supported || saving;
  const change = async (next: ProjectPlaybook) => {
    if (next === value || locked) return;
    setSaving(true);
    setFailure(null);
    try {
      await api.updateRequirementsProject(project.id, { playbook: next });
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects });
      showMessage(next === "docs" ? text.savedDocs : text.savedLight, "success");
    } catch (cause) {
      setFailure(classifyFailure(cause));
    } finally {
      setSaving(false);
    }
  };
  return (
    <section className="flex flex-col gap-2" data-testid="project-playbook" data-value={value}>
      <div className="flex items-start gap-3 max-md:flex-col max-md:items-stretch">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className="m-0 text-small font-semibold">{text.title}</h3>
          <p className="m-0 text-caption text-muted-foreground">{text.hint}</p>
        </div>
        <SegmentedControl
          aria-label={text.title}
          size="sm"
          className="max-md:w-full"
          value={value}
          onValueChange={(next) => void change(next)}
          options={[
            { value: "light", label: text.light, disabled: locked },
            { value: "docs", label: text.docs, disabled: locked },
          ]}
          data-testid="project-playbook-choice"
        />
      </div>
      <p className="m-0 text-caption text-muted-foreground" data-testid="project-playbook-current">
        {value === "docs" ? text.docsHint : text.lightHint}
      </p>
      {!supported ? (
        <p className="m-0 text-caption text-warning" data-testid="project-playbook-unsupported">
          {text.unsupported}
        </p>
      ) : canManage ? null : (
        <p className="m-0 text-caption text-subtle-foreground" data-testid="project-playbook-admin-only">
          {t.projectMembers.adminOnly}
        </p>
      )}
      {failure === null ? null : <InlineError kind={failure.kind}>{failure.message}</InlineError>}
      <details data-testid="project-playbook-rules">
        <summary className="cursor-pointer text-caption text-muted-foreground hover:text-foreground">{text.showRules}</summary>
        {info.data === undefined ? (
          <p className="m-0 mt-1.5 text-caption text-subtle-foreground">{info.isError ? text.rulesFailed : text.rulesLoading}</p>
        ) : (
          <div className="mt-1.5 flex flex-col gap-2 rounded-md bg-muted px-3 py-2 text-caption text-muted-foreground">
            <ol className="m-0 flex list-decimal flex-col gap-1 pl-4">
              {info.data.rules.map((rule) => (
                <li key={rule} data-testid="project-playbook-rule">
                  {rule}
                </li>
              ))}
            </ol>
            <div className="flex flex-col gap-1">
              <span className="font-medium text-foreground">{text.skillsTitle}</span>
              <ul className="m-0 flex list-disc flex-col gap-0.5 pl-4">
                {info.data.skills.map((skill) => (
                  <li key={skill.name} data-testid="project-playbook-skill">
                    <span className="text-foreground">{skill.name}</span>
                    {text.skillSeparator}
                    {skill.description}
                  </li>
                ))}
              </ul>
            </div>
            <p className="m-0">{text.rulesNote}</p>
          </div>
        )}
      </details>
    </section>
  );
}
