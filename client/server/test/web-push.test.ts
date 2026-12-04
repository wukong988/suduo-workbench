import { createECDH, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  buildVapidAuthorizationHeader,
  decryptAes128Gcm,
  DEFAULT_VAPID_SUBJECT,
  DEFAULT_VAPID_TTL_SECONDS,
  encryptAes128Gcm,
  generateVapidKeys,
  sendWebPush,
  verifyVapidJwt,
} from "../src/application/push/web-push.js";

describe("web-push 加密与 VAPID 签名", () => {
  it("通过 RFC 8291 附录 A 的 aes128gcm 测试向量并可正确解密", () => {
    // RFC 8291 Appendix A: Intermediate Values for Encryption
    const plaintext = "When I grow up, I want to be a watermelon";
    const uaPrivate = Buffer.from("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94", "base64url");
    const uaPublic = Buffer.from(
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      "base64url",
    );
    const authSecret = Buffer.from("BTBZMqHH6r4Tts7J_aSIgg", "base64url");
    const asPrivate = Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url");
    const salt = Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url");

    const encrypted = encryptAes128Gcm({
      plaintext,
      uaPublicKey: uaPublic,
      authSecret,
      asPrivateKey: asPrivate,
      salt,
      recordSize: 4096,
    });

    expect(encrypted.asPublicKey.toString("base64url")).toBe(
      "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
    );
    expect(encrypted.ecdhSecret.toString("base64url")).toBe(
      "kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs",
    );
    expect(encrypted.prkKey.toString("base64url")).toBe(
      "Snr3JMxaHVDXHWJn5wdC52WjpCtd2EIEGBykDcZW32k",
    );
    expect(encrypted.ikm.toString("base64url")).toBe(
      "S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg",
    );
    expect(encrypted.prk.toString("base64url")).toBe(
      "09_eUZGrsvxChDCGRCdkLiDXrReGOEVeSCdCcPBSJSc",
    );
    expect(encrypted.cek.toString("base64url")).toBe("oIhVW04MRdy2XN9CiKLxTg");
    expect(encrypted.nonce.toString("base64url")).toBe("4h_95klXJ5E_qnoN");
    expect(encrypted.ciphertext.toString("base64url")).toBe(
      "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ",
    );

    // 完整 body = 86 字节头（salt 16 + rs 4 + idlen 1 + as_public 65）+ 58 字节密文 = 144 字节
    expect(encrypted.body.length).toBe(144);
    expect(encrypted.body.subarray(0, 16)).toEqual(salt);
    expect(encrypted.body.readUInt32BE(16)).toBe(4096);
    expect(encrypted.body.readUInt8(20)).toBe(65);

    const decrypted = decryptAes128Gcm({
      body: encrypted.body,
      uaPrivateKey: uaPrivate,
      authSecret,
    });
    expect(decrypted.toString("utf8")).toBe(plaintext);
  });

  it("生成合法的 VAPID ES256 JWT 请求头，公钥可验签且篡改不通过", () => {
    const vapid = generateVapidKeys();
    const pubBytes = Buffer.from(vapid.publicKey, "base64url");
    expect(pubBytes.length).toBe(65);
    expect(pubBytes[0]).toBe(0x04);
    expect(Buffer.from(vapid.privateKey, "base64url").length).toBe(32);

    const nowMs = 1_700_000_000_000;
    const header = buildVapidAuthorizationHeader({
      endpoint: "https://web.push.apple.com/Q1234567890",
      vapid,
      nowMs,
    });

    const match = /^vapid t=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+), k=([A-Za-z0-9_-]+)$/u.exec(header);
    expect(match).not.toBeNull();
    const token = match![1]!;
    const keyInHeader = match![2]!;
    expect(keyInHeader).toBe(vapid.publicKey);

    const verified = verifyVapidJwt(token, vapid.publicKey);
    expect(verified).not.toBeNull();
    expect(verified!.header).toEqual({ typ: "JWT", alg: "ES256" });
    expect(verified!.payload).toEqual({
      aud: "https://web.push.apple.com",
      exp: Math.floor(nowMs / 1000) + DEFAULT_VAPID_TTL_SECONDS,
      sub: DEFAULT_VAPID_SUBJECT,
    });

    // 换一把公钥验签失败
    const other = generateVapidKeys();
    expect(verifyVapidJwt(token, other.publicKey)).toBeNull();

    // 篡改载荷验签失败
    const [hPart, pPart, sPart] = token.split(".");
    const tamperedPayload = Buffer.from(JSON.stringify({ aud: "https://evil.test", exp: 9999999999, sub: "mailto:x@y" })).toString("base64url");
    expect(verifyVapidJwt(`${hPart}.${tamperedPayload}.${sPart}`, vapid.publicKey)).toBeNull();
    expect(pPart).not.toBe(tamperedPayload);
  });

  it("sendWebPush 不读取响应体，仅取消响应流以释放连接", async () => {
    const vapid = generateVapidKeys();
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    const p256dh = ecdh.getPublicKey().toString("base64url");
    const auth = randomBytes(16).toString("base64url");

    const cancel = vi.fn().mockResolvedValue(undefined);
    const text = vi.fn(() => {
      throw new Error("should not read response body");
    });
    const fakeFetch = vi.fn(async () => ({
      status: 500,
      body: { cancel },
      text,
    })) as unknown as Parameters<typeof sendWebPush>[0]["fetch"];

    const result = await sendWebPush({
      fetch: fakeFetch,
      endpoint: "https://web.push.apple.com/sub-1",
      p256dh,
      auth,
      payload: { title: "t", body: "b", url: "/attention" },
      vapid,
    });

    expect(result).toEqual({ status: 500 });
    expect(cancel).toHaveBeenCalledOnce();
    expect(text).not.toHaveBeenCalled();
  });
});
