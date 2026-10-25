import {
  cliLocale,
  type ApprovalMode,
  type RuntimeApprovalMode,
} from "@suduo/client-contracts";
import { messagesFor } from "../i18n/messages/index.js";
import type { SessionRecord } from "../infrastructure/db/repositories/session-repository.js";

const APPROVAL_MODE_RANK: Record<ApprovalMode, number> = {
  ask: 0,
  auto: 1,
  full: 2,
};

/** 部署侧审批上限；未配置时不锁定，保持既有三档行为。 */
export function maxApprovalMode(
  env: NodeJS.ProcessEnv = process.env,
): ApprovalMode | null {
  const raw = env["SUDUO_MAX_APPROVAL_MODE"];
  if (raw === undefined || raw === "") {
    return null;
  }
  if (raw === "ask" || raw === "auto" || raw === "full") {
    return raw;
  }
  // 部署配置错误，给运维看：按这个进程的系统语言（中英双语 S8）。启动时不校验，运行中取审批档时才抛；
  // 经接口时界面只显示按请求语言的「服务端处理请求失败」、这句进日志，共享 Agent 任务起不来时原文嵌进任务原因。
  throw new Error(messagesFor(cliLocale(env)).cli.maxApprovalModeInvalid);
}

/** 会话原始值不落库改写；每次取策略时按当前部署上限实时 clamp。只读低于所有档，不受上限影响。 */
export function effectiveApprovalMode<T extends RuntimeApprovalMode>(
  session: { approvalMode: T },
  env: NodeJS.ProcessEnv = process.env,
): T | ApprovalMode {
  const mode = session.approvalMode;
  if (mode === "readonly") {
    return mode;
  }
  const cap = maxApprovalMode(env);
  const rank = APPROVAL_MODE_RANK[mode as ApprovalMode];
  if (cap === null || rank <= APPROVAL_MODE_RANK[cap]) {
    return mode;
  }
  return cap;
}

/**
 * 会话实际下发给运行时的审批档：房间任务会话固定为「只读」（ADR-0009；Codex 换算为只读沙箱 + 联网 +
 * 不审批）；其余会话按审批模式（受部署上限约束）取 ask / auto / full 三档之一。
 */
export function sessionRuntimeApprovalMode(
  session: Pick<SessionRecord, "approvalMode"> & { kind?: SessionRecord["kind"] },
  env: NodeJS.ProcessEnv = process.env,
): RuntimeApprovalMode {
  if (session.kind === "room_task") {
    return "readonly";
  }
  return effectiveApprovalMode(session, env);
}

/**
 * 交给运行时的「房间任务」标记（ADR-0026 第 1 条：讨论里的任务读不到 SuDuo 数据目录）：只有房间任务会话带，
 * 别的只读会话（评审、委派）不带。不是房间任务时不带这个字段（老调用方与测试的参数不变）。
 */
export function roomTaskParam(session: { kind?: SessionRecord["kind"] }): { roomTask?: true } {
  return session.kind === "room_task" ? { roomTask: true } : {};
}
