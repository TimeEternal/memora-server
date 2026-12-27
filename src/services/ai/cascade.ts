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

const MODELSCOPE_URL = "https://api-inference.modelscope.cn/v1/chat/completions";
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const ZHIPU_URL = "https://open.bigmodel.cn/api/paas/v4/chat/completions";

/**
 * Unified Multimodal (Vision + Text) Cascade ordered strictly from highest benchmark quality
 * to fastest permanently-free reliability floor:
 *  #1 ModelScope Qwen/Qwen3.8-Flash-Next          (Top Chinese + fine-grained VL)
 *  #2 OpenRouter OPENROUTER_FREE_VISION_MODEL     (Default: nvidia/nemotron-3.5-super-vl:free)
 *  #3 OpenRouter google/gemma-4-31b-it:free        (Google Gemma 4 31B dense VL)
 *  #4 OpenRouter google/gemma-4-26b-a4b-it:free    (Google Gemma 4 26B MoE VL)
 *  #5 Zhipu glm-4.1v-thinking-flash                (Chinese thinking VL, ~1.9s)
 *  #6 Zhipu ZHIPU_VISION_MODEL                     (Default: glm-4v-flash, ~1.4s)
 */
export function buildRankedMultimodalCascade(
  config: CascadeEnvConfig = env
): MultimodalProvider[] {
  const list: MultimodalProvider[] = [];
  const seenProviderModels = new Set<string>();

  const pushUnique = (provider: MultimodalProvider) => {
    const dedupKey = `${provider.url}::${provider.model}`;
    if (!provider.model || seenProviderModels.has(dedupKey)) {
      return;
    }
    seenProviderModels.add(dedupKey);
    list.push(provider);
  };

  if (config.modelScopeApiKey) {
    pushUnique({
      rank: 1,
      label: `modelscope:${config.modelScopeModel}`,
      url: MODELSCOPE_URL,
      apiKey: config.modelScopeApiKey,
      model: config.modelScopeModel,
      textExtraBody: { enable_thinking: false },
    });
  }

  if (config.openRouterApiKey) {
    const primaryOpenRouterModel =
      config.openRouterFreeVisionModel || "nvidia/nemotron-3.5-super-vl:free";
    pushUnique({
      rank: 2,
      label: `openrouter:${primaryOpenRouterModel}`,
      url: OPENROUTER_URL,
      apiKey: config.openRouterApiKey,
      model: primaryOpenRouterModel,
      textExtraBody: primaryOpenRouterModel.includes("nemotron")
        ? { reasoning: { effort: "none" } }
        : undefined,
    });
    pushUnique({
      rank: 3,
      label: "openrouter:google/gemma-4-31b-it:free",
      url: OPENROUTER_URL,
      apiKey: config.openRouterApiKey,
      model: "google/gemma-4-31b-it:free",
    });
    pushUnique({
      rank: 4,
      label: "openrouter:google/gemma-4-26b-a4b-it:free",
      url: OPENROUTER_URL,
      apiKey: config.openRouterApiKey,
      model: "google/gemma-4-26b-a4b-it:free",
    });
  }

  if (config.zhipuApiKey) {
    pushUnique({
      rank: 5,
      label: "zhipu:glm-4.1v-thinking-flash",
      url: ZHIPU_URL,
      apiKey: config.zhipuApiKey,
      model: "glm-4.1v-thinking-flash",
    });
    pushUnique({
      rank: 6,
      label: `zhipu:${config.zhipuVisionModel}`,
      url: ZHIPU_URL,
      apiKey: config.zhipuApiKey,
      model: config.zhipuVisionModel,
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
            temperature: options.temperature ?? 0.15,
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
