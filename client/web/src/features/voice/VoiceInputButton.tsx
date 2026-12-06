import type { VoiceStatusDto, VoiceTranscribeMode } from "@suduo/client-contracts";
import { MicIcon, RotateCwIcon, SquareIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  AdaptiveDialog,
  AdaptiveDialogContent,
  AdaptiveDialogDescription,
  AdaptiveDialogHeader,
  AdaptiveDialogTitle,
} from "@/components/ui/adaptive-dialog";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { api } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import { useVoiceRecorder } from "./use-voice-recorder.js";

/**
 * 能不能用：一分钟内各个输入框共用一次结果（不走 react-query：输入框也会出现在没有查询客户端的地方）。
 * 取不到（旧版本服务、网络问题）时当作能用，点了再按转写的报错说明。
 */
const STATUS_TTL_MS = 60_000;
let statusCache: { at: number; value: Promise<VoiceStatusDto> } | null = null;
function voiceStatus(): Promise<VoiceStatusDto> {
  if (statusCache === null || Date.now() - statusCache.at > STATUS_TTL_MS) {
    const value = Promise.resolve()
      .then(() => api.voiceStatus())
      .catch((): VoiceStatusDto => ({ available: true }));
    statusCache = { at: Date.now(), value };
  }
  return statusCache.value;
}

/** 测试用：清掉缓存的可用状态。 */
export function resetVoiceStatusForTest(): void {
  statusCache = null;
}

function useVoiceStatus(): VoiceStatusDto | undefined {
  const [status, setStatus] = useState<VoiceStatusDto | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    void voiceStatus().then((value) => {
      if (alive) setStatus(value);
    });
    return () => {
      alive = false;
    };
  }, []);
  return status;
}

function clock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * 输入框旁的麦克风键（需求：语音输入）：点一下录、再点一下结束，交给本机服务用 agy（Gemini）转写；
 * 默认「整理」（改口只留最终意思、去口头语、按词表纠正专有词），结果交给 onText 插进输入框，不自动发送。
 * 整理过的旁边有「已整理 · 看原话」，能看到这次的逐字原话。转写失败录音不丢，可以重新转写。
 */
export function VoiceInputButton({
  onText,
  terms,
  mode = "clean",
  className,
  disabled = false,
}: {
  onText(text: string): void;
  /** 转写时取词表（见 useVoiceTerms）。 */
  terms: () => string[];
  mode?: VoiceTranscribeMode;
  className?: string;
  disabled?: boolean;
}) {
  const t = useT();
  const text = t.common.voice;
  const status = useVoiceStatus();
  const [transcribing, setTranscribing] = useState(false);
  const [failedAudio, setFailedAudio] = useState<Blob | null>(null);
  const [verbatim, setVerbatim] = useState<string | null>(null);
  const [showingVerbatim, setShowingVerbatim] = useState(false);
  const attempt = useRef(0);
  const [now, setNow] = useState(() => Date.now());

  const transcribe = async (audio: Blob) => {
    const id = (attempt.current += 1);
    setTranscribing(true);
    setFailedAudio(null);
    try {
      const result = await api.transcribeVoice(audio, { mode, terms: terms() });
      if (id !== attempt.current) return;
      if (result.text.trim() !== "") onText(result.text.trim());
      setVerbatim(result.verbatim);
    } catch (cause) {
      if (id !== attempt.current) return;
      setFailedAudio(audio);
      showMessage(text.failed(classifyFailure(cause).message), "error");
    } finally {
      if (id === attempt.current) setTranscribing(false);
    }
  };
  const recorder = useVoiceRecorder((audio) => void transcribe(audio));
  const recording = recorder.state.phase === "recording";

  useEffect(() => {
    if (!recording) return;
    const handle = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(handle);
  }, [recording]);
  useEffect(() => {
    if (recorder.state.phase === "denied") showMessage(text.denied, "warning");
    if (recorder.state.phase === "unsupported") showMessage(text.unsupported, "warning");
    if (recorder.state.phase === "denied" || recorder.state.phase === "unsupported") recorder.reset();
  }, [recorder, recorder.state.phase, text]);

  const unavailable = status !== undefined && !status.available ? text.unavailable[status.reason] : null;
  const iconButton = "size-8 shrink-0 max-md:size-11";

  if (recording) {
    return (
      <span className={cn("inline-flex items-center gap-1", className)} data-testid="voice-input" data-state="recording">
        <Button type="button" size="icon" variant="ghost" className={iconButton} aria-label={text.cancel} onClick={recorder.cancel} data-testid="voice-input-cancel">
          <XIcon />
        </Button>
        <span className="text-caption text-danger tabular-nums" role="status">
          {text.recording(clock(now - (recorder.state.phase === "recording" ? recorder.state.startedAt : now)))}
        </span>
        <Button type="button" size="icon" variant="danger" className={iconButton} aria-label={text.stop} onClick={recorder.stop} data-testid="voice-input-stop">
          <SquareIcon className="fill-current" />
        </Button>
      </span>
    );
  }

  if (transcribing) {
    return (
      <span className={cn("inline-flex items-center gap-1", className)} data-testid="voice-input" data-state="transcribing">
        <span className="inline-flex items-center gap-1 text-caption text-muted-foreground" role="status">
          <Spinner className="size-3.5" />
          {text.transcribing}
        </span>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className={iconButton}
          aria-label={text.cancelTranscribe}
          onClick={() => {
            attempt.current += 1;
            setTranscribing(false);
          }}
          data-testid="voice-input-cancel-transcribe"
        >
          <XIcon />
        </Button>
      </span>
    );
  }

  return (
    <span className={cn("inline-flex items-center gap-1", className)} data-testid="voice-input" data-state="idle">
      {verbatim === null ? null : (
        <button
          type="button"
          className="rounded-xs px-1 text-caption text-subtle-foreground underline-offset-2 hover:underline max-md:min-h-11"
          onClick={() => setShowingVerbatim(true)}
          data-testid="voice-input-show-verbatim"
        >
          {text.cleaned} · {text.showVerbatim}
        </button>
      )}
      {failedAudio === null ? null : (
        <Button type="button" size="icon" variant="ghost" className={iconButton} aria-label={text.retry} onClick={() => void transcribe(failedAudio)} data-testid="voice-input-retry">
          <RotateCwIcon />
        </Button>
      )}
      <Button
        type="button"
        size="icon"
        variant="ghost"
        aria-label={unavailable ?? text.start}
        title={unavailable ?? text.start}
        disabled={disabled}
        onClick={() => {
          if (unavailable !== null) {
            showMessage(unavailable, "warning");
            return;
          }
          setVerbatim(null);
          void recorder.start();
        }}
        data-testid="voice-input-start"
        data-unavailable={unavailable === null ? undefined : "true"}
        className={cn(iconButton, unavailable !== null && "opacity-50")}
      >
        <MicIcon />
      </Button>
      <AdaptiveDialog open={showingVerbatim} onOpenChange={setShowingVerbatim}>
        <AdaptiveDialogContent size="sm">
          <AdaptiveDialogHeader>
            <AdaptiveDialogTitle>{text.verbatimTitle}</AdaptiveDialogTitle>
            <AdaptiveDialogDescription className="sr-only">{text.verbatimTitle}</AdaptiveDialogDescription>
          </AdaptiveDialogHeader>
          <p className="m-0 text-body whitespace-pre-wrap break-words" data-testid="voice-input-verbatim">{verbatim}</p>
          <Button
            type="button"
            variant="secondary"
            className="self-start max-md:min-h-11"
            onClick={() => {
              void navigator.clipboard?.writeText(verbatim ?? "").then(() => showMessage(text.copied, "success"));
            }}
          >
            {text.copyVerbatim}
          </Button>
        </AdaptiveDialogContent>
      </AdaptiveDialog>
    </span>
  );
}
