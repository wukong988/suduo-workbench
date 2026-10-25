import { describe, expect, it } from "vitest";
import type { SuDuoOpsExecToolName } from "@suduo/client-contracts";
import { decideOps, type OpsDecisionInput } from "../src/application/ops/ops-consent-policy.js";

/** 运维工具的确认策略（团队运维账号 D4、D5、R5–R8；技术设计 K17、K18）：全分支。 */
const mysql = (environment: "dev" | "test" | "prod", readOnly = false) => ({ id: "a1", kind: "mysql" as const, environment, readOnly });
const ssh = (environment: "dev" | "test" | "prod") => ({ id: "a2", kind: "ssh" as const, environment, readOnly: false });

function decide(tool: SuDuoOpsExecToolName, overrides: Partial<OpsDecisionInput>) {
  return decideOps({
    tool,
    account: mysql("dev"),
    statement: tool === "suduo_ssh_exec" ? "uptime" : tool === "suduo_mysql_query" ? "SELECT 1" : "UPDATE t SET a = 1",
    readonlySession: false,
    ticket: false,
    fullConsent: false,
    prodConfirmed: false,
    ...overrides,
  });
}

describe("decideOps", () => {
  it("账号不在我的分配里：拒绝，不弹卡", () => {
    for (const tool of ["suduo_mysql_query", "suduo_mysql_execute", "suduo_ssh_exec"] as const) {
      expect(decide(tool, { account: null, ticket: true, fullConsent: true })).toEqual({ verdict: "deny", reason: "not_assigned" });
    }
  });

  it("账号类型与工具不符、语句为空：拒绝（输入错误）", () => {
    expect(decide("suduo_mysql_query", { account: ssh("dev") })).toEqual({ verdict: "deny", reason: "kind_mismatch" });
    expect(decide("suduo_ssh_exec", { account: mysql("dev") })).toEqual({ verdict: "deny", reason: "kind_mismatch" });
    expect(decide("suduo_mysql_execute", { statement: "  " })).toEqual({ verdict: "deny", reason: "empty_statement" });
    expect(decide("suduo_mysql_query", { statement: "-- nothing" })).toMatchObject({ verdict: "deny", reason: "empty_statement" });
  });

  it("查询：非读、多条、没闭合拒绝（不弹卡）；非生产直接放行（只读档也放行）", () => {
    expect(decide("suduo_mysql_query", { statement: "UPDATE t SET a = 1" })).toMatchObject({ verdict: "deny", reason: "not_read_statement" });
    expect(decide("suduo_mysql_query", { statement: "SELECT 1 /*! , 2 */" })).toMatchObject({ verdict: "deny", reason: "not_read_statement", classification: { reason: "executable_comment" } });
    expect(decide("suduo_mysql_query", { statement: "SELECT 1; SELECT 2" })).toMatchObject({ verdict: "deny", reason: "multiple_statements" });
    expect(decide("suduo_mysql_query", { statement: "SELECT 'x" })).toMatchObject({ verdict: "deny", reason: "unterminated_statement" });
    expect(decide("suduo_mysql_query", { account: mysql("test") })).toEqual({ verdict: "allow", reason: "non_prod_read" });
    expect(decide("suduo_mysql_query", { account: mysql("dev"), readonlySession: true })).toEqual({ verdict: "allow", reason: "non_prod_read" });
  });

  it("查询生产账号：本会话首次弹「首次使用」卡（不提供完全同意）；已确认或有通行票放行；完全同意不算", () => {
    expect(decide("suduo_mysql_query", { account: mysql("prod", true) })).toEqual({ verdict: "ask", cardKind: "prod_first_use", fullConsentOffered: false });
    expect(decide("suduo_mysql_query", { account: mysql("prod", true), fullConsent: true })).toEqual({ verdict: "ask", cardKind: "prod_first_use", fullConsentOffered: false });
    expect(decide("suduo_mysql_query", { account: mysql("prod"), prodConfirmed: true })).toEqual({ verdict: "allow", reason: "prod_confirmed" });
    expect(decide("suduo_mysql_query", { account: mysql("prod"), ticket: true })).toEqual({ verdict: "allow", reason: "ticket" });
    // 只读档里查生产库照样首次问（评审会话）。
    expect(decide("suduo_mysql_query", { account: mysql("prod"), readonlySession: true })).toEqual({ verdict: "ask", cardKind: "prod_first_use", fullConsentOffered: false });
  });

  it("执行：只读账号拒绝（不弹卡，先于通行票与完全同意）", () => {
    expect(decide("suduo_mysql_execute", { account: mysql("dev", true), ticket: true, fullConsent: true })).toEqual({ verdict: "deny", reason: "read_only_account" });
    expect(decide("suduo_mysql_execute", { account: mysql("prod", true) })).toEqual({ verdict: "deny", reason: "read_only_account" });
  });

  it("写（执行、SSH）：只读档拒绝，先于通行票与完全同意", () => {
    expect(decide("suduo_mysql_execute", { readonlySession: true, ticket: true, fullConsent: true })).toEqual({ verdict: "deny", reason: "readonly_session" });
    expect(decide("suduo_ssh_exec", { account: ssh("prod"), readonlySession: true })).toEqual({ verdict: "deny", reason: "readonly_session" });
  });

  it("非生产写：弹写卡（提供完全同意）；已完全同意或有通行票放行", () => {
    expect(decide("suduo_mysql_execute", { account: mysql("test") })).toEqual({ verdict: "ask", cardKind: "write", fullConsentOffered: true });
    expect(decide("suduo_ssh_exec", { account: ssh("dev") })).toEqual({ verdict: "ask", cardKind: "write", fullConsentOffered: true });
    expect(decide("suduo_mysql_execute", { account: mysql("test"), fullConsent: true })).toEqual({ verdict: "allow", reason: "full_consent" });
    expect(decide("suduo_ssh_exec", { account: ssh("dev"), fullConsent: true })).toEqual({ verdict: "allow", reason: "full_consent" });
    expect(decide("suduo_mysql_execute", { account: mysql("test"), ticket: true })).toEqual({ verdict: "allow", reason: "ticket" });
  });

  it("生产写：每次弹卡、不提供完全同意，完全同意与「本会话已确认」都不覆盖；有这一次的通行票才放行", () => {
    expect(decide("suduo_mysql_execute", { account: mysql("prod"), fullConsent: true, prodConfirmed: true })).toEqual({ verdict: "ask", cardKind: "prod_write", fullConsentOffered: false });
    expect(decide("suduo_ssh_exec", { account: ssh("prod"), fullConsent: true, prodConfirmed: true })).toEqual({ verdict: "ask", cardKind: "prod_write", fullConsentOffered: false });
    expect(decide("suduo_ssh_exec", { account: ssh("prod"), ticket: true })).toEqual({ verdict: "allow", reason: "ticket" });
  });

  it("SSH 命令一律按写，哪怕看起来是只读命令", () => {
    expect(decide("suduo_ssh_exec", { account: ssh("test"), statement: "cat /var/log/app.log" })).toMatchObject({ verdict: "ask", cardKind: "write" });
  });
});
