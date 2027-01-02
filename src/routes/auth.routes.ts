import {
  exchangeHuaweiAuthCode,
  issueTokenPair,
  revokeRefreshToken,
  sendSmsOtp,
  verifySmsOtp,
  verifyToken,
} from "../services/auth.service.js";
import { asTrimmedString } from "../utils/validation.js";
import type { HttpRequestContext, HttpResponsePayload, RouteDeps } from "./types.js";

export async function handleAuthRoutes(
  ctx: HttpRequestContext,
  deps: RouteDeps
): Promise<HttpResponsePayload | null> {
  const { method, path, body } = ctx;
  const auth = deps.auth;

  // 1. Auth: Huawei Account Kit login
  if (method === "POST" && path === "/v1/auth/huawei") {
    const code = asTrimmedString(body.authorizationCode);
    const exchangeFn = auth?.exchangeHuaweiAuthCode ?? exchangeHuaweiAuthCode;
    const issueFn = auth?.issueTokenPair ?? issueTokenPair;
    const { unionId, displayName } = await exchangeFn(code);
    const { user, isNewUser, defaultSpace } = await deps.store.findOrCreateUserByIdentity(
      "huawei",
      unionId,
      displayName
    );
    return {
      status: 200,
      body: {
        user,
        isNewUser,
        defaultSpaceId: defaultSpace.spaceId,
        ...issueFn(user.userId),
      },
    };
  }

  // 2. Auth: SMS OTP send & verify
  if (method === "POST" && path === "/v1/auth/sms/send") {
    const phone = asTrimmedString(body.phone);
    const sendFn = auth?.sendSmsOtp ?? sendSmsOtp;
    const result = sendFn(phone);
    return { status: 200, body: result };
  }

  if (method === "POST" && path === "/v1/auth/sms/verify") {
    const phone = asTrimmedString(body.phone);
    const code = asTrimmedString(body.code);
    const verifyOtpFn = auth?.verifySmsOtp ?? verifySmsOtp;
    const issueFn = auth?.issueTokenPair ?? issueTokenPair;
    const normalizedPhone = verifyOtpFn(phone, code);
    const { user, isNewUser, defaultSpace } = await deps.store.findOrCreateUserByIdentity(
      "phone",
      normalizedPhone
    );
    return {
      status: 200,
      body: {
        user,
        isNewUser,
        defaultSpaceId: defaultSpace.spaceId,
        ...issueFn(user.userId),
      },
    };
  }

  // 3. Auth: Refresh token rotation
  if (method === "POST" && path === "/v1/auth/refresh") {
    const refreshToken = asTrimmedString(body.refreshToken);
    const verifyFn = auth?.verifyToken ?? verifyToken;
    const revokeFn = auth?.revokeRefreshToken ?? revokeRefreshToken;
    const issueFn = auth?.issueTokenPair ?? issueTokenPair;
    const payload = verifyFn(refreshToken, "refresh");
    revokeFn(payload.jti, payload.exp);
    return {
      status: 200,
      body: issueFn(payload.sub),
    };
  }

  return null;
}
