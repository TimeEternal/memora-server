import { env } from "../../config/env.js";
import { fetchWithTimeout, type FetchLike } from "../../utils/http.js";
import {
  extractJsonObject,
  extractMessageTextContent,
  stripThinkTags,
} from "./parsers.js";

export interface MultimodalProvider {
  rank: number;
  label: string;
  url: string;
  apiKey: string;
  model: string;
  textExtraBody?: Record<string, unknown>;
}

export interface CascadeEnvConfig {
  modelScopeApiKey: string;
  modelScopeModel: string;
  openRouterApiKey: string;
  openRouterFreeVisionModel: string;
  zhipuApiKey: string;
  zhipuVisionModel: string;
}

export interface MultimodalTierSpec {
  readonly rank: number;
  readonly providerPrefix: string;
  readonly url: string;
  readonly resolveApiKey: (config: CascadeEnvConfig) => string;
  readonly resolveModel: (config: CascadeEnvConfig) => string;
  readonly resolveTextExtraBody?: (model: string) => Record<string, unknown> | undefined;
}

const MODELSCOPE_URL = "https://api-inference.modelscope.cn/v1/chat/completions";
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const ZHIPU_URL = "https://open.bigmodel.cn/api/paas/v4/chat/completions";
const DEFAULT_OPENROUTER_VISION_MODEL = "nvidia/nemotron-3.5-super-vl:free";
const DEFAULT_CASCADE_TEMPERATURE = 0.15;

/**
 * Declarative 6-tier Multimodal (Vision + Text) Cascade strategy specs, ordered strictly
 * from highest benchmark quality to fastest permanently-free reliability floor:
 *  #1 ModelScope Qwen/Qwen3.8-Flash-Next          (Top Chinese + fine-grained VL)
 *  #2 OpenRouter OPENROUTER_FREE_VISION_MODEL     (Default: nvidia/nemotron-3.5-super-vl:free)
 *  #3 OpenRouter google/gemma-4-31b-it:free        (Google Gemma 4 31B dense VL)
 *  #4 OpenRouter google/gemma-4-26b-a4b-it:free    (Google Gemma 4 26B MoE VL)
 *  #5 Zhipu glm-4.1v-thinking-flash                (Chinese thinking VL, ~1.9s)
 *  #6 Zhipu ZHIPU_VISION_MODEL                     (Default: glm-4v-flash, ~1.4s)
 */
export const DEFAULT_MULTIMODAL_TIER_SPECS: readonly MultimodalTierSpec[] = [
  {
    rank: 1,
    providerPrefix: "modelscope",
    url: MODELSCOPE_URL,
    resolveApiKey: (cfg) => cfg.modelScopeApiKey,
    resolveModel: (cfg) => cfg.modelScopeModel,
    resolveTextExtraBody: () => ({ enable_thinking: false }),
  },
  {
    rank: 2,
    providerPrefix: "openrouter",
    url: OPENROUTER_URL,
    resolveApiKey: (cfg) => cfg.openRouterApiKey,
    resolveModel: (cfg) => cfg.openRouterFreeVisionModel || DEFAULT_OPENROUTER_VISION_MODEL,
    resolveTextExtraBody: (model) =>
      model.includes("nemotron") ? { reasoning: { effort: "none" } } : undefined,
  },
  {
    rank: 3,
    providerPrefix: "openrouter",
    url: OPENROUTER_URL,
    resolveApiKey: (cfg) => cfg.openRouterApiKey,
    resolveModel: () => "google/gemma-4-31b-it:free",
  },
  {
    rank: 4,
    providerPrefix: "openrouter",
    url: OPENROUTER_URL,
    resolveApiKey: (cfg) => cfg.openRouterApiKey,
    resolveModel: () => "google/gemma-4-26b-a4b-it:free",
  },
  {
    rank: 5,
    providerPrefix: "zhipu",
    url: ZHIPU_URL,
    resolveApiKey: (cfg) => cfg.zhipuApiKey,
    resolveModel: () => "glm-4.1v-thinking-flash",
  },
  {
    rank: 6,
    providerPrefix: "zhipu",
    url: ZHIPU_URL,
    resolveApiKey: (cfg) => cfg.zhipuApiKey,
    resolveModel: (cfg) => cfg.zhipuVisionModel,
  },
];

export function buildRankedMultimodalCascade(
  config: CascadeEnvConfig = env,
  tierSpecs: readonly MultimodalTierSpec[] = DEFAULT_MULTIMODAL_TIER_SPECS
): MultimodalProvider[] {
  const list: MultimodalProvider[] = [];
  const seenProviderModels = new Set<string>();

  for (const spec of tierSpecs) {
    const apiKey = spec.resolveApiKey(config).trim();
    const model = spec.resolveModel(config).trim();
    if (!apiKey || !model) {
      continue;
    }

    const dedupKey = `${spec.url}::${model}`;
    if (seenProviderModels.has(dedupKey)) {
      continue;
    }
    seenProviderModels.add(dedupKey);

    const textExtraBody = spec.resolveTextExtraBody?.(model);
    list.push({
      rank: spec.rank,
      label: `${spec.providerPrefix}:${model}`,
      url: spec.url,
      apiKey,
      model,
      ...(textExtraBody ? { textExtraBody } : {}),
    });
  }

  return list;
}

export interface CascadeChatMessage {
  role: "system" | "user";
  content:
    | string
    | Array<{ type: "image_url"; image_url: { url: string } } | { type: "text"; text: string }>;
}

export interface CascadeJsonCallOptions {
  messages: CascadeChatMessage[];
  timeoutMs: number;
  maxTokens: number;
  temperature?: number;
  titleHeader: string;
  includeTextExtraBody: boolean;
  providers?: MultimodalProvider[];
  fetchImpl?: FetchLike;
}

export async function invokeMultimodalCascadeJson(
  options: CascadeJsonCallOptions
): Promise<{ parsed: Record<string, unknown>; model: string } | null> {
  const attempts = options.providers ?? buildRankedMultimodalCascade();
  const fetchImpl = options.fetchImpl ?? fetch;

  for (const attempt of attempts) {
    try {
      const resp = await fetchWithTimeout(
        attempt.url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${attempt.apiKey}`,
            "X-Title": options.titleHeader,
          },
          body: JSON.stringify({
            model: attempt.model,
            messages: options.messages,
            temperature: options.temperature ?? DEFAULT_CASCADE_TEMPERATURE,
            max_tokens: options.maxTokens,
            ...(options.includeTextExtraBody ? (attempt.textExtraBody ?? {}) : {}),
          }),
        },
        options.timeoutMs,
        fetchImpl
      );

      if (!resp.ok) {
        await resp.body?.cancel().catch(() => undefined);
        continue;
      }

      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: unknown } }>;
      };
      const rawContent = extractMessageTextContent(data.choices?.[0]?.message?.content);
      if (!rawContent) {
        continue;
      }
      const stripped = stripThinkTags(rawContent);
      const parsed = extractJsonObject(stripped);
      return { parsed, model: attempt.label };
    } catch {
      continue;
    }
  }
  return null;
}
