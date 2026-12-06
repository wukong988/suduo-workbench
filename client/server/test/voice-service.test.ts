import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LOCALE_HEADER,
  VOICE_MAX_BYTES,
  VOICE_STATUS_PATH,
  VOICE_TERM_MAX_LENGTH,
  VOICE_TERMS_MAX,
  VOICE_TRANSCRIBE_PATH,
  type AgentRuntime,
  type ErrorResponse,
  type StartThreadResult,
  type StartTurnResult,
  type VoiceStatusDto,
  type VoiceTranscribeResponse,
} from "@suduo/client-contracts";
import { ApiError } from "../src/application/api-error.js";
import type { AgentExec, AgentExecResult } from "../src/application/agents/agent-exec.js";
import { VoiceService, type VoiceAgentStatus } from "../src/application/voice/voice-service.js";
import { createSuDuoApplication } from "../src/server-application.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

const EXPECTED_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    verbatim: { type: "string" },
    clean: { type: "string" },
  },
  required: ["verbatim", "clean"],
});

const LOCAL_HOST = { host: "127.0.0.1:8787" };
const LOCAL_WRITE = { ...LOCAL_HOST, origin: "http://127.0.0.1:8787" };

class IdleRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  async startThread(): Promise<StartThreadResult> {
    const thread = {
      threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "t-1" },
      role: "primary",
      metadata: {},
    };
    return { primaryThread: thread, threads: [thread] };
  }
  async startTurn(): Promise<StartTurnResult> {
    return { turnRef: { threadId: "t-1", turnId: "turn-1" }, acceptedAt: 0 };
  }
  async approve() {
    return { acknowledged: true };
  }
  async interrupt(): Promise<void> {}
  async *subscribe() {}
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function createTmpRoot(prefix = "suduo-voice-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readyAgy(): VoiceAgentStatus {
  return {
    status: "ready",
    executablePath: "/usr/local/bin/agy",
    reasonDetail: null,
  };
}

function successResult(verbatim: string, clean: string): AgentExecResult {
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      status: "SUCCESS",
      structured_output: { verbatim, clean },
    }),
    stderr: "",
    timedOut: false,
    spawnError: null,
  };
}

describe("VoiceService", () => {
  it("status() 按 agy 检测结果返回三种 VoiceStatusDto", async () => {
    const tmpRoot = createTmpRoot();

    const missingNull = new VoiceService({
      agentStatus: () => null,
      env: () => ({}),
      tmpRoot,
    });
    expect(await missingNull.status()).toEqual({
      available: false,
      reason: "agy_missing",
      detail: null,
    });

    const missingPath = new VoiceService({
      agentStatus: () => ({ status: "not_installed", executablePath: null, reasonDetail: "not found" }),
      env: () => ({}),
      tmpRoot,
    });
    expect(await missingPath.status()).toEqual({
      available: false,
      reason: "agy_missing",
      detail: null,
    });

    const unavailable = new VoiceService({
      agentStatus: () => ({
        status: "auth_required",
        executablePath: "/usr/local/bin/agy",
        reasonDetail: "not signed in",
      }),
      env: () => ({}),
      tmpRoot,
    });
    expect(await unavailable.status()).toEqual({
      available: false,
      reason: "agy_unavailable",
      detail: "not signed in",
    });

    const ready = new VoiceService({
      agentStatus: readyAgy,
      env: () => ({}),
      tmpRoot,
    });
    expect(await ready.status()).toEqual({ available: true });

    // agy 不提供登录状态检查：装了、版本对就是 installed，也算能用。
    const installed = new VoiceService({
      agentStatus: () => ({ status: "installed", executablePath: "/usr/local/bin/agy", reasonDetail: null }),
      env: () => ({}),
      tmpRoot,
    });
    expect(await installed.status()).toEqual({ available: true });
  });

  it("转写成功（clean 与 verbatim），校验 agy 参数、voice.m4a 文件及临时目录清理", async () => {
    const tmpRoot = createTmpRoot();
    const audioBytes = Buffer.from("fake-m4a-audio-bytes");
    let capturedFile = "";
    let capturedArgs: readonly string[] = [];
    let capturedCwd = "";
    let capturedTimeoutMs = 0;
    let capturedEnv: NodeJS.ProcessEnv = {};
    const captured: { audioOnDisk?: Buffer } = {};

    const fakeExec: AgentExec = async (file, args, options) => {
      capturedFile = file;
      capturedArgs = args;
      capturedCwd = options.cwd ?? "";
      capturedTimeoutMs = options.timeoutMs;
      capturedEnv = options.env;
      captured.audioOnDisk = readFileSync(join(capturedCwd, "voice.m4a"));
      return successResult(
        "改成 Excel 格式，嗯，不对不对，还是用 CSV 交给小王的 codex。",
        "用 CSV，交给小王的 Codex。",
      );
    };

    const service = new VoiceService({
      agentStatus: readyAgy,
      env: () => ({ PATH: "/usr/bin", NO_PROXY: "127.0.0.1" }),
      exec: fakeExec,
      tmpRoot,
    });

    const cleanResult = await service.transcribe({
      audio: audioBytes,
      mediaType: "audio/mp4",
      mode: "clean",
      terms: ["REQ-12", "Codex"],
    });

    expect(cleanResult.mode).toBe("clean");
    expect(cleanResult.text).toBe("用 CSV，交给小王的 Codex。");
    expect(cleanResult.verbatim).toBe("改成 Excel 格式，嗯，不对不对，还是用 CSV 交给小王的 codex。");
    expect(cleanResult.elapsedMs).toBeGreaterThanOrEqual(0);

    expect(capturedFile).toBe("/usr/local/bin/agy");
    expect(capturedTimeoutMs).toBe(90_000);
    expect(capturedEnv).toEqual({ PATH: "/usr/bin", NO_PROXY: "127.0.0.1" });
    expect(captured.audioOnDisk?.equals(audioBytes)).toBe(true);
    expect(resolve(capturedCwd).startsWith(resolve(tmpRoot))).toBe(true);
    expect(existsSync(capturedCwd)).toBe(false);

    expect(capturedArgs).toContain("-p");
    expect(capturedArgs).toContain("--model");
    expect(capturedArgs[capturedArgs.indexOf("--model") + 1]).toBe("gemini-4-hydrogen-low");
    expect(capturedArgs).toContain("--output-format");
    expect(capturedArgs[capturedArgs.indexOf("--output-format") + 1]).toBe("json");
    expect(capturedArgs).toContain("--json-schema");
    expect(capturedArgs[capturedArgs.indexOf("--json-schema") + 1]).toBe(EXPECTED_SCHEMA);
    expect(capturedArgs).toContain("--disable-slash-commands");
    expect(capturedArgs).toContain("--sandbox");
    expect(capturedArgs).toContain("--print-timeout");
    expect(capturedArgs[capturedArgs.indexOf("--print-timeout") + 1]).toBe("90s");

    const prompt = capturedArgs[capturedArgs.indexOf("-p") + 1] ?? "";
    expect(prompt).toContain("voice.m4a");
    expect(prompt).toContain("verbatim");
    expect(prompt).toContain("clean");
    expect(prompt).toContain("REQ-12");
    expect(prompt).toContain("Codex");

    const verbatimResult = await service.transcribe({
      audio: audioBytes,
      mediaType: "audio/x-m4a",
      mode: "verbatim",
      terms: [],
    });

    expect(verbatimResult.mode).toBe("verbatim");
    expect(verbatimResult.text).toBe("改成 Excel 格式，嗯，不对不对，还是用 CSV 交给小王的 codex。");
    expect(verbatimResult.verbatim).toBeNull();
    expect(verbatimResult.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(existsSync(capturedCwd)).toBe(false);

    const promptWithoutTerms = capturedArgs[capturedArgs.indexOf("-p") + 1] ?? "";
    expect(promptWithoutTerms).not.toContain("词表");
  });

  it("按音频 MIME 类型生成对应扩展名（含带 codecs 参数）", async () => {
    const tmpRoot = createTmpRoot();
    const seenFiles: string[] = [];

    const service = new VoiceService({
      agentStatus: readyAgy,
      env: () => ({}),
      tmpRoot,
      exec: async (_file, args, options) => {
        const prompt = args[args.indexOf("-p") + 1] ?? "";
        const match = /voice\.[a-z0-9]+/.exec(prompt);
        const fileName = match?.[0] ?? "";
        expect(existsSync(join(options.cwd ?? "", fileName))).toBe(true);
        seenFiles.push(fileName);
        return successResult("你好。", "你好。");
      },
    });

    for (const mediaType of [
      "audio/mp4; codecs=mp4a.40.2",
      "audio/webm;codecs=opus",
      "audio/wav",
      "audio/x-wav",
      "audio/mpeg",
      "audio/ogg",
      "audio/aac",
    ]) {
      await service.transcribe({
        audio: Buffer.from("audio"),
        mediaType,
        mode: "clean",
        terms: [],
      });
    }

    expect(seenFiles).toEqual([
      "voice.m4a",
      "voice.webm",
      "voice.wav",
      "voice.wav",
      "voice.mp3",
      "voice.ogg",
      "voice.m4a",
    ]);
  });

  it("agy 退出码非 0、超时、非 SUCCESS、无效 JSON 或输出为空时抛 502 VOICE_TRANSCRIBE_FAILED 且删除临时目录", async () => {
    const tmpRoot = createTmpRoot();
    const cases: Array<{ name: string; result: AgentExecResult; expectDetail: string }> = [
      {
        name: "exitCode 非 0",
        result: {
          exitCode: 1,
          stdout: "",
          stderr: "quota exceeded " + "x".repeat(250),
          timedOut: false,
          spawnError: null,
        },
        expectDetail: "quota exceeded",
      },
      {
        name: "超时",
        result: {
          exitCode: null,
          stdout: "",
          stderr: "",
          timedOut: true,
          spawnError: null,
        },
        expectDetail: "timeout",
      },
      {
        name: "status 非 SUCCESS",
        result: {
          exitCode: 0,
          stdout: JSON.stringify({ status: "ERROR", error: "model unavailable" }),
          stderr: "",
          timedOut: false,
          spawnError: null,
        },
        expectDetail: "model unavailable",
      },
      {
        name: "stdout 非 JSON",
        result: {
          exitCode: 0,
          stdout: "not-json",
          stderr: "parse hint",
          timedOut: false,
          spawnError: null,
        },
        expectDetail: "parse hint",
      },
      {
        name: "两段都为空",
        result: {
          exitCode: 0,
          stdout: JSON.stringify({ status: "SUCCESS", structured_output: { verbatim: "  ", clean: "" } }),
          stderr: "",
          timedOut: false,
          spawnError: null,
        },
        expectDetail: "未识别出文字",
      },
    ];

    for (const testCase of cases) {
      let cwdDuringExec = "";
      const service = new VoiceService({
        agentStatus: readyAgy,
        env: () => ({}),
        tmpRoot,
        exec: async (_file, _args, options) => {
          cwdDuringExec = options.cwd ?? "";
          expect(existsSync(cwdDuringExec)).toBe(true);
          return testCase.result;
        },
      });

      let caught: unknown;
      try {
        await service.transcribe({
          audio: Buffer.from("audio"),
          mediaType: "audio/mp4",
          mode: "clean",
          terms: [],
        });
      } catch (error) {
        caught = error;
      }

      expect(caught, testCase.name).toBeInstanceOf(ApiError);
      const apiError = caught as ApiError;
      expect(apiError.statusCode, testCase.name).toBe(502);
      expect(apiError.code, testCase.name).toBe("VOICE_TRANSCRIBE_FAILED");
      expect(apiError.localizedMessage("zh-CN"), testCase.name).toContain(testCase.expectDetail);
      expect(apiError.localizedMessage("en"), testCase.name).toBeTruthy();
      expect(existsSync(cwdDuringExec), testCase.name).toBe(false);
    }
  });

  it("agy 不可用时抛 400 VOICE_UNAVAILABLE 且 details 带 reason", async () => {
    const tmpRoot = createTmpRoot();

    const missingService = new VoiceService({
      agentStatus: () => null,
      env: () => ({}),
      tmpRoot,
    });
    await expect(
      missingService.transcribe({
        audio: Buffer.from("audio"),
        mediaType: "audio/mp4",
        mode: "clean",
        terms: [],
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      code: "VOICE_UNAVAILABLE",
      details: { reason: "agy_missing" },
    });

    const unavailableService = new VoiceService({
      agentStatus: () => ({
        status: "auth_required",
        executablePath: "/usr/local/bin/agy",
        reasonDetail: "login expired",
      }),
      env: () => ({}),
      tmpRoot,
    });
    await expect(
      unavailableService.transcribe({
        audio: Buffer.from("audio"),
        mediaType: "audio/mp4",
        mode: "clean",
        terms: [],
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      code: "VOICE_UNAVAILABLE",
      details: { reason: "agy_unavailable" },
    });
  });

  it("词表去空白、去重、按 VOICE_TERM_MAX_LENGTH 截断且最多保留 VOICE_TERMS_MAX 项", async () => {
    const tmpRoot = createTmpRoot();
    let capturedPrompt = "";
    const service = new VoiceService({
      agentStatus: readyAgy,
      env: () => ({}),
      tmpRoot,
      exec: async (_file, args) => {
        capturedPrompt = args[args.indexOf("-p") + 1] ?? "";
        return successResult("测试", "测试");
      },
    });

    const longPrefix = "A".repeat(VOICE_TERM_MAX_LENGTH);
    const terms: string[] = [
      "   ",
      "  REQ-12  ",
      "REQ-12",
      `${longPrefix}EXTRA1`,
      `${longPrefix}EXTRA2`,
      ...Array.from({ length: VOICE_TERMS_MAX + 20 }, (_, index) => `Term-${String(index + 1)}`),
    ];

    await service.transcribe({
      audio: Buffer.from("audio"),
      mediaType: "audio/mp4",
      mode: "clean",
      terms,
    });

    const glossaryLine = capturedPrompt.split("\n").find((line) => line.includes("词表")) ?? "";
    const listed = glossaryLine.split("：").slice(1).join("：").split("、");
    expect(listed.length).toBe(VOICE_TERMS_MAX);
    expect(listed[0]).toBe("REQ-12");
    expect(listed[1]).toBe(longPrefix);
    expect(listed[2]).toBe("Term-1");
    expect(new Set(listed).size).toBe(VOICE_TERMS_MAX);
    expect(listed.every((item) => item.length <= VOICE_TERM_MAX_LENGTH)).toBe(true);
  });

  it("音频为空、超过 VOICE_MAX_BYTES 或 mediaType 非 audio/* 时返回 400 VALIDATION_ERROR", async () => {
    const tmpRoot = createTmpRoot();
    let execCalled = false;
    const service = new VoiceService({
      agentStatus: readyAgy,
      env: () => ({}),
      tmpRoot,
      exec: async () => {
        execCalled = true;
        return successResult("ok", "ok");
      },
    });

    await expect(
      service.transcribe({
        audio: Buffer.alloc(0),
        mediaType: "audio/mp4",
        mode: "clean",
        terms: [],
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" });

    await expect(
      service.transcribe({
        audio: Buffer.alloc(VOICE_MAX_BYTES + 1),
        mediaType: "audio/mp4",
        mode: "clean",
        terms: [],
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" });

    for (const badMediaType of ["", "text/plain", "video/mp4", "application/octet-stream", "audio/"]) {
      await expect(
        service.transcribe({
          audio: Buffer.from("audio"),
          mediaType: badMediaType,
          mode: "clean",
          terms: [],
        }),
      ).rejects.toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" });
    }

    expect(execCalled).toBe(false);
  });
});

describe("语音输入 HTTP 路由", () => {
  it("GET /api/v1/voice/status 与 POST /api/v1/voice/transcribe 正常解析请求头并返回结果与 400 错误", async () => {
    const tmpRoot = createTmpRoot();
    let currentStatus: VoiceAgentStatus | null = readyAgy();
    const seenPrompts: string[] = [];

    const voice = new VoiceService({
      agentStatus: () => currentStatus,
      env: () => ({}),
      tmpRoot,
      exec: async (_file, args, options) => {
        const prompt = args[args.indexOf("-p") + 1] ?? "";
        seenPrompts.push(prompt);
        expect(existsSync(join(options.cwd ?? "", "voice.m4a"))).toBe(true);
        return successResult("原话内容。", "整理内容。");
      },
    });

    const ctx = createMinimalHttpContext(new IdleRuntime(), { voice });
    cleanups.push(() => ctx.close());

    // 1. status ready
    const statusRes = await ctx.server.inject({
      method: "GET",
      url: VOICE_STATUS_PATH,
      headers: LOCAL_HOST,
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.headers["cache-control"]).toBe("no-store");
    expect(statusRes.json<VoiceStatusDto>()).toEqual({ available: true });

    // 2. transcribe 默认 clean + encodeURIComponent 词表
    const encodedTerms = encodeURIComponent(JSON.stringify(["REQ-12", "小王", "BOM 头"]));
    const cleanRes = await ctx.server.inject({
      method: "POST",
      url: VOICE_TRANSCRIBE_PATH,
      headers: {
        ...LOCAL_WRITE,
        "content-type": "application/octet-stream",
        "x-suduo-media-type": "audio/mp4",
        "x-suduo-voice-terms": encodedTerms,
      },
      payload: Buffer.from("fake-recording"),
    });
    expect(cleanRes.statusCode).toBe(200);
    const cleanBody = cleanRes.json<VoiceTranscribeResponse>();
    expect(cleanBody.mode).toBe("clean");
    expect(cleanBody.text).toBe("整理内容。");
    expect(cleanBody.verbatim).toBe("原话内容。");
    expect(cleanBody.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(seenPrompts[0]).toContain("REQ-12");
    expect(seenPrompts[0]).toContain("小王");
    expect(seenPrompts[0]).toContain("BOM 头");

    // 3. transcribe mode=verbatim
    const verbatimRes = await ctx.server.inject({
      method: "POST",
      url: VOICE_TRANSCRIBE_PATH,
      headers: {
        ...LOCAL_WRITE,
        "content-type": "application/octet-stream",
        "x-suduo-media-type": "audio/mp4",
        "x-suduo-voice-mode": "verbatim",
      },
      payload: Buffer.from("fake-recording"),
    });
    expect(verbatimRes.statusCode).toBe(200);
    expect(verbatimRes.json<VoiceTranscribeResponse>()).toMatchObject({
      mode: "verbatim",
      text: "原话内容。",
      verbatim: null,
    });

    // 4. mode 非法 → 400
    const badModeRes = await ctx.server.inject({
      method: "POST",
      url: VOICE_TRANSCRIBE_PATH,
      headers: {
        ...LOCAL_WRITE,
        "content-type": "application/octet-stream",
        "x-suduo-media-type": "audio/mp4",
        "x-suduo-voice-mode": "summary",
      },
      payload: Buffer.from("fake-recording"),
    });
    expect(badModeRes.statusCode).toBe(400);
    expect(badModeRes.json<ErrorResponse>().error.code).toBe("VALIDATION_ERROR");

    // 5. terms 非法（编码错 / 非 JSON / 非数组 / 含非字符串）→ 400
    for (const badTerms of ["%E0%A4%A", "not-json", encodeURIComponent("{}"), encodeURIComponent("[1,2]")]) {
      const badTermsRes = await ctx.server.inject({
        method: "POST",
        url: VOICE_TRANSCRIBE_PATH,
        headers: {
          ...LOCAL_WRITE,
          "content-type": "application/octet-stream",
          "x-suduo-media-type": "audio/mp4",
          "x-suduo-voice-terms": badTerms,
        },
        payload: Buffer.from("fake-recording"),
      });
      expect(badTermsRes.statusCode, badTerms).toBe(400);
      expect(badTermsRes.json<ErrorResponse>().error.code, badTerms).toBe("VALIDATION_ERROR");
    }

    // 6. 非 audio/* mediaType → 400（同时验证英文文案）
    const badMediaRes = await ctx.server.inject({
      method: "POST",
      url: VOICE_TRANSCRIBE_PATH,
      headers: {
        ...LOCAL_WRITE,
        [LOCALE_HEADER]: "en",
        "content-type": "application/octet-stream",
        "x-suduo-media-type": "text/plain",
      },
      payload: Buffer.from("fake-recording"),
    });
    expect(badMediaRes.statusCode).toBe(400);
    const badMediaBody = badMediaRes.json<ErrorResponse>();
    expect(badMediaBody.error.code).toBe("VALIDATION_ERROR");
    expect(badMediaBody.error.message).toContain("audio/");

    // 7. 超过 VOICE_MAX_BYTES → 400 VALIDATION_ERROR（不被 Fastify 默认 1 MiB 拦成 413）
    const tooLargeRes = await ctx.server.inject({
      method: "POST",
      url: VOICE_TRANSCRIBE_PATH,
      headers: {
        ...LOCAL_WRITE,
        "content-type": "application/octet-stream",
        "x-suduo-media-type": "audio/mp4",
      },
      payload: Buffer.alloc(VOICE_MAX_BYTES + 1),
    });
    expect(tooLargeRes.statusCode).toBe(400);
    expect(tooLargeRes.json<ErrorResponse>().error.code).toBe("VALIDATION_ERROR");

    // 8. agy 不可用时 → 400 VOICE_UNAVAILABLE 且 details 带 reason
    currentStatus = null;
    const unavailableRes = await ctx.server.inject({
      method: "POST",
      url: VOICE_TRANSCRIBE_PATH,
      headers: {
        ...LOCAL_WRITE,
        "content-type": "application/octet-stream",
        "x-suduo-media-type": "audio/mp4",
      },
      payload: Buffer.from("fake-recording"),
    });
    expect(unavailableRes.statusCode).toBe(400);
    expect(unavailableRes.json<ErrorResponse>().error).toMatchObject({
      code: "VOICE_UNAVAILABLE",
      details: { reason: "agy_missing" },
    });
  });

  it("createSuDuoApplication 接线已注册 GET /api/v1/voice/status", async () => {
    const workDir = createTmpRoot("suduo-voice-app-");
    const app = createSuDuoApplication({
      databasePath: join(workDir, "suduo.db"),
      dataDir: workDir,
      codexBin: "codex",
      prewarmAgents: false,
      webRoot: workDir,
    });
    cleanups.push(() => app.close());

    const response = await app.server.inject({
      method: "GET",
      url: VOICE_STATUS_PATH,
      headers: {
        ...LOCAL_HOST,
        ...app.localAuthHeader(),
      },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<VoiceStatusDto>();
    expect(typeof body.available).toBe("boolean");
  });
});
