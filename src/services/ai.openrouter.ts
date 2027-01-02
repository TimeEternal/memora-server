import { OpenRouter } from "@openrouter/sdk";
import { env } from "../config/env.js";
import {
  getCategoryDefaultMotivationTag,
  normalizeMemoryCategory,
  type MemoryCategory,
} from "../domain/memory-categories.js";
import type {
  CoverImageSource,
  ExtractedFields,
  VoiceIntent,
} from "../types/domain.js";
import { AppError } from "../utils/errors.js";
import type { FetchLike } from "../utils/http.js";
import { inspectBase64ImageHeader } from "../utils/image-metadata.js";
import {
  buildRankedMultimodalCascade,
  invokeMultimodalCascadeJson,
  type MultimodalProvider,
} from "./ai/cascade.js";
import {
  asNullableNonEmptyString,
  asStringList,
  extractJsonObject,
  fallbackVoiceIntentHeuristic,
  fastExtractEntityForImage,
  normalizeExtractedFields,
  normalizePhotoVisionResult,
  normalizeVoiceRouteResult,
} from "./ai/parsers.js";
import {
  FREE_EXTRACT_SYSTEM_PROMPT,
  MOTIVATION_SYSTEM_PROMPT,
  PHOTO_VISION_PROMPT,
  VOICE_ROUTE_PROMPT,
} from "./ai/prompts.js";
import { resolveScenicPoi, type ResolvedPoiResult } from "./poi.service.js";
import { findWebCoverImage, type WebCoverResult } from "./web-image.service.js";

/**
 * Prototype-only Free Model Channel using @openrouter/sdk and the 6-tier multimodal VL cascade.
 *
 * Design rules from v0.3 PRD:
 * 1. Server NEVER proxies paid LLM usage in v1 (BYOK runs directly from HarmonyOS client).
 * 2. The free extract channel only receives on-device OCR text + user note (never raw sensitive images)
 *    and routes to OpenRouter's free text model (~z-ai/glm-latest:free).
 * 3. Any rate limit (429) or upstream error degrades gracefully without failing memory save.
 */

export { buildRankedMultimodalCascade };

export interface FreeExtractInput {
  ocrText: string;
  userNote?: string;
  capturedDateIso?: string;
}

export interface FreeExtractResult {
  fields: ExtractedFields;
  model: string;
  reasoningTokens?: number;
}

export interface RecentMemoryHint {
  memoryId: string;
  title: string;
  category: string;
  locationName?: string;
}

export interface MotivationEnrichInput {
  voiceText?: string;
  ocrText?: string;
  hasLocalPhoto?: boolean;
  currentDistrict?: string;
  recentMemories?: RecentMemoryHint[];
}

export interface MotivationEnrichResult {
  title: string;
  motivationTag: string;
  motivationSummary: string;
  entityName: string | null;
  category: MemoryCategory;
  matchedRecentMemoryId: string | null;
  merchantOrPlace: string | null;
  suggestedRemindHint: string | null;
  implicitTags: string[];
  coverImageUrl: string | null;
  coverImageSource: CoverImageSource;
  entitySnippet: string | null;
  model: string;
}

export interface PhotoVisionInput {
  imageBase64: string;
  mimeType?: string;
  ocrText?: string;
  userNote?: string;
  locationName?: string;
  photoTakenLabel?: string;
}

export interface PhotoVisionResult {
  title: string;
  motivationTag: string;
  motivationSummary: string;
  sceneDesc: string;
  category: MemoryCategory;
  merchantOrPlace: string | null;
  suggestedRemindHint: string | null;
  implicitTags: string[];
  model: string;
}

export interface VoiceRouteResult {
  intent: VoiceIntent;
  confidence: number;
  reason: string;
  matchedMemoryIds: string[];
  directAnswer: string | null;
  model: string;
}

export interface AiExecutionDeps {
  providers?: MultimodalProvider[];
  fetchImpl?: FetchLike;
  resolvePoi?: (coords: { latitude: number; longitude: number }) => Promise<ResolvedPoiResult>;
  findCoverImage?: (
    queryZh: string,
    queryEn: string,
    category: string
  ) => Promise<WebCoverResult | null>;
}

const FREE_EXTRACT_TIMEOUT_MS = 15_000;
const FREE_EXTRACT_MAX_OCR_CHARS = 6_000;
const FAST_TEXT_TIMEOUT_MS = 5_000;
const FAST_TEXT_MAX_TOKENS = 300;
const PHOTO_VISION_TIMEOUT_MS = 7_500;
const PHOTO_VISION_MAX_TOKENS = 320;
const PHOTO_VISION_MAX_OCR_CHARS = 800;
const EXIF_POI_ENRICH_TIMEOUT_MS = 1_800;
const MIN_IMAGE_BASE64_LEN = 100;
const MAX_IMAGE_BASE64_LEN = 2_800_000;
const MAX_VOICE_ROUTE_CHARS = 400;
const MAX_VOICE_ROUTE_MEMORIES = 20;
const MAX_ENRICH_VOICE_CHARS = 500;
const MAX_ENRICH_OCR_CHARS = 2_000;
const MAX_RECENT_MEMORY_HINTS = 6;
const MAX_CARD_TITLE_CHARS = 24;
const MAX_FALLBACK_TITLE_CHARS = 18;
const MAX_MOTIVATION_TAG_CHARS = 10;
const MAX_IMPLICIT_TAGS = 5;

let cachedOpenRouterClient: { apiKey: string; client: OpenRouter } | null = null;

function getOpenRouterClient(): OpenRouter {
  if (!env.openRouterApiKey) {
    throw new AppError(503, "OPENROUTER_FREE_CHANNEL_NOT_CONFIGURED");
  }
  if (!cachedOpenRouterClient || cachedOpenRouterClient.apiKey !== env.openRouterApiKey) {
    cachedOpenRouterClient = {
      apiKey: env.openRouterApiKey,
      client: new OpenRouter({ apiKey: env.openRouterApiKey }),
    };
  }
  return cachedOpenRouterClient.client;
}

function normalizeVisionMimeType(candidate?: string): "image/jpeg" | "image/png" | "image/webp" {
  if (candidate === "image/png") return "image/png";
  if (candidate === "image/webp") return "image/webp";
  return "image/jpeg";
}

async function resolveExifLandmarkFast(
  coords: { latitude: number; longitude: number },
  resolvePoiImpl: (coords: { latitude: number; longitude: number }) => Promise<ResolvedPoiResult>
): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const poi = await Promise.race([
      resolvePoiImpl(coords),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), EXIF_POI_ENRICH_TIMEOUT_MS);
      }),
    ]);
    if (!poi || poi.source === "fallback" || !poi.poiName) {
      return undefined;
    }
    return poi.poiName;
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function extractStructuredMemoryFree(
  input: FreeExtractInput
): Promise<FreeExtractResult> {
  const ocrText = (input.ocrText ?? "").trim();
  const userNote = (input.userNote ?? "").trim();
  if (!ocrText && !userNote) {
    throw new AppError(400, "EMPTY_OCR_AND_NOTE");
  }

  const openrouter = getOpenRouterClient();
  const candidateModels = [env.openRouterFreeTextModel, "openrouter/free"].filter(
    (m, i, arr) => Boolean(m) && arr.indexOf(m) === i
  );

  const userMessage = [
    input.capturedDateIso ? `截图保存日期(仅作参考，不可当作有效期): ${input.capturedDateIso}` : "",
    `用户备注: ${userNote || "(无)"}`,
    `截图 OCR 原文:\n"""\n${ocrText.slice(0, FREE_EXTRACT_MAX_OCR_CHARS)}\n"""`,
  ]
    .filter(Boolean)
    .join("\n\n");

  let responseText = "";
  let reasoningTokens: number | undefined;
  let usedModel = candidateModels[0];
  let lastError: unknown;

  for (const model of candidateModels) {
    try {
      responseText = "";
      reasoningTokens = undefined;
      const stream = await openrouter.chat.send(
        {
          chatRequest: {
            model,
            messages: [
              { role: "system", content: FREE_EXTRACT_SYSTEM_PROMPT },
              { role: "user", content: userMessage },
            ],
            stream: true,
          },
        },
        { timeoutMs: FREE_EXTRACT_TIMEOUT_MS }
      );

      for await (const chunk of stream) {
        const content = chunk.choices[0]?.delta?.content;
        if (content) {
          responseText += content;
        }
        if (chunk.usage) {
          reasoningTokens = chunk.usage.completionTokensDetails?.reasoningTokens ?? undefined;
        }
      }
      usedModel = model;
      lastError = undefined;
      break;
    } catch (err) {
      lastError = err;
      const status = (err as { statusCode?: number })?.statusCode;
      if (status === 429 || status === 503) {
        continue; // Fallback to next free router model on upstream rate limit
      }
      throw new AppError(502, `OPENROUTER_REQUEST_FAILED_${status ?? "UNKNOWN"}`);
    }
  }

  if (lastError) {
    const status = (lastError as { statusCode?: number })?.statusCode;
    throw new AppError(429, `OPENROUTER_RATE_LIMITED_${status ?? 429}`);
  }

  const parsed = extractJsonObject(responseText);
  const fields = normalizeExtractedFields(parsed, usedModel);

  return { fields, model: usedModel, reasoningTokens };
}

export async function analyzePhotoVisionFree(
  input: PhotoVisionInput,
  deps: AiExecutionDeps = {}
): Promise<PhotoVisionResult> {
  const b64 = (input.imageBase64 ?? "").trim();
  const headerInfo = inspectBase64ImageHeader(b64);
  if (
    headerInfo.base64PayloadLength < MIN_IMAGE_BASE64_LEN ||
    headerInfo.base64PayloadLength > MAX_IMAGE_BASE64_LEN
  ) {
    throw new AppError(400, "INVALID_IMAGE_BASE64_SIZE");
  }

  const detectedMime =
    headerInfo.metadata.mimeType === "image/png" ||
    headerInfo.metadata.mimeType === "image/webp" ||
    headerInfo.metadata.mimeType === "image/jpeg"
      ? headerInfo.metadata.mimeType
      : undefined;
  const mime = normalizeVisionMimeType(
    detectedMime ?? headerInfo.declaredMimeType ?? input.mimeType
  );
  const dataUri = b64.startsWith("data:") ? b64 : `data:${mime};base64,${b64}`;

  // Auto-enrich missing timestamp and landmark from bounded EXIF header inspection
  const effectiveTakenLabel =
    input.photoTakenLabel?.trim() || headerInfo.metadata.capturedAtLabel;
  let effectiveLocationName = input.locationName?.trim() || undefined;
  if (!effectiveLocationName && headerInfo.metadata.gps) {
    const resolvePoiFn = deps.resolvePoi ?? ((coords) => resolveScenicPoi(coords));
    effectiveLocationName = await resolveExifLandmarkFast(
      headerInfo.metadata.gps,
      resolvePoiFn
    );
  }

  const contextLines = [
    effectiveLocationName ? `照片拍摄地点/地标: ${effectiveLocationName}` : "",
    effectiveTakenLabel ? `照片拍摄时间: ${effectiveTakenLabel}` : "",
    input.userNote ? `用户口述备注: ${input.userNote}` : "",
    input.ocrText ? `端侧 OCR 识别文字: ${input.ocrText.slice(0, PHOTO_VISION_MAX_OCR_CHARS)}` : "",
    PHOTO_VISION_PROMPT,
  ]
    .filter(Boolean)
    .join("\n\n");

  const result = await invokeMultimodalCascadeJson({
    messages: [
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: dataUri } },
          { type: "text", text: contextLines },
        ],
      },
    ],
    timeoutMs: PHOTO_VISION_TIMEOUT_MS,
    maxTokens: PHOTO_VISION_MAX_TOKENS,
    titleHeader: "Memora AWS Vision",
    includeTextExtraBody: false,
    providers: deps.providers,
    fetchImpl: deps.fetchImpl,
  });

  if (!result) {
    throw new AppError(503, "ALL_VISION_PROVIDERS_UNAVAILABLE");
  }

  return normalizePhotoVisionResult(result.parsed, effectiveLocationName, result.model);
}

export async function routeVoiceIntentFree(
  input: {
    voiceText: string;
    memories?: Array<{
      memoryId: string;
      title: string;
      userNote?: string;
      category?: string;
      locationName?: string;
      capturedAt?: string;
      urgencyBadge?: string;
    }>;
  },
  deps: AiExecutionDeps = {}
): Promise<VoiceRouteResult> {
  const voiceText = (input.voiceText ?? "").trim().slice(0, MAX_VOICE_ROUTE_CHARS);
  if (!voiceText) {
    return {
      intent: "save",
      confidence: 0.5,
      reason: "空文本默认记录",
      matchedMemoryIds: [],
      directAnswer: null,
      model: "fallback",
    };
  }

  const memoriesSlice = Array.isArray(input.memories)
    ? input.memories.slice(0, MAX_VOICE_ROUTE_MEMORIES)
    : [];
  const validMemoryIds = new Set(memoriesSlice.map((m) => m.memoryId));
  const memList =
    memoriesSlice.length > 0
      ? memoriesSlice
          .map(
            (m) =>
              `- id=${m.memoryId} | title=${m.title} | note=${m.userNote ?? ""} | loc=${m.locationName ?? ""} | time=${m.capturedAt ?? ""} | due=${m.urgencyBadge ?? ""}`
          )
          .join("\n")
      : "(暂无已存记忆)";

  const userMessage = `用户刚说的话: "${voiceText}"\n\n用户已存记忆列表:\n${memList}`;
  const llmRes = await invokeMultimodalCascadeJson({
    messages: [
      { role: "system", content: VOICE_ROUTE_PROMPT },
      { role: "user", content: userMessage },
    ],
    timeoutMs: FAST_TEXT_TIMEOUT_MS,
    maxTokens: FAST_TEXT_MAX_TOKENS,
    titleHeader: "Memora AWS",
    includeTextExtraBody: true,
    providers: deps.providers,
    fetchImpl: deps.fetchImpl,
  });

  if (llmRes) {
    const normalized = normalizeVoiceRouteResult(llmRes.parsed, validMemoryIds, llmRes.model);
    if (normalized) {
      return normalized;
    }
  }

  return fallbackVoiceIntentHeuristic(voiceText);
}

export async function enrichMotivationFree(
  input: MotivationEnrichInput,
  deps: AiExecutionDeps = {}
): Promise<MotivationEnrichResult> {
  const voiceText = (input.voiceText ?? "").trim().slice(0, MAX_ENRICH_VOICE_CHARS);
  const ocrText = (input.ocrText ?? "").trim().slice(0, MAX_ENRICH_OCR_CHARS);
  if (!voiceText && !ocrText) {
    throw new AppError(400, "EMPTY_VOICE_AND_OCR");
  }

  const findCoverFn = deps.findCoverImage ?? ((zh, en, cat) => findWebCoverImage(zh, en, cat));

  const recentSlice = Array.isArray(input.recentMemories)
    ? input.recentMemories.slice(0, MAX_RECENT_MEMORY_HINTS)
    : [];
  const validRecentIds = new Set(recentSlice.map((m) => m.memoryId));
  const recentSummary =
    recentSlice.length > 0
      ? recentSlice
          .map(
            (m) =>
              `- memoryId=${m.memoryId} | title=${m.title} | category=${m.category}${m.locationName ? ` | location=${m.locationName}` : ""}`
          )
          .join("\n")
      : "(无)";

  const userMessage = [
    input.currentDistrict ? `用户当前所在区域: ${input.currentDistrict}` : "",
    `用户是否有本地照片: ${input.hasLocalPhoto ? "是" : "否（纯语音或纯文字，需要判断关联最近记忆或联网配图）"}`,
    `用户刚说的话: ${voiceText || "(无)"}`,
    ocrText ? `图内 OCR 文字:\n"""\n${ocrText}\n"""` : "",
    `用户最近的记忆列表（若用户说“刚才那家/刚拍的”，可匹配其 memoryId）:\n${recentSummary}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const refersToRecent = /刚才|刚拍|那家|上面|前面/.test(voiceText);
  const preEntity = fastExtractEntityForImage(voiceText || ocrText);

  // Run fast cascade LLM and real-scene photo search in parallel for low total latency.
  const llmPromise = invokeMultimodalCascadeJson({
    messages: [
      { role: "system", content: MOTIVATION_SYSTEM_PROMPT },
      { role: "user", content: userMessage },
    ],
    timeoutMs: FAST_TEXT_TIMEOUT_MS,
    maxTokens: FAST_TEXT_MAX_TOKENS,
    titleHeader: "Memora AWS",
    includeTextExtraBody: true,
    providers: deps.providers,
    fetchImpl: deps.fetchImpl,
  });
  const preImagePromise =
    !input.hasLocalPhoto && !refersToRecent
      ? findCoverFn(preEntity.queryZh, "", preEntity.category)
      : Promise.resolve(null);

  const [llmRes, preCover] = await Promise.all([llmPromise, preImagePromise]);
  const parsed = llmRes?.parsed ?? null;
  const usedModel = llmRes?.model ?? "heuristic";

  const titleVal = parsed ? asNullableNonEmptyString(parsed.title) : null;
  const title = titleVal
    ? titleVal.slice(0, MAX_CARD_TITLE_CHARS)
    : preEntity.queryZh.length >= 2
      ? `${preEntity.queryZh} · 待打卡`
      : (voiceText || ocrText).slice(0, MAX_FALLBACK_TITLE_CHARS);

  const category = normalizeMemoryCategory(
    parsed ? asNullableNonEmptyString(parsed.category) : null,
    preEntity.category
  );

  const tagVal = parsed ? asNullableNonEmptyString(parsed.motivationTag) : null;
  const motivationTag = tagVal
    ? tagVal.slice(0, MAX_MOTIVATION_TAG_CHARS)
    : getCategoryDefaultMotivationTag(category);

  const motivationSummary =
    (parsed ? asNullableNonEmptyString(parsed.motivationSummary) : null) ?? (voiceText || title);
  const entityName =
    (parsed ? asNullableNonEmptyString(parsed.entityName) : null) ??
    (preEntity.queryZh.length >= 2 ? preEntity.queryZh : null);

  const rawMatchedRecentId = parsed ? asNullableNonEmptyString(parsed.matchedRecentMemoryId) : null;
  const matchedRecentMemoryId =
    rawMatchedRecentId && validRecentIds.has(rawMatchedRecentId) ? rawMatchedRecentId : null;

  const merchantOrPlace =
    (parsed ? asNullableNonEmptyString(parsed.merchantOrPlace) : null) ?? entityName;
  const suggestedRemindHint = parsed ? asNullableNonEmptyString(parsed.suggestedRemindHint) : null;
  const implicitTags = parsed ? asStringList(parsed.implicitTags, MAX_IMPLICIT_TAGS) : [];

  let finalCover = preCover;
  if (!finalCover && !input.hasLocalPhoto && !matchedRecentMemoryId) {
    const queryZh =
      (parsed ? asNullableNonEmptyString(parsed.imageSearchQueryZh) : null) ??
      entityName ??
      preEntity.queryZh;
    const queryEn = (parsed ? asNullableNonEmptyString(parsed.imageSearchQueryEn) : null) ?? "";
    finalCover = await findCoverFn(queryZh, queryEn, category);
  }

  return {
    title,
    motivationTag,
    motivationSummary,
    entityName,
    category,
    matchedRecentMemoryId,
    merchantOrPlace,
    suggestedRemindHint,
    implicitTags,
    coverImageUrl: !matchedRecentMemoryId && finalCover ? finalCover.imageUrl : null,
    coverImageSource: !matchedRecentMemoryId && finalCover ? finalCover.source : "none",
    entitySnippet: !matchedRecentMemoryId && finalCover ? (finalCover.entitySnippet ?? null) : null,
    model: parsed ? `openrouter-free:${usedModel}` : "fast-heuristic",
  };
}
