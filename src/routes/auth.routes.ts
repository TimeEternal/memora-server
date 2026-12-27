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

  // 1. Auth: Huawei Account Kit login
  if (method === "POST" && path === "/v1/auth/huawei") {
    const code = asTrimmedString(body.authorizationCode);
    const { unionId, displayName } = await exchangeHuaweiAuthCode(code);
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
        ...issueTokenPair(user.userId),
      },
    };
  }

  // 2. Auth: SMS OTP send & verify
  if (method === "POST" && path === "/v1/auth/sms/send") {
    const phone = asTrimmedString(body.phone);
    const result = sendSmsOtp(phone);
    return { status: 200, body: result };
  }

  if (method === "POST" && path === "/v1/auth/sms/verify") {
    const phone = asTrimmedString(body.phone);
    const code = asTrimmedString(body.code);
    const normalizedPhone = verifySmsOtp(phone, code);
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
        ...issueTokenPair(user.userId),
      },
    };
  }

  // 3. Auth: Refresh token rotation
  if (method === "POST" && path === "/v1/auth/refresh") {
    const refreshToken = asTrimmedString(body.refreshToken);
    const payload = verifyToken(refreshToken, "refresh");
    revokeRefreshToken(payload.jti, payload.exp);
    return {
      status: 200,
      body: issueTokenPair(payload.sub),
    };
  }

  return null;
}
