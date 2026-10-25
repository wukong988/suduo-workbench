import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import type { OpsSecret } from "@suduo/cloud-contracts";

/**
 * 运维凭据的加密保管（技术设计 K12，ADR-0025 决策 2）：AES-256-GCM。
 *
 * - 加密密钥：配了 `REQUIREMENTS_OPS_SECRET_KEY`（base64 的 32 字节）就用它；没配时用 HKDF-SHA256 从 `REQUIREMENTS_AUTH_SECRET`
 *   派生（info `suduo-ops-secrets-v1`）。密钥在部署配置里，不在数据库里，也不进备份包。
 * - 密文格式 `v1.<密钥指纹>.<iv>.<tag>.<密文>`（base64url），附加数据绑定账号 id（密文挪到别的账号上解不开）。
 * - **解密按指纹选密钥**：专用密钥与派生密钥都认得。之后再配上专用密钥，用派生密钥加密的旧密码照样读得出；
 *   下次改写这个账号时用当前加密密钥重加密（见 `needsReencryption`）。指纹都对不上（例如换了登录密钥又没配专用密钥）→ 读不出，
 *   由调用方报 409 `OPS_SECRET_UNREADABLE`，管理员重新填写密码。
 */

const FORMAT_VERSION = "v1";
const DERIVATION_INFO = "suduo-ops-secrets-v1";
const FINGERPRINT_LABEL = "suduo-ops-key-fingerprint-v1:";
const IV_BYTES = 12;
const TAG_BYTES = 16;
export const OPS_SECRET_KEY_BYTES = 32;

export type OpsSecretKeySource = "dedicated" | "derived";

interface KeyEntry {
  fingerprint: string;
  key: Buffer;
  source: OpsSecretKeySource;
}

/** 密文读不出来的原因：服务器的密钥换了（指纹不认得）/ 密文损坏（校验不通过、格式不对）。 */
export type OpsSecretUnreadableReason = "key_changed" | "corrupted";

export class OpsSecretUnreadableError extends Error {
  constructor(readonly reason: OpsSecretUnreadableReason, options?: ErrorOptions) {
    super(reason === "key_changed" ? "The server's encryption key has changed" : "The stored secret is damaged", options);
    this.name = "OpsSecretUnreadableError";
  }
}

export class OpsSecretBox {
  private readonly current: KeyEntry;
  private readonly keys: ReadonlyMap<string, KeyEntry>;

  /** `dedicatedKey` 为 32 字节（配置已校验）；没配时为 undefined。 */
  constructor(input: { authSecret: string; dedicatedKey?: Buffer | undefined }) {
    const derived = entry(deriveOpsKey(input.authSecret), "derived");
    const dedicated = input.dedicatedKey === undefined ? null : entry(input.dedicatedKey, "dedicated");
    this.current = dedicated ?? derived;
    const keys = new Map<string, KeyEntry>([[derived.fingerprint, derived]]);
    if (dedicated !== null) keys.set(dedicated.fingerprint, dedicated);
    this.keys = keys;
  }

  /** 当前加密用的密钥来源与指纹（不含密钥本身）。 */
  get currentKey(): { fingerprint: string; source: OpsSecretKeySource } {
    return { fingerprint: this.current.fingerprint, source: this.current.source };
  }

  encrypt(secret: OpsSecret, accountId: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.current.key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(associatedData(accountId));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(secret), "utf8"), cipher.final()]);
    return [FORMAT_VERSION, this.current.fingerprint, base64url(iv), base64url(cipher.getAuthTag()), base64url(ciphertext)].join(".");
  }

  /** 读得出来就返回明文；读不出来抛 `OpsSecretUnreadableError`。 */
  decrypt(stored: string, accountId: string): OpsSecret {
    const parts = parse(stored);
    if (parts === null) throw new OpsSecretUnreadableError("corrupted");
    const key = this.keys.get(parts.fingerprint);
    if (key === undefined) throw new OpsSecretUnreadableError("key_changed");
    try {
      const decipher = createDecipheriv("aes-256-gcm", key.key, parts.iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(associatedData(accountId));
      decipher.setAuthTag(parts.tag);
      const plaintext = Buffer.concat([decipher.update(parts.ciphertext), decipher.final()]).toString("utf8");
      return JSON.parse(plaintext) as OpsSecret;
    } catch (error) {
      throw new OpsSecretUnreadableError("corrupted", { cause: error });
    }
  }

  /** 密文里的密钥指纹：是当前加密密钥（current）、还认得的旧密钥（legacy），还是不认得了（unknown）。 */
  fingerprintState(fingerprint: string): "current" | "legacy" | "unknown" {
    if (fingerprint === this.current.fingerprint) return "current";
    return this.keys.has(fingerprint) ? "legacy" : "unknown";
  }

  /** 这份密文用的密钥服务器还认得（只看指纹，不解密）。 */
  canRead(stored: string): boolean {
    const parts = parse(stored);
    return parts !== null && this.keys.has(parts.fingerprint);
  }

  /** 这份密文不是用当前加密密钥加密的（下次改写账号时重加密）。 */
  needsReencryption(stored: string): boolean {
    return parse(stored)?.fingerprint !== this.current.fingerprint;
  }
}

/** HKDF-SHA256(REQUIREMENTS_AUTH_SECRET, info = suduo-ops-secrets-v1) → 32 字节。 */
export function deriveOpsKey(authSecret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(authSecret, "utf8"), Buffer.alloc(0), DERIVATION_INFO, OPS_SECRET_KEY_BYTES));
}

/** 密钥指纹：8 个 base64url 字符（48 位），只用来挑密钥，推不出密钥本身。 */
export function opsKeyFingerprint(key: Buffer): string {
  return createHash("sha256").update(FINGERPRINT_LABEL).update(key).digest("base64url").slice(0, 8);
}

function entry(key: Buffer, source: OpsSecretKeySource): KeyEntry {
  return { fingerprint: opsKeyFingerprint(key), key, source };
}

function associatedData(accountId: string): Buffer {
  return Buffer.from(`suduo-ops-account:${accountId}`, "utf8");
}

function parse(stored: string): { fingerprint: string; iv: Buffer; tag: Buffer; ciphertext: Buffer } | null {
  const parts = stored.split(".");
  if (parts.length !== 5 || parts[0] !== FORMAT_VERSION) return null;
  const [, fingerprint, iv, tag, ciphertext] = parts as [string, string, string, string, string];
  if (!/^[A-Za-z0-9_-]{8}$/u.test(fingerprint)) return null;
  const decoded = { fingerprint, iv: Buffer.from(iv, "base64url"), tag: Buffer.from(tag, "base64url"), ciphertext: Buffer.from(ciphertext, "base64url") };
  if (decoded.iv.length !== IV_BYTES || decoded.tag.length !== TAG_BYTES) return null;
  return decoded;
}

function base64url(value: Buffer): string {
  return value.toString("base64url");
}
