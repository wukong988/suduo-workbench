import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  RuntimeRegistry,
  StartThreadInput,
  StartThreadResult,
} from "@suduo/client-contracts";
import { RuntimeSupervisor } from "../src/application/runtime-supervisor.js";
import type { ProjectRecord } from "../src/infrastructure/db/repositories/project-repository.js";
import { sharedWorkspace } from "../src/application/workspace-context.js";
import type { SessionRecord } from "../src/infrastructure/db/repositories/session-repository.js";
import type { SessionThreadRecord } from "../src/infrastructure/db/repositories/session-thread-repository.js";

const REBUILT: StartThreadResult = {
  primaryThread: {
    threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "t-new" },
    role: "primary",
    metadata: null,
  },
  threads: [
    {
      threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "t-new" },
      role: "primary",
      metadata: null,
    },
  ],
};

function makeSupervisor(behavior: {
  resumeFails: boolean;
  createFails: boolean;
  calls: string[];
  seenInputs?: StartThreadInput[];
  outputFiles?: boolean;
}): RuntimeSupervisor {
  const registry = {
    get: () => ({
      startThread: (input: StartThreadInput): Promise<StartThreadResult> => {
        behavior.calls.push(input.mode);
        behavior.seenInputs?.push(input);
        if (input.mode === "resume") {
          return behavior.resumeFails
            ? Promise.reject(new Error("rollout not found"))
            : Promise.resolve(REBUILT);
        }
        return behavior.createFails
          ? Promise.reject(new Error("runtime down"))
          : Promise.resolve(REBUILT);
      },
    }),
  } as unknown as RuntimeRegistry;
  return new RuntimeSupervisor(registry, process.env, null, { outputFiles: behavior.outputFiles === true });
}

const input = {
  session: { id: "s1" } as SessionRecord,
  workspace: sharedWorkspace({ id: "p1", rootPath: "/tmp/p1" } as ProjectRecord, "s1"),
  binding: {
    id: "b1",
    sessionId: "s1",
    threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "t-old" },
    role: "primary",
    ordinal: 0,
    primary: true,
    state: "attached",
  } as SessionThreadRecord,
};

describe("RuntimeSupervisor.ensureReadyOrRebuild", () => {
  it("resume 成功 → 返回 null，不重建", async () => {
    const calls: string[] = [];
    const supervisor = makeSupervisor({ resumeFails: false, createFails: false, calls });
    expect(await supervisor.ensureReadyOrRebuild(input)).toBeNull();
    expect(calls).toEqual(["resume"]);
  });

  it("resume 失败 → 自动重建并返回新 thread；重建后线程即 ready", async () => {
    const calls: string[] = [];
    const supervisor = makeSupervisor({ resumeFails: true, createFails: false, calls });
    const result = await supervisor.ensureReadyOrRebuild(input);
    expect(result?.primaryThread.threadRef.threadId).toBe("t-new");
    expect(calls).toEqual(["resume", "create"]);
    // 新 thread 已标记 ready：换成新绑定后不再触发 resume。
    const next = await supervisor.ensureReadyOrRebuild({
      ...input,
      binding: {
        ...input.binding,
        threadRef: REBUILT.primaryThread.threadRef,
      },
    });
    expect(next).toBeNull();
    expect(calls).toEqual(["resume", "create"]);
  });

  it("resume 与重建都失败 → 抛出原始 resume 错误", async () => {
    const calls: string[] = [];
    const supervisor = makeSupervisor({ resumeFails: true, createFails: true, calls });
    await expect(supervisor.ensureReadyOrRebuild(input)).rejects.toThrow(
      "恢复 runtime thread 失败",
    );
    expect(calls).toEqual(["resume", "create"]);
  });

  it("运行时换了连接（Codex 接入变了）：先 prepareTurn，再对报「没加载」的就绪线程重新续接；续接失败（从没跑过回合）就重建", async () => {
    const calls: string[] = [];
    let loaded = true;
    let resumeFails = false;
    const registry = {
      get: () => ({
        prepareTurn: async () => {
          calls.push("prepare");
        },
        isThreadLoaded: () => loaded,
        startThread: (threadInput: StartThreadInput): Promise<StartThreadResult> => {
          calls.push(threadInput.mode);
          if (threadInput.mode === "resume" && resumeFails) return Promise.reject(new Error("no rollout found for thread id t-old"));
          return Promise.resolve(REBUILT);
        },
      }),
    } as unknown as RuntimeRegistry;
    const supervisor = new RuntimeSupervisor(registry);
    expect(await supervisor.ensureReadyOrRebuild(input)).toBeNull();
    expect(await supervisor.ensureReadyOrRebuild(input)).toBeNull();
    expect(calls).toEqual(["prepare", "resume", "prepare"]);
    // 换了 app-server：就绪记号作废，重新续接；从没跑过回合的线程续接失败 → 重建新线程（没有历史可丢）。
    loaded = false;
    resumeFails = true;
    calls.length = 0;
    const rebuilt = await supervisor.ensureReadyOrRebuild(input);
    expect(rebuilt?.primaryThread.threadRef.threadId).toBe("t-new");
    expect(calls).toEqual(["prepare", "resume", "create"]);
  });

  it("换了连接后续接失败：会话有历史且只是一时的错误 → 报错、保留原绑定（不重建）；Agent 没有记录或会话没历史 → 重建", async () => {
    const calls: string[] = [];
    let loaded = true;
    let resumeError = new Error("timeout");
    const registry = {
      get: () => ({
        prepareTurn: async () => undefined,
        isThreadLoaded: () => loaded,
        startThread: (threadInput: StartThreadInput): Promise<StartThreadResult> => {
          calls.push(threadInput.mode);
          if (threadInput.mode === "resume" && !loaded) return Promise.reject(resumeError);
          return Promise.resolve(REBUILT);
        },
      }),
    } as unknown as RuntimeRegistry;
    const withHistory = { ...input, session: { id: "s1", lastMessageSeq: 7 } as SessionRecord };
    const supervisor = new RuntimeSupervisor(registry);
    await supervisor.ensureReadyOrRebuild(withHistory);
    loaded = false;
    calls.length = 0;
    await expect(supervisor.ensureReadyOrRebuild(withHistory)).rejects.toThrow("恢复 runtime thread 失败");
    expect(calls).toEqual(["resume"]);
    // 下一条消息再续接；这次 Agent 说没有它的记录 → 重建。
    resumeError = new Error("no rollout found for thread id t-old");
    calls.length = 0;
    expect((await supervisor.ensureReadyOrRebuild(withHistory))?.primaryThread.threadRef.threadId).toBe("t-new");
    expect(calls).toEqual(["resume", "create"]);
    // 没历史的会话：一时的错误也重建（没有可丢的上下文）。
    const fresh = new RuntimeSupervisor(registry);
    loaded = true;
    const noHistory = { ...input, session: { id: "s1", lastMessageSeq: null } as SessionRecord };
    await fresh.ensureReadyOrRebuild(noHistory);
    loaded = false;
    resumeError = new Error("timeout");
    calls.length = 0;
    expect(await fresh.ensureReadyOrRebuild(noHistory)).not.toBeNull();
    expect(calls).toEqual(["resume", "create"]);
  });

  it("续接时告诉运行时这个会话有没有过消息（Agent 自己的记录应不应该还在）", async () => {
    const seenInputs: StartThreadInput[] = [];
    const supervisor = makeSupervisor({ resumeFails: false, createFails: false, calls: [], seenInputs });
    await supervisor.ensureReadyOrRebuild({ ...input, session: { id: "s1", lastMessageSeq: 12 } as SessionRecord });
    expect(seenInputs[0]).toMatchObject({ mode: "resume", hasHistory: true });
    seenInputs.length = 0;
    const fresh = makeSupervisor({ resumeFails: false, createFails: false, calls: [], seenInputs });
    await fresh.ensureReadyOrRebuild({ ...input, session: { id: "s1", lastMessageSeq: null } as SessionRecord });
    expect(seenInputs[0]).toMatchObject({ mode: "resume", hasHistory: false });
  });

  it("需求卡与工具：create 与 rebuild 携带 developerInstructions / dynamicTools，resume 不带", async () => {
    const calls: string[] = [];
    const seenInputs: StartThreadInput[] = [];
    const supervisor = makeSupervisor({
      resumeFails: true,
      createFails: false,
      calls,
      seenInputs,
    });
    const rebuildSetup = vi.fn(async () => ({
      developerInstructions: "本会话关联需求「材价采集失败重试」",
      dynamicTools: [{ name: "suduo_requirement_get", description: "查需求", inputSchema: { type: "object" } }],
    }));
    await supervisor.ensureReadyOrRebuild({
      ...input,
      rebuildSetup,
    });
    const [resumeInput, createInput] = seenInputs;
    expect(resumeInput?.mode).toBe("resume");
    expect(resumeInput?.developerInstructions).toBeUndefined();
    expect(createInput?.mode).toBe("create");
    expect(createInput?.developerInstructions).toContain("材价采集失败重试");
    expect(createInput?.dynamicTools?.map((tool) => tool.name)).toEqual(["suduo_requirement_get"]);
    expect(rebuildSetup).toHaveBeenCalledTimes(1);

    seenInputs.length = 0;
    await supervisor.createPrimaryThread({
      runtimeId: "codex-local",
      session: input.session,
      workspace: input.workspace,
      developerInstructions: "简报内容",
    });
    expect(seenInputs[0]?.developerInstructions).toBe("简报内容");
  });

  it("生成的文件放 .suduo/out/（会话回答里生成文件与项目外路径可点击）：建线程与重建都追加这条并先建 .suduo/；房间任务不加", async () => {
    const root = mkdtempSync(join(tmpdir(), "suduo-output-files-"));
    try {
      const seenInputs: StartThreadInput[] = [];
      const supervisor = makeSupervisor({ resumeFails: true, createFails: false, calls: [], seenInputs, outputFiles: true });
      const session = { id: "s1", kind: "normal", locale: "zh-CN" } as SessionRecord;
      const workspace = sharedWorkspace({ id: "p1", rootPath: root } as ProjectRecord, "s1");
      await supervisor.createPrimaryThread({ runtimeId: "codex-local", session, workspace, developerInstructions: "简报内容" });
      expect(seenInputs[0]?.developerInstructions).toMatch(/^简报内容\n\n.*\.suduo\/out\//);
      expect(existsSync(join(root, ".suduo/.gitignore"))).toBe(true);

      seenInputs.length = 0;
      await supervisor.ensureReadyOrRebuild({ ...input, session, workspace, rebuildSetup: async () => null });
      expect(seenInputs.find((item) => item.mode === "create")?.developerInstructions).toContain(".suduo/out/");

      seenInputs.length = 0;
      await supervisor.createPrimaryThread({
        runtimeId: "codex-local",
        session: { ...session, kind: "room_task" },
        workspace,
        developerInstructions: "房间",
      });
      expect(seenInputs[0]?.developerInstructions).toBe("房间");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
