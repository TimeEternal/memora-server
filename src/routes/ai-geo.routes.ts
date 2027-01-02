import {
  CONTENT_TYPE_NOSNIFF_HEADER,
  COVER_CACHE_CONTROL_HEADER,
} from "../config/constants.js";
import {
  analyzePhotoVisionFree,
  enrichMotivationFree,
  routeVoiceIntentFree,
} from "../services/ai.openrouter.js";
import { resolveScenicPoi } from "../services/poi.service.js";
import { readWebCoverFromS3 } from "../services/web-image.service.js";
import {
  asOptionalString,
  parseRecentMemoryHints,
  parseVoiceRouteMemories,
} from "../utils/validation.js";
import type { HttpRequestContext, HttpResponsePayload, RouteDeps } from "./types.js";

export async function handlePublicAiGeoRoutes(
  ctx: HttpRequestContext,
  deps?: Partial<RouteDeps>
): Promise<HttpResponsePayload | null> {
  const { method, path, query, body } = ctx;
  const readCoverFn = deps?.storage?.readWebCover ?? readWebCoverFromS3;
  const enrichFn = deps?.ai?.enrichMotivation ?? enrichMotivationFree;
  const routeIntentFn = deps?.ai?.routeVoiceIntent ?? routeVoiceIntentFree;
  const analyzePhotoFn = deps?.ai?.analyzePhotoVision ?? analyzePhotoVisionFree;
  const resolvePoiFn = deps?.poi?.resolveScenicPoi ?? resolveScenicPoi;

  // Direct binary image proxy for AI auto-fetched web covers
  if (method === "GET" && path === "/v1/media/cover") {
    const key = query.get("key") ?? "";
    const obj = await readCoverFn(key);
    if (!obj) {
      return {
        status: 404,
        body: { error: "COVER_NOT_FOUND" },
      };
    }
    return {
      status: 200,
      headers: {
        "Content-Type": obj.contentType,
        "Cache-Control": COVER_CACHE_CONTROL_HEADER,
        "X-Content-Type-Options": CONTENT_TYPE_NOSNIFF_HEADER,
      },
      body: obj.base64,
      isBase64Encoded: true,
    };
  }

  // Voice-First Motivation Understanding & Auto Web Cover Image
  // Accessible in local-first guest mode so voice-first capture works on first launch.
  if (method === "POST" && path === "/v1/ai/enrich-motivation") {
    const result = await enrichFn({
      voiceText: asOptionalString(body.voiceText),
      ocrText: asOptionalString(body.ocrText),
      hasLocalPhoto: Boolean(body.hasLocalPhoto),
      currentDistrict: asOptionalString(body.currentDistrict),
      recentMemories: parseRecentMemoryHints(body.recentMemories),
    });
    return { status: 200, body: result };
  }

  // Scenic Spot & Nearby Landmark POI Resolver
  if (method === "POST" && path === "/v1/geo/resolve-poi") {
    const lat = typeof body.latitude === "number" ? body.latitude : Number(body.latitude);
    const lng = typeof body.longitude === "number" ? body.longitude : Number(body.longitude);
    const result = await resolvePoiFn({
      latitude: lat,
      longitude: lng,
      rawAddress: asOptionalString(body.rawAddress),
      rawDistrict: asOptionalString(body.rawDistrict),
    });
    return { status: 200, body: result };
  }

  // Live AI SAVE-vs-ASK Voice Intent Router + Semantic Recall
  if (method === "POST" && path === "/v1/ai/route-intent") {
    const voiceText =
      asOptionalString(body.voiceText) ?? asOptionalString(body.utterance) ?? "";
    const result = await routeIntentFn({
      voiceText,
      memories: parseVoiceRouteMemories(body.memories),
    });
    return { status: 200, body: result };
  }

  // Real Multimodal Photo Vision Cascade
  if (method === "POST" && path === "/v1/ai/analyze-photo") {
    const result = await analyzePhotoFn({
      imageBase64: asOptionalString(body.imageBase64) ?? "",
      mimeType: asOptionalString(body.mimeType) ?? "image/jpeg",
      ocrText: asOptionalString(body.ocrText),
      userNote: asOptionalString(body.userNote),
      locationName: asOptionalString(body.locationName),
      photoTakenLabel: asOptionalString(body.photoTakenLabel),
    });
    return { status: 200, body: result };
  }

  return null;
}
