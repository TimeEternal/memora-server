import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildRankedMultimodalCascade,
  invokeMultimodalCascadeJson,
  type MultimodalProvider,
  type MultimodalTierSpec,
} from "../src/services/ai/cascade.js";
import {
  analyzePhotoVisionFree,
  enrichMotivationFree,
} from "../src/services/ai.openrouter.js";
import {
  isMemoryCategory,
  matchesMemoryCategory,
  MEMORY_CATEGORY_IDS,
  normalizeMemoryCategory,
  resolveCategoryAlias,
} from "../src/domain/memory-categories.js";
import {
  FREE_EXTRACT_SYSTEM_PROMPT,
  MOTIVATION_SYSTEM_PROMPT,
  PHOTO_VISION_PROMPT,
} from "../src/services/ai/prompts.js";
import {
  extractJsonObject,
  extractMessageTextContent,
  fallbackVoiceIntentHeuristic,
  fastExtractEntityForImage,
  normalizeExtractedFields,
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

  it("supports custom MultimodalTierSpec extensions and unified 12-category registry", () => {
    const customSpecs: MultimodalTierSpec[] = [
      {
        rank: 1,
        providerPrefix: "local-vllm",
        url: "http://127.0.0.1:18080/v1/chat/completions",
        resolveApiKey: () => "local-token",
        resolveModel: () => "Qwen4-VL",
      },
    ];
    const customCascade = buildRankedMultimodalCascade(
      {
        modelScopeApiKey: "",
        modelScopeModel: "",
        openRouterApiKey: "",
        openRouterFreeVisionModel: "",
        zhipuApiKey: "",
        zhipuVisionModel: "",
      },
      customSpecs
    );
    assert.equal(customCascade.length, 1);
    assert.equal(customCascade[0].label, "local-vllm:Qwen4-VL");

    // Verify all 12 registered categories appear in every LLM generation prompt and parser
    for (const cat of MEMORY_CATEGORY_IDS) {
      assert.equal(isMemoryCategory(cat), true);
      assert.equal(normalizeMemoryCategory(cat), cat);
      const fields = normalizeExtractedFields({ category: cat, title: "测试" }, "test-model");
      assert.equal(fields.category, cat);
      assert.ok(
        FREE_EXTRACT_SYSTEM_PROMPT.includes(cat),
        `FREE_EXTRACT_SYSTEM_PROMPT missing category: ${cat}`
      );
      assert.ok(
        MOTIVATION_SYSTEM_PROMPT.includes(cat),
        `MOTIVATION_SYSTEM_PROMPT missing category: ${cat}`
      );
      assert.ok(
        PHOTO_VISION_PROMPT.includes(cat),
        `PHOTO_VISION_PROMPT missing category: ${cat}`
      );
    }
    assert.equal(resolveCategoryAlias("车位"), "parking");
    assert.equal(
      matchesMemoryCategory(
        { title: "B2-086地下车库", userNote: "", aiFields: { category: "other" } },
        "parking"
      ),
      true
    );
  });

  it("auto-enriches analyzePhotoVisionFree prompt with EXIF timestamp and GPS landmark", async () => {
    // Minimal JPEG with Little-Endian EXIF DateTimeOriginal + GPS (30.23, 120.15)
    const tiff = Buffer.alloc(160);
    tiff.write("II", 0, "ascii");
    tiff.writeUInt16LE(0x002a, 2);
    tiff.writeUInt32LE(8, 4);
    tiff.writeUInt16LE(2, 8);
    // Entry 0: ExifIFD at 40
    tiff.writeUInt16LE(0x8769, 10);
    tiff.writeUInt16LE(4, 12);
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt32LE(40, 18);
    // Entry 1: GPSIFD at 80
    tiff.writeUInt16LE(0x8825, 22);
    tiff.writeUInt16LE(4, 24);
    tiff.writeUInt32LE(1, 26);
    tiff.writeUInt32LE(80, 30);
    // ExifSubIFD at 40: 1 entry DateTimeOriginal at 60
    tiff.writeUInt16LE(1, 40);
    tiff.writeUInt16LE(0x9003, 42);
    tiff.writeUInt16LE(2, 44);
    tiff.writeUInt32LE(20, 46);
    tiff.writeUInt32LE(58, 50);
    tiff.write("2027:01:02 18:20:00\0", 58, "ascii");
    // GPSIFD at 80: 2 entries (Lat at 112, Lon at 136)
    tiff.writeUInt16LE(2, 80);
    tiff.writeUInt16LE(0x0002, 82);
    tiff.writeUInt16LE(5, 84);
    tiff.writeUInt32LE(3, 86);
    tiff.writeUInt32LE(112, 90);
    tiff.writeUInt16LE(0x0004, 94);
    tiff.writeUInt16LE(5, 96);
    tiff.writeUInt32LE(3, 98);
    tiff.writeUInt32LE(136, 102);
    tiff.writeUInt32LE(30, 112);
    tiff.writeUInt32LE(1, 116);
    tiff.writeUInt32LE(14, 120);
    tiff.writeUInt32LE(1, 124);
    tiff.writeUInt32LE(0, 128);
    tiff.writeUInt32LE(1, 132);
    tiff.writeUInt32LE(120, 136);
    tiff.writeUInt32LE(1, 140);
    tiff.writeUInt32LE(9, 144);
    tiff.writeUInt32LE(1, 148);
    tiff.writeUInt32LE(0, 152);
    tiff.writeUInt32LE(1, 156);

    const exifPrefix = Buffer.from("Exif\0\0", "ascii");
    const app1 = Buffer.alloc(4 + exifPrefix.length + tiff.length);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1.writeUInt16BE(2 + exifPrefix.length + tiff.length, 2);
    exifPrefix.copy(app1, 4);
    tiff.copy(app1, 10);
    const jpegBuf = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      app1,
      Buffer.from([0xff, 0xd9]),
    ]);

    let capturedPromptText = "";
    const res = await analyzePhotoVisionFree(
      { imageBase64: jpegBuf.toString("base64") },
      {
        providers: [
          { rank: 1, label: "mock:vl", url: "https://vl.test", apiKey: "k", model: "vl" },
        ],
        resolvePoi: async () => ({
          poiName: "雷峰塔",
          poiCategory: "scenic",
          businessDistrict: "雷峰塔",
          streetAddress: "南山路15号",
          isLandmark: true,
          nearbyCandidates: [],
          source: "wikipedia_geo",
        }),
        fetchImpl: async (_input, init) => {
          const reqBody = JSON.parse(String(init?.body)) as {
            messages: Array<{ content: Array<{ type: string; text?: string }> }>;
          };
          capturedPromptText =
            reqBody.messages[0].content.find((c) => c.type === "text")?.text ?? "";
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      category: "travel",
                      sceneDesc: "夕阳下的古塔",
                      implicitTags: ["西湖", "古迹"],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        },
      }
    );

    assert.ok(capturedPromptText.includes("照片拍摄地点/地标: 雷峰塔"));
    assert.ok(capturedPromptText.includes("照片拍摄时间: 2027-01-02 18:20"));
    assert.equal(res.title, "雷峰塔 拾忆");
    assert.equal(res.merchantOrPlace, "雷峰塔");
    assert.equal(res.category, "travel");
  });

  it("runs enrichMotivationFree LLM and web cover lookup in parallel and guards recent IDs", async () => {
    const enriched = await enrichMotivationFree(
      {
        voiceText: "周末想去吃海底捞火锅",
        hasLocalPhoto: false,
        recentMemories: [{ memoryId: "m-real", title: "旧记忆", category: "dining" }],
      },
      {
        providers: [
          { rank: 1, label: "mock:text", url: "https://txt.test", apiKey: "k", model: "m" },
        ],
        findCoverImage: async (qZh) => ({
          imageUrl: `/v1/media/cover?key=spaces/web-covers/photo_${encodeURIComponent(qZh)}.jpg`,
          source: "bing_s3",
        }),
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      title: "海底捞火锅 · 周末想吃",
                      category: "dining",
                      matchedRecentMemoryId: "m-hallucinated",
                      implicitTags: ["火锅", "聚餐"],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          ),
      }
    );

    assert.equal(enriched.category, "dining");
    assert.equal(enriched.matchedRecentMemoryId, null);
    assert.equal(enriched.coverImageSource, "bing_s3");
    assert.ok(enriched.coverImageUrl?.startsWith("/v1/media/cover?"));
  });
});
