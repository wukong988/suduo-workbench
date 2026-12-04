import type { SessionDto, SessionStartOptions } from "@suduo/client-contracts";
import { formatRequirementNumber } from "@suduo/cloud-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, ApiClientError } from "../../api/client.js";
import { queryKeys } from "../../app/queries.js";
import { classifyFailure } from "../../feedback/classify.js";
import { InlineError } from "../../feedback/components/index.js";
import { useT } from "../../i18n/provider.js";
import { saveComposerDraft } from "../../session/composer-drafts.js";
import { localAgentsQuery } from "../agents/queries.js";
import { StartOptions } from "../agents/StartOptions.js";
import { sanitizeWorkMode, SOLO, WorkModeChoice, type WorkModeValue } from "../collab/WorkModeChoice.js";
import { requirementKeys } from "../requirements/keys.js";
import { invalidateProjectLists } from "../requirements/queries.js";
import { sessionKeys } from "./session-list.js";
import {
  BottomSheet,
  BottomSheetContent,
  BottomSheetDescription,
  BottomSheetFooter,
  BottomSheetHeader,
  BottomSheetTitle,
} from "@/components/ui/bottom-sheet";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

const PROJECT_SCOPE = "__project__";

/**
 * 手机端「新建会话」底部面板（手机端适配技术设计 §三、需求 5.2）：
 * 复用现有 `StartOptions` 与 `WorkModeChoice`，支持选项目或需求、选 Agent / 权限 / 模型、写第一句话；
 * 创建成功后进入新会话，若填写了第一句话则直接发送（失败时保留到草稿，不丢输入）。
 */
export function MobileNewSessionSheet({
  open,
  onOpenChange,
  remoteProjectId,
  projectName,
  onCreated,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  remoteProjectId: string;
  projectName: string;
  onCreated(session: SessionDto): void;
}) {
  const t = useT();
  const text = t.conversation.mobile.list;
  const queryClient = useQueryClient();
  const [scope, setScope] = useState<string>(PROJECT_SCOPE);
  const [startOptions, setStartOptions] = useState<(SessionStartOptions & { agentId: string }) | null>(null);
  const [workMode, setWorkMode] = useState<WorkModeValue>(SOLO);
  const [agentRequest, setAgentRequest] = useState<{ agentId: string; seq: number } | null>(null);
  const [firstMessage, setFirstMessage] = useState("");
  const [creating, setCreating] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const agentsQuery = useQuery({ ...localAgentsQuery, enabled: open });
  const requirementsQuery = useQuery({
    queryKey: ["mobile-new-session-requirements", remoteProjectId],
    queryFn: () => api.listRequirements(remoteProjectId, { limit: 30 }),
    enabled: open && remoteProjectId !== "",
    staleTime: 30_000,
  });

  const requirements = requirementsQuery.data?.items ?? [];
  const agents = agentsQuery.data?.agents ?? [];

  const withWorkMode = (options: SessionStartOptions & { agentId: string }): SessionStartOptions => {
    const resolved = sanitizeWorkMode(workMode, agents, options.agentId);
    return resolved.workMode === "lead"
      ? { ...options, workMode: "lead", workerAgentIds: resolved.workerAgentIds }
      : options;
  };

  const submit = async (overrideOptions?: SessionStartOptions & { agentId: string }) => {
    const chosen = overrideOptions ?? startOptions;
    if (creating || chosen === null) return;
    setCreating(true);
    setErrorMessage(null);
    try {
      const payload = withWorkMode(chosen);
      const created =
        scope === PROJECT_SCOPE
          ? await api.createRequirementsProjectSession(remoteProjectId, payload)
          : await api.createRequirementsSession(scope, payload);
      const trimmed = firstMessage.trim();
      if (trimmed !== "") {
        // 尽量直接发出第一句话；若发送失败则留作草稿，确保用户输入不丢（P5）。
        try {
          await api.sendMessage(created.id, { content: [{ type: "text", text: trimmed }] });
        } catch {
          saveComposerDraft(created.id, { text: trimmed, attachments: [], skillPath: "" });
        }
      }
      void queryClient.invalidateQueries({ queryKey: sessionKeys.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.settings });
      void queryClient.invalidateQueries({ queryKey: requirementKeys.sessions(remoteProjectId) });
      void invalidateProjectLists(queryClient, remoteProjectId);
      setFirstMessage("");
      setScope(PROJECT_SCOPE);
      onOpenChange(false);
      onCreated(created);
    } catch (cause) {
      if (cause instanceof ApiClientError && cause.code === "WORKSPACE_MAPPING_REQUIRED") {
        setErrorMessage(text.newSessionNeedDir);
      } else {
        setErrorMessage(classifyFailure(cause).message || text.newSessionFailed);
      }
    } finally {
      setCreating(false);
    }
  };

  return (
    <BottomSheet open={open} onOpenChange={onOpenChange}>
      <BottomSheetContent showCloseButton data-testid="mobile-new-session-sheet">
        <BottomSheetHeader>
          <BottomSheetTitle>{text.newSessionTitle}</BottomSheetTitle>
          <BottomSheetDescription className="truncate">{projectName}</BottomSheetDescription>
        </BottomSheetHeader>

        {errorMessage === null ? null : <InlineError kind="validation">{errorMessage}</InlineError>}

        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="mobile-new-session-scope">{text.newSessionScope}</Label>
            <Select value={scope} onValueChange={setScope}>
              <SelectTrigger id="mobile-new-session-scope" className="min-h-11" data-testid="mobile-new-session-scope">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={PROJECT_SCOPE}>{text.newSessionProjectOnly}</SelectItem>
                {requirements.map((req) => (
                  <SelectItem key={req.id} value={req.id}>
                    {formatRequirementNumber(req.number)} · {req.title}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <StartOptions
            onChange={setStartOptions}
            onNavigate={() => onOpenChange(false)}
            agentRequest={agentRequest}
            starting={creating}
            onStartAnyway={(options) => void submit(options)}
          />

          {startOptions === null ? null : (
            <WorkModeChoice
              leadAgentId={startOptions.agentId}
              leadName={agents.find((agent) => agent.id === startOptions.agentId)?.displayName ?? startOptions.agentId}
              value={sanitizeWorkMode(workMode, agents, startOptions.agentId)}
              onChange={setWorkMode}
              onLeadChange={(agentId) =>
                setAgentRequest((prev) => ({ agentId, seq: (prev?.seq ?? 0) + 1 }))
              }
              onNavigate={() => onOpenChange(false)}
            />
          )}

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="mobile-new-session-message">{text.newSessionFirstMessage}</Label>
            <Textarea
              id="mobile-new-session-message"
              rows={3}
              value={firstMessage}
              onChange={(event) => setFirstMessage(event.target.value)}
              placeholder={text.newSessionFirstMessagePlaceholder}
              className="min-h-20 text-[16px]"
              data-testid="mobile-new-session-message"
            />
          </div>
        </div>

        <BottomSheetFooter className="pt-2">
          <Button
            type="button"
            variant="primary"
            className="h-11 w-full text-body"
            loading={creating}
            disabled={startOptions === null || creating}
            data-testid="mobile-new-session-submit"
            onClick={() => void submit()}
          >
            {text.newSessionStart}
          </Button>
        </BottomSheetFooter>
      </BottomSheetContent>
    </BottomSheet>
  );
}
