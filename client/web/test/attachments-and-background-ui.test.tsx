// @vitest-environment jsdom

import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttachmentDto, EventEnvelope, JsonValue, SendMessageAccepted } from "@suduo/client-contracts";

const apiMocks = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  uploadAttachment: vi.fn(),
  uploadFileAttachment: vi.fn(),
  fileIndex: vi.fn(),
  listAllSessions: vi.fn(),
  fileRawUrl: (projectId: string, path: string) => `/raw/${projectId}/${encodeURIComponent(path)}`,
}));

vi.mock("../src/api/client.js", () => ({ api: apiMocks }));

import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { Composer } from "../src/components/Composer.js";
import { UserBubble } from "../src/features/sessions/stream/UserBubble.js";
import { SessionHeader } from "../src/features/sessions/SessionHeader.js";
import { projectEvents } from "../src/event-projection/reducer.js";
import { lastTurnOutcomeOf } from "../src/session/run-state.js";
import { sessionUiStatus } from "../src/ui/session-status.js";
import { canDispatch, emptyQueue, enqueue } from "../src/session/queue.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function render(element: ReactElement): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(element));
  return container;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

function makeEvent(seq: number, type: string, payload: JsonValue, turnId: string | null = null): EventEnvelope<string, JsonValue> {
  return {
    eventId: `ev-${String(seq)}`,
    seq,
    ts: 1000 + seq * 100,
    sessionId: "s1",
    threadRef: { runtimeId: "claude-code", runtimeKind: "claude", threadId: "th-1" },
    turnRef: turnId === null ? null : { threadId: "th-1", turnId },
    source: "runtime",
    type,
    payload,
  };
}

describe("Slice 1 & 3: 会话图片灯箱预览与非图片文件上传/抽屉联动", () => {
  it("UserBubble 渲染已发送图片缩略图，点击弹出大图灯箱；点击非图片文件卡片触发抽屉打开", async () => {
    const onOpenAttachment = vi.fn();
    const onRevealAttachment = vi.fn();

    const projection = projectEvents([
      makeEvent(1, "message.submitted", {
        clientTurnId: "ct-1",
        content: [
          { type: "text", text: "请看截图与文档" },
          { type: "local-image", attachmentId: "u1/screen.png", fileName: "screen.png", detail: "high" },
          { type: "local-file", attachmentId: "u2/spec.pdf", fileName: "spec.pdf", mediaType: "application/pdf", size: 2048 },
        ],
      }),
    ]);

    const node = await render(
      <UserBubble
        message={projection.messages[0]!}
        actions={{
          projectId: "p1",
          onOpenAttachment,
          onRevealAttachment,
        }}
      />,
    );

    const imgBtn = node.querySelector<HTMLButtonElement>("[data-testid='attachment-chip']");
    expect(imgBtn).not.toBeNull();
    expect(imgBtn?.querySelector("img")?.getAttribute("src")).toContain(encodeURIComponent(".suduo/attachments/u1/screen.png"));

    await act(async () => {
      imgBtn?.click();
    });
    // 文件查看器渲染在 document.body
    await waitForMediaViewer();
    const lightboxImg = document.body.querySelector<HTMLImageElement>(".yarl__slide_image");
    expect(lightboxImg).not.toBeNull();
    expect(lightboxImg?.getAttribute("src")).toContain(encodeURIComponent(".suduo/attachments/u1/screen.png"));
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    const fileCard = node.querySelector<HTMLButtonElement>("[data-testid='attachment-file-card']");
    expect(fileCard?.textContent).toContain("spec.pdf");
    await act(async () => {
      fileCard?.click();
    });
    expect(onOpenAttachment).toHaveBeenCalledWith(".suduo/attachments/u2/spec.pdf");
  });

  it("Composer 支持选择常见非图片文件流式上传，并以 local-file 结构发送", async () => {
    const uploadedPdf: AttachmentDto = {
      id: "uuid-1/architecture.pdf",
      projectId: "p1",
      relativePath: ".suduo/attachments/uuid-1/architecture.pdf",
      mediaType: "application/pdf",
      size: 4096,
      fileName: "architecture.pdf",
      kind: "file",
    };
    const accepted: SendMessageAccepted = {
      sessionId: "s1",
      messageEventSeq: 1,
      threadRef: { runtimeId: "claude-code", runtimeKind: "claude", threadId: "th-1" },
      turnRef: { threadId: "th-1", turnId: "t1" },
      acceptedAt: 1000,
    };
    apiMocks.uploadFileAttachment.mockResolvedValueOnce(uploadedPdf);
    apiMocks.sendMessage.mockResolvedValueOnce(accepted);

    const node = await render(
      <Composer
        disabled={false}
        projectId="p1"
        projectRoot="/repo"
        sessionId="s1"
        skills={[]}
        skillPath=""
        onSkillPath={() => undefined}
        onError={() => undefined}
      />,
    );

    const input = node.querySelector<HTMLInputElement>("input[type='file']")!;
    expect(input.getAttribute("accept")).toBeNull();
    const pdfFile = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], "architecture.pdf", {
      type: "application/pdf",
    });
    Object.defineProperty(input, "files", { value: [pdfFile], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(apiMocks.uploadFileAttachment).toHaveBeenCalledWith("p1", expect.any(File));
    const chip = node.querySelector("[data-testid='attachment-chip']");
    expect(chip?.getAttribute("data-attachment-kind")).toBe("file");
    expect(chip?.textContent).toContain("architecture.pdf");

    await act(async () => {
      node.querySelector<HTMLButtonElement>("[data-testid='send-message']")?.click();
    });
    expect(apiMocks.sendMessage).toHaveBeenCalledWith("s1", {
      content: [
        {
          type: "local-file",
          attachmentId: "uuid-1/architecture.pdf",
          fileName: "architecture.pdf",
          mediaType: "application/pdf",
          size: 4096,
        },
      ],
    });
  });
});

describe("Slice 2: 前端后台任务状态、跨轮步骤保活与队列门控", () => {
  it("后台子 Agent 在前台回合结束后保持 headStatus=running、步骤转圈、队列暂缓出队，顶栏显示后台运行中", async () => {
    const events: Array<EventEnvelope<string, JsonValue>> = [
      makeEvent(1, "turn.started", { turn: { id: "t1" } }, "t1"),
      makeEvent(
        2,
        "item.started",
        {
          item: {
            id: "sub-1",
            type: "collabAgentToolCall",
            tool: "code-reviewer",
            prompt: "检查并发边界",
            status: "inProgress",
            background: true,
          },
        },
        "t1",
      ),
      makeEvent(3, "background.tasks-updated", {
        tasks: [{ taskId: "sub-1", kind: "agent", title: "检查并发边界", startedAt: 1200 }],
      }),
      makeEvent(4, "turn.completed", { turn: { id: "t1", status: "completed" } }, "t1"),
    ];
    let p = projectEvents(events);
    const fakeSession = { id: "s1", state: "active" } as never;
    const effectiveRunningWhileBg =
      p.runningTurnIds.length + p.backgroundTasks.length + (p.awaitingFollowup ? 1 : 0);

    expect(
      sessionUiStatus(fakeSession, effectiveRunningWhileBg, 0, { lastTurnOutcome: lastTurnOutcomeOf(p) }),
    ).toBe("running");
    expect(p.turns[0]?.status).toBe("completed");
    expect(p.turns[0]?.steps[0]?.status).toBe("running");

    // 排队消息在后台子 Agent 未结束前不得提前自动出队
    const q = enqueue(emptyQueue(), { id: "q1", text: "下一步重构", attachmentIds: [] });
    expect(canDispatch(q, p)).toBe(false);

    // 顶栏显示「后台运行中」
    const headerNode = await render(
      <TooltipProvider>
        <SessionHeader
          session={{
            id: "s1",
            projectId: "p1",
            title: "测试会话",
            state: "active",
            purpose: "general",
            approvalMode: "auto",
            model: null,
            reasoningEffort: null,
            kind: "normal",
            agentId: "claude-code",
            createdAt: 1,
            updatedAt: 1,
            lastActivityAt: 1,
            version: 1,
            threads: [],
          }}
          status="running"
          backgroundTaskCount={p.backgroundTasks.length}
          requirement={null}
          projectRoot="/repo"
          notices={[]}
          inspectorOpen={false}
          onRename={() => undefined}
          onOpenRequirement={() => undefined}
          onToggleInspector={() => undefined}
        />
      </TooltipProvider>,
    );
    expect(headerNode.querySelector("[data-testid='session-status']")?.textContent).toContain("后台运行中");

    // 后台任务完成清空后：步骤收口、状态回到 completed、队列允许自动出队
    events.push(
      makeEvent(
        5,
        "item.completed",
        {
          item: {
            id: "sub-1",
            type: "collabAgentToolCall",
            tool: "code-reviewer",
            prompt: "检查并发边界",
            status: "completed",
            background: true,
          },
        },
        "t1",
      ),
      makeEvent(6, "background.tasks-updated", { tasks: [], awaitingFollowup: false }),
    );
    p = projectEvents(events);
    const effectiveRunningAfterBg =
      p.runningTurnIds.length + p.backgroundTasks.length + (p.awaitingFollowup ? 1 : 0);

    expect(
      sessionUiStatus(fakeSession, effectiveRunningAfterBg, 0, { lastTurnOutcome: lastTurnOutcomeOf(p) }),
    ).toBe("completed");
    expect(p.turns[0]?.steps[0]?.status).toBe("completed");
    expect(canDispatch(q, p)).toBe(true);
  });
});

/** 文件查看器是按需加载的：等它挂上来。 */
async function waitForMediaViewer(): Promise<void> {
  for (let round = 0; round < 50 && document.body.querySelector(".yarl__root") === null; round += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}
