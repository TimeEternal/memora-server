export const HTTP_STATUS = {
  OK: 200,
  CREATED: 201,
  ACCEPTED: 202,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  PAYLOAD_TOO_LARGE: 413,
  TOO_MANY_REQUESTS: 429,
  INTERNAL_ERROR: 500,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
} as const;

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

const EXACT_CODE_STATUS = new Map<string, number>([
  ["UNAUTHORIZED", HTTP_STATUS.UNAUTHORIZED],
  ["WRONG_TOKEN_TYPE", HTTP_STATUS.UNAUTHORIZED],
  ["TOKEN_EXPIRED", HTTP_STATUS.UNAUTHORIZED],
  ["TOKEN_REVOKED", HTTP_STATUS.UNAUTHORIZED],
  ["PAYLOAD_TOO_LARGE", HTTP_STATUS.PAYLOAD_TOO_LARGE],
  ["OTP_RATE_LIMITED", HTTP_STATUS.TOO_MANY_REQUESTS],
  ["ALL_VISION_PROVIDERS_UNAVAILABLE", HTTP_STATUS.SERVICE_UNAVAILABLE],
  ["AI_RESPONSE_NOT_JSON", HTTP_STATUS.BAD_GATEWAY],
]);

interface LegacyCodeRule {
  readonly matches: (code: string) => boolean;
  readonly status: number;
}

const LEGACY_CODE_RULES: readonly LegacyCodeRule[] = [
  { matches: (c) => c.startsWith("INVALID_TOKEN"), status: HTTP_STATUS.UNAUTHORIZED },
  { matches: (c) => c.startsWith("FORBIDDEN"), status: HTTP_STATUS.FORBIDDEN },
  { matches: (c) => c.includes("NOT_FOUND"), status: HTTP_STATUS.NOT_FOUND },
  { matches: (c) => c.startsWith("OPENROUTER_RATE_LIMITED"), status: HTTP_STATUS.TOO_MANY_REQUESTS },
  { matches: (c) => c.endsWith("_NOT_CONFIGURED"), status: HTTP_STATUS.SERVICE_UNAVAILABLE },
  {
    matches: (c) =>
      c.startsWith("HUAWEI_TOKEN_EXCHANGE_FAILED") ||
      c.startsWith("OPENROUTER_REQUEST_FAILED"),
    status: HTTP_STATUS.BAD_GATEWAY,
  },
];

/**
 * Map typed AppErrors (and legacy coded Errors) to HTTP status codes.
 * Unexpected internal/database/runtime errors return 500 without leaking details.
 */
export function toHttpError(err: unknown): MappedHttpError {
  if (err instanceof AppError) {
    return {
      status: err.status,
      code: err.code,
      isUnexpected: err.status >= HTTP_STATUS.INTERNAL_ERROR,
    };
  }

  if (err instanceof Error && KNOWN_ERROR_CODE_PATTERN.test(err.message)) {
    const code = err.message;
    const exactStatus = EXACT_CODE_STATUS.get(code);
    if (exactStatus !== undefined) {
      return { status: exactStatus, code, isUnexpected: false };
    }

    for (const rule of LEGACY_CODE_RULES) {
      if (rule.matches(code)) {
        return { status: rule.status, code, isUnexpected: false };
      }
    }

    return { status: HTTP_STATUS.BAD_REQUEST, code, isUnexpected: false };
  }

  return {
    status: HTTP_STATUS.INTERNAL_ERROR,
    code: "INTERNAL_ERROR",
    isUnexpected: true,
  };
}
