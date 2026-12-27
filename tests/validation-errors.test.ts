import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AppError, toHttpError } from "../src/utils/errors.js";
import {
  asFiniteNumber,
  asTrimmedString,
  clampInt,
  isSafePathSegment,
  parseJsonObject,
  parseLocationContext,
  parseMemoryLifecycle,
  parseRecentMemoryHints,
  parseVoiceRouteMemories,
} from "../src/utils/validation.js";

describe("validation helpers", () => {
  it("parses valid JSON objects and rejects primitives, arrays, and syntax errors", () => {
    assert.deepEqual(parseJsonObject(""), {});
    assert.deepEqual(parseJsonObject("   "), {});
    assert.deepEqual(parseJsonObject('{"a":1,"b":"ok"}'), { a: 1, b: "ok" });

    for (const invalid of ["null", "[]", '"hello"', "42", "{bad json"]) {
      assert.throws(
        () => parseJsonObject(invalid),
        (err: unknown) => err instanceof AppError && err.status === 400 && err.code === "INVALID_JSON_BODY"
      );
    }
  });

  it("handles safe strings, numbers, and clamping", () => {
    assert.equal(asTrimmedString("  abc  "), "abc");
    assert.equal(asTrimmedString({ toString: () => "hack" }), "");
    assert.equal(asFiniteNumber(12.5), 12.5);
    assert.equal(asFiniteNumber(Number.NaN), undefined);
    assert.equal(asFiniteNumber(Number.POSITIVE_INFINITY), undefined);
    assert.equal(clampInt(10, 3, 1, 5), 5);
    assert.equal(clampInt(-2, 3, 0, 5), 0);
    assert.equal(clampInt(Number.NaN, 3, 0, 5), 3);
    assert.equal(clampInt("abc", 3, 0, 5), 3);
  });

  it("validates S3 path segments against traversal", () => {
    assert.equal(isSafePathSegment("space_123-abc"), true);
    assert.equal(isSafePathSegment("550e8400-e29b-41d4-a716-446655440000"), true);
    assert.equal(isSafePathSegment("../other"), false);
    assert.equal(isSafePathSegment("a/b"), false);
    assert.equal(isSafePathSegment(""), false);
    assert.equal(isSafePathSegment("a".repeat(129)), false);
  });

  it("validates memory lifecycle strictly", () => {
    assert.equal(parseMemoryLifecycle(undefined), undefined);
    assert.equal(parseMemoryLifecycle("active"), "active");
    assert.equal(parseMemoryLifecycle("deleted"), "deleted");
    assert.throws(
      () => parseMemoryLifecycle("unknown_state"),
      (err: unknown) =>
        err instanceof AppError && err.status === 400 && err.code === "INVALID_MEMORY_LIFECYCLE"
    );
  });

  it("validates location context coordinates and radius bounds", () => {
    assert.equal(parseLocationContext(undefined), undefined);
    assert.equal(parseLocationContext(null), null);
    assert.deepEqual(
      parseLocationContext({
        locationName: "西湖",
        latitude: 30.23,
        longitude: 120.14,
        geofenceRadiusMeters: 10,
        geofenceEnabled: true,
      }),
      {
        locationName: "西湖",
        businessDistrict: undefined,
        latitude: 30.23,
        longitude: 120.14,
        geofenceRadiusMeters: 50,
        geofenceEnabled: true,
      }
    );

    assert.throws(
      () => parseLocationContext("not-an-object"),
      (err: unknown) =>
        err instanceof AppError && err.status === 400 && err.code === "INVALID_LOCATION_PAYLOAD"
    );
    assert.throws(
      () => parseLocationContext({ latitude: 95, longitude: 120 }),
      (err: unknown) =>
        err instanceof AppError && err.status === 400 && err.code === "INVALID_COORDINATES"
    );
  });

  it("sanitizes recent memory hints and voice route memories arrays", () => {
    const hints = parseRecentMemoryHints([
      null,
      { memoryId: "", title: "missing id" },
      { memoryId: "m1", title: "海底捞", category: "dining", locationName: "西湖银泰" },
    ]);
    assert.deepEqual(hints, [
      { memoryId: "m1", title: "海底捞", category: "dining", locationName: "西湖银泰" },
    ]);

    const voiceMems = parseVoiceRouteMemories([
      123,
      { memoryId: "m2", title: "B2-086车位", userNote: "负二层" },
    ]);
    assert.deepEqual(voiceMems, [
      {
        memoryId: "m2",
        title: "B2-086车位",
        userNote: "负二层",
        category: undefined,
        locationName: undefined,
        capturedAt: undefined,
        urgencyBadge: undefined,
      },
    ]);
  });
});

describe("error mapping", () => {
  it("preserves AppError status and code", () => {
    const mapped = toHttpError(new AppError(403, "FORBIDDEN_SPACE_ACCESS"));
    assert.deepEqual(mapped, {
      status: 403,
      code: "FORBIDDEN_SPACE_ACCESS",
      isUnexpected: false,
    });
  });

  it("maps legacy coded errors to appropriate HTTP statuses", () => {
    assert.equal(toHttpError(new Error("WRONG_TOKEN_TYPE")).status, 401);
    assert.equal(toHttpError(new Error("FORBIDDEN_ASSET_KEY")).status, 403);
    assert.equal(toHttpError(new Error("INVITE_CODE_NOT_FOUND")).status, 404);
    assert.equal(toHttpError(new Error("OTP_RATE_LIMITED")).status, 429);
    assert.equal(toHttpError(new Error("OPENROUTER_RATE_LIMITED_429")).status, 429);
    assert.equal(toHttpError(new Error("ALL_VISION_PROVIDERS_UNAVAILABLE")).status, 503);
  });

  it("hides unexpected internal and database error details behind 500 INTERNAL_ERROR", () => {
    const dbErr = new Error('password authentication failed for user "admin" at 10.0.0.1');
    const mapped = toHttpError(dbErr);
    assert.deepEqual(mapped, {
      status: 500,
      code: "INTERNAL_ERROR",
      isUnexpected: true,
    });
  });
});
