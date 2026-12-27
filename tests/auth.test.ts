import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import { env } from "../src/config/env.js";
import {
  exchangeHuaweiAuthCode,
  issueTokenPair,
  revokeRefreshToken,
  sendSmsOtp,
  signToken,
  verifySmsOtp,
  verifyToken,
} from "../src/services/auth.service.js";
import { AppError } from "../src/utils/errors.js";

function makeCustomJwt(payload: Record<string, unknown>): string {
  const b64 = (s: string) =>
    Buffer.from(s).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  const header = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64(JSON.stringify(payload));
  const sig = crypto
    .createHmac("sha256", env.jwtSecret)
    .update(`${header}.${body}`)
    .digest("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  return `${header}.${body}.${sig}`;
}

describe("auth service JWT handling", () => {
  it("signs and verifies access and refresh token pairs", () => {
    const pair = issueTokenPair("user-123");
    const access = verifyToken(pair.accessToken, "access");
    const refresh = verifyToken(pair.refreshToken, "refresh");

    assert.equal(access.sub, "user-123");
    assert.equal(access.typ, "access");
    assert.equal(refresh.sub, "user-123");
    assert.equal(refresh.typ, "refresh");
    assert.notEqual(access.jti, refresh.jti);
  });

  it("rejects wrong token type, tampered signature, bad format, and expired tokens with 401", () => {
    const refresh = signToken("user-123", "refresh");
    assert.throws(
      () => verifyToken(refresh.token, "access"),
      (err: unknown) => err instanceof AppError && err.status === 401 && err.code === "WRONG_TOKEN_TYPE"
    );

    assert.throws(
      () => verifyToken(`${refresh.token}tampered`, "refresh"),
      (err: unknown) =>
        err instanceof AppError && err.status === 401 && err.code === "INVALID_TOKEN_SIGNATURE"
    );

    assert.throws(
      () => verifyToken("not.a.valid.jwt.format", "access"),
      (err: unknown) =>
        err instanceof AppError && err.status === 401 && err.code === "INVALID_TOKEN_FORMAT"
    );

    const expired = makeCustomJwt({
      sub: "user-123",
      typ: "access",
      jti: "expired-jti",
      iat: 100,
      exp: 101,
    });
    assert.throws(
      () => verifyToken(expired, "access"),
      (err: unknown) => err instanceof AppError && err.status === 401 && err.code === "TOKEN_EXPIRED"
    );

    const invalidPayload = makeCustomJwt({ sub: 12345, typ: "access" });
    assert.throws(
      () => verifyToken(invalidPayload, "access"),
      (err: unknown) =>
        err instanceof AppError && err.status === 401 && err.code === "INVALID_TOKEN_PAYLOAD"
    );
  });

  it("revokes rotated refresh tokens", () => {
    const refresh = signToken("user-456", "refresh");
    const payload = verifyToken(refresh.token, "refresh");
    revokeRefreshToken(payload.jti, payload.exp);
    assert.throws(
      () => verifyToken(refresh.token, "refresh"),
      (err: unknown) => err instanceof AppError && err.status === 401 && err.code === "TOKEN_REVOKED"
    );
  });
});

describe("auth service SMS OTP and Huawei dev login", () => {
  it("enforces phone format, rate limit, normalization, and max attempts", () => {
    assert.throws(
      () => sendSmsOtp("abc"),
      (err: unknown) => err instanceof AppError && err.status === 400 && err.code === "INVALID_PHONE_NUMBER"
    );

    const phone = `+86139${String(Date.now()).slice(-8)}`;
    const sent = sendSmsOtp(`  ${phone}  `);
    assert.equal(sent.cooldownSeconds, 60);
    assert.match(sent.devCode ?? "", /^\d{6}$/);

    // Immediate resend triggers 429 rate limit
    assert.throws(
      () => sendSmsOtp(phone),
      (err: unknown) => err instanceof AppError && err.status === 429 && err.code === "OTP_RATE_LIMITED"
    );

    // Verification trims phone and returns normalized phone
    const verifiedPhone = verifySmsOtp(` ${phone} `, ` ${sent.devCode} `);
    assert.equal(verifiedPhone, phone);

    // Reusing consumed OTP fails
    assert.throws(
      () => verifySmsOtp(phone, sent.devCode ?? ""),
      (err: unknown) => err instanceof AppError && err.status === 404 && err.code === "OTP_NOT_FOUND"
    );

    // Lockout after 5 bad attempts
    const lockPhone = `+86138${String(Date.now() + 1).slice(-8)}`;
    sendSmsOtp(lockPhone);
    for (let i = 0; i < 5; i++) {
      assert.throws(
        () => verifySmsOtp(lockPhone, "000000"),
        (err: unknown) => err instanceof AppError && err.code === "OTP_INVALID"
      );
    }
    assert.throws(
      () => verifySmsOtp(lockPhone, "000000"),
      (err: unknown) => err instanceof AppError && err.code === "OTP_TOO_MANY_ATTEMPTS"
    );
  });

  it("supports deterministic Huawei dev auth code in non-production", async () => {
    await assert.rejects(
      () => exchangeHuaweiAuthCode("ab"),
      (err: unknown) =>
        err instanceof AppError && err.status === 400 && err.code === "INVALID_HUAWEI_AUTH_CODE"
    );

    if (!env.huaweiClientId && env.nodeEnv !== "production") {
      const res1 = await exchangeHuaweiAuthCode("dev_test_token_001");
      const res2 = await exchangeHuaweiAuthCode("dev_test_token_001");
      assert.equal(res1.unionId, res2.unionId);
      assert.ok(res1.unionId.startsWith("hw_dev_"));
    }
  });
});
