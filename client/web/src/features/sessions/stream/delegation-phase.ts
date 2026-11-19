import type { DelegationDto, DelegationFactsDto } from "@suduo/client-contracts";

/**
 * 委派卡显示的状态（主理与执行 4.16）：由委派的状态、结论与「发起会话现在有没有回合在跑」推出来，不落库。
 *
 * - awaiting：做完了，结果在发起 Agent 手上（或正要自动交回），等它下结论。
 * - unverdicted：结果交给过发起 Agent，它的回合结束了却没下结论。SuDuo 会自动再请它下一次；还不下就停在这里，
 *   卡片上写「没有结论」，不催人（7.1 D11）。
 * - done：做完了，没有结论也不等结论（老委派，或没自动交回、等人点「让原 Agent 继续」）。
 */
export type DelegationPhase =
  | "queued"
  | "running"
  | "rework"
  | "awaiting"
  | "unverdicted"
  | "done"
  | "adopt"
  | "takeover"
  | "discard"
  | "failed"
  | "cancelled"
  | "interrupted";

/**
 * 这个功能之前记下的委派：没有派工单、核实结果这些，也不追着要结论。按「没记模型」认——新委派派工时一定记了模型
 * （认不出也会记成 `cli:版本` 或 `unknown`）；老委派之后再发事件（比如子会话被删）时别的新字段会带上默认值，这一个不会。
 */
export function isLegacyDelegation(delegation: DelegationDto): boolean {
  return delegation.modelKey === null || delegation.modelKey === undefined;
}

export function delegationPhase(delegation: DelegationDto, leadRunning: boolean): DelegationPhase {
  if (delegation.status === "queued") return "queued";
  if (delegation.status === "running") return (delegation.reworkRounds ?? 0) > 0 ? "rework" : "running";
  const verdict = delegation.verdict ?? null;
  if (verdict === "adopt" || verdict === "takeover" || verdict === "discard") return verdict;
  if (delegation.status !== "completed") return delegation.status;
  // 这个功能之前记下的卡片：只是「已完成」，不追着要结论。
  if (isLegacyDelegation(delegation)) return "done";
  if (!delegation.delivered) return delegation.autoHandback || leadRunning ? "awaiting" : "done";
  return leadRunning ? "awaiting" : "unverdicted";
}

/** 核实结果里有要人留意的：超出范围、依赖变了、核实命令没过、自述对不上。 */
export function factsNeedAttention(facts: DelegationFactsDto | null | undefined): boolean {
  if (facts === null || facts === undefined) return false;
  return facts.outOfScope > 0 || facts.dependencyChanged || facts.mismatches.length > 0 || facts.commands.some((command) => command.result === "failed" || command.result === "unclear");
}

/**
 * 卡片要不要自己展开（7.1 D12，R28）：一律一行，不叫人——派出去的活由发起 Agent 自己管，失败、中断、没下结论也都交回给它；
 * 要留意的只用状态与标记提示。
 * 唯一的例外是人自己派、又没开自动交回的委派：结果在等人点「让原 Agent 继续」，照旧展开给人看。
 */
export function opensByDefault(delegation: DelegationDto, phase: DelegationPhase): boolean {
  const finished = phase !== "queued" && phase !== "running" && phase !== "rework";
  return finished && !delegation.delivered && !delegation.autoHandback && delegation.status !== "cancelled" && (delegation.verdict ?? null) === null;
}
