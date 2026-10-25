import type { OpsCardKind, SuDuoOpsExecToolName } from "@suduo/client-contracts";
import type { OpsAccountDto } from "@suduo/cloud-contracts";
import { classifySql, type SqlClassification } from "./sql-classifier.js";

/**
 * 运维工具的确认策略（团队运维账号 D4、D5、R5–R8；技术设计 K17、K18）：按参数里的账号逐次决定——自动放行、弹卡、
 * 或拒绝（不弹卡、带原因）。三家 Agent 的调用前请求（出卡前的补充）与工具服务的兜底挂起都用它，判定只此一处。
 *
 * | | 非生产 | 生产 |
 * |---|---|---|
 * | 读（MySQL 查询） | 直接执行 | 本会话第一次使用这个账号时确认一次，之后直接执行 |
 * | 写（MySQL 执行、SSH 命令） | 调用前确认；「完全同意」可覆盖 | 每次都确认，不提供「完全同意」 |
 *
 * 拒绝只有这几种（都过了 ADR-0004 判据，见需求五）：账号不在我的分配里（R2）、只读账号拒写（R7）、只读档的写（与现有规则一致）、
 * 查询工具收到非读 / 多条语句（R8）、类型不对或语句为空（输入错误，说明怎么改）。
 */

export type OpsDenyReason =
  | "not_assigned"
  | "kind_mismatch"
  | "empty_statement"
  | "read_only_account"
  | "readonly_session"
  | "not_read_statement"
  | "multiple_statements"
  | "unterminated_statement";

export type OpsDecision =
  /**
   * non_prod_read = 非生产的查询；prod_confirmed = 生产账号本会话已确认过；full_consent = 非生产的写、本会话已完全同意；
   * ticket = Agent 调用前已经问过、用户在卡上同意了这一次。
   */
  | { verdict: "allow"; reason: "non_prod_read" | "prod_confirmed" | "full_consent" | "ticket" }
  | { verdict: "ask"; cardKind: OpsCardKind; fullConsentOffered: boolean }
  | { verdict: "deny"; reason: OpsDenyReason; classification?: SqlClassification };

export interface OpsDecisionInput {
  tool: SuDuoOpsExecToolName;
  /** 参数里的账号在「分配给我的」里找到的那一个；没找到为 null。 */
  account: Pick<OpsAccountDto, "id" | "kind" | "environment" | "readOnly"> | null;
  statement: string;
  /** 这一回合是只读档（评审会话固定只读）。 */
  readonlySession: boolean;
  /** Agent 调用前已问过、用户同意了这一次（通行票，绑定参数）。 */
  ticket: boolean;
  /** 本会话已「完全同意」（与 Lark 等写工具同一来源：审批表）。 */
  fullConsent: boolean;
  /** 这个生产账号本会话已确认过（审批表里认回 + 本进程记下的）。 */
  prodConfirmed: boolean;
}

export function decideOps(input: OpsDecisionInput): OpsDecision {
  const { account, tool } = input;
  if (account === null) return { verdict: "deny", reason: "not_assigned" };
  const wantsMysql = tool !== "suduo_ssh_exec";
  if ((account.kind === "mysql") !== wantsMysql) return { verdict: "deny", reason: "kind_mismatch" };
  if (input.statement.trim() === "") return { verdict: "deny", reason: "empty_statement" };
  const production = account.environment === "prod";
  if (tool === "suduo_mysql_query") {
    const classification = classifySql(input.statement);
    if (classification.verdict === "empty") return { verdict: "deny", reason: "empty_statement", classification };
    if (classification.verdict === "multiple") return { verdict: "deny", reason: "multiple_statements", classification };
    if (classification.verdict === "unterminated") return { verdict: "deny", reason: "unterminated_statement", classification };
    if (classification.verdict !== "read") return { verdict: "deny", reason: "not_read_statement", classification };
    // 查询在只读档里不算写（评审会话可以查库，K17）。
    if (!production) return { verdict: "allow", reason: "non_prod_read" };
    if (input.ticket) return { verdict: "allow", reason: "ticket" };
    if (input.prodConfirmed) return { verdict: "allow", reason: "prod_confirmed" };
    return { verdict: "ask", cardKind: "prod_first_use", fullConsentOffered: false };
  }
  if (tool === "suduo_mysql_execute" && account.readOnly) return { verdict: "deny", reason: "read_only_account" };
  // 只读档：写一律不执行，先于通行票与完全同意（与现有写工具一致）。
  if (input.readonlySession) return { verdict: "deny", reason: "readonly_session" };
  if (input.ticket) return { verdict: "allow", reason: "ticket" };
  // 生产写每次都问，「完全同意」不覆盖（ADR-0004「不可逆对外副作用」）。
  if (production) return { verdict: "ask", cardKind: "prod_write", fullConsentOffered: false };
  if (input.fullConsent) return { verdict: "allow", reason: "full_consent" };
  return { verdict: "ask", cardKind: "write", fullConsentOffered: true };
}
