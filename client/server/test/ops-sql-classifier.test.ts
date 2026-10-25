import { describe, expect, it } from "vitest";
import { classifySql, countSqlStatements } from "../src/application/ops/sql-classifier.js";

/** 读语句判定（团队运维账号 D4、R8；技术设计 K19）。 */
describe("classifySql", () => {
  it("SELECT / SHOW / DESCRIBE / DESC / EXPLAIN / WITH / TABLE / VALUES 开头算读，大小写不论", () => {
    for (const sql of [
      "SELECT 1",
      "select count(*) from orders where status = 'failed'",
      "SHOW TABLES",
      "show create table orders",
      "DESCRIBE orders",
      "desc orders",
      "EXPLAIN SELECT * FROM orders",
      "WITH t AS (SELECT 1 AS x) SELECT x FROM t",
      "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 3) SELECT * FROM r",
      "TABLE orders",
      "VALUES ROW(1, 2), ROW(3, 4)",
      "(SELECT 1) UNION (SELECT 2)",
    ]) {
      expect(classifySql(sql), sql).toMatchObject({ verdict: "read", statementCount: 1 });
    }
  });

  it("其余首个关键字一律算写", () => {
    for (const [sql, keyword] of [
      ["UPDATE orders SET status = 'paid'", "UPDATE"],
      ["delete from orders", "DELETE"],
      ["INSERT INTO t VALUES (1)", "INSERT"],
      ["REPLACE INTO t VALUES (1)", "REPLACE"],
      ["CREATE TABLE t (id int)", "CREATE"],
      ["DROP TABLE t", "DROP"],
      ["SET @x = 1", "SET"],
      ["CALL p()", "CALL"],
      ["DO SLEEP(1)", "DO"],
      ["HANDLER t OPEN", "HANDLER"],
      ["LOCK TABLES t READ", "LOCK"],
    ] as const) {
      expect(classifySql(sql), sql).toMatchObject({ verdict: "write", keyword, reason: "keyword" });
    }
  });

  it("注释去掉：-- 、#、/* */ 与优化器提示 /*+ */；`--` 后面不跟空白不是注释", () => {
    expect(classifySql("-- 先看看\nSELECT 1")).toMatchObject({ verdict: "read", keyword: "SELECT" });
    expect(classifySql("# note\nSELECT 1")).toMatchObject({ verdict: "read" });
    expect(classifySql("/* 统计 */ SELECT /*+ MAX_EXECUTION_TIME(1000) */ 1")).toMatchObject({ verdict: "read" });
    expect(classifySql("SELECT 1--1")).toMatchObject({ verdict: "read", statementCount: 1 });
    expect(classifySql("SELECT 1 -- ; DROP TABLE t")).toMatchObject({ verdict: "read", statementCount: 1 });
    expect(classifySql("/* SELECT */ DELETE FROM t")).toMatchObject({ verdict: "write", keyword: "DELETE" });
  });

  it("/*! … */ 可执行注释视为不可判定，按写", () => {
    expect(classifySql("SELECT 1 /*!50000 , (SELECT 1 FROM t FOR UPDATE) */")).toMatchObject({ verdict: "write", reason: "executable_comment" });
    expect(classifySql("/*!40101 SET NAMES utf8 */")).toMatchObject({ verdict: "write", reason: "executable_comment" });
  });

  it("只允许一条语句：结尾分号可有；多条算 multiple；字符串、反引号与注释里的分号不算", () => {
    expect(classifySql("SELECT 1;")).toMatchObject({ verdict: "read", statementCount: 1 });
    expect(classifySql("SELECT 1; ;  ")).toMatchObject({ verdict: "read", statementCount: 1 });
    expect(classifySql("SELECT 1; DELETE FROM t")).toMatchObject({ verdict: "multiple", statementCount: 2 });
    expect(classifySql("SELECT 1; SELECT 2")).toMatchObject({ verdict: "multiple" });
    expect(classifySql("SELECT 'a;b', \"c;d\", `e;f` FROM t")).toMatchObject({ verdict: "read", statementCount: 1 });
    expect(classifySql("SELECT 'it''s; fine', 'back\\';slash'")).toMatchObject({ verdict: "read", statementCount: 1 });
    expect(classifySql("SELECT 1 /* ; */")).toMatchObject({ verdict: "read", statementCount: 1 });
    expect(countSqlStatements("UPDATE t SET a = 1; UPDATE t SET b = 2;")).toBe(2);
  });

  it("空语句、引号或注释没闭合", () => {
    expect(classifySql("   ")).toMatchObject({ verdict: "empty", statementCount: 0 });
    expect(classifySql("-- only a comment\n;")).toMatchObject({ verdict: "empty" });
    expect(classifySql("SELECT 'abc")).toMatchObject({ verdict: "unterminated" });
    expect(classifySql("SELECT 1 /* never closed")).toMatchObject({ verdict: "unterminated" });
    expect(countSqlStatements("SELECT `x")).toBeNull();
  });

  it("INTO OUTFILE / INTO DUMPFILE 一律算写", () => {
    expect(classifySql("SELECT * FROM orders INTO OUTFILE '/tmp/o.csv'")).toMatchObject({ verdict: "write", reason: "into_outfile" });
    expect(classifySql("select x into dumpfile '/tmp/x' from t")).toMatchObject({ verdict: "write", reason: "into_outfile" });
    expect(classifySql("TABLE t INTO OUTFILE '/tmp/t'")).toMatchObject({ verdict: "write", reason: "into_outfile" });
    // 字符串里的 into outfile 不算。
    expect(classifySql("SELECT 'into outfile' AS x")).toMatchObject({ verdict: "read" });
    // 存到变量不是写文件。
    expect(classifySql("SELECT count(*) INTO @n FROM t")).toMatchObject({ verdict: "read" });
  });

  it("WITH 开头、顶层有 INSERT / UPDATE / DELETE / REPLACE 算写；FOR UPDATE、同名函数与子查询里的不算", () => {
    expect(classifySql("WITH t AS (SELECT id FROM a) UPDATE b JOIN t ON b.id = t.id SET b.x = 1")).toMatchObject({ verdict: "write", reason: "with_dml" });
    expect(classifySql("WITH t AS (SELECT id FROM a) DELETE b FROM b JOIN t USING (id)")).toMatchObject({ verdict: "write", reason: "with_dml" });
    expect(classifySql("WITH t AS (SELECT 1 AS id) SELECT * FROM t FOR UPDATE")).toMatchObject({ verdict: "read" });
    expect(classifySql("WITH t AS (SELECT 'a' AS s) SELECT REPLACE(s, 'a', 'b'), INSERT(s, 1, 1, 'z') FROM t")).toMatchObject({ verdict: "read" });
    expect(classifySql("WITH t AS (SELECT `update` FROM a) SELECT * FROM t")).toMatchObject({ verdict: "read" });
  });

  it("EXPLAIN ANALYZE 解释写语句（会真的执行）算写；只看计划的 EXPLAIN 不算", () => {
    expect(classifySql("EXPLAIN ANALYZE DELETE a FROM a JOIN b USING (id)")).toMatchObject({ verdict: "write", reason: "explain_analyze" });
    expect(classifySql("EXPLAIN ANALYZE SELECT * FROM t")).toMatchObject({ verdict: "read" });
    expect(classifySql("EXPLAIN UPDATE t SET a = 1")).toMatchObject({ verdict: "read" });
    expect(classifySql("EXPLAIN FORMAT=JSON SELECT 1")).toMatchObject({ verdict: "read" });
  });

  it("`--` 后面只认 ASCII 空白与控制字符（复核高 1）：U+00A0、U+3000 之后的内容不是注释，INTO OUTFILE 照样判写", () => {
    const derived = "SELECT * FROM (SELECT 1 AS `\u3000`) d WHERE 1";
    expect(classifySql(`${derived} --\u3000 INTO OUTFILE '/tmp/e.txt'`)).toMatchObject({ verdict: "write", reason: "into_outfile" });
    expect(classifySql(`SELECT * FROM (SELECT 1 AS \`\u00a0\`) d WHERE 1 --\u00a0 INTO OUTFILE '/tmp/c.txt'`)).toMatchObject({ verdict: "write" });
    // 非 ASCII 空白也不当语句之间的空白：不会把后面的内容吞进注释或切错。
    expect(classifySql("SELECT\u00a01")).toMatchObject({ verdict: "read" });
  });

  it("行注释在换行、回车、NUL 处结束（与 MySQL 一致或更保守）：后面的写照样看得到", () => {
    expect(classifySql("SELECT 1 # c\r INTO OUTFILE '/tmp/f.txt'")).toMatchObject({ verdict: "write" });
    expect(classifySql("SELECT 1 -- c\r INTO OUTFILE '/tmp/g.txt'")).toMatchObject({ verdict: "write" });
    expect(classifySql("SELECT 1 #\u0000 INTO OUTFILE '/tmp/a.txt'")).toMatchObject({ verdict: "write" });
    expect(classifySql("WITH x AS (SELECT 1) #\u0000 UPDATE t SET v = 'pwned' WHERE id = 1")).toMatchObject({ verdict: "write", reason: "with_dml" });
  });

  it("兜底：去掉字符串后原文（含注释）出现 OUTFILE / DUMPFILE 就判写；字符串按转义 / 不转义两种规则各查一次", () => {
    expect(classifySql("SELECT 1 -- INTO OUTFILE '/tmp/x'")).toMatchObject({ verdict: "write", reason: "into_outfile" });
    expect(classifySql("SELECT 1 /* dumpfile */")).toMatchObject({ verdict: "write", reason: "into_outfile" });
    // ANSI_QUOTES / NO_BACKSLASH_ESCAPES 下 `"a\"` 在反斜杠处就结束：服务器看到的是 INTO OUTFILE。
    expect(classifySql(`SELECT "a\\" INTO OUTFILE '/tmp/x' -- "`)).toMatchObject({ verdict: "write", reason: "into_outfile" });
    expect(classifySql(`SELECT 'a\\' INTO OUTFILE '/tmp/x' -- '`)).toMatchObject({ verdict: "write", reason: "into_outfile" });
    // 只在字符串里提到不算。
    expect(classifySql("SELECT 'outfile', \"dumpfile\" AS x")).toMatchObject({ verdict: "read" });
    expect(classifySql("SELECT outfile_count FROM stats")).toMatchObject({ verdict: "read" });
  });

  it("MariaDB 的可执行注释 /*M! … */ 同样按写（复核中 2）", () => {
    expect(classifySql("SELECT 1 /*M! , 2 */")).toMatchObject({ verdict: "write", reason: "executable_comment" });
    expect(classifySql("/*M!100100 SET @x = 1 */")).toMatchObject({ verdict: "write", reason: "executable_comment" });
    // 普通注释里的 M 不算。
    expect(classifySql("SELECT 1 /*M note */")).toMatchObject({ verdict: "read" });
  });

  it("变量、数字、中文标识符不当关键字", () => {
    expect(classifySql("SELECT @@session.max_execution_time, @delete, 1e3 FROM 订单")).toMatchObject({ verdict: "read" });
  });
});
