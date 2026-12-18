import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { env } from "./config/env.js";
import {
  exchangeHuaweiAuthCode,
  revokeRefreshToken,
  sendSmsOtp,
  signToken,
  verifySmsOtp,
  verifyToken,
} from "./services/auth.service.js";
import {
  createPresignedReadUrl,
  createPresignedUploadUrl,
  deleteS3Objects,
} from "./services/s3.service.js";
import {
  analyzePhotoVisionFree,
  enrichMotivationFree,
  extractStructuredMemoryFree,
  routeVoiceIntentFree,
} from "./services/ai.openrouter.js";
import { resolveScenicPoi } from "./services/poi.service.js";
import { readWebCoverFromS3 } from "./services/web-image.service.js";
import { createDsqlStoreFromEnv } from "./store/dsql.store.js";
import { store } from "./store/memory.store.js";

const activeStore = createDsqlStoreFromEnv() ?? store;

interface HttpRequestContext {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string | undefined>;
  body: Record<string, unknown>;
}

interface HttpResponsePayload {
  status: number;
  body: unknown;
}

function getBearerUserId(headers: Record<string, string | undefined>): string {
  const authHeader = headers["authorization"] || headers["Authorization"] || "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) throw new Error("UNAUTHORIZED");
  const payload = verifyToken(match[1], "access");
  return payload.sub;
}

export async function routeRequest(ctx: HttpRequestContext): Promise<HttpResponsePayload> {
  const { method, path, query, headers, body } = ctx;

  try {
    // Health
    if (method === "GET" && path === "/health") {
      return {
        status: 200,
        body: {
          service: "memora-server",
          version: "0.3-prototype",
          storageBackend: env.dsqlClusterEndpoint ? "aurora-dsql" : "in-memory-prototype",
          freeAiEnabled: Boolean(env.openRouterApiKey),
          freeTextModel: env.openRouterFreeTextModel,
          awsRegion: env.awsRegion,
        },
      };
    }

    // 1. Auth: Huawei Account Kit login
    if (method === "POST" && path === "/v1/auth/huawei") {
      const code = String(body.authorizationCode ?? "");
      const { unionId, displayName } = await exchangeHuaweiAuthCode(code);
      const { user, isNewUser, defaultSpace } = await activeStore.findOrCreateUserByIdentity(
        "huawei",
        unionId,
        displayName
      );
      const access = signToken(user.userId, "access");
      const refresh = signToken(user.userId, "refresh");
      return {
        status: 200,
        body: {
          user,
          isNewUser,
          defaultSpaceId: defaultSpace.spaceId,
          accessToken: access.token,
          accessExpiresIn: access.expiresIn,
          refreshToken: refresh.token,
          refreshExpiresIn: refresh.expiresIn,
        },
      };
    }

    // 2. Auth: SMS OTP send & verify
    if (method === "POST" && path === "/v1/auth/sms/send") {
      const phone = String(body.phone ?? "");
      const result = sendSmsOtp(phone);
      return { status: 200, body: result };
    }

    if (method === "POST" && path === "/v1/auth/sms/verify") {
      const phone = String(body.phone ?? "");
      const code = String(body.code ?? "");
      verifySmsOtp(phone, code);
      const { user, isNewUser, defaultSpace } = await activeStore.findOrCreateUserByIdentity("phone", phone);
      const access = signToken(user.userId, "access");
      const refresh = signToken(user.userId, "refresh");
      return {
        status: 200,
        body: {
          user,
          isNewUser,
          defaultSpaceId: defaultSpace.spaceId,
          accessToken: access.token,
          accessExpiresIn: access.expiresIn,
          refreshToken: refresh.token,
          refreshExpiresIn: refresh.expiresIn,
        },
      };
    }

    // 3. Auth: Refresh token rotation
    if (method === "POST" && path === "/v1/auth/refresh") {
      const refreshToken = String(body.refreshToken ?? "");
      const payload = verifyToken(refreshToken, "refresh");
      revokeRefreshToken(payload.jti);
      const access = signToken(payload.sub, "access");
      const refresh = signToken(payload.sub, "refresh");
      return {
        status: 200,
        body: {
          accessToken: access.token,
          accessExpiresIn: access.expiresIn,
          refreshToken: refresh.token,
          refreshExpiresIn: refresh.expiresIn,
        },
      };
    }

    // 3b. Prototype Voice-First Motivation Understanding & Auto Web Cover Image
    // Accessible in local-first guest mode so voice-first capture works on first launch.
    if (method === "POST" && path === "/v1/ai/enrich-motivation") {
      const result = await enrichMotivationFree({
        voiceText: typeof body.voiceText === "string" ? body.voiceText : undefined,
        ocrText: typeof body.ocrText === "string" ? body.ocrText : undefined,
        hasLocalPhoto: Boolean(body.hasLocalPhoto),
        currentDistrict: typeof body.currentDistrict === "string" ? body.currentDistrict : undefined,
        recentMemories: Array.isArray(body.recentMemories)
          ? (body.recentMemories as Array<{
              memoryId: string;
              title: string;
              category: string;
              locationName?: string;
            }>)
          : undefined,
      });
      return { status: 200, body: result };
    }

    // 3c. Scenic Spot & Nearby Landmark POI Resolver (Upgrades "xx区xx弄xx号" -> "雷峰塔" / "灵隐寺" / "西湖银泰")
    if (method === "POST" && path === "/v1/geo/resolve-poi") {
      const lat = Number(body.latitude);
      const lng = Number(body.longitude);
      const result = await resolveScenicPoi({
        latitude: lat,
        longitude: lng,
        rawAddress: typeof body.rawAddress === "string" ? body.rawAddress : undefined,
        rawDistrict: typeof body.rawDistrict === "string" ? body.rawDistrict : undefined,
      });
      return { status: 200, body: result };
    }

    // 3d. Live AI SAVE-vs-ASK Voice Intent Router + Semantic Recall
    if (method === "POST" && path === "/v1/ai/route-intent") {
      const result = await routeVoiceIntentFree({
        voiceText: String(body.voiceText ?? ""),
        memories: Array.isArray(body.memories)
          ? (body.memories as Array<{
              memoryId: string;
              title: string;
              userNote?: string;
              category?: string;
              locationName?: string;
              capturedAt?: string;
              urgencyBadge?: string;
            }>)
          : undefined,
      });
      return { status: 200, body: result };
    }

    // 3e. Real Multimodal Photo Vision (ModelScope Qwen3.8-Flash-Next -> Zhipu glm-4v-flash -> OpenRouter VL)
    if (method === "POST" && path === "/v1/ai/analyze-photo") {
      const result = await analyzePhotoVisionFree({
        imageBase64: String(body.imageBase64 ?? ""),
        mimeType: typeof body.mimeType === "string" ? body.mimeType : "image/jpeg",
        ocrText: typeof body.ocrText === "string" ? body.ocrText : undefined,
        userNote: typeof body.userNote === "string" ? body.userNote : undefined,
        locationName: typeof body.locationName === "string" ? body.locationName : undefined,
        photoTakenLabel: typeof body.photoTakenLabel === "string" ? body.photoTakenLabel : undefined,
      });
      return { status: 200, body: result };
    }

    // Protected routes below
    const userId = getBearerUserId(headers);

    // 4. Account self-service deletion (HarmonyOS AppGallery mandatory compliance)
    if (method === "DELETE" && path === "/v1/account") {
      const { deletedObjectKeys } = await activeStore.deleteAccount(userId);
      if (deletedObjectKeys.length > 0) {
        await deleteS3Objects(deletedObjectKeys).catch(() => undefined);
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
      const name = String(body.name ?? "");
      const spaceType = body.spaceType === "shared" ? "shared" : "personal";
      const space = await activeStore.createSpace(userId, name, spaceType);
      return { status: 201, body: { space } };
    }

    if (method === "POST" && path === "/v1/spaces/join") {
      const inviteCode = String(body.inviteCode ?? "");
      const result = await activeStore.joinSharedSpaceByInviteCode(userId, inviteCode);
      return { status: 200, body: result };
    }

    // 6. S3 Presigned Upload & Read URLs
    if (method === "POST" && path === "/v1/assets/presign-upload") {
      const spaceId = String(body.spaceId ?? "");
      await activeStore.assertSpaceRole(spaceId, userId, ["owner", "editor"]);
      const result = await createPresignedUploadUrl({
        spaceId,
        assetId: String(body.assetId ?? crypto.randomUUID()),
        mimeType: String(body.mimeType ?? "image/jpeg"),
        byteSize: Number(body.byteSize ?? 0),
        sha256: String(body.sha256 ?? ""),
        kind: body.kind === "thumb" ? "thumb" : "original",
      });
      return { status: 200, body: result };
    }

    if (method === "POST" && path === "/v1/assets/presign-read") {
      const spaceId = String(body.spaceId ?? "");
      const objectKey = String(body.objectKey ?? "");
      await activeStore.assertSpaceRole(spaceId, userId, ["owner", "editor", "viewer"]);
      if (!objectKey.startsWith(`spaces/${spaceId}/`)) {
        throw new Error("FORBIDDEN_ASSET_KEY");
      }
      const result = await createPresignedReadUrl(objectKey);
      return { status: 200, body: result };
    }

    // 7. Memories upsert & Asset registration
    if (method === "POST" && path === "/v1/memories") {
      const memory = await activeStore.upsertMemory(userId, {
        memoryId: typeof body.memoryId === "string" ? body.memoryId : undefined,
        spaceId: String(body.spaceId ?? ""),
        threadId: typeof body.threadId === "string" ? body.threadId : undefined,
        lifecycle: body.lifecycle as "active" | "archived" | "temp" | "deleted" | undefined,
        expireArchiveAt:
          typeof body.expireArchiveAt === "string" ? body.expireArchiveAt : undefined,
        title: typeof body.title === "string" ? body.title : undefined,
        userNote: typeof body.userNote === "string" ? body.userNote : undefined,
        attachedUrl: typeof body.attachedUrl === "string" ? body.attachedUrl : undefined,
        location: (body.location as Record<string, unknown> | undefined) ?? undefined,
        aiFields: (body.aiFields as Record<string, unknown> | undefined) ?? undefined,
        userFields: (body.userFields as Record<string, unknown> | undefined) ?? undefined,
      });
      return { status: 200, body: { memory } };
    }

    if (method === "POST" && path === "/v1/assets") {
      const asset = await activeStore.registerAsset(userId, {
        assetId: typeof body.assetId === "string" ? body.assetId : undefined,
        memoryId: String(body.memoryId ?? ""),
        spaceId: String(body.spaceId ?? ""),
        sha256: String(body.sha256 ?? ""),
        s3OriginalKey: String(body.s3OriginalKey ?? ""),
        s3ThumbKey: typeof body.s3ThumbKey === "string" ? body.s3ThumbKey : undefined,
        mimeType: String(body.mimeType ?? "image/jpeg"),
        byteSize: Number(body.byteSize ?? 0),
        ocrText: String(body.ocrText ?? ""),
        capturedAt: typeof body.capturedAt === "string" ? body.capturedAt : undefined,
      });
      return { status: 201, body: { asset } };
    }

    // 8. Content-level organization: Memory Links & Threading
    if (method === "POST" && path === "/v1/links") {
      const link = await activeStore.createMemoryLink(userId, {
        spaceId: String(body.spaceId ?? ""),
        fromMemoryId: String(body.fromMemoryId ?? ""),
        toMemoryId: String(body.toMemoryId ?? ""),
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
      const spaceId = query.get("spaceId") ?? "";
      const cursor = Number(query.get("cursor") ?? 0);
      const data = await activeStore.syncSpaceChanges(userId, spaceId, Number.isFinite(cursor) ? cursor : 0);
      return { status: 200, body: data };
    }

    // 10. Optional Prototype Free Model Channel (OpenRouter Free Tier, OCR text + user note only)
    if (method === "POST" && path === "/v1/ai/free-extract") {
      const result = await extractStructuredMemoryFree({
        ocrText: String(body.ocrText ?? ""),
        userNote: typeof body.userNote === "string" ? body.userNote : undefined,
        capturedDateIso:
          typeof body.capturedDateIso === "string" ? body.capturedDateIso : undefined,
      });
      return { status: 200, body: result };
    }

    // 11. HarmonyOS Push Kit device token registration
    if (method === "POST" && path === "/v1/devices/push-token") {
      const record = await activeStore.registerDevicePushToken(userId, {
        deviceId: String(body.deviceId ?? ""),
        pushToken: String(body.pushToken ?? ""),
        proactivePushEnabled: body.proactivePushEnabled !== false,
        dailyPushCap: typeof body.dailyPushCap === "number" ? body.dailyPushCap : 3,
      });
      return { status: 200, body: { device: record } };
    }

    // 12. Proactive "Mind-Reader" contextual recommendations (location geofence + deadlines)
    if (method === "POST" && path === "/v1/recommendations/context") {
      const recommendations = await activeStore.computeContextRecommendations(userId, {
        businessDistrict:
          typeof body.businessDistrict === "string" ? body.businessDistrict : undefined,
        latitude: typeof body.latitude === "number" ? body.latitude : undefined,
        longitude: typeof body.longitude === "number" ? body.longitude : undefined,
        limit: typeof body.limit === "number" ? body.limit : 3,
      });
      return { status: 200, body: { recommendations } };
    }

    return { status: 404, body: { error: "NOT_FOUND" } };
  } catch (err) {
    const message = err instanceof Error ? err.message : "INTERNAL_ERROR";
    const status =
      message === "UNAUTHORIZED" ||
      message.startsWith("INVALID_TOKEN") ||
      message === "TOKEN_EXPIRED" ||
      message === "TOKEN_REVOKED"
        ? 401
        : message.startsWith("FORBIDDEN")
          ? 403
          : message.includes("NOT_FOUND")
            ? 404
            : message === "OTP_RATE_LIMITED"
              ? 429
              : 400;
    return { status, body: { error: message } };
  }
}

// AWS API Gateway HTTP API (v2) Lambda Handler
export async function handler(event: {
  rawPath?: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  body?: string | null;
  requestContext?: { http?: { method?: string } };
}) {
  const method = event.requestContext?.http?.method ?? "GET";
  const path = event.rawPath ?? "/";
  const query = new URLSearchParams(event.rawQueryString ?? "");

  // Direct binary image proxy for AI auto-fetched web covers (fast & reliable over API Gateway in China)
  if (method === "GET" && path === "/v1/media/cover") {
    const key = query.get("key") ?? "";
    const obj = await readWebCoverFromS3(key);
    if (!obj) {
      return {
        statusCode: 404,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: "COVER_NOT_FOUND" }),
      };
    }
    return {
      statusCode: 200,
      headers: {
        "Content-Type": obj.contentType,
        "Cache-Control": "public, max-age=86400",
      },
      body: obj.base64,
      isBase64Encoded: true,
    };
  }
  let parsedBody: Record<string, unknown> = {};
  if (event.body) {
    try {
      parsedBody = JSON.parse(event.body) as Record<string, unknown>;
    } catch {
      return {
        statusCode: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: "INVALID_JSON_BODY" }),
      };
    }
  }
  const res = await routeRequest({
    method,
    path,
    query,
    headers: event.headers ?? {},
    body: parsedBody,
  });
  return {
    statusCode: res.status,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(res.body),
  };
}

// Local prototype server entrypoint
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

const isMain = process.argv[1]?.endsWith("index.ts") || process.argv[1]?.endsWith("index.js");
if (isMain) {
  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", `http://localhost:${env.port}`);
    let body: Record<string, unknown> = {};
    if (req.method && !["GET", "HEAD"].includes(req.method)) {
      try {
        body = await readJsonBody(req);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "INVALID_JSON_BODY" }));
        return;
      }
    }

    const result = await routeRequest({
      method: req.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      headers: req.headers as Record<string, string | undefined>,
      body,
    });

    res.writeHead(result.status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(result.body));
  });

  server.listen(env.port, () => {
    console.log(`[memora-server] Prototype API listening on http://localhost:${env.port}`);
  });
}
