import {
  DEFAULT_DAILY_PUSH_CAP,
  DEFAULT_RECOMMENDATION_LIMIT,
  EARTH_RADIUS_METERS,
  GEOFENCE_DEFAULT_RADIUS_M,
  MAX_DAILY_PUSH_CAP,
  MAX_RECOMMENDATION_LIMIT,
} from "../config/constants.js";
import {
  isMemoryTemporalExpired,
  resolveTemporalEvent,
} from "../services/temporal-resolver.js";
import type {
  ContextRecommendationItem,
  MemoryRecord,
} from "../types/domain.js";
import { AppError } from "../utils/errors.js";
import { clampInt } from "../utils/validation.js";
import type {
  ContextRecommendationInput,
  RegisterAssetInput,
  RegisterDevicePushTokenInput,
  UpsertMemoryInput,
} from "./store.interface.js";

export const DEFAULT_USER_NICKNAME = "拾忆用户";
export const DEFAULT_PERSONAL_SPACE_NAME = "我的拾忆";
export const DEFAULT_UNNAMED_SPACE_NAME = "未命名空间";
export const SHARED_SPACE_MAX_MEMBERS = 20;
export const INVITE_CODE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const UNMEASURED_DISTANCE_FALLBACK = 999_999;

export function haversineMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * EARTH_RADIUS_METERS * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

export function parseJsonOrNull<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function parseIsoTimestamp(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return new Date(String(value)).toISOString();
}

export function createMonotonicVersionGenerator(): () => number {
  let lastVersion = 0;
  return () => {
    const now = Date.now();
    lastVersion = now > lastVersion ? now : lastVersion + 1;
    return lastVersion;
  };
}

export function buildMergedMemoryRecord(params: {
  id: string;
  userId: string;
  input: UpsertMemoryInput;
  existing?: MemoryRecord;
  syncVersion: number;
  now: string;
}): MemoryRecord {
  const { id, userId, input, existing, syncVersion, now } = params;

  // Cross-space isolation guard: prevent overwriting another space's memory by guessing memoryId.
  if (existing && existing.spaceId !== input.spaceId) {
    throw new AppError(403, "FORBIDDEN_SPACE_ACCESS");
  }

  // Tombstone guard: late updates or AI callbacks cannot resurrect a deleted memory.
  if (existing && existing.lifecycle === "deleted" && input.lifecycle !== "deleted") {
    throw new AppError(400, "MEMORY_ALREADY_DELETED");
  }

  const mergedUserFields =
    input.userFields !== undefined
      ? { ...(existing?.userFields ?? {}), ...(input.userFields ?? {}) }
      : existing?.userFields ?? null;

  const refMs = Date.parse(now);
  const effectiveTitle = input.title !== undefined ? input.title : existing?.title ?? "";
  const effectiveNote = input.userNote !== undefined ? input.userNote : existing?.userNote ?? "";
  const rawAiFields = input.aiFields !== undefined ? input.aiFields : existing?.aiFields ?? null;
  const resolvedTemporal = resolveTemporalEvent(
    `${effectiveTitle} ${effectiveNote} ${rawAiFields?.bookingDeadline ?? ""} ${rawAiFields?.expiryDate ?? ""} ${rawAiFields?.suggestedRemindHint ?? ""}`,
    Number.isNaN(refMs) ? Date.now() : refMs
  );
  const mergedAiFields =
    rawAiFields || resolvedTemporal.eventAt
      ? {
          ...(rawAiFields ?? {}),
          eventAt: rawAiFields?.eventAt ?? resolvedTemporal.eventAt ?? null,
          remindAt: rawAiFields?.remindAt ?? resolvedTemporal.remindAt ?? null,
          expireArchiveAt:
            rawAiFields?.expireArchiveAt ?? resolvedTemporal.expireArchiveAt ?? null,
        }
      : null;
  const resolvedExpireArchiveAt =
    input.expireArchiveAt !== undefined
      ? input.expireArchiveAt
      : existing?.expireArchiveAt ??
        mergedAiFields?.expireArchiveAt ??
        resolvedTemporal.expireArchiveAt ??
        null;

  return {
    memoryId: id,
    spaceId: input.spaceId,
    threadId: input.threadId !== undefined ? input.threadId : existing?.threadId ?? null,
    creatorId: existing?.creatorId ?? userId,
    lifecycle: input.lifecycle ?? existing?.lifecycle ?? "active",
    expireArchiveAt: resolvedExpireArchiveAt,
    title: effectiveTitle,
    userNote: effectiveNote,
    attachedUrl:
      input.attachedUrl !== undefined ? input.attachedUrl : existing?.attachedUrl ?? null,
    location: input.location !== undefined ? input.location : existing?.location ?? null,
    aiFields: mergedAiFields,
    userFields: mergedUserFields,
    syncVersion,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

export function validateAssetRegistrationInput(input: RegisterAssetInput): void {
  if (!input.memoryId.trim() || !input.s3OriginalKey.trim()) {
    throw new AppError(400, "INVALID_ASSET_PAYLOAD");
  }
  if (
    input.s3OriginalKey.includes("..") ||
    (input.s3ThumbKey !== undefined && input.s3ThumbKey.includes(".."))
  ) {
    throw new AppError(403, "FORBIDDEN_ASSET_KEY");
  }
  if (!Number.isFinite(input.byteSize) || input.byteSize < 0) {
    throw new AppError(400, "INVALID_FILE_SIZE");
  }
}

export function normalizePushTokenInput(input: RegisterDevicePushTokenInput): {
  deviceId: string;
  pushToken: string;
  proactivePushEnabled: boolean;
  dailyPushCap: number;
} {
  const deviceId = input.deviceId.trim();
  const pushToken = input.pushToken.trim();
  if (!deviceId || !pushToken) {
    throw new AppError(400, "INVALID_PUSH_TOKEN_PAYLOAD");
  }
  return {
    deviceId,
    pushToken,
    proactivePushEnabled: input.proactivePushEnabled !== false,
    dailyPushCap: clampInt(input.dailyPushCap, DEFAULT_DAILY_PUSH_CAP, 0, MAX_DAILY_PUSH_CAP),
  };
}

export function rankContextRecommendations(
  memories: Iterable<MemoryRecord>,
  input: ContextRecommendationInput,
  nowMs = Date.now()
): ContextRecommendationItem[] {
  const results: ContextRecommendationItem[] = [];
  const maxItems = clampInt(
    input.limit,
    DEFAULT_RECOMMENDATION_LIMIT,
    1,
    MAX_RECOMMENDATION_LIMIT
  );
  const hasInputCoords =
    typeof input.latitude === "number" &&
    Number.isFinite(input.latitude) &&
    typeof input.longitude === "number" &&
    Number.isFinite(input.longitude);

  for (const mem of memories) {
    if (mem.lifecycle !== "active" && mem.lifecycle !== "temp") {
      continue;
    }
    if (isMemoryTemporalExpired(mem.expireArchiveAt, mem.aiFields?.eventAt, nowMs)) {
      continue;
    }

    const loc = mem.location;
    if (loc && loc.geofenceEnabled) {
      let distanceMeters: number | undefined;
      let matched = false;

      if (
        hasInputCoords &&
        typeof loc.latitude === "number" &&
        Number.isFinite(loc.latitude) &&
        typeof loc.longitude === "number" &&
        Number.isFinite(loc.longitude)
      ) {
        distanceMeters = haversineMeters(
          input.latitude as number,
          input.longitude as number,
          loc.latitude,
          loc.longitude
        );
        if (distanceMeters <= (loc.geofenceRadiusMeters ?? GEOFENCE_DEFAULT_RADIUS_M)) {
          matched = true;
        }
      } else if (
        input.businessDistrict &&
        loc.businessDistrict &&
        loc.businessDistrict.includes(input.businessDistrict)
      ) {
        matched = true;
      }

      if (matched) {
        results.push({
          memoryId: mem.memoryId,
          spaceId: mem.spaceId,
          title: mem.title,
          userNote: mem.userNote,
          triggerType: "geofence",
          distanceMeters,
          pushTitle: `到达${loc.businessDistrict || loc.locationName || "附近"}`,
          pushBody: `想起你存过的《${mem.title}》，点此查看原图`,
        });
        continue;
      }
    }

    if (mem.aiFields?.bookingDeadline || mem.aiFields?.expiryDate) {
      results.push({
        memoryId: mem.memoryId,
        spaceId: mem.spaceId,
        title: mem.title,
        userNote: mem.userNote,
        triggerType: "deadline",
        pushTitle: "行动时机提醒",
        pushBody: `《${mem.title}》有期限/预约要求，点此核对原图`,
      });
    }
  }

  results.sort((a, b) => {
    if (a.triggerType !== b.triggerType) {
      return a.triggerType === "geofence" ? -1 : 1;
    }
    return (
      (a.distanceMeters ?? UNMEASURED_DISTANCE_FALLBACK) -
      (b.distanceMeters ?? UNMEASURED_DISTANCE_FALLBACK)
    );
  });

  return results.slice(0, maxItems);
}
