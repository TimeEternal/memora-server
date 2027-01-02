import {
  GEOFENCE_DEFAULT_RADIUS_M,
  GEOFENCE_MAX_RADIUS_M,
  GEOFENCE_MIN_RADIUS_M,
} from "../config/constants.js";
import type {
  ExtractedFields,
  LocationContext,
  MemoryLifecycle,
} from "../types/domain.js";
import { AppError } from "./errors.js";

const VALID_LIFECYCLES = new Set<MemoryLifecycle>([
  "active",
  "archived",
  "temp",
  "deleted",
]);

const SAFE_PATH_SEGMENT_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new AppError(400, "INVALID_JSON_BODY");
  }
  if (!isPlainObject(parsed)) {
    throw new AppError(400, "INVALID_JSON_BODY");
  }
  return parsed;
}

export function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asOptionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function clampInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  return Math.min(Math.max(Math.trunc(num), min), max);
}

export function isSafePathSegment(value: string): boolean {
  return SAFE_PATH_SEGMENT_RE.test(value);
}

export function parseMemoryLifecycle(value: unknown): MemoryLifecycle | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && VALID_LIFECYCLES.has(value as MemoryLifecycle)) {
    return value as MemoryLifecycle;
  }
  throw new AppError(400, "INVALID_MEMORY_LIFECYCLE");
}

export function parseLocationContext(value: unknown): LocationContext | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isPlainObject(value)) {
    throw new AppError(400, "INVALID_LOCATION_PAYLOAD");
  }

  const lat = value.latitude === null ? null : asFiniteNumber(value.latitude);
  const lng = value.longitude === null ? null : asFiniteNumber(value.longitude);

  if (lat !== null && lat !== undefined && Math.abs(lat) > 90) {
    throw new AppError(400, "INVALID_COORDINATES");
  }
  if (lng !== null && lng !== undefined && Math.abs(lng) > 180) {
    throw new AppError(400, "INVALID_COORDINATES");
  }

  return {
    locationName:
      value.locationName === null
        ? null
        : typeof value.locationName === "string"
          ? value.locationName
          : undefined,
    businessDistrict:
      value.businessDistrict === null
        ? null
        : typeof value.businessDistrict === "string"
          ? value.businessDistrict
          : undefined,
    latitude: lat,
    longitude: lng,
    geofenceRadiusMeters:
      value.geofenceRadiusMeters !== undefined
        ? clampInt(
            value.geofenceRadiusMeters,
            GEOFENCE_DEFAULT_RADIUS_M,
            GEOFENCE_MIN_RADIUS_M,
            GEOFENCE_MAX_RADIUS_M
          )
        : undefined,
    geofenceEnabled:
      typeof value.geofenceEnabled === "boolean" ? value.geofenceEnabled : undefined,
  };
}

export function parseFieldsObject<T extends Partial<ExtractedFields>>(
  value: unknown,
  errorCode: string
): T | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isPlainObject(value)) {
    throw new AppError(400, errorCode);
  }
  return value as T;
}

export interface ValidatedRecentMemoryHint {
  memoryId: string;
  title: string;
  category: string;
  locationName?: string;
}

export function parseRecentMemoryHints(
  value: unknown
): ValidatedRecentMemoryHint[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: ValidatedRecentMemoryHint[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) continue;
    const memoryId = asTrimmedString(item.memoryId);
    const title = asTrimmedString(item.title);
    if (!memoryId || !title) continue;
    result.push({
      memoryId,
      title,
      category: asTrimmedString(item.category) || "other",
      locationName: asOptionalTrimmedString(item.locationName),
    });
  }
  return result;
}

export interface ValidatedVoiceRouteMemory {
  memoryId: string;
  title: string;
  userNote?: string;
  category?: string;
  locationName?: string;
  capturedAt?: string;
  urgencyBadge?: string;
}

export function parseVoiceRouteMemories(
  value: unknown
): ValidatedVoiceRouteMemory[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: ValidatedVoiceRouteMemory[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) continue;
    const memoryId = asTrimmedString(item.memoryId);
    const title = asTrimmedString(item.title);
    if (!memoryId || !title) continue;
    result.push({
      memoryId,
      title,
      userNote: asOptionalString(item.userNote),
      category: asOptionalTrimmedString(item.category),
      locationName: asOptionalTrimmedString(item.locationName),
      capturedAt: asOptionalTrimmedString(item.capturedAt),
      urgencyBadge: asOptionalTrimmedString(item.urgencyBadge),
    });
  }
  return result;
}
