import { useQueryClient } from "@tanstack/react-query";
import type { LarkAppErrorReason, LarkLoginError, LarkUserDto, StartLarkLoginResponse } from "@suduo/client-contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiClientError } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import type { Failure } from "../../feedback/types.js";
import { invalidateLarkData, larkKeys } from "./connection.js";

/** 登录进行中时每隔这么久问一次结果（同 ChatGPT 登录，技术设计第九节）。 */
export const LARK_LOGIN_POLL_MS = 2_000;

/** 一次登录在前端的阶段。 */
export type LarkLoginPhase =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "pending"; login: StartLarkLoginResponse; retrying: boolean }
  | { kind: "succeeded"; user: LarkUserDto | null }
  | { kind: "failed"; error: LarkLoginError; appErrorReason: LarkAppErrorReason | null; detail: string | null }
  /** 查进度得到 404：本机服务重启过，或结果已过保留期。 */
  | { kind: "interrupted" }
  | { kind: "start_failed"; failure: Failure }
  | { kind: "cancelled" };

/**
 * 用 Lark 登录（设备授权码，技术设计 K16、4.0）：开始 → 每 2 秒查进度 → 成功 / 失败 / 取消；查进度 404 视为中断。
 * 已有进行中的登录时本机服务直接返回它（两个标签页用同一次登录）。结束时让 Lark 连接查询重取，各处跟着更新。
 */
export function useLarkLogin(options: { onSucceeded?(user: LarkUserDto | null): void } = {}) {
  const queryClient = useQueryClient();
  const [phase, setPhase] = useState<LarkLoginPhase>({ kind: "idle" });
  const onSucceeded = useRef(options.onSucceeded);
  onSucceeded.current = options.onSucceeded;
  /** 每次开始 / 重置 / 取消加 1：关掉弹窗之后才回来的「开始」结果不再生效。 */
  const epoch = useRef(0);

  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: larkKeys.connection });
  }, [queryClient]);

  const start = useCallback(
    async (restart = false) => {
      const mine = ++epoch.current;
      setPhase({ kind: "starting" });
      try {
        const login = await api.startLarkLogin(restart ? { restart: true } : {});
        if (epoch.current !== mine) return;
        setPhase({ kind: "pending", login, retrying: false });
        refresh();
      } catch (cause) {
        if (epoch.current !== mine) return;
        setPhase({ kind: "start_failed", failure: classifyFailure(cause) });
        // 应用有问题时连接状态也变了（app_error）。
        refresh();
      }
    },
    [refresh],
  );

  const loginId = phase.kind === "pending" ? phase.login.loginId : null;
  useEffect(() => {
    if (loginId === null) return;
    let stopped = false;
    const timer = window.setInterval(() => {
      void api
        .larkLoginStatus(loginId)
        .then((status) => {
          if (stopped) return;
          if (status.status === "pending") {
            setPhase((current) =>
              current.kind === "pending" && current.login.loginId === loginId && current.retrying !== status.retrying
                ? { ...current, retrying: status.retrying }
                : current,
            );
            return;
          }
          stopped = true;
          window.clearInterval(timer);
          if (status.status === "succeeded") {
            setPhase({ kind: "succeeded", user: status.user });
            onSucceeded.current?.(status.user);
            // 可能换了账号：以 Lark 身份读到的一切整组重读（X7 复核 M3），不只是连接状态。
            void invalidateLarkData(queryClient);
            return;
          }
          if (status.status === "failed") {
            setPhase({ kind: "failed", error: status.error ?? "unknown", appErrorReason: status.appErrorReason, detail: status.detail });
          } else {
            setPhase({ kind: "cancelled" });
          }
          refresh();
        })
        .catch((cause: unknown) => {
          if (stopped) return;
          // 本机服务重启过、这次登录已经不在了（技术设计 K16）：显示「登录中断，请重新登录」。
          if (cause instanceof ApiClientError && cause.status === 404) {
            stopped = true;
            window.clearInterval(timer);
            setPhase({ kind: "interrupted" });
            refresh();
          }
          // 其余（本机服务暂时没响应）下一轮再问。
        });
    }, LARK_LOGIN_POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [loginId, refresh, queryClient]);

  const cancel = useCallback(async () => {
    const mine = ++epoch.current;
    if (loginId !== null) {
      // 取消没回包也照样收起：授权码 10 分钟后自己失效。
      await api.cancelLarkLogin(loginId).catch(() => undefined);
      refresh();
    }
    // 等回包期间弹窗已经关上（重置过）就不再改：下次打开时不显示「已取消」。
    if (epoch.current === mine) setPhase({ kind: "cancelled" });
  }, [loginId, refresh]);

  const reset = useCallback(() => {
    epoch.current += 1;
    setPhase({ kind: "idle" });
  }, []);

  return { phase, start, cancel, reset };
}
