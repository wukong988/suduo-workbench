// @vitest-environment jsdom

import { QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client.js";
import { createQueryClient } from "../src/app/queries.js";
import { LocaleBoundary } from "../src/i18n/provider.js";
import { appendDictation } from "../src/features/voice/append-dictation.js";
import { pickRecordingType } from "../src/features/voice/use-voice-recorder.js";
import { resetVoiceStatusForTest, VoiceInputButton } from "../src/features/voice/VoiceInputButton.js";

/** 语音输入（需求：语音输入-用Gemini转写并整理）：录音 → 转写 → 接到输入框后面、不自动发；不可用与失败时的表现。 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(element: ReactElement): HTMLDivElement {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root?.render(
      <QueryClientProvider client={createQueryClient()}>
        <LocaleBoundary>{element}</LocaleBoundary>
      </QueryClientProvider>,
    ),
  );
  return container;
}

async function flush(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

/** 假录音机：start 后 stop 时交出一段 mp4。 */
class FakeRecorder {
  static isTypeSupported = (type: string) => type === "audio/mp4";
  state = "inactive";
  mimeType = "audio/mp4";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(readonly stream: { getTracks(): Array<{ stop(): void }> }) {}
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["voice"], { type: "audio/mp4" }) });
    this.onstop?.();
  }
}

function stubMicrophone(allow = true): void {
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: allow ? vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) : vi.fn(async () => Promise.reject(new Error("denied"))),
    },
  });
}

afterEach(async () => {
  resetVoiceStatusForTest();
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("appendDictation 与录音格式", () => {
  it("空的直接放；中文直接接上；两边是英文字母数字时补空格；已有空白时不再补", () => {
    expect(appendDictation("", "你好")).toBe("你好");
    expect(appendDictation("先看一下", "REQ-12")).toBe("先看一下REQ-12");
    expect(appendDictation("check", "CSV export")).toBe("check CSV export");
    expect(appendDictation("第一行\n", "第二行")).toBe("第一行\n第二行");
  });

  it("iPhone 只支持 mp4 时选 mp4，Chrome 选 webm；都不支持时不指定", () => {
    expect(pickRecordingType((type) => type === "audio/mp4")).toBe("audio/mp4");
    expect(pickRecordingType((type) => type.startsWith("audio/webm"))).toBe("audio/webm;codecs=opus");
    expect(pickRecordingType(() => false)).toBeUndefined();
  });
});

describe("VoiceInputButton", () => {
  it("点开始 → 录音中显示时长与结束键 → 结束后转写，整理后的文字交给 onText（带词表），旁边能看原话", async () => {
    stubMicrophone();
    vi.spyOn(api, "voiceStatus").mockResolvedValue({ available: true });
    const transcribe = vi.spyOn(api, "transcribeVoice").mockResolvedValue({
      text: "还是用 CSV。",
      verbatim: "改成 Excel，不对，还是用 CSV。",
      mode: "clean",
      elapsedMs: 9000,
    });
    const onText = vi.fn();
    mount(<VoiceInputButton terms={() => ["REQ-12", "小王"]} onText={onText} />);
    await flush();
    await act(async () => q("voice-input-start")?.click());
    await flush();
    expect(q("voice-input")?.dataset["state"]).toBe("recording");
    expect(q("voice-input-stop")).not.toBeNull();
    await act(async () => q("voice-input-stop")?.click());
    await flush();
    expect(transcribe).toHaveBeenCalledWith(expect.any(Blob), { mode: "clean", terms: ["REQ-12", "小王"] });
    expect((transcribe.mock.calls[0]?.[0] as Blob).type).toBe("audio/mp4");
    expect(onText).toHaveBeenCalledWith("还是用 CSV。");
    await act(async () => q("voice-input-show-verbatim")?.click());
    await flush();
    expect(q("voice-input-verbatim")?.textContent).toBe("改成 Excel，不对，还是用 CSV。");
  });

  it("取消录音不转写", async () => {
    stubMicrophone();
    vi.spyOn(api, "voiceStatus").mockResolvedValue({ available: true });
    const transcribe = vi.spyOn(api, "transcribeVoice");
    mount(<VoiceInputButton terms={() => []} onText={vi.fn()} />);
    await flush();
    await act(async () => q("voice-input-start")?.click());
    await flush();
    await act(async () => q("voice-input-cancel")?.click());
    await flush();
    expect(transcribe).not.toHaveBeenCalled();
    expect(q("voice-input")?.dataset["state"]).toBe("idle");
  });

  it("转写失败录音不丢：出现「重新转写」，点了用同一段录音再转", async () => {
    stubMicrophone();
    vi.spyOn(api, "voiceStatus").mockResolvedValue({ available: true });
    const transcribe = vi
      .spyOn(api, "transcribeVoice")
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ text: "明天开会。", verbatim: null, mode: "clean", elapsedMs: 1 });
    const onText = vi.fn();
    mount(<VoiceInputButton terms={() => []} onText={onText} />);
    await flush();
    await act(async () => q("voice-input-start")?.click());
    await flush();
    await act(async () => q("voice-input-stop")?.click());
    await flush();
    expect(onText).not.toHaveBeenCalled();
    await act(async () => q("voice-input-retry")?.click());
    await flush();
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(transcribe.mock.calls[1]?.[0]).toBe(transcribe.mock.calls[0]?.[0]);
    expect(onText).toHaveBeenCalledWith("明天开会。");
  });

  it("agy 不可用时按钮标出原因，点了只提示、不录音", async () => {
    stubMicrophone();
    vi.spyOn(api, "voiceStatus").mockResolvedValue({ available: false, reason: "agy_missing", detail: null });
    mount(<VoiceInputButton terms={() => []} onText={vi.fn()} />);
    await flush();
    const start = q("voice-input-start");
    expect(start?.dataset["unavailable"]).toBe("true");
    expect(start?.getAttribute("aria-label")).toContain("Antigravity CLI");
    await act(async () => start?.click());
    await flush();
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  });
});
