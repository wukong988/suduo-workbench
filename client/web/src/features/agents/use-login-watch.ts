import type { AgentDto } from "@suduo/client-contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../api/client.js";
import { needsAttention } from "./queries.js";

/** 登录后自动检测的节奏（需求 R7，技术设计 D-T9 / 第九节「登录后自动检测 5 秒 / 3 分钟」）。 */
export const LOGIN_WATCH_INTERVAL_MS = 5_000;
export const LOGIN_WATCH_LIMIT_MS = 3 * 60_000;

/** idle：没在等；watching：发起登录后正在自动检测；timeout：3 分钟没等到，停在「等待登录完成」。 */
export type LoginWatchPhase = "idle" | "watching" | "timeout";

/**
 * 发起登录之后自动检测（Agent 接入整合 A3，需求 R7）：停留在提示卡或这家 Agent 的设置页期间，每 5 秒调一次已有的
 * `POST /api/v1/agents/:id/recheck`，最多 3 分钟；不用再提示了（就绪，或 ACP 这类开工前只能知道「已安装」的）就停，
 * 超时停在「等待登录完成」、由界面保留「重新检测」。离开（组件卸载）、换了一家 Agent 就停。
 * 提示卡与 Agent 详情页共用这一个钩子；每次检测的结果交给 onAgent（写回列表缓存或本地状态）。
 * 不依赖 QueryClient（会话页的部分外壳与测试没有）。
 */
export function useLoginWatch(agentId: string, onAgent: (agent: AgentDto) => void) {
  const [watch, setWatch] = useState<{ agentId: string; phase: LoginWatchPhase }>({ agentId, phase: "idle" });
  const timer = useRef<number | null>(null);
  const deadline = useRef(0);
  const busy = useRef(false);
  const report = useRef(onAgent);
  useEffect(() => {
    report.current = onAgent;
  }, [onAgent]);

  const clear = useCallback(() => {
    if (timer.current !== null) window.clearInterval(timer.current);
    timer.current = null;
  }, []);

  const start = useCallback(() => {
    clear();
    deadline.current = Date.now() + LOGIN_WATCH_LIMIT_MS;
    setWatch({ agentId, phase: "watching" });
    const finish = (phase: LoginWatchPhase) => {
      clear();
      setWatch({ agentId, phase });
    };
    timer.current = window.setInterval(() => {
      // 上一次检测还没回来（CLI 冷启动慢）就跳过这一拍，不叠请求。
      if (busy.current) return;
      busy.current = true;
      void Promise.resolve()
        .then(() => api.recheckAgent(agentId))
        .then((agent) => {
          report.current(agent);
          if (!needsAttention(agent)) finish("idle");
          else if (Date.now() >= deadline.current) finish("timeout");
        })
        .catch(() => {
          if (Date.now() >= deadline.current) finish("timeout");
        })
        .finally(() => {
          busy.current = false;
        });
    }, LOGIN_WATCH_INTERVAL_MS);
  }, [agentId, clear]);

  const stop = useCallback(() => {
    clear();
    setWatch({ agentId, phase: "idle" });
  }, [agentId, clear]);

  // 离开、换了一家：不再检测（只在停留期间检测，R7）。
  useEffect(() => clear, [agentId, clear]);

  return { phase: watch.agentId === agentId ? watch.phase : "idle", start, stop };
}
