export class AppError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.name = "AppError";
    this.status = status;
    this.code = code;
  }
}

export interface MappedHttpError {
  status: number;
  code: string;
  isUnexpected: boolean;
}

const KNOWN_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,64}$/;

/**
 * Map typed AppErrors (and legacy coded Errors) to HTTP status codes.
 * Unexpected internal/database/runtime errors return 500 without leaking details.
 */
export function toHttpError(err: unknown): MappedHttpError {
  if (err instanceof AppError) {
    return {
      status: err.status,
      code: err.code,
      isUnexpected: err.status >= 500,
    };
  }

  if (err instanceof Error && KNOWN_ERROR_CODE_PATTERN.test(err.message)) {
    const code = err.message;
    if (
      code === "UNAUTHORIZED" ||
      code.startsWith("INVALID_TOKEN") ||
      code === "WRONG_TOKEN_TYPE" ||
      code === "TOKEN_EXPIRED" ||
      code === "TOKEN_REVOKED"
    ) {
      return { status: 401, code, isUnexpected: false };
    }
    if (code.startsWith("FORBIDDEN")) {
      return { status: 403, code, isUnexpected: false };
    }
    if (code.includes("NOT_FOUND")) {
      return { status: 404, code, isUnexpected: false };
    }
    if (code === "OTP_RATE_LIMITED" || code.startsWith("OPENROUTER_RATE_LIMITED")) {
      return { status: 429, code, isUnexpected: false };
    }
    if (code.endsWith("_NOT_CONFIGURED") || code === "ALL_VISION_PROVIDERS_UNAVAILABLE") {
      return { status: 503, code, isUnexpected: false };
    }
    if (
      code.startsWith("HUAWEI_TOKEN_EXCHANGE_FAILED") ||
      code.startsWith("OPENROUTER_REQUEST_FAILED") ||
      code === "AI_RESPONSE_NOT_JSON"
    ) {
      return { status: 502, code, isUnexpected: false };
    }
    return { status: 400, code, isUnexpected: false };
  }

  return { status: 500, code: "INTERNAL_ERROR", isUnexpected: true };
}
