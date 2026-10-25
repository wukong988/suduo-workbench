import type { IncomingHttpHeaders } from "node:http";
import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import {
  OpsSecretBox,
  OpsSecretUnreadableError,
  deriveOpsKey,
  opsKeyFingerprint,
} from "../src/application/ops/secret-box.js";
import { OpsTransportPolicy, isSecureTransport, type TransportFacts } from "../src/application/ops/transport.js";

/**
 * 团队运维账号的两块纯逻辑（技术设计 K12 / K13，第五节 ⑧）：凭据加密（往返、按指纹选密钥、指纹不符、密文损坏）与
 * HTTPS 判定（TLS、X-Forwarded-Proto、Forwarded、不认直连回环、显式放开 HTTP）。接口层的用例见 ops-accounts.test.ts。
 */

const AUTH_SECRET = "ops-units-auth-secret-at-least-thirty-two-characters";
const OTHER_AUTH_SECRET = "another-auth-secret-at-least-thirty-two-characters!";
const DEDICATED_KEY = Buffer.alloc(32, 0x5a);
const ACCOUNT = "4f6a2b1c-0d3e-4f5a-8b9c-0123456789ab";
const OTHER_ACCOUNT = "5f6a2b1c-0d3e-4f5a-8b9c-0123456789ab";

describe("凭据加密（K12）", () => {
  it("往返：AES-256-GCM，格式 v1.<指纹>.<iv>.<tag>.<密文>；每次的密文都不同；密文里看不到明文", () => {
    const box = new OpsSecretBox({ authSecret: AUTH_SECRET });
    const secret = { privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nsecret-key-material\n-----END OPENSSH PRIVATE KEY-----", passphrase: "口令" };
    const first = box.encrypt(secret, ACCOUNT);
    const second = box.encrypt(secret, ACCOUNT);
    expect(first).not.toBe(second);
    expect(first.split(".")).toHaveLength(5);
    expect(first.startsWith(`v1.${box.currentKey.fingerprint}.`)).toBe(true);
    expect(first).not.toContain("secret-key-material");
    expect(Buffer.from(first.split(".")[4]!, "base64url").toString("utf8")).not.toContain("secret-key-material");
    expect(box.decrypt(first, ACCOUNT)).toEqual(secret);
    expect(box.decrypt(second, ACCOUNT)).toEqual(secret);
    expect(box.canRead(first)).toBe(true);
    expect(box.needsReencryption(first)).toBe(false);
  });

  it("没配专用密钥时由登录密钥派生（HKDF-SHA256，info suduo-ops-secrets-v1）；配了就用专用密钥加密", () => {
    const derived = new OpsSecretBox({ authSecret: AUTH_SECRET });
    expect(derived.currentKey).toEqual({ source: "derived", fingerprint: opsKeyFingerprint(deriveOpsKey(AUTH_SECRET)) });
    const dedicated = new OpsSecretBox({ authSecret: AUTH_SECRET, dedicatedKey: DEDICATED_KEY });
    expect(dedicated.currentKey).toEqual({ source: "dedicated", fingerprint: opsKeyFingerprint(DEDICATED_KEY) });
    expect(dedicated.currentKey.fingerprint).not.toBe(derived.currentKey.fingerprint);
    expect(deriveOpsKey(AUTH_SECRET)).toHaveLength(32);
    expect(deriveOpsKey(AUTH_SECRET)).toEqual(deriveOpsKey(AUTH_SECRET));
    expect(deriveOpsKey(AUTH_SECRET)).not.toEqual(deriveOpsKey(OTHER_AUTH_SECRET));
    // 指纹只有 8 个字符，推不出密钥本身。
    expect(dedicated.currentKey.fingerprint).toMatch(/^[A-Za-z0-9_-]{8}$/u);
  });

  it("解密按指纹选密钥：之后再配上专用密钥，用派生密钥加密的旧凭据照样读得出，并标记要重加密", () => {
    const before = new OpsSecretBox({ authSecret: AUTH_SECRET });
    const legacy = before.encrypt({ password: "旧密码" }, ACCOUNT);
    const after = new OpsSecretBox({ authSecret: AUTH_SECRET, dedicatedKey: DEDICATED_KEY });
    expect(after.canRead(legacy)).toBe(true);
    expect(after.decrypt(legacy, ACCOUNT)).toEqual({ password: "旧密码" });
    expect(after.needsReencryption(legacy)).toBe(true);
    expect(after.fingerprintState(legacy.split(".")[1]!)).toBe("legacy");
    expect(after.fingerprintState(after.currentKey.fingerprint)).toBe("current");
    expect(before.fingerprintState(after.currentKey.fingerprint)).toBe("unknown");
    const reencrypted = after.encrypt(after.decrypt(legacy, ACCOUNT), ACCOUNT);
    expect(after.needsReencryption(reencrypted)).toBe(false);
    // 去掉专用密钥（回到派生）：专用密钥加密的读不出（指纹不认得）。
    expect(before.canRead(reencrypted)).toBe(false);
    expect(() => before.decrypt(reencrypted, ACCOUNT)).toThrow(expect.objectContaining({ reason: "key_changed" }));
  });

  it("指纹都对不上（换了登录密钥又没配专用密钥）→ key_changed；密文被改过、挪到别的账号、格式不对 → corrupted", () => {
    const box = new OpsSecretBox({ authSecret: AUTH_SECRET });
    const stored = box.encrypt({ password: "p@ss" }, ACCOUNT);
    const rotated = new OpsSecretBox({ authSecret: OTHER_AUTH_SECRET });
    expect(rotated.canRead(stored)).toBe(false);
    expect(() => rotated.decrypt(stored, ACCOUNT)).toThrow(OpsSecretUnreadableError);
    expect(() => rotated.decrypt(stored, ACCOUNT)).toThrow(expect.objectContaining({ reason: "key_changed" }));

    const parts = stored.split(".");
    const flipped = Buffer.from(parts[4]!, "base64url");
    flipped[0] = flipped[0]! ^ 0xff;
    const tampered = [...parts.slice(0, 4), flipped.toString("base64url")].join(".");
    expect(() => box.decrypt(tampered, ACCOUNT)).toThrow(expect.objectContaining({ reason: "corrupted" }));
    // 附加数据绑定账号 id：同一份密文放到别的账号上解不开。
    expect(() => box.decrypt(stored, OTHER_ACCOUNT)).toThrow(expect.objectContaining({ reason: "corrupted" }));
    for (const garbage of ["", "plain-text", "v2.abcdefgh.a.b.c", `v1.${parts[1]!}.short.tag.x`]) {
      expect(() => box.decrypt(garbage, ACCOUNT), garbage).toThrow(expect.objectContaining({ reason: "corrupted" }));
      expect(box.canRead(garbage), garbage).toBe(false);
    }
  });
});

function facts(headers: IncomingHttpHeaders = {}, encrypted = false): TransportFacts {
  return { encrypted, headers };
}

function request(remoteAddress: string, headers: IncomingHttpHeaders = {}, encrypted = false): FastifyRequest {
  return { raw: { socket: { remoteAddress, ...(encrypted ? { encrypted: true } : {}) } }, headers } as unknown as FastifyRequest;
}

describe("HTTPS 判定（K13）", () => {
  it("连接本身是 TLS：安全（不看代理头）", () => {
    expect(isSecureTransport(facts({}, true))).toBe(true);
    expect(isSecureTransport(facts({ "x-forwarded-proto": "http" }, true))).toBe(true);
  });

  it("X-Forwarded-Proto 首个值为 https：安全；首个值为 http：不安全；没有它时看 Forwarded 的 proto", () => {
    expect(isSecureTransport(facts({ "x-forwarded-proto": "https" }))).toBe(true);
    expect(isSecureTransport(facts({ "x-forwarded-proto": "HTTPS, http" }))).toBe(true);
    expect(isSecureTransport(facts({ "x-forwarded-proto": ["https", "http"] }))).toBe(true);
    expect(isSecureTransport(facts({ "x-forwarded-proto": "http, https" }))).toBe(false);
    expect(isSecureTransport(facts({ "x-forwarded-proto": "http" }))).toBe(false);
    expect(isSecureTransport(facts({ forwarded: 'for=10.0.0.9;proto="https";host=suduo.example.com' }))).toBe(true);
    expect(isSecureTransport(facts({ forwarded: "for=10.0.0.9;proto=http, proto=https" }))).toBe(false);
    // X-Forwarded-Proto 优先于 Forwarded。
    expect(isSecureTransport(facts({ "x-forwarded-proto": "http", forwarded: "proto=https" }))).toBe(false);
  });

  it("不认直连回环：本机 127.0.0.1 / ::1 没有代理头也不算（nginx 缺省 proxy_pass、frp、socat、ssh -R 的明文中转看起来一样）", () => {
    const strict = new OpsTransportPolicy(false);
    for (const address of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "10.0.0.5", "172.17.0.1"]) {
      expect(strict.allows(request(address)), address).toBe(false);
      expect(strict.describe(request(address)), address).toEqual({ secure: false, allowHttp: false });
    }
    expect(strict.allows(request("127.0.0.1", { "x-forwarded-for": "203.0.113.5" }))).toBe(false);
    expect(isSecureTransport(facts())).toBe(false);
  });

  it("REQUIREMENTS_OPS_ALLOW_HTTP=true：明文也放行，但如实回报 secure=false（界面持续警示）；反向代理带 https 头、TLS 照常安全", () => {
    const allowHttp = new OpsTransportPolicy(true);
    const strict = new OpsTransportPolicy(false);
    expect(allowHttp.allows(request("10.0.0.5"))).toBe(true);
    expect(allowHttp.describe(request("127.0.0.1"))).toEqual({ secure: false, allowHttp: true });
    const proxied = request("172.17.0.1", { "x-forwarded-proto": "https" });
    expect(strict.allows(proxied)).toBe(true);
    expect(strict.describe(proxied)).toEqual({ secure: true, allowHttp: false });
    expect(strict.allows(request("203.0.113.5", {}, true))).toBe(true);
  });
});
