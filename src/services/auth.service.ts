import crypto from "node:crypto";
import { env } from "../config/env.js";

export interface JwtPayload {
  sub: string; // internal userId
  typ: "access" | "refresh";
  jti: string;
  iat: number;
  exp: number;
}

interface OtpChallenge {
  codeHash: string;
  expiresAt: number;
  attempts: number;
  lastSentAt: number;
}

// Prototype in-memory OTP & refresh revocation stores (replace with Redis/DynamoDB/DB in production)
const otpStore = new Map<string, OtpChallenge>();
const revokedRefreshJti = new Set<string>();

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function base64UrlDecode(input: string): string {
  const pad = 4 - (input.length % 4);
  const normalized = (input + (pad < 4 ? "=".repeat(pad) : ""))
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  return Buffer.from(normalized, "base64").toString("utf8");
}

export function signToken(userId: string, typ: "access" | "refresh"): { token: string; jti: string; expiresIn: number } {
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = typ === "access" ? 30 * 60 : 30 * 24 * 60 * 60; // 30m access / 30d refresh
  const jti = crypto.randomUUID();
  const header = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload: JwtPayload = {
    sub: userId,
    typ,
    jti,
    iat: now,
    exp: now + expiresIn,
  };
  const body = base64UrlEncode(JSON.stringify(payload));
  const sig = crypto
    .createHmac("sha256", env.jwtSecret)
    .update(`${header}.${body}`)
    .digest();
  return { token: `${header}.${body}.${base64UrlEncode(sig)}`, jti, expiresIn };
}

export function verifyToken(token: string, expectedType: "access" | "refresh"): JwtPayload {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("INVALID_TOKEN_FORMAT");

  const [header, body, sig] = parts;
  const expectedSig = base64UrlEncode(
    crypto.createHmac("sha256", env.jwtSecret).update(`${header}.${body}`).digest()
  );

  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error("INVALID_TOKEN_SIGNATURE");
  }

  const payload = JSON.parse(base64UrlDecode(body)) as JwtPayload;
  if (payload.typ !== expectedType) throw new Error("WRONG_TOKEN_TYPE");
  if (payload.exp < Math.floor(Date.now() / 1000)) throw new Error("TOKEN_EXPIRED");
  if (expectedType === "refresh" && revokedRefreshJti.has(payload.jti)) {
    throw new Error("TOKEN_REVOKED");
  }
  return payload;
}

export function revokeRefreshToken(jti: string): void {
  revokedRefreshJti.add(jti);
}

/**
 * Exchange HarmonyOS Account Kit authorizationCode on the backend for stable Huawei unionId.
 * Never trust a client-supplied openId/unionId directly.
 */
export async function exchangeHuaweiAuthCode(authorizationCode: string): Promise<{
  unionId: string;
  displayName?: string;
}> {
  if (!authorizationCode || authorizationCode.length < 4) {
    throw new Error("INVALID_HUAWEI_AUTH_CODE");
  }

  // Prototype mock mode when Huawei developer credentials are not configured yet
  if (!env.huaweiClientId || !env.huaweiClientSecret) {
    if (env.nodeEnv !== "production" && authorizationCode.startsWith("dev_")) {
      const digest = crypto
        .createHash("sha256")
        .update(authorizationCode)
        .digest("hex")
        .slice(0, 24);
      return {
        unionId: `hw_dev_${digest}`,
        displayName: "鸿蒙测试用户",
      };
    }
    throw new Error("HUAWEI_OAUTH_NOT_CONFIGURED");
  }

  const params = new URLSearchParams({
    grant_type: "authorization_code",
    code: authorizationCode,
    client_id: env.huaweiClientId,
    client_secret: env.huaweiClientSecret,
  });

  const resp = await fetch(env.huaweiOAuthTokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });

  if (!resp.ok) {
    throw new Error(`HUAWEI_TOKEN_EXCHANGE_FAILED_${resp.status}`);
  }

  const data = (await resp.json()) as { id_token?: string; access_token?: string };
  if (!data.id_token) {
    throw new Error("HUAWEI_ID_TOKEN_MISSING");
  }

  // Production hardening: verify id_token signature against Huawei JWKS before trusting claims
  const [, payloadSegment] = data.id_token.split(".");
  const claims = JSON.parse(base64UrlDecode(payloadSegment)) as {
    sub?: string;
    union_id?: string;
    display_name?: string;
  };
  const unionId = claims.union_id ?? claims.sub;
  if (!unionId) throw new Error("HUAWEI_UNION_ID_MISSING");

  return { unionId, displayName: claims.display_name };
}

/**
 * Send SMS OTP with 60s cooldown. In prototype mode, returns the code in server logs / response hint.
 */
export function sendSmsOtp(phoneE164: string): { cooldownSeconds: number; devCode?: string } {
  const normalized = phoneE164.trim();
  if (!/^\+?\d{8,15}$/.test(normalized)) {
    throw new Error("INVALID_PHONE_NUMBER");
  }

  const now = Date.now();
  const existing = otpStore.get(normalized);
  if (existing && now - existing.lastSentAt < 60_000) {
    throw new Error("OTP_RATE_LIMITED");
  }

  const code = String(crypto.randomInt(100000, 999999));
  const codeHash = crypto
    .createHmac("sha256", env.jwtSecret)
    .update(`${normalized}:${code}`)
    .digest("hex");

  otpStore.set(normalized, {
    codeHash,
    expiresAt: now + 5 * 60_000,
    attempts: 0,
    lastSentAt: now,
  });

  if (env.smsPrototypeMode) {
    return { cooldownSeconds: 60, devCode: code };
  }

  // Production: call domestic China SMS gateway for +86, AWS End User Messaging for international
  return { cooldownSeconds: 60 };
}

export function verifySmsOtp(phoneE164: string, code: string): void {
  const normalized = phoneE164.trim();
  const entry = otpStore.get(normalized);
  if (!entry) throw new Error("OTP_NOT_FOUND");
  if (Date.now() > entry.expiresAt) {
    otpStore.delete(normalized);
    throw new Error("OTP_EXPIRED");
  }
  if (entry.attempts >= 5) {
    otpStore.delete(normalized);
    throw new Error("OTP_TOO_MANY_ATTEMPTS");
  }
  entry.attempts += 1;

  const expectedHash = crypto
    .createHmac("sha256", env.jwtSecret)
    .update(`${normalized}:${code.trim()}`)
    .digest("hex");

  if (!crypto.timingSafeEqual(Buffer.from(entry.codeHash), Buffer.from(expectedHash))) {
    throw new Error("OTP_INVALID");
  }
  otpStore.delete(normalized);
}
