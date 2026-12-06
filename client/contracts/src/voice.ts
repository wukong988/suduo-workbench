/**
 * 语音输入（需求：语音输入-用Gemini转写并整理）：网页录音交给本机服务，由用户本机官方的 agy（Gemini）转写。
 *
 * 转写请求：`POST VOICE_TRANSCRIBE_PATH`，正文是录音原样（`Content-Type: application/octet-stream`），
 * 其余放请求头（同附件上传）：
 * - `X-SuDuo-Media-Type`：录音的类型（`audio/mp4`、`audio/webm`、`audio/wav` 等）；
 * - `X-SuDuo-Voice-Mode`：`clean`（整理，缺省）或 `verbatim`（原话）；
 * - `X-SuDuo-Voice-Terms`：词表，`encodeURIComponent(JSON.stringify(string[]))`，最多 VOICE_TERMS_MAX 项。
 */

export const VOICE_STATUS_PATH = "/api/v1/voice/status";
export const VOICE_TRANSCRIBE_PATH = "/api/v1/voice/transcribe";

/** 录音最长时长（网页到点自动结束）。 */
export const VOICE_MAX_DURATION_MS = 3 * 60_000;
/** 录音最大字节数（本机服务超出即拒）。 */
export const VOICE_MAX_BYTES = 10 * 1024 * 1024;
/** 词表最多几项、每项最长几个字。 */
export const VOICE_TERMS_MAX = 80;
export const VOICE_TERM_MAX_LENGTH = 60;

export type VoiceTranscribeMode = "clean" | "verbatim";

/** 语音输入能不能用：不能用时写明原因（界面按原因说明去哪处理）。 */
export type VoiceUnavailableReason = "agy_missing" | "agy_unavailable";

export type VoiceStatusDto = { available: true } | { available: false; reason: VoiceUnavailableReason; detail: string | null };

export interface VoiceTranscribeResponse {
  /** 按请求的方式出来的文字（整理或原话）。 */
  text: string;
  /** 整理方式时同时给出原话，便于核对整理有没有改错意思；原话方式为 null。 */
  verbatim: string | null;
  mode: VoiceTranscribeMode;
  elapsedMs: number;
}
