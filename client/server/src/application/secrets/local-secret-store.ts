import { existsSync, readFileSync, renameSync } from "node:fs";
import { writePrivateJson } from "../../infrastructure/requirements-v2/local-json-store.js";

/**
 * 成员交给 SuDuo 的密钥（ADR-0018 第 2 条，技术设计 D-T7）：存本机数据目录的 `secrets/access.json`，
 * 文件 600、目录 700，暂存文件 + 改名原子写（与需求服务登录凭据同一套写法）。不上传团队服务器、不写日志、
 * 不进诊断；读回接口只给掩码（maskSecret）。明文只在这个文件与注入 SuDuo 启动的进程时出现。
 *
 * ref 的写法：`agent:<id>`（这家 Agent 的 Key）；以后能力层的第三方凭据用 `capability:<id>:<字段>`。
 */
interface SecretFile {
  schemaVersion: 1;
  entries: Record<string, { value: string; updatedAt: number }>;
}

export function agentKeyRef(agentId: string): string {
  return `agent:${agentId}`;
}

/** 只露后 4 位（ADR-0018：界面只显示掩码）；太短的整段遮住。 */
export function maskSecret(value: string): string {
  return value.length <= 8 ? "••••" : `••••${value.slice(-4)}`;
}

/**
 * 每次都读文件（很小）：成员手动删掉 access.json 就回到「用 Agent 自己的」（技术设计第十节的回滚办法），不用重启。
 */
export class LocalSecretStore {
  constructor(
    private readonly filePath: string,
    private readonly now: () => number = Date.now,
    private readonly log: (line: Record<string, unknown>) => void = (line) => console.warn(JSON.stringify(line)),
  ) {}

  get(ref: string): string | null {
    const entry = this.load().entries[ref];
    return entry !== undefined && typeof entry.value === "string" && entry.value !== "" ? entry.value : null;
  }

  /** 掩码（后 4 位）；没有为 null。 */
  masked(ref: string): string | null {
    const value = this.get(ref);
    return value === null ? null : maskSecret(value);
  }

  set(ref: string, value: string): void {
    const current = this.loadForWrite();
    this.write({ ...current, entries: { ...current.entries, [ref]: { value, updatedAt: this.now() } } });
  }

  delete(ref: string): void {
    const current = this.loadForWrite();
    if (current.entries[ref] === undefined) return;
    const entries = { ...current.entries };
    delete entries[ref];
    this.write({ ...current, entries });
  }

  private write(next: SecretFile): void {
    writePrivateJson(this.filePath, next);
  }

  /** 读不了（文件坏了）时当作空：只记一行不带内容的日志，Agent 退回用自己的登录。 */
  private load(): SecretFile {
    try {
      return normalize(readSecretFile(this.filePath));
    } catch {
      this.log({ event: "secrets.unreadable" });
      return { schemaVersion: 1, entries: {} };
    }
  }

  /**
   * 写之前：文件坏了就先挪到一边（`access.json.unreadable-<时间>`）再从空的开始，不覆盖读不懂的字节——
   * 里面可能还有成员别的 Key，留着人能自己找回（ADR-0004：不可逆的字节损失是红线）。
   */
  private loadForWrite(): SecretFile {
    try {
      return normalize(readSecretFile(this.filePath));
    } catch {
      if (existsSync(this.filePath)) {
        renameSync(this.filePath, `${this.filePath}.unreadable-${String(this.now())}`);
        this.log({ event: "secrets.unreadable_moved_aside" });
      }
      return { schemaVersion: 1, entries: {} };
    }
  }
}

function normalize(raw: Partial<SecretFile> | null): SecretFile {
  const entries: SecretFile["entries"] = {};
  const source = raw?.entries;
  if (source !== null && typeof source === "object") {
    for (const [ref, entry] of Object.entries(source)) {
      if (entry !== null && typeof entry === "object" && typeof entry.value === "string" && entry.value !== "") {
        entries[ref] = { value: entry.value, updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : 0 };
      }
    }
  }
  return { schemaVersion: 1, entries };
}

/**
 * 读文件（没有为 null，读不懂抛错）。不顺手改权限：每次建线程、开回合都会读，Windows 上改 ACL 要起一个进程；
 * 权限在写的时候（writePrivateJson）已经设好。
 */
function readSecretFile(filePath: string): Partial<SecretFile> | null {
  if (!existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, "utf8")) as Partial<SecretFile>;
}
