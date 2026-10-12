import type { AgentDto } from "@suduo/client-contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiClientError } from "../../api/client.js";
import { needsAttention } from "./queries.js";

/** 登录后自动检测的节奏（需求 R7，技术设计 D-T9 / 第九节「登录后自动检测 5 秒 / 3 分钟」）。 */
export const LOGIN_WATCH_INTERVAL_MS = 5_000;
export const LOGIN_WATCH_LIMIT_MS = 3 * 60_000;

/**
 * idle：没在等；watching：发起登录后正在自动检测；timeout：3 分钟没等到（或登录没完成），停在「等待登录完成」；
 * manual：这家开工前看不出登录状态（ACP），登录好后由用户点「重新检测」。
 */
export type LoginWatchPhase = "idle" | "watching" | "timeout" | "manual";

/**
 * 怎么等登录完成（A3 复核）：
 * - recheck：每 5 秒强制重新检测（Claude Code：`claude auth status`）；
 * - codex-login：Codex 的应用内 ChatGPT 登录，每 5 秒问服务端内存里的登录状态（不起 app-server），成功后取一次状态
 *   （服务端已作废 Codex 的检测缓存）；
 * - manual：ACP 各家开工前只知道「已安装」，自动检测看不出登录——不轮询（也不清掉运行中记下的「需要登录」）。
 */
export type LoginWatchHow = { kind: "recheck" } | { kind: "codex-login"; loginId: string } | { kind: "manual" };

/** 这家 Agent 发起终端登录后怎么等：ACP 只能手动重新检测，其他（Claude Code）自动重新检测。 */
export function terminalLoginWatch(agent: Pick<AgentDto, "channel"> | undefined): LoginWatchHow {
  return agent?.channel === "acp" ? { kind: "manual" } : { kind: "recheck" };
}

/**
 * 发起登录之后自动检测（Agent 接入整合 A3，需求 R7）：停留在提示卡或这家 Agent 的设置页期间每 5 秒一次、最多 3 分钟；
 * 不用再提示了就停（ACP 不轮询，见 LoginWatchHow），超时停在「等待登录完成」、由界面保留「重新检测」。离开（卸载）、
 * 换了一家就停，之前在途的请求回来也不再动定时器与状态（挂载标记 + 代次）。提示卡与 Agent 详情页共用；拿到的状态交给 onAgent。
 * 不依赖 QueryClient（会话页的部分外壳与测试没有）。
 */
export function useLoginWatch(agentId: string, onAgent: (agent: AgentDto) => void) {
  const [watch, setWatch] = useState<{ agentId: string; phase: LoginWatchPhase }>({ agentId, phase: "idle" });
  const timer = useRef<number | null>(null);
  const generation = useRef(0);
  const mounted = useRef(false);
  const current = useRef(agentId);
  current.current = agentId;
  const report = useRef(onAgent);
  useEffect(() => {
    report.current = onAgent;
  }, [onAgent]);

  const clear = useCallback(() => {
    if (timer.current !== null) window.clearInterval(timer.current);
    timer.current = null;
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // 离开、换了一家：停掉定时器，之前在途的请求作废（只在停留期间检测，R7）。
  useEffect(
    () => () => {
      clear();
      generation.current += 1;
    },
    [agentId, clear],
  );

  /** 开始等（登录请求回来之后调用）：已经卸载、或已换成别的 Agent 时什么也不做。 */
  const start = useCallback(
    (how: LoginWatchHow) => {
      if (!mounted.current || current.current !== agentId) return;
      clear();
      const gen = (generation.current += 1);
      const alive = () => mounted.current && generation.current === gen;
      const finish = (phase: LoginWatchPhase) => {
        if (!alive()) return;
        clear();
        setWatch({ agentId, phase });
      };
      if (how.kind === "manual") {
        setWatch({ agentId, phase: "manual" });
        return;
      }
      const deadline = Date.now() + LOGIN_WATCH_LIMIT_MS;
      const tick = async () => {
        if (how.kind === "recheck") {
          const agent = await api.recheckAgent(agentId);
          if (!alive()) return;
          report.current(agent);
          if (!needsAttention(agent)) finish("idle");
          else if (Date.now() >= deadline) finish("timeout");
          return;
        }
        const login = await api.codexLoginStatus(how.loginId).catch((cause: unknown) => {
          // 本机服务重启过、这次登录已经不在了：按现在的状态说。
          if (cause instanceof ApiClientError && cause.status === 404) return null;
          throw cause;
        });
        if (!alive()) return;
        if (login !== null && login.status === "pending") {
          if (Date.now() >= deadline) finish("timeout");
          return;
        }
        // 登录成功时服务端已作废 Codex 的检测缓存：取一次状态（不强制重测）。没成功（取消、失败）停在「等待登录完成」。
        const agent = await api.agentStatus(agentId);
        if (!alive()) return;
        report.current(agent);
        finish(needsAttention(agent) ? "timeout" : "idle");
      };
      let busy = false;
      setWatch({ agentId, phase: "watching" });
      timer.current = window.setInterval(() => {
        // 上一次还没回来（CLI 冷启动慢）就跳过这一拍，不叠请求。
        if (busy || !alive()) return;
        busy = true;
        void Promise.resolve()
          .then(tick)
          .catch(() => {
            if (Date.now() >= deadline) finish("timeout");
          })
          .finally(() => {
            busy = false;
          });
      }, LOGIN_WATCH_INTERVAL_MS);
    },
    [agentId, clear],
  );

  const stop = useCallback(() => {
    clear();
    generation.current += 1;
    setWatch((previous) => (previous.phase === "idle" && previous.agentId === agentId ? previous : { agentId, phase: "idle" }));
  }, [agentId, clear]);

  return { phase: watch.agentId === agentId ? watch.phase : "idle", start, stop };
}
