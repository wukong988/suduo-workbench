import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import type { ProxyFetch } from "../../infrastructure/http/proxy-fetch.js";

/**
 * 自实现网页推送协议（不引入 web-push 包，规避 MPL-2.0 授权）：
 * - VAPID（RFC 8292）：P-256 密钥对 + ES256 JWT（IEEE P1363 签名），`Authorization: vapid t=..., k=...`；
 * - 内容加密（RFC 8291 / RFC 8188）：ECDH P-256 + HKDF-SHA256 + AES-128-GCM 单记录 `aes128gcm`。
 */

export const DEFAULT_VAPID_SUBJECT = "mailto:noreply@suduo.dev";
export const DEFAULT_VAPID_TTL_SECONDS = 12 * 3600;
export const DEFAULT_PUSH_TTL_SECONDS = 3600;
export const DEFAULT_RECORD_SIZE = 4096;
const DEFAULT_PUSH_TIMEOUT_MS = 15_000;

const WEBPUSH_INFO_PREFIX = Buffer.from("WebPush: info\0", "ascii");
const CEK_INFO = Buffer.from("Content-Encoding: aes128gcm\0", "ascii");
const NONCE_INFO = Buffer.from("Content-Encoding: nonce\0", "ascii");

export type WebPushUrgency = "very-low" | "low" | "normal" | "high";

export interface VapidKeyPair {
  /** 未压缩 P-256 公钥（65 字节，0x04 || X || Y），base64url 编码。 */
  publicKey: string;
  /** 原始 P-256 私钥标量（32 字节），base64url 编码。 */
  privateKey: string;
}

export interface EncryptAes128GcmInput {
  plaintext: string | Uint8Array | Buffer;
  /** 订阅者未压缩 P-256 公钥（65 字节；base64url 字符串或字节数组）。 */
  uaPublicKey: string | Uint8Array;
  /** 订阅者认证密钥（16 字节；base64url 字符串或字节数组）。 */
  authSecret: string | Uint8Array;
  /** 可选固定 16 字节盐（仅测试向量用；生产自动随机生成）。 */
  salt?: Uint8Array;
  /** 可选固定 32 字节临时私钥（仅测试向量用；生产每次随机生成）。 */
  asPrivateKey?: Uint8Array;
  /** RFC 8188 记录大小（默认 4096）。 */
  recordSize?: number;
}

export interface EncryptAes128GcmResult {
  /** 完整 aes128gcm 载荷（86 字节头 + 密文含 16 字节 auth tag）。 */
  body: Buffer;
  /** 仅密文部分（含 16 字节 auth tag，不含 86 字节头）。 */
  ciphertext: Buffer;
  salt: Buffer;
  asPublicKey: Buffer;
  ecdhSecret: Buffer;
  prkKey: Buffer;
  ikm: Buffer;
  prk: Buffer;
  cek: Buffer;
  nonce: Buffer;
}

/** 生成一对新的 VAPID P-256 密钥（base64url，无填充）。 */
export function generateVapidKeys(): VapidKeyPair {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const publicKey = ecdh.getPublicKey();
  const privateKey = padScalar32(ecdh.getPrivateKey());
  return {
    publicKey: publicKey.toString("base64url"),
    privateKey: privateKey.toString("base64url"),
  };
}

/** 校验未压缩 P-256 公钥（65 字节且首字节 0x04）。 */
export function isValidUncompressedP256PublicKey(base64url: string): boolean {
  try {
    const buf = decodeBase64UrlStrict(base64url);
    return buf.length === 65 && buf[0] === 0x04;
  } catch {
    return false;
  }
}

/** 校验 16 字节认证密钥（base64url）。 */
export function isValidAuthSecret(base64url: string): boolean {
  try {
    const buf = decodeBase64UrlStrict(base64url);
    return buf.length === 16;
  } catch {
    return false;
  }
}

/** 生成 VAPID ES256 JWT（RFC 8292）。 */
export function createVapidJwt(input: {
  endpoint: string;
  vapid: VapidKeyPair;
  subject?: string;
  ttlSeconds?: number;
  nowMs?: number;
}): string {
  const aud = new URL(input.endpoint).origin;
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const exp = nowSec + (input.ttlSeconds ?? DEFAULT_VAPID_TTL_SECONDS);
  const sub = input.subject ?? DEFAULT_VAPID_SUBJECT;

  const headerB64 = Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8").toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify({ aud, exp, sub }), "utf8").toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;

  const privateKey = vapidPrivateKeyObject(input.vapid);
  const signature = sign("sha256", Buffer.from(signingInput, "ascii"), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${signature.toString("base64url")}`;
}

/** 构造 RFC 8292 `Authorization` 请求头：`vapid t=<jwt>, k=<publicKey>`。 */
export function buildVapidAuthorizationHeader(input: {
  endpoint: string;
  vapid: VapidKeyPair;
  subject?: string;
  ttlSeconds?: number;
  nowMs?: number;
}): string {
  const token = createVapidJwt(input);
  return `vapid t=${token}, k=${input.vapid.publicKey}`;
}

/** 用 VAPID 公钥验签 ES256 JWT，成功返回解析后的 header 与 payload，失败返回 null。 */
export function verifyVapidJwt(
  token: string,
  publicKeyBase64Url: string,
): { header: Record<string, unknown>; payload: Record<string, unknown> } | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  try {
    const publicKey = p256PublicKeyObject(decodeBase64UrlStrict(publicKeyBase64Url));
    const sig = decodeBase64UrlStrict(sigB64);
    const ok = verify(
      "sha256",
      Buffer.from(`${headerB64}.${payloadB64}`, "ascii"),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      sig,
    );
    if (!ok) return null;
    const header = JSON.parse(decodeBase64UrlStrict(headerB64).toString("utf8")) as unknown;
    const payload = JSON.parse(decodeBase64UrlStrict(payloadB64).toString("utf8")) as unknown;
    if (!isPlainObject(header) || !isPlainObject(payload)) return null;
    return { header, payload };
  } catch {
    return null;
  }
}

/** 按 RFC 8291 / RFC 8188 加密单记录 `aes128gcm` 内容体。 */
export function encryptAes128Gcm(input: EncryptAes128GcmInput): EncryptAes128GcmResult {
  const uaPublic = toBytes(input.uaPublicKey);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error("uaPublicKey must be a 65-byte uncompressed P-256 public key");
  }
  const authSecret = toBytes(input.authSecret);
  if (authSecret.length !== 16) {
    throw new Error("authSecret must be 16 bytes");
  }
  const salt = input.salt === undefined ? randomBytes(16) : Buffer.from(input.salt);
  if (salt.length !== 16) {
    throw new Error("salt must be 16 bytes");
  }

  const ecdh = createECDH("prime256v1");
  if (input.asPrivateKey !== undefined) {
    ecdh.setPrivateKey(Buffer.from(input.asPrivateKey));
  } else {
    ecdh.generateKeys();
  }
  const asPublicKey = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);

  // RFC 8291 §3.3:
  // PRK_key = HMAC-SHA-256(auth_secret, ecdh_secret)
  // key_info = "WebPush: info" || 0x00 || ua_public || as_public
  // IKM = HKDF-Expand(PRK_key, key_info, 32)
  const prkKey = hmacSha256(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([WEBPUSH_INFO_PREFIX, uaPublic, asPublicKey]);
  const ikm = hkdfExpandSingleBlock(prkKey, keyInfo, 32);

  // RFC 8291 §3.4:
  // PRK = HMAC-SHA-256(salt, IKM)
  // CEK = HKDF-Expand(PRK, "Content-Encoding: aes128gcm\0", 16)
  // NONCE = HKDF-Expand(PRK, "Content-Encoding: nonce\0", 12)
  const prk = hmacSha256(salt, ikm);
  const cek = hkdfExpandSingleBlock(prk, CEK_INFO, 16);
  const nonce = hkdfExpandSingleBlock(prk, NONCE_INFO, 12);

  const plaintextBuf =
    typeof input.plaintext === "string"
      ? Buffer.from(input.plaintext, "utf8")
      : Buffer.from(input.plaintext);
  // RFC 8188 §2: 最后一条记录以 0x02 结尾。
  const padded = Buffer.concat([plaintextBuf, Buffer.from([0x02])]);
  const rs = input.recordSize ?? DEFAULT_RECORD_SIZE;
  if (rs < 18 || padded.length + 16 > rs) {
    throw new Error("plaintext exceeds single aes128gcm record size");
  }

  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  // RFC 8188 §2.1 header: salt (16) || rs (4 BE) || idlen (1) || keyid (65)
  const header = Buffer.alloc(16 + 4 + 1 + asPublicKey.length);
  salt.copy(header, 0);
  header.writeUInt32BE(rs, 16);
  header.writeUInt8(asPublicKey.length, 20);
  asPublicKey.copy(header, 21);

  return {
    body: Buffer.concat([header, ciphertext]),
    ciphertext,
    salt,
    asPublicKey,
    ecdhSecret,
    prkKey,
    ikm,
    prk,
    cek,
    nonce,
  };
}

/** 按 RFC 8291 / RFC 8188 解密单记录 `aes128gcm` 内容体（测试与端到端验密用）。 */
export function decryptAes128Gcm(input: {
  body: Uint8Array | Buffer;
  uaPrivateKey: string | Uint8Array;
  authSecret: string | Uint8Array;
}): Buffer {
  const buf = Buffer.from(input.body);
  if (buf.length < 21 + 65 + 17) {
    throw new Error("aes128gcm body is too short");
  }
  const salt = buf.subarray(0, 16);
  const idlen = buf.readUInt8(20);
  if (idlen !== 65 || buf.length < 21 + idlen + 17) {
    throw new Error("invalid aes128gcm header");
  }
  const asPublic = buf.subarray(21, 21 + idlen);
  const ciphertext = buf.subarray(21 + idlen);

  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(toBytes(input.uaPrivateKey));
  const uaPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(asPublic);
  const authSecret = toBytes(input.authSecret);

  const prkKey = hmacSha256(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([WEBPUSH_INFO_PREFIX, uaPublic, asPublic]);
  const ikm = hkdfExpandSingleBlock(prkKey, keyInfo, 32);
  const prk = hmacSha256(salt, ikm);
  const cek = hkdfExpandSingleBlock(prk, CEK_INFO, 16);
  const nonce = hkdfExpandSingleBlock(prk, NONCE_INFO, 12);

  const encrypted = ciphertext.subarray(0, ciphertext.length - 16);
  const authTag = ciphertext.subarray(ciphertext.length - 16);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(authTag);
  const padded = Buffer.concat([decipher.update(encrypted), decipher.final()]);

  // 去掉末尾可选的 0x00 填充字节，并校验终止符 0x02。
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) {
    end -= 1;
  }
  if (end < 0 || padded[end] !== 0x02) {
    throw new Error("invalid aes128gcm record delimiter");
  }
  return padded.subarray(0, end);
}

/** 构造并发送一条加密的 Web Push HTTP POST 请求。 */
export async function sendWebPush(input: {
  fetch: ProxyFetch;
  endpoint: string;
  p256dh: string;
  auth: string;
  payload: unknown;
  vapid: VapidKeyPair;
  ttlSeconds?: number;
  urgency?: WebPushUrgency;
  subject?: string;
  timeoutMs?: number;
  nowMs?: number;
}): Promise<{ status: number }> {
  const { body } = encryptAes128Gcm({
    plaintext: JSON.stringify(input.payload),
    uaPublicKey: input.p256dh,
    authSecret: input.auth,
  });
  const authorization = buildVapidAuthorizationHeader({
    endpoint: input.endpoint,
    vapid: input.vapid,
    ...(input.subject === undefined ? {} : { subject: input.subject }),
    ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
  });
  const ttl = input.ttlSeconds ?? DEFAULT_PUSH_TTL_SECONDS;
  const urgency = input.urgency ?? "normal";
  const response = await input.fetch(input.endpoint, {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      TTL: String(ttl),
      Urgency: urgency,
      "Content-Length": String(body.length),
    },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(input.timeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS),
  });
  // 不读响应体（避免超大响应体占内存），直接取消流以释放连接。
  const responseBody = (response as { body?: { cancel?: () => Promise<unknown> } | null }).body;
  await responseBody?.cancel?.().catch(() => undefined);
  return { status: response.status };
}

function hmacSha256(key: Buffer, data: Buffer): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/** HKDF-Expand 单块（L <= 32）：HMAC-SHA256(PRK, info || 0x01)[0..L]。 */
function hkdfExpandSingleBlock(prk: Buffer, info: Buffer, length: number): Buffer {
  return createHmac("sha256", prk)
    .update(Buffer.concat([info, Buffer.from([0x01])]))
    .digest()
    .subarray(0, length);
}

function vapidPrivateKeyObject(vapid: VapidKeyPair): KeyObject {
  const pub = decodeBase64UrlStrict(vapid.publicKey);
  const priv = padScalar32(decodeBase64UrlStrict(vapid.privateKey));
  if (pub.length !== 65 || pub[0] !== 0x04) {
    throw new Error("invalid VAPID public key");
  }
  return createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: pub.subarray(1, 33).toString("base64url"),
      y: pub.subarray(33, 65).toString("base64url"),
      d: priv.toString("base64url"),
    },
    format: "jwk",
  });
}

function p256PublicKeyObject(pub: Buffer): KeyObject {
  if (pub.length !== 65 || pub[0] !== 0x04) {
    throw new Error("invalid P-256 public key");
  }
  return createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: pub.subarray(1, 33).toString("base64url"),
      y: pub.subarray(33, 65).toString("base64url"),
    },
    format: "jwk",
  });
}

function padScalar32(raw: Buffer): Buffer {
  if (raw.length === 32) return raw;
  if (raw.length > 32) return raw.subarray(raw.length - 32);
  const out = Buffer.alloc(32);
  raw.copy(out, 32 - raw.length);
  return out;
}

function toBytes(value: string | Uint8Array): Buffer {
  return typeof value === "string" ? decodeBase64UrlStrict(value) : Buffer.from(value);
}

function decodeBase64UrlStrict(value: string): Buffer {
  if (value === "" || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new Error("invalid base64url string");
  }
  return Buffer.from(value, "base64url");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
