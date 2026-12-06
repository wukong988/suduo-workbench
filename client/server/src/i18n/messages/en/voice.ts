import type { ServerMessages } from "../zh-CN/index.js";

/** English messages for voice input (local agy transcription). */
export const voice = {
  agyMissing:
    "Antigravity CLI (agy) was not found. Install agy to use voice input (Settings > AI Agent > Antigravity CLI).",
  agyUnavailable: (detail: string | null) =>
    detail === null || detail.trim() === ""
      ? "Antigravity CLI (agy) is currently unavailable. Check its sign-in status or quota (Settings > AI Agent > Antigravity CLI)."
      : `Antigravity CLI (agy) is currently unavailable (${detail}). Check its sign-in status or quota (Settings > AI Agent > Antigravity CLI).`,
  transcribeFailed: (detail: string) => `Voice transcription failed: ${detail}`,
  transcribeEmpty: "No speech was recognized in the recording. Please try again.",
  bodyMustBeAudio: "Request body must be a raw audio stream (Content-Type: application/octet-stream).",
  audioEmpty: "The audio recording is empty. Please record again.",
  audioTooLarge: "The audio recording exceeds the 10 MiB size limit.",
  mediaTypeInvalid: "Unsupported audio media type: X-SuDuo-Media-Type must start with audio/.",
  modeInvalid: "X-SuDuo-Voice-Mode must be clean or verbatim.",
  termsInvalid: "X-SuDuo-Voice-Terms must be a URI-encoded JSON array of strings.",
  transcribePrompt: (fileName: string, terms: readonly string[]) => {
    const lines = [
      `Listen to the audio file ${fileName} in the current directory and output verbatim and clean according to the JSON Schema:`,
      "- verbatim: transcribe word-for-word, adding punctuation only.",
      "- clean: produce the text to send. When the speaker corrects, negates, or supplements themselves, keep only the final intended meaning; remove filler words; do not add anything not spoken; use complete punctuation.",
    ];
    if (terms.length > 0) {
      lines.push(`- Glossary (use these exact spellings for homophones or near-matches): ${terms.join(", ")}`);
    }
    lines.push("Write only the text itself for both fields, with no explanations, quotes, or prefixes.");
    return lines.join("\n");
  },
} satisfies ServerMessages["voice"];
