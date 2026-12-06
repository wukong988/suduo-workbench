import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  VOICE_MAX_BYTES,
  VOICE_TERM_MAX_LENGTH,
  VOICE_TERMS_MAX,
  type VoiceStatusDto,
  type VoiceTranscribeMode,
  type VoiceTranscribeResponse,
} from "@suduo/client-contracts";
import { messagesFor } from "../../i18n/messages/index.js";
import { ApiError } from "../api-error.js";
import { execAgentCommand, type AgentExec } from "../agents/agent-exec.js";

const DEFAULT_MODEL = "gemini-4-hydrogen-low";
/**
 * 能用的检测结果：ready（确认登录了）与 installed（装了、版本对，agy 不提供登录状态检查时就是这个）。
 * 没装、没登录、版本不支持、检测出错算不能用；还在检测中的已在 agentStatus 里等完。
 */
const USABLE_STATUSES: ReadonlySet<string> = new Set(["ready", "installed"]);
const DEFAULT_TIMEOUT_MS = 90_000;
const ERROR_DETAIL_MAX_LENGTH = 200;

const VOICE_JSON_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    verbatim: { type: "string" },
    clean: { type: "string" },
  },
  required: ["verbatim", "clean"],
});

const AUDIO_EXTENSION_MAP: Readonly<Record<string, string>> = {
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/aac": "m4a",
  "audio/webm": "webm",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
};

export interface VoiceAgentStatus {
  status: string;
  executablePath: string | null;
  reasonDetail: string | null;
}

export interface VoiceServiceOptions {
  /** agy 的检测结果；还没检测过时等检测完（刚启动时不能把「检测中」当成没装）。 */
  agentStatus(): Promise<VoiceAgentStatus | null> | VoiceAgentStatus | null;
  env(): NodeJS.ProcessEnv;
  exec?: AgentExec;
  tmpRoot: string;
  model?: string;
  timeoutMs?: number;
}

export interface VoiceTranscribeInput {
  audio: Buffer;
  mediaType: string;
  mode: VoiceTranscribeMode;
  terms: string[];
}

/**
 * 语音输入转写服务：把录音落进一次性临时目录，调用用户本机的 agy CLI（Gemini）转写并整理，
 * 无论成败都在 finally 中删除临时目录；不保存录音，也不向日志输出录音内容或转写文字。
 */
export class VoiceService {
  private readonly exec: AgentExec;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: VoiceServiceOptions) {
    this.exec = options.exec ?? execAgentCommand;
    this.model = options.model ?? DEFAULT_MODEL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async status(): Promise<VoiceStatusDto> {
    const agy = await this.options.agentStatus();
    if (agy === null || !agy.executablePath) {
      return { available: false, reason: "agy_missing", detail: null };
    }
    if (!USABLE_STATUSES.has(agy.status)) {
      return { available: false, reason: "agy_unavailable", detail: agy.reasonDetail };
    }
    return { available: true };
  }

  async transcribe(input: VoiceTranscribeInput): Promise<VoiceTranscribeResponse> {
    const agy = await this.options.agentStatus();
    if (agy === null || !agy.executablePath) {
      throw new ApiError(400, "VOICE_UNAVAILABLE", (t) => t.voice.agyMissing, {
        reason: "agy_missing",
      });
    }
    if (!USABLE_STATUSES.has(agy.status)) {
      throw new ApiError(
        400,
        "VOICE_UNAVAILABLE",
        (t) => t.voice.agyUnavailable(agy.reasonDetail),
        { reason: "agy_unavailable" },
      );
    }

    if (!Buffer.isBuffer(input.audio) || input.audio.length === 0) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.voice.audioEmpty);
    }
    if (input.audio.length > VOICE_MAX_BYTES) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.voice.audioTooLarge);
    }

    const extension = extensionForAudioMediaType(input.mediaType);
    if (extension === null) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.voice.mediaTypeInvalid);
    }

    const normalizedTerms = normalizeTerms(input.terms);
    const fileName = `voice.${extension}`;
    const prompt = messagesFor("zh-CN").voice.transcribePrompt(fileName, normalizedTerms);
    const printTimeoutSeconds = Math.max(1, Math.ceil(this.timeoutMs / 1000));
    const args = [
      "-p",
      prompt,
      "--model",
      this.model,
      "--output-format",
      "json",
      "--json-schema",
      VOICE_JSON_SCHEMA,
      "--disable-slash-commands",
      "--sandbox",
      "--print-timeout",
      `${String(printTimeoutSeconds)}s`,
    ];

    const startedAt = Date.now();
    await mkdir(this.options.tmpRoot, { recursive: true });
    const workDir = await mkdtemp(join(this.options.tmpRoot, "voice-"));
    try {
      await writeFile(join(workDir, fileName), input.audio);
      const result = await this.exec(agy.executablePath, args, {
        timeoutMs: this.timeoutMs,
        env: this.options.env(),
        cwd: workDir,
      });

      if (result.timedOut) {
        throw new ApiError(502, "VOICE_TRANSCRIBE_FAILED", (t) => t.voice.transcribeFailed("timeout"));
      }
      if (result.spawnError !== null) {
        const detail = summarizeDetail(result.spawnError) || "spawn error";
        throw new ApiError(502, "VOICE_TRANSCRIBE_FAILED", (t) => t.voice.transcribeFailed(detail));
      }
      if (result.exitCode !== 0) {
        const detail =
          summarizeDetail(result.stderr) || `exit code ${String(result.exitCode ?? "unknown")}`;
        throw new ApiError(502, "VOICE_TRANSCRIBE_FAILED", (t) => t.voice.transcribeFailed(detail));
      }

      const { verbatim, clean } = parseAgyOutput(result.stdout, result.stderr);
      if (verbatim === "" && clean === "") {
        throw new ApiError(502, "VOICE_TRANSCRIBE_FAILED", (t) => t.voice.transcribeEmpty);
      }

      const elapsedMs = Math.max(0, Date.now() - startedAt);
      if (input.mode === "verbatim") {
        return {
          text: verbatim || clean,
          verbatim: null,
          mode: "verbatim",
          elapsedMs,
        };
      }
      return {
        text: clean || verbatim,
        verbatim: verbatim || clean,
        mode: "clean",
        elapsedMs,
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/** 校验 audio/* 类型并映射到临时录音文件扩展名；非 audio/* 返回 null。 */
function extensionForAudioMediaType(mediaType: string): string | null {
  const base = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!base.startsWith("audio/")) {
    return null;
  }
  const subtype = base.slice("audio/".length);
  if (subtype === "") {
    return null;
  }
  const mapped = AUDIO_EXTENSION_MAP[base];
  if (mapped !== undefined) {
    return mapped;
  }
  return /^[a-z0-9]+$/.test(subtype) ? subtype : "audio";
}

/** 词表去空白、按长度截断、保序去重，并限制最大条数。 */
function normalizeTerms(terms: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of terms) {
    if (result.length >= VOICE_TERMS_MAX) {
      break;
    }
    const trimmed = raw.trim().slice(0, VOICE_TERM_MAX_LENGTH).trim();
    if (trimmed === "" || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function parseAgyOutput(stdout: string, stderr: string): { verbatim: string; clean: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    const detail = summarizeDetail(stderr) || "invalid JSON output";
    throw new ApiError(502, "VOICE_TRANSCRIBE_FAILED", (t) => t.voice.transcribeFailed(detail));
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    const detail = summarizeDetail(stderr) || "invalid JSON output";
    throw new ApiError(502, "VOICE_TRANSCRIBE_FAILED", (t) => t.voice.transcribeFailed(detail));
  }

  const record = parsed as Record<string, unknown>;
  if (record["status"] !== "SUCCESS") {
    const errorField = typeof record["error"] === "string" ? record["error"] : "";
    const statusField = typeof record["status"] === "string" ? `status=${record["status"]}` : "unexpected status";
    const detail = summarizeDetail(errorField) || summarizeDetail(stderr) || statusField;
    throw new ApiError(502, "VOICE_TRANSCRIBE_FAILED", (t) => t.voice.transcribeFailed(detail));
  }

  const structured = record["structured_output"];
  if (structured === null || typeof structured !== "object" || Array.isArray(structured)) {
    const detail = summarizeDetail(stderr) || "missing structured_output";
    throw new ApiError(502, "VOICE_TRANSCRIBE_FAILED", (t) => t.voice.transcribeFailed(detail));
  }

  const output = structured as Record<string, unknown>;
  const verbatim = typeof output["verbatim"] === "string" ? output["verbatim"].trim() : "";
  const clean = typeof output["clean"] === "string" ? output["clean"].trim() : "";
  return { verbatim, clean };
}

function summarizeDetail(value: string): string {
  return value.trim().replace(/\s+/g, " ").slice(0, ERROR_DETAIL_MAX_LENGTH);
}
