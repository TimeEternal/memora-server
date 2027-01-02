import {
  inferCategoryFromText,
  normalizeMemoryCategory,
  type MemoryCategory,
} from "../../domain/memory-categories.js";
import type { ExtractedFields, VoiceIntent } from "../../types/domain.js";
import { AppError } from "../../utils/errors.js";
import { isPlainObject } from "../../utils/validation.js";

export const MAX_EXTRACTED_TITLE_LENGTH = 40;
export const MAX_CARD_TITLE_LENGTH = 24;
export const MAX_MOTIVATION_TAG_LENGTH = 10;
export const MAX_VOICE_REASON_LENGTH = 30;
export const MAX_ENTITY_QUERY_LENGTH = 12;
export const MAX_IMPLICIT_TAGS = 5;
const DEFAULT_LLM_VOICE_CONFIDENCE = 0.85;
const FALLBACK_HEURISTIC_CONFIDENCE = 0.65;

export function stripThinkTags(raw: string): string {
  return raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

export function extractMessageTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (isPlainObject(part) && typeof part.text === "string") {
        parts.push(part.text);
      }
    }
    return parts.join("");
  }
  return "";
}

export function extractJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new AppError(502, "AI_RESPONSE_NOT_JSON");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  } catch {
    throw new AppError(502, "AI_RESPONSE_NOT_JSON");
  }

  if (!isPlainObject(parsed)) {
    throw new AppError(502, "AI_RESPONSE_NOT_JSON");
  }
  return parsed;
}

export function asNullableNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") {
    return null;
  }
  return trimmed;
}

export function asStringList(value: unknown, maxItems?: number): string[] {
  if (!Array.isArray(value)) return [];
  const filtered = value.filter((x): x is string => typeof x === "string");
  return maxItems !== undefined ? filtered.slice(0, maxItems) : filtered;
}

export function normalizeExtractedFields(
  parsed: Record<string, unknown>,
  usedModel: string
): ExtractedFields {
  const category = normalizeMemoryCategory(parsed.category, "other");

  return {
    title:
      typeof parsed.title === "string"
        ? parsed.title.slice(0, MAX_EXTRACTED_TITLE_LENGTH)
        : undefined,
    category,
    expiryDate: typeof parsed.expiryDate === "string" ? parsed.expiryDate : null,
    expiryYearConfirmed: Boolean(parsed.expiryYearConfirmed),
    bookingDeadline:
      typeof parsed.bookingDeadline === "string" ? parsed.bookingDeadline : null,
    actionConditions: asStringList(parsed.actionConditions),
    merchantOrPlace:
      typeof parsed.merchantOrPlace === "string" ? parsed.merchantOrPlace : null,
    phoneNumber: typeof parsed.phoneNumber === "string" ? parsed.phoneNumber : null,
    pickupOrVoucherCode:
      typeof parsed.pickupOrVoucherCode === "string" ? parsed.pickupOrVoucherCode : null,
    amountPaid: typeof parsed.amountPaid === "string" ? parsed.amountPaid : null,
    implicitTags: asStringList(parsed.implicitTags, MAX_IMPLICIT_TAGS),
    suggestedRemindHint:
      typeof parsed.suggestedRemindHint === "string" ? parsed.suggestedRemindHint : null,
    modelSource: `openrouter-free:${usedModel}`,
  };
}

export function normalizePhotoVisionResult(
  parsed: Record<string, unknown>,
  locationName: string | undefined,
  modelLabel: string
): {
  title: string;
  motivationTag: string;
  motivationSummary: string;
  sceneDesc: string;
  category: MemoryCategory;
  merchantOrPlace: string | null;
  suggestedRemindHint: string | null;
  implicitTags: string[];
  model: string;
} {
  const titleVal = asNullableNonEmptyString(parsed.title);
  const tagVal = asNullableNonEmptyString(parsed.motivationTag);
  const summaryVal = asNullableNonEmptyString(parsed.motivationSummary);
  const sceneDesc = typeof parsed.sceneDesc === "string" ? parsed.sceneDesc.trim() : "";

  return {
    title: titleVal
      ? titleVal.slice(0, MAX_CARD_TITLE_LENGTH)
      : locationName
        ? `${locationName} 拾忆`
        : "实拍记忆",
    motivationTag: tagVal ? tagVal.slice(0, MAX_MOTIVATION_TAG_LENGTH) : "画面记录",
    motivationSummary: summaryVal ?? (sceneDesc || "已看懂照片画面并归档"),
    sceneDesc,
    category: normalizeMemoryCategory(parsed.category, "other"),
    merchantOrPlace: asNullableNonEmptyString(parsed.merchantOrPlace) ?? locationName ?? null,
    suggestedRemindHint: asNullableNonEmptyString(parsed.suggestedRemindHint),
    implicitTags: asStringList(parsed.implicitTags, MAX_IMPLICIT_TAGS),
    model: modelLabel,
  };
}

export function normalizeVoiceRouteResult(
  parsed: Record<string, unknown>,
  validMemoryIds: ReadonlySet<string>,
  modelLabel: string
): {
  intent: VoiceIntent;
  confidence: number;
  reason: string;
  matchedMemoryIds: string[];
  directAnswer: string | null;
  model: string;
} | null {
  if (parsed.intent !== "save" && parsed.intent !== "ask") {
    return null;
  }

  // Enforce anti-hallucination: only return memoryIds that actually exist in the request list.
  const matchedIds = Array.from(
    new Set(asStringList(parsed.matchedMemoryIds).filter((id) => validMemoryIds.has(id)))
  );

  const rawConfidence =
    typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence)
      ? parsed.confidence
      : DEFAULT_LLM_VOICE_CONFIDENCE;
  const confidence = Math.min(Math.max(rawConfidence, 0), 1);

  return {
    intent: parsed.intent,
    confidence,
    reason:
      typeof parsed.reason === "string"
        ? parsed.reason.slice(0, MAX_VOICE_REASON_LENGTH)
        : "AI 语义判定",
    matchedMemoryIds: parsed.intent === "ask" ? matchedIds : [],
    directAnswer:
      parsed.intent === "ask" ? asNullableNonEmptyString(parsed.directAnswer) : null,
    model: `openrouter-free:${modelLabel}`,
  };
}

export function fastExtractEntityForImage(text: string): {
  queryZh: string;
  category: MemoryCategory;
} {
  // Strip time/intent filler words cleanly without deleting the restaurant/entity name that follows.
  const cleaned = text
    .replace(
      /(明天|后天|今天|今晚|明晚|本周|下周|周末|周五|周六|周日|下班后?|中午|晚上|早上|上午|下午|我想去|我想吃|想吃|想去|去吃|要去|一起去|约朋友|约同事|带爸妈|和家人|帮我记|记住|我觉得|觉得|听说|推荐|太好吃了|很好吃|真好吃|超好吃|不错|很棒|打卡|吃一顿|吃个饭)/g,
      " "
    )
    .replace(/[，。！？,!?、\s]+/g, " ")
    .trim();

  return {
    queryZh: (cleaned.length >= 2 ? cleaned : text).slice(0, MAX_ENTITY_QUERY_LENGTH),
    category: inferCategoryFromText(text),
  };
}

export function fallbackVoiceIntentHeuristic(voiceText: string): {
  intent: VoiceIntent;
  confidence: number;
  reason: string;
  matchedMemoryIds: string[];
  directAnswer: string | null;
  model: string;
} {
  const looksLikeAsk =
    /[？?]|在哪|哪里|叫什么|多少钱|有哪些|快到期|帮我找|查一下|找一下|停哪|上次|之前.*存/.test(
      voiceText
    ) && !/帮我记|记一下|记住|提醒我|别忘了/.test(voiceText);

  return {
    intent: looksLikeAsk ? "ask" : "save",
    confidence: FALLBACK_HEURISTIC_CONFIDENCE,
    reason: "端侧规则降级判定",
    matchedMemoryIds: [],
    directAnswer: null,
    model: "fallback-heuristic",
  };
}
