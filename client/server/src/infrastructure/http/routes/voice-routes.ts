import type { FastifyInstance } from "fastify";
import {
  VOICE_STATUS_PATH,
  VOICE_TRANSCRIBE_PATH,
  type VoiceStatusDto,
  type VoiceTranscribeMode,
  type VoiceTranscribeResponse,
} from "@suduo/client-contracts";
import { ApiError } from "../../../application/api-error.js";
import type { VoiceService } from "../../../application/voice/voice-service.js";
import { ATTACHMENT_BODY_LIMIT } from "../../workspace/attachment-store.js";

export interface VoiceRouteDependencies {
  /** 语音输入服务；optional 保持旧 HTTP 测试工厂兼容。 */
  voice?: VoiceService;
}

/** 语音输入 2 个本机端点（状态查询 + 录音转写）；照常经过现有的本机守卫、口令与远程设备认证。 */
export function registerVoiceRoutes(
  server: FastifyInstance,
  dependencies: VoiceRouteDependencies,
): void {
  const voice = dependencies.voice;
  if (voice === undefined) {
    return;
  }

  server.get(VOICE_STATUS_PATH, async (_request, reply): Promise<VoiceStatusDto> => {
    void reply.header("Cache-Control", "no-store");
    return voice.status();
  });

  server.post(
    VOICE_TRANSCRIBE_PATH,
    { bodyLimit: ATTACHMENT_BODY_LIMIT },
    async (request, reply): Promise<VoiceTranscribeResponse> => {
      void reply.header("Cache-Control", "no-store");
      if (!Buffer.isBuffer(request.body)) {
        throw new ApiError(400, "VALIDATION_ERROR", (t) => t.voice.bodyMustBeAudio);
      }
      const mediaType = headerString(request.headers["x-suduo-media-type"]) ?? "";
      const mode = parseVoiceMode(headerString(request.headers["x-suduo-voice-mode"]));
      const terms = parseVoiceTerms(headerString(request.headers["x-suduo-voice-terms"]));
      return voice.transcribe({
        audio: request.body,
        mediaType,
        mode,
        terms,
      });
    },
  );
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  if (Array.isArray(value) && typeof value[0] === "string") {
    const trimmed = value[0].trim();
    return trimmed === "" ? undefined : trimmed;
  }
  return undefined;
}

function parseVoiceMode(raw: string | undefined): VoiceTranscribeMode {
  if (raw === undefined) {
    return "clean";
  }
  if (raw === "clean" || raw === "verbatim") {
    return raw;
  }
  throw new ApiError(400, "VALIDATION_ERROR", (t) => t.voice.modeInvalid);
}

function parseVoiceTerms(raw: string | undefined): string[] {
  if (raw === undefined) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(raw));
  } catch {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.voice.termsInvalid);
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.voice.termsInvalid);
  }
  return parsed;
}
