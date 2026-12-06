import { VOICE_MAX_DURATION_MS } from "@suduo/client-contracts";
import { useCallback, useEffect, useRef, useState } from "react";

export type RecorderState =
  | { phase: "idle" }
  | { phase: "recording"; startedAt: number }
  | { phase: "denied" }
  | { phase: "unsupported" };

/** 选浏览器支持的录音格式：iPhone Safari 只录 mp4（AAC），Chrome 录 webm（Opus）。 */
export function pickRecordingType(isTypeSupported: (type: string) => boolean): string | undefined {
  return ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"].find((type) => {
    try {
      return isTypeSupported(type);
    } catch {
      return false;
    }
  });
}

/**
 * 录音（需求：语音输入 R2）：点一下开始、再点一下结束，最长 VOICE_MAX_DURATION_MS 到点自动结束；
 * 结束时把整段录音交给 onRecorded。取消则丢掉。麦克风被拒绝、浏览器不支持时给出状态。
 */
export function useVoiceRecorder(onRecorded: (audio: Blob) => void) {
  const [state, setState] = useState<RecorderState>({ phase: "idle" });
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const cancelled = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onRecordedRef = useRef(onRecorded);
  onRecordedRef.current = onRecorded;

  const release = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    recorder.current?.stream.getTracks().forEach((track) => track.stop());
    recorder.current = null;
  }, []);

  useEffect(() => () => {
    cancelled.current = true;
    if (recorder.current?.state === "recording") recorder.current.stop();
    release();
  }, [release]);

  const start = useCallback(async () => {
    if (typeof navigator === "undefined" || navigator.mediaDevices?.getUserMedia === undefined || typeof MediaRecorder === "undefined") {
      setState({ phase: "unsupported" });
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setState({ phase: "denied" });
      return;
    }
    const mimeType = pickRecordingType((type) => MediaRecorder.isTypeSupported(type));
    const next = new MediaRecorder(stream, mimeType === undefined ? undefined : { mimeType });
    chunks.current = [];
    cancelled.current = false;
    next.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.current.push(event.data);
    };
    next.onstop = () => {
      const type = next.mimeType || mimeType || "audio/mp4";
      const audio = new Blob(chunks.current, { type: type.split(";")[0] ?? type });
      release();
      setState({ phase: "idle" });
      if (!cancelled.current && audio.size > 0) onRecordedRef.current(audio);
    };
    recorder.current = next;
    next.start();
    setState({ phase: "recording", startedAt: Date.now() });
    timer.current = setTimeout(() => {
      if (next.state === "recording") next.stop();
    }, VOICE_MAX_DURATION_MS);
  }, [release]);

  const stop = useCallback(() => {
    if (recorder.current?.state === "recording") recorder.current.stop();
  }, []);

  const cancel = useCallback(() => {
    cancelled.current = true;
    if (recorder.current?.state === "recording") recorder.current.stop();
    else release();
    setState({ phase: "idle" });
  }, [release]);

  const reset = useCallback(() => setState({ phase: "idle" }), []);

  return { state, start, stop, cancel, reset };
}
