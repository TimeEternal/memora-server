import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildRankedMultimodalCascade,
  invokeMultimodalCascadeJson,
  type MultimodalProvider,
} from "../src/services/ai/cascade.js";
import {
  extractJsonObject,
  extractMessageTextContent,
  fallbackVoiceIntentHeuristic,
  fastExtractEntityForImage,
  normalizeVoiceRouteResult,
  stripThinkTags,
} from "../src/services/ai/parsers.js";
import { AppError } from "../src/utils/errors.js";

describe("multimodal cascade builder", () => {
  it("builds all 6 ranked providers in priority order and honors env overrides", () => {
    const cascade = buildRankedMultimodalCascade({
      modelScopeApiKey: "ms-key",
      modelScopeModel: "Qwen/Qwen3.8-Flash-Next",
      openRouterApiKey: "or-key",
      openRouterFreeVisionModel: "nvidia/nemotron-3.5-super-vl:free",
      zhipuApiKey: "zp-key",
      zhipuVisionModel: "glm-4v-flash",
    });

    assert.equal(cascade.length, 6);
    assert.deepEqual(
      cascade.map((p) => p.label),
      [
        "modelscope:Qwen/Qwen3.8-Flash-Next",
        "openrouter:nvidia/nemotron-3.5-super-vl:free",
        "openrouter:google/gemma-4-31b-it:free",
        "openrouter:google/gemma-4-26b-a4b-it:free",
        "zhipu:glm-4.1v-thinking-flash",
        "zhipu:glm-4v-flash",
      ]
    );
  });

  it("deduplicates models when custom override matches a fallback tier", () => {
    const cascade = buildRankedMultimodalCascade({
      modelScopeApiKey: "",
      modelScopeModel: "Qwen/Qwen3.8-Flash-Next",
      openRouterApiKey: "or-key",
      openRouterFreeVisionModel: "google/gemma-4-31b-it:free",
      zhipuApiKey: "zp-key",
      zhipuVisionModel: "glm-4.1v-thinking-flash",
    });

    assert.deepEqual(
      cascade.map((p) => p.label),
      [
        "openrouter:google/gemma-4-31b-it:free",
        "openrouter:google/gemma-4-26b-a4b-it:free",
        "zhipu:glm-4.1v-thinking-flash",
      ]
    );
  });
});

describe("AI response parsing and anti-hallucination guards", () => {
  it("strips think tags and parses fenced or prose-wrapped JSON objects", () => {
    const raw = `<think>internal reasoning</think>\n\`\`\`json\n{"intent":"save","confidence":0.9}\n\`\`\``;
    const parsed = extractJsonObject(stripThinkTags(raw));
    assert.deepEqual(parsed, { intent: "save", confidence: 0.9 });

    assert.equal(
      extractMessageTextContent([{ type: "text", text: '{"ok":' }, { type: "text", text: "true}" }]),
      '{"ok":true}'
    );

    assert.throws(
      () => extractJsonObject("no braces here"),
      (err: unknown) => err instanceof AppError && err.status === 502 && err.code === "AI_RESPONSE_NOT_JSON"
    );
    assert.throws(
      () => extractJsonObject("{broken: json}"),
      (err: unknown) => err instanceof AppError && err.status === 502 && err.code === "AI_RESPONSE_NOT_JSON"
    );
  });

  it("filters hallucinated memory IDs and clamps confidence in voice route normalization", () => {
    const validIds = new Set(["mem-1", "mem-2"]);
    const normalized = normalizeVoiceRouteResult(
      {
        intent: "ask",
        confidence: 1.8,
        reason: "查询停车位",
        matchedMemoryIds: ["mem-1", "hallucinated-999", "mem-1"],
        directAnswer: "车停在 B2-086",
      },
      validIds,
      "modelscope:Qwen/Qwen3.8-Flash-Next"
    );

    assert.deepEqual(normalized, {
      intent: "ask",
      confidence: 1,
      reason: "查询停车位",
      matchedMemoryIds: ["mem-1"],
      directAnswer: "车停在 B2-086",
      model: "openrouter-free:modelscope:Qwen/Qwen3.8-Flash-Next",
    });

    const saveNormalized = normalizeVoiceRouteResult(
      {
        intent: "save",
        confidence: -0.5,
        reason: "记录新计划",
        matchedMemoryIds: ["mem-1"],
        directAnswer: "should be ignored",
      },
      validIds,
      "zhipu:glm-4v-flash"
    );
    assert.equal(saveNormalized?.confidence, 0);
    assert.deepEqual(saveNormalized?.matchedMemoryIds, []);
    assert.equal(saveNormalized?.directAnswer, null);
  });

  it("extracts entity cleanly for image search and applies voice fallback heuristics", () => {
    const dining = fastExtractEntityForImage("明天晚上约朋友去吃海底捞火锅");
    assert.equal(dining.category, "dining");
    assert.ok(dining.queryZh.includes("海底捞"));

    assert.equal(fallbackVoiceIntentHeuristic("我车停哪了？").intent, "ask");
    assert.equal(fallbackVoiceIntentHeuristic("记住车停在B2-086").intent, "save");
    assert.equal(fallbackVoiceIntentHeuristic("明天去吃海底捞").intent, "save");
  });
});

describe("multimodal cascade failover execution", () => {
  it("fails over across 429, network error, and invalid JSON to the first valid provider", async () => {
    const providers: MultimodalProvider[] = [
      { rank: 1, label: "p1", url: "https://p1.test", apiKey: "k1", model: "m1", textExtraBody: { enable_thinking: false } },
      { rank: 2, label: "p2", url: "https://p2.test", apiKey: "k2", model: "m2" },
      { rank: 3, label: "p3", url: "https://p3.test", apiKey: "k3", model: "m3" },
      { rank: 4, label: "p4", url: "https://p4.test", apiKey: "k4", model: "m4" },
    ];

    const calledUrls: string[] = [];
    const seenBodies: Record<string, Record<string, unknown>> = {};

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calledUrls.push(url);
      if (typeof init?.body === "string") {
        seenBodies[url] = JSON.parse(init.body) as Record<string, unknown>;
      }

      if (url === "https://p1.test") {
        return new Response("rate limited", { status: 429 });
      }
      if (url === "https://p2.test") {
        throw new Error("socket hang up");
      }
      if (url === "https://p3.test") {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "not valid json output" } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '<think>ok</think>{"title":"火锅打卡"}' } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const res = await invokeMultimodalCascadeJson({
      messages: [{ role: "user", content: "test" }],
      timeoutMs: 2000,
      maxTokens: 200,
      titleHeader: "Memora Test",
      includeTextExtraBody: true,
      providers,
      fetchImpl: mockFetch,
    });

    assert.deepEqual(calledUrls, [
      "https://p1.test",
      "https://p2.test",
      "https://p3.test",
      "https://p4.test",
    ]);
    assert.equal(seenBodies["https://p1.test"].enable_thinking, false);
    assert.deepEqual(res, {
      parsed: { title: "火锅打卡" },
      model: "p4",
    });
  });

  it("returns null when all providers fail", async () => {
    const providers: MultimodalProvider[] = [
      { rank: 1, label: "p1", url: "https://p1.test", apiKey: "k1", model: "m1" },
    ];
    const res = await invokeMultimodalCascadeJson({
      messages: [{ role: "user", content: "test" }],
      timeoutMs: 1000,
      maxTokens: 100,
      titleHeader: "Memora Test",
      includeTextExtraBody: false,
      providers,
      fetchImpl: async () => new Response("error", { status: 503 }),
    });
    assert.equal(res, null);
  });
});
