import crypto from "node:crypto";
import {
  DEFAULT_DAILY_PUSH_CAP,
  DEFAULT_RECOMMENDATION_LIMIT,
  SEARCH_DEFAULT_LIMIT,
} from "../config/constants.js";
import { extractStructuredMemoryFree } from "../services/ai.openrouter.js";
import {
  createPresignedReadUrl,
  createPresignedUploadUrl,
  deleteS3Objects,
} from "../services/s3.service.js";
import { executeAccessibleMemorySearch } from "../services/search/memory-search.service.js";
import type { ExtractedFields } from "../types/domain.js";
import { AppError } from "../utils/errors.js";
import {
  asFiniteNumber,
  asOptionalString,
  asOptionalTrimmedString,
  asTrimmedString,
  parseFieldsObject,
  parseLocationContext,
  parseMemoryLifecycle,
} from "../utils/validation.js";
import type { HttpRequestContext, HttpResponsePayload, RouteDeps } from "./types.js";

function asNullableString(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return typeof value === "string" ? value : undefined;
}

export async function handleWorkspaceRoutes(
  ctx: HttpRequestContext,
  userId: string,
  deps: RouteDeps
): Promise<HttpResponsePayload | null> {
  const { method, path, query, body } = ctx;
  const activeStore = deps.store;
  const presignUploadFn = deps.storage?.createPresignedUploadUrl ?? createPresignedUploadUrl;
  const presignReadFn = deps.storage?.createPresignedReadUrl ?? createPresignedReadUrl;
  const deleteObjectsFn = deps.storage?.deleteObjects ?? deleteS3Objects;
  const extractMemoryFn = deps.ai?.extractStructuredMemory ?? extractStructuredMemoryFree;

  // 4. Account self-service deletion (HarmonyOS AppGallery mandatory compliance)
  if (method === "DELETE" && path === "/v1/account") {
    const { deletedObjectKeys } = await activeStore.deleteAccount(userId);
    if (deletedObjectKeys.length > 0) {
      await deleteObjectsFn(deletedObjectKeys).catch((err) => {
        console.error(
          "[memora-server] Failed to purge S3 objects during account deletion:",
          err instanceof Error ? err.name : "UnknownError"
        );
      });
    }
    return {
      status: 200,
      body: { deleted: true, purgedAssets: deletedObjectKeys.length },
    };
  }

  // 5. Spaces (People-level organization: personal & shared spaces)
  if (method === "GET" && path === "/v1/spaces") {
    return { status: 200, body: { spaces: await activeStore.getUserSpaces(userId) } };
  }

  if (method === "POST" && path === "/v1/spaces") {
    const name = asOptionalString(body.name) ?? "";
    const spaceType = body.spaceType === "shared" ? "shared" : "personal";
    const space = await activeStore.createSpace(userId, name, spaceType);
    return { status: 201, body: { space } };
  }

  if (method === "POST" && path === "/v1/spaces/join") {
    const inviteCode = asTrimmedString(body.inviteCode);
    const result = await activeStore.joinSharedSpaceByInviteCode(userId, inviteCode);
    return { status: 200, body: result };
  }

  // 6. S3 Presigned Upload & Read URLs (concurrent role check & SigV4 presigning, auth-first precedence)
  if (method === "POST" && path === "/v1/assets/presign-upload") {
    const spaceId = asTrimmedString(body.spaceId);
    const rawByteSize =
      typeof body.byteSize === "number" ? body.byteSize : Number(body.byteSize ?? 0);
    const uploadReq = {
      spaceId,
      assetId: asOptionalTrimmedString(body.assetId) ?? crypto.randomUUID(),
      mimeType: asOptionalTrimmedString(body.mimeType) ?? "image/jpeg",
      byteSize: rawByteSize,
      sha256: asTrimmedString(body.sha256),
      kind: (body.kind === "thumb" ? "thumb" : "original") as "original" | "thumb",
    };
    const rolePromise = Promise.resolve(
      activeStore.assertSpaceRole(spaceId, userId, ["owner", "editor"])
    );
    const presignPromise = Promise.resolve().then(() => presignUploadFn(uploadReq));
    presignPromise.catch(() => undefined);
    await rolePromise;
    const result = await presignPromise;
    return { status: 200, body: result };
  }

  if (method === "POST" && path === "/v1/assets/presign-read") {
    const spaceId = asTrimmedString(body.spaceId);
    const objectKey = asTrimmedString(body.objectKey);
    if (!spaceId || !objectKey.startsWith(`spaces/${spaceId}/`) || objectKey.includes("..")) {
      await activeStore.assertSpaceRole(spaceId, userId, ["owner", "editor", "viewer"]);
      throw new AppError(403, "FORBIDDEN_ASSET_KEY");
    }
    const rolePromise = Promise.resolve(
      activeStore.assertSpaceRole(spaceId, userId, ["owner", "editor", "viewer"])
    );
    const presignPromise = Promise.resolve().then(() => presignReadFn(objectKey));
    presignPromise.catch(() => undefined);
    await rolePromise;
    const result = await presignPromise;
    return { status: 200, body: result };
  }

  // 7. Memories search, upsert & Asset registration
  if (method === "GET" && path === "/v1/memories/search") {
    const q = query.get("q") ?? "";
    const spaceId = (query.get("spaceId") ?? "").trim() || undefined;
    const includeArchivedParam = (query.get("includeArchived") ?? "").toLowerCase();
    const rawLimit = Number(query.get("limit") ?? SEARCH_DEFAULT_LIMIT);

    const searchResult = await executeAccessibleMemorySearch(activeStore, userId, {
      query: q,
      spaceId,
      includeArchived: includeArchivedParam === "true" || includeArchivedParam === "1",
      limit: rawLimit,
    });
    return {
      status: 200,
      body: searchResult,
    };
  }

  if (method === "POST" && path === "/v1/memories") {
    const memory = await activeStore.upsertMemory(userId, {
      memoryId: asOptionalTrimmedString(body.memoryId),
      spaceId: asTrimmedString(body.spaceId),
      threadId: asNullableString(body.threadId),
      lifecycle: parseMemoryLifecycle(body.lifecycle),
      expireArchiveAt: asNullableString(body.expireArchiveAt),
      title: asOptionalString(body.title),
      userNote: asOptionalString(body.userNote),
      attachedUrl: asNullableString(body.attachedUrl),
      location: parseLocationContext(body.location),
      aiFields: parseFieldsObject<ExtractedFields>(body.aiFields, "INVALID_AI_FIELDS"),
      userFields: parseFieldsObject<Partial<ExtractedFields>>(
        body.userFields,
        "INVALID_USER_FIELDS"
      ),
    });
    return { status: 200, body: { memory } };
  }

  if (method === "POST" && path === "/v1/assets") {
    const rawByteSize =
      typeof body.byteSize === "number" ? body.byteSize : Number(body.byteSize ?? 0);
    const asset = await activeStore.registerAsset(userId, {
      assetId: asOptionalTrimmedString(body.assetId),
      memoryId: asTrimmedString(body.memoryId),
      spaceId: asTrimmedString(body.spaceId),
      sha256: asTrimmedString(body.sha256),
      s3OriginalKey: asTrimmedString(body.s3OriginalKey),
      s3ThumbKey: asOptionalTrimmedString(body.s3ThumbKey),
      mimeType: asOptionalTrimmedString(body.mimeType) ?? "image/jpeg",
      byteSize: rawByteSize,
      width: asFiniteNumber(body.width),
      height: asFiniteNumber(body.height),
      ocrText: asOptionalString(body.ocrText) ?? "",
      capturedAt: asOptionalTrimmedString(body.capturedAt),
    });
    return { status: 201, body: { asset } };
  }

  // 8. Content-level organization: Memory Links & Threading
  if (method === "POST" && path === "/v1/links") {
    const link = await activeStore.createMemoryLink(userId, {
      spaceId: asTrimmedString(body.spaceId),
      fromMemoryId: asTrimmedString(body.fromMemoryId),
      toMemoryId: asTrimmedString(body.toMemoryId),
      relationType:
        body.relationType === "supersedes" || body.relationType === "supplement"
          ? body.relationType
          : "same_topic",
      source: body.source === "ai_suggested" ? "ai_suggested" : "user",
      confirmed: body.confirmed !== false,
    });
    return { status: 201, body: { link } };
  }

  // 9. Local-First Incremental Cursor Sync
  if (method === "GET" && path === "/v1/sync") {
    const spaceId = (query.get("spaceId") ?? "").trim();
    const rawCursor = Number(query.get("cursor") ?? 0);
    const cursor = Number.isFinite(rawCursor) && rawCursor >= 0 ? Math.floor(rawCursor) : 0;
    const data = await activeStore.syncSpaceChanges(userId, spaceId, cursor);
    return { status: 200, body: data };
  }

  // 10. Optional Prototype Free Model Channel (OpenRouter Free Tier, OCR text + user note only)
  if (method === "POST" && path === "/v1/ai/free-extract") {
    const result = await extractMemoryFn({
      ocrText: asOptionalString(body.ocrText) ?? "",
      userNote: asOptionalString(body.userNote),
      capturedDateIso: asOptionalTrimmedString(body.capturedDateIso),
    });
    return { status: 200, body: result };
  }

  // 11. HarmonyOS Push Kit device token registration
  if (method === "POST" && path === "/v1/devices/push-token") {
    const record = await activeStore.registerDevicePushToken(userId, {
      deviceId: asTrimmedString(body.deviceId),
      pushToken: asTrimmedString(body.pushToken),
      proactivePushEnabled: body.proactivePushEnabled !== false,
      dailyPushCap: asFiniteNumber(body.dailyPushCap) ?? DEFAULT_DAILY_PUSH_CAP,
    });
    return { status: 200, body: { device: record } };
  }

  // 12. Proactive contextual recommendations (location geofence + deadlines)
  if (method === "POST" && path === "/v1/recommendations/context") {
    const recommendations = await activeStore.computeContextRecommendations(userId, {
      businessDistrict: asOptionalTrimmedString(body.businessDistrict),
      latitude: asFiniteNumber(body.latitude),
      longitude: asFiniteNumber(body.longitude),
      limit: asFiniteNumber(body.limit) ?? DEFAULT_RECOMMENDATION_LIMIT,
    });
    return { status: 200, body: { recommendations } };
  }

  return null;
}
