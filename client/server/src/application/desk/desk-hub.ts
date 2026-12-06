import type { DeskAlertKind } from "@suduo/client-contracts";

/**
 * 看板的进程内信号（进行中看板与会话完成提醒）：谁变了、该提醒了、「需要我」变了。
 * 只传 id，不传数据：每条 SSE 连接按自己的界面语言现取，几个连接各取各的。
 */
export type DeskSignal =
  | { type: "changed"; sessionId: string }
  | { type: "alert"; sessionId: string; sourceSessionId: string; kind: DeskAlertKind; key: string; at: number }
  | { type: "attention" };

export type DeskListener = (signal: DeskSignal) => void;

export class DeskHub {
  private readonly listeners = new Set<DeskListener>();

  publish(signal: DeskSignal): void {
    for (const listener of this.listeners) {
      try {
        listener(signal);
      } catch {
        // 一条连接出错不影响别的。
      }
    }
  }

  subscribe(listener: DeskListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
