import crypto from "node:crypto";
import { env } from "../config/env.js";
import { AppError } from "../utils/errors.js";
import { fetchWithTimeout } from "../utils/http.js";
import { isPlainObject } from "../utils/validation.js";

export interface JwtPayload {
  sub: string; // internal userId
  typ: "access" | "refresh";
  jti: string;
  iat: number;
  exp: number;
}

export interface TokenPairResponse {
  accessToken: string;
  accessExpiresIn: number;
  refreshToken: string;
  refreshExpiresIn: number;
}

interface OtpChallenge {
  codeHash: string;
  expiresAt: number;
  attempts: number;
  lastSentAt: number;
}

const ACCESS_TOKEN_TTL_SECONDS = 30 * 60; // 30 minutes
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const OTP_COOLDOWN_MS = 60_000;
const OTP_TTL_MS = 5 * 60_000;
const OTP_MAX_ATTEMPTS = 5;
const HUAWEI_OAUTH_TIMEOUT_MS = 8_000;

// Prototype in-memory OTP & refresh revocation stores (replace with Redis/DynamoDB/DB in production)
const otpStore = new Map<string, OtpChallenge>();
const revokedRefreshJti = new Map<string, number>(); // jti -> expSeconds

function pruneExpiredAuthState(nowMs: number): void {
  for (const [phone, challenge] of otpStore.entries()) {
    if (nowMs > challenge.expiresAt) {
      otpStore.delete(phone);
    }
  }
  const nowSec = Math.floor(nowMs / 1000);
  for (const [jti, expSec] of revokedRefreshJti.entries()) {
    if (expSec <= nowSec) {
      revokedRefreshJti.delete(jti);
    }
  }
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function base64UrlDecode(input: string): string {
  const pad = (4 - (input.length % 4)) % 4;
  const normalized = (input + "=".repeat(pad)).replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(normalized, "base64").toString("utf8");
}

function timingSafeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export function signToken(
  userId: string,
  typ: "access" | "refresh"
): { token: string; jti: string; expiresIn: number } {
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = typ === "access" ? ACCESS_TOKEN_TTL_SECONDS : REFRESH_TOKEN_TTL_SECONDS;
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

export function issueTokenPair(userId: string): TokenPairResponse {
  const access = signToken(userId, "access");
  const refresh = signToken(userId, "refresh");
  return {
    accessToken: access.token,
    accessExpiresIn: access.expiresIn,
    refreshToken: refresh.token,
    refreshExpiresIn: refresh.expiresIn,
  };
}

export function verifyToken(token: string, expectedType: "access" | "refresh"): JwtPayload {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new AppError(401, "INVALID_TOKEN_FORMAT");
  }

  const [header, body, sig] = parts;
  const expectedSig = base64UrlEncode(
    crypto.createHmac("sha256", env.jwtSecret).update(`${header}.${body}`).digest()
  );

  if (!timingSafeEqualUtf8(sig, expectedSig)) {
    throw new AppError(401, "INVALID_TOKEN_SIGNATURE");
  }

  let rawPayload: unknown;
  try {
    rawPayload = JSON.parse(base64UrlDecode(body));
  } catch {
    throw new AppError(401, "INVALID_TOKEN_PAYLOAD");
  }

  if (
    !isPlainObject(rawPayload) ||
    typeof rawPayload.sub !== "string" ||
    !rawPayload.sub ||
    typeof rawPayload.jti !== "string" ||
    !rawPayload.jti ||
    typeof rawPayload.iat !== "number" ||
    !Number.isFinite(rawPayload.iat) ||
    typeof rawPayload.exp !== "number" ||
    !Number.isFinite(rawPayload.exp) ||
    (rawPayload.typ !== "access" && rawPayload.typ !== "refresh")
  ) {
    throw new AppError(401, "INVALID_TOKEN_PAYLOAD");
  }

  const payload = rawPayload as unknown as JwtPayload;
  if (payload.typ !== expectedType) {
    throw new AppError(401, "WRONG_TOKEN_TYPE");
  }
  if (payload.exp < Math.floor(Date.now() / 1000)) {
    throw new AppError(401, "TOKEN_EXPIRED");
  }
  if (expectedType === "refresh" && revokedRefreshJti.has(payload.jti)) {
    throw new AppError(401, "TOKEN_REVOKED");
  }
  return payload;
}

export function revokeRefreshToken(jti: string, expSeconds?: number): void {
  const nowSec = Math.floor(Date.now() / 1000);
  if (revokedRefreshJti.size > 1000) {
    pruneExpiredAuthState(Date.now());
  }
  revokedRefreshJti.set(jti, expSeconds ?? nowSec + REFRESH_TOKEN_TTL_SECONDS);
}

/**
 * Exchange HarmonyOS Account Kit authorizationCode on the backend for stable Huawei unionId.
 * Never trust a client-supplied openId/unionId directly.
 */
export async function exchangeHuaweiAuthCode(authorizationCode: string): Promise<{
  unionId: string;
  displayName?: string;
}> {
  const code = authorizationCode.trim();
  if (!code || code.length < 4) {
    throw new AppError(400, "INVALID_HUAWEI_AUTH_CODE");
  }

  // Prototype mock mode when Huawei developer credentials are not configured yet
  if (!env.huaweiClientId || !env.huaweiClientSecret) {
    if (env.nodeEnv !== "production" && code.startsWith("dev_")) {
      const digest = crypto.createHash("sha256").update(code).digest("hex").slice(0, 24);
      return {
        unionId: `hw_dev_${digest}`,
        displayName: "鸿蒙测试用户",
      };
    }
    throw new AppError(503, "HUAWEI_OAUTH_NOT_CONFIGURED");
  }

  const params = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: env.huaweiClientId,
    client_secret: env.huaweiClientSecret,
  });

  let resp: Response;
  try {
    resp = await fetchWithTimeout(
      env.huaweiOAuthTokenUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      },
      HUAWEI_OAUTH_TIMEOUT_MS
    );
  } catch {
    throw new AppError(502, "HUAWEI_TOKEN_EXCHANGE_FAILED_TIMEOUT");
  }

  if (!resp.ok) {
    await resp.body?.cancel().catch(() => undefined);
    throw new AppError(502, `HUAWEI_TOKEN_EXCHANGE_FAILED_${resp.status}`);
  }

  let data: unknown;
  try {
    data = await resp.json();
  } catch {
    throw new AppError(502, "HUAWEI_ID_TOKEN_INVALID");
  }

  if (!isPlainObject(data) || typeof data.id_token !== "string" || !data.id_token) {
    throw new AppError(502, "HUAWEI_ID_TOKEN_MISSING");
  }

  // Production hardening: verify id_token signature against Huawei JWKS before trusting claims
  const tokenParts = data.id_token.split(".");
  if (tokenParts.length < 2 || !tokenParts[1]) {
    throw new AppError(502, "HUAWEI_ID_TOKEN_INVALID");
  }

  let claims: unknown;
  try {
    claims = JSON.parse(base64UrlDecode(tokenParts[1]));
  } catch {
    throw new AppError(502, "HUAWEI_ID_TOKEN_INVALID");
  }

  if (!isPlainObject(claims)) {
    throw new AppError(502, "HUAWEI_ID_TOKEN_INVALID");
  }

  const unionId =
    typeof claims.union_id === "string" && claims.union_id
      ? claims.union_id
      : typeof claims.sub === "string" && claims.sub
        ? claims.sub
        : "";
  if (!unionId) {
    throw new AppError(502, "HUAWEI_UNION_ID_MISSING");
  }

  const displayName =
    typeof claims.display_name === "string" && claims.display_name.trim()
      ? claims.display_name.trim()
      : undefined;

  return { unionId, displayName };
}

/**
 * Send SMS OTP with 60s cooldown. In prototype mode, returns the code in response hint.
 */
export function sendSmsOtp(phoneE164: string): { cooldownSeconds: number; devCode?: string } {
  const normalized = phoneE164.trim();
  if (!/^\+?\d{8,15}$/.test(normalized)) {
    throw new AppError(400, "INVALID_PHONE_NUMBER");
  }

  const now = Date.now();
  if (otpStore.size > 500) {
    pruneExpiredAuthState(now);
  }

  const existing = otpStore.get(normalized);
  if (existing && now - existing.lastSentAt < OTP_COOLDOWN_MS) {
    throw new AppError(429, "OTP_RATE_LIMITED");
  }

  const code = String(crypto.randomInt(100000, 1000000));
  const codeHash = crypto
    .createHmac("sha256", env.jwtSecret)
    .update(`${normalized}:${code}`)
    .digest("hex");

  otpStore.set(normalized, {
    codeHash,
    expiresAt: now + OTP_TTL_MS,
    attempts: 0,
    lastSentAt: now,
  });

  if (env.smsPrototypeMode) {
    return { cooldownSeconds: 60, devCode: code };
  }

  // Production: call domestic China SMS gateway for +86, AWS End User Messaging for international
  return { cooldownSeconds: 60 };
}

export function verifySmsOtp(phoneE164: string, code: string): string {
  const normalized = phoneE164.trim();
  const entry = otpStore.get(normalized);
  if (!entry) {
    throw new AppError(404, "OTP_NOT_FOUND");
  }
  if (Date.now() > entry.expiresAt) {
    otpStore.delete(normalized);
    throw new AppError(400, "OTP_EXPIRED");
  }
  if (entry.attempts >= OTP_MAX_ATTEMPTS) {
    otpStore.delete(normalized);
    throw new AppError(400, "OTP_TOO_MANY_ATTEMPTS");
  }
  entry.attempts += 1;

  const expectedHash = crypto
    .createHmac("sha256", env.jwtSecret)
    .update(`${normalized}:${code.trim()}`)
    .digest("hex");

  if (!timingSafeEqualUtf8(entry.codeHash, expectedHash)) {
    throw new AppError(400, "OTP_INVALID");
  }
  otpStore.delete(normalized);
  return normalized;
}
