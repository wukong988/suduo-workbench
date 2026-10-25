/**
 * MySQL 读语句判定（团队运维账号 D4、R8；技术设计 K19）：判定为读的才走 `suduo_mysql_query`，并且在只读事务里执行兜底。
 *
 * 规则：
 * - 去掉注释（`-- `、`#`、`/* *\/`；`/*+ … *\/` 优化器提示也当注释）；**`/*! … *\/` 可执行注释视为不可判定 → 按写**；
 * - 按字符串（`'…'`、`"…"`）与反引号标识符切分后只允许一条语句（结尾分号可有）；
 * - 首个关键字（跳过开头的括号）为 SELECT、SHOW、DESCRIBE、DESC、EXPLAIN、WITH、TABLE、VALUES 才算读；
 * - 任何位置出现 `INTO OUTFILE` / `INTO DUMPFILE` → 写；
 * - WITH 开头的语句在顶层（括号外）出现 INSERT / UPDATE / DELETE / REPLACE → 写（`FOR UPDATE` 与同名函数 `REPLACE(…)`、`INSERT(…)` 除外）；
 * - EXPLAIN / DESCRIBE 带 ANALYZE 而解释的是写语句（`EXPLAIN ANALYZE DELETE …` 会真的执行）→ 写。
 *
 * 判定错了顶多被只读事务挡住或被拒（技术设计 K19），所以这里宁可多判写。字符串里的反斜杠按转义处理（默认 sql_mode）；
 * 服务器开了 NO_BACKSLASH_ESCAPES 时切分可能与服务器不同，由「驱动关闭多语句」与只读事务兜底。
 */

export type SqlVerdict =
  /** 一条读语句。 */
  | "read"
  /** 写或不可判定。 */
  | "write"
  /** 没有语句（只有空白、注释、分号）。 */
  | "empty"
  /** 不止一条语句。 */
  | "multiple"
  /** 引号或注释没有闭合。 */
  | "unterminated";

export interface SqlClassification {
  verdict: SqlVerdict;
  /** 首个关键字（大写）；没有为 null。 */
  keyword: string | null;
  /** 判为写的原因（verdict 为 write 时有）。 */
  reason?: "keyword" | "into_outfile" | "with_dml" | "explain_analyze" | "executable_comment";
  /** 切出来的非空语句条数。 */
  statementCount: number;
}

const READ_KEYWORDS = new Set(["SELECT", "SHOW", "DESCRIBE", "DESC", "EXPLAIN", "WITH", "TABLE", "VALUES"]);
const DML_KEYWORDS = new Set(["INSERT", "UPDATE", "DELETE", "REPLACE"]);

type Token = { type: "word"; upper: string } | { type: "punct"; value: string } | { type: "literal" };

interface ScanResult {
  statements: Token[][];
  executableComment: boolean;
  unterminated: boolean;
}

export function classifySql(sql: string): SqlClassification {
  const scan = scanSql(sql);
  const statementCount = scan.statements.length;
  if (scan.unterminated) return { verdict: "unterminated", keyword: firstKeyword(scan.statements[0] ?? []), statementCount };
  const tokens = scan.statements[0] ?? [];
  const keyword = firstKeyword(tokens);
  // 可执行注释先于「空」判断：只有一段 /*! … */ 的语句服务器照样会执行。
  if (scan.executableComment) return { verdict: "write", keyword, reason: "executable_comment", statementCount };
  if (statementCount === 0) return { verdict: "empty", keyword: null, statementCount };
  if (statementCount > 1) return { verdict: "multiple", keyword, statementCount };
  if (keyword === null || !READ_KEYWORDS.has(keyword)) return { verdict: "write", keyword, reason: "keyword", statementCount };
  if (hasIntoFile(tokens)) return { verdict: "write", keyword, reason: "into_outfile", statementCount };
  if (keyword === "WITH" && hasTopLevelDml(tokens)) return { verdict: "write", keyword, reason: "with_dml", statementCount };
  if ((keyword === "EXPLAIN" || keyword === "DESCRIBE" || keyword === "DESC") && explainAnalyzesWrite(tokens)) {
    return { verdict: "write", keyword, reason: "explain_analyze", statementCount };
  }
  return { verdict: "read", keyword, statementCount };
}

/** 切出来有几条非空语句（MySQL 执行工具据此把「多语句」的报错说清楚）。引号、注释没闭合时为 null。 */
export function countSqlStatements(sql: string): number | null {
  const scan = scanSql(sql);
  return scan.unterminated ? null : scan.statements.length;
}

function firstKeyword(tokens: readonly Token[]): string | null {
  for (const token of tokens) {
    if (token.type === "punct" && token.value === "(") continue;
    return token.type === "word" ? token.upper : null;
  }
  return null;
}

function hasIntoFile(tokens: readonly Token[]): boolean {
  for (let index = 0; index < tokens.length - 1; index += 1) {
    const token = tokens[index]!;
    const next = tokens[index + 1]!;
    if (token.type === "word" && token.upper === "INTO" && next.type === "word" && (next.upper === "OUTFILE" || next.upper === "DUMPFILE")) return true;
  }
  return false;
}

/** 括号外的 INSERT / UPDATE / DELETE / REPLACE（不算 `FOR UPDATE`、函数 `REPLACE(`、`INSERT(`）。 */
function hasTopLevelDml(tokens: readonly Token[]): boolean {
  let depth = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.type === "punct") {
      if (token.value === "(") depth += 1;
      else if (token.value === ")") depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0 || token.type !== "word" || !DML_KEYWORDS.has(token.upper)) continue;
    const previous = tokens[index - 1];
    const next = tokens[index + 1];
    if (previous?.type === "word" && previous.upper === "FOR") continue;
    if (next?.type === "punct" && next.value === "(") continue;
    // `ON DUPLICATE KEY UPDATE` 只出现在 INSERT 里，INSERT 已经判写；`LOW_PRIORITY` 之类的修饰跟在 DML 后面，不影响。
    return true;
  }
  return false;
}

/** `EXPLAIN ANALYZE <写语句>` 会真的执行（MySQL 8.0.18+ 支持多表 UPDATE / DELETE）：带 ANALYZE 且解释的是 DML → 写。 */
function explainAnalyzesWrite(tokens: readonly Token[]): boolean {
  const analyze = tokens.findIndex((token) => token.type === "word" && token.upper === "ANALYZE");
  if (analyze < 0) return false;
  return hasTopLevelDml(tokens.slice(analyze + 1));
}

const WORD_START = /[\p{L}_$]/u;
const WORD_PART = /[\p{L}\p{N}_$]/u;
const DIGIT = /[0-9]/u;

/** 词法扫描：跳过字符串、反引号标识符与注释，按分号切成语句。 */
function scanSql(sql: string): ScanResult {
  const statements: Token[][] = [];
  let current: Token[] = [];
  let executableComment = false;
  let unterminated = false;
  const length = sql.length;
  let index = 0;
  const flush = () => {
    if (current.length > 0) statements.push(current);
    current = [];
  };
  while (index < length) {
    const char = sql[index]!;
    const next = sql[index + 1];
    if (/\s/u.test(char)) {
      index += 1;
      continue;
    }
    if (char === "#") {
      index = endOfLine(sql, index);
      continue;
    }
    // `--` 后面要跟空白或控制字符（或在结尾）才是注释；`1--1` 是 1 减负 1。
    if (char === "-" && next === "-" && (index + 2 >= length || isSpaceOrControl(sql[index + 2]!))) {
      index = endOfLine(sql, index);
      continue;
    }
    if (char === "/" && next === "*") {
      if (sql[index + 2] === "!") executableComment = true;
      const close = sql.indexOf("*/", index + 2);
      if (close < 0) {
        unterminated = true;
        break;
      }
      index = close + 2;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      const end = endOfQuoted(sql, index, char);
      if (end < 0) {
        unterminated = true;
        break;
      }
      current.push({ type: "literal" });
      index = end;
      continue;
    }
    if (char === ";") {
      flush();
      index += 1;
      continue;
    }
    if (WORD_START.test(char)) {
      let end = index + 1;
      while (end < length && WORD_PART.test(sql[end]!)) end += 1;
      current.push({ type: "word", upper: sql.slice(index, end).toUpperCase() });
      index = end;
      continue;
    }
    if (DIGIT.test(char)) {
      let end = index + 1;
      while (end < length && WORD_PART.test(sql[end]!)) end += 1;
      current.push({ type: "literal" });
      index = end;
      continue;
    }
    if (char === "@") {
      // 用户变量与系统变量（@x、@@session.x）：当作字面量，不当关键字。
      let end = index + 1;
      while (end < length && (WORD_PART.test(sql[end]!) || sql[end] === "@" || sql[end] === ".")) end += 1;
      current.push({ type: "literal" });
      index = end;
      continue;
    }
    current.push({ type: "punct", value: char });
    index += 1;
  }
  flush();
  return { statements, executableComment, unterminated };
}

/** 空白或控制字符（`-- ` 注释要求后面跟它们）。 */
function isSpaceOrControl(char: string): boolean {
  return char.charCodeAt(0) <= 0x20 || /\s/u.test(char);
}

function endOfLine(sql: string, from: number): number {
  const newline = sql.indexOf("\n", from);
  return newline < 0 ? sql.length : newline + 1;
}

/** 引号结束之后的位置；没闭合为 -1。反引号里只认两个反引号转义；字符串里认反斜杠与重复引号。 */
function endOfQuoted(sql: string, start: number, quote: string): number {
  let index = start + 1;
  while (index < sql.length) {
    const char = sql[index]!;
    if (char === "\\" && quote !== "`") {
      index += 2;
      continue;
    }
    if (char === quote) {
      if (sql[index + 1] === quote) {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }
  return -1;
}
