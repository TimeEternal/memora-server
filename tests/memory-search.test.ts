import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeFrecencyScore,
  extractExcerpt,
  findHighlightSpans,
  foldSearchText,
  foldTextWithOffsets,
  matchPinyin,
  mergeLexicalAndSemantic,
  parseMemoryQuery,
  searchAccessibleMemories,
} from "../src/services/search/memory-search.service.js";
import {
  blendVectors,
  Int8VectorIndex,
  quantizeToInt8,
} from "../src/services/search/vector-cache.js";
import type { MemoryRecord, SpaceRecord } from "../src/types/domain.js";

function makeMemory(overrides: Partial<MemoryRecord> & { memoryId: string }): MemoryRecord {
  const nowIso = "2026-12-28T06:00:00.000Z";
  return {
    spaceId: "sp_personal",
    creatorId: "u1",
    lifecycle: "active",
    title: "记忆标题",
    userNote: "",
    syncVersion: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

describe("OCR-space-tolerant folding and highlight offsets", () => {
  it("collapses accidental spaces between adjacent Han characters and maps offsets back", () => {
    const raw = "西 湖 炭 火 烧 肉 · 88 号";
    const { folded, offsets } = foldTextWithOffsets(raw);
    assert.equal(folded, "西湖炭火烧肉 · 88 号");
    assert.equal(offsets.length, folded.length + 1);

    const spans = findHighlightSpans(raw, "烧肉");
    assert.equal(spans.length, 1);
    assert.equal(raw.slice(spans[0].start, spans[0].end), "烧 肉");

    // Fast zero-offset folder must produce identical output to foldTextWithOffsets
    for (const sample of [
      raw,
      "  西 湖   B2-086  车 位  ",
      "Hello   WORLD\u3000测 试",
      "",
    ]) {
      assert.equal(foldSearchText(sample), foldTextWithOffsets(sample).folded);
    }
  });

  it("extracts centered excerpt with relative highlight spans", () => {
    const longText =
      "这是一段非常长的团购券使用说明文本前面有很多描述内容，注意：湖畔双人炭火烧肉套餐必须至少提前一天电话预约，周末及法定节假日不可使用，过期自动作废。";
    const ex = extractExcerpt(longText, "炭火烧肉", 36);
    assert.ok(ex.excerpt.startsWith("…"));
    assert.ok(ex.excerpt.endsWith("…"));
    assert.equal(ex.highlights.length, 1);
    assert.equal(ex.excerpt.slice(ex.highlights[0].start, ex.highlights[0].end), "炭火烧肉");
  });
});

describe("inline and natural-language query parser", () => {
  const nowMs = Date.parse("2026-12-28T10:00:00.000Z");

  it("extracts category, space, archive flag, and natural-language time expressions", () => {
    const parsed = parseMemoryQuery("券:西湖 in:周末聚餐 上个月 archived:", nowMs);
    assert.equal(parsed.category, "coupon");
    assert.equal(parsed.spaceHint, "周末聚餐");
    assert.equal(parsed.includeArchived, true);
    assert.equal(parsed.timeLabel, "上个月");
    assert.equal(parsed.freeText, "西湖");
    assert.equal(parsed.conflict, false);
    assert.ok(parsed.afterMs !== null && parsed.beforeMs !== null);
    assert.ok(parsed.afterMs! < parsed.beforeMs!);
  });

  it("detects conflicting categories and non-overlapping time windows", () => {
    const catConflict = parseMemoryQuery("券:西湖 停车:B2", nowMs);
    assert.equal(catConflict.conflict, true);

    const timeConflict = parseMemoryQuery("今天 昨天 烤肉", nowMs);
    assert.equal(timeConflict.conflict, true);
  });
});

describe("clean-room Pinyin matcher", () => {
  it("matches full pinyin, initials, mixed prefixes, and polyphones", () => {
    const full = matchPinyin("西湖大道烧烤店", "xihu");
    assert.ok(full !== null);
    assert.equal(full.rank, 1);
    assert.equal("西湖大道烧烤店".slice(full.spans[0].start, full.spans[0].end), "西湖");

    const partial = matchPinyin("湖边炭火烧烤", "shaok");
    assert.ok(partial !== null);
    assert.equal("湖边炭火烧烤".slice(partial.spans[0].start, partial.spans[0].end), "烧烤");

    const initials = matchPinyin("菜鸟驿站取件码", "qjm");
    assert.ok(initials !== null);
    assert.equal("菜鸟驿站取件码".slice(initials.spans[0].start, initials.spans[0].end), "取件码");

    const poly1 = matchPinyin("长假旅行", "changjia");
    const poly2 = matchPinyin("重庆火锅", "chongqing");
    assert.ok(poly1 !== null);
    assert.ok(poly2 !== null);
  });
});

describe("frecency scoring, stable merge, and search ranking", () => {
  const nowMs = Date.parse("2026-12-28T10:00:00.000Z");

  it("applies stepped time decay to frecency scores", () => {
    const recent = computeFrecencyScore(2, nowMs - 2 * 3600_000, nowMs);
    const week = computeFrecencyScore(2, nowMs - 3 * 24 * 3600_000, nowMs);
    const old = computeFrecencyScore(2, nowMs - 60 * 24 * 3600_000, nowMs);
    assert.ok(recent > week && week > old);
    assert.equal(computeFrecencyScore(0, nowMs, nowMs), 0);
  });

  it("keeps lexical ordering stable when merging semantic hits", () => {
    const lexical = [{ memoryId: "a" }, { memoryId: "b" }];
    const semantic = [{ memoryId: "b" }, { memoryId: "c" }, { memoryId: "d" }];
    const merged = mergeLexicalAndSemantic(lexical, semantic, 1);
    assert.deepEqual(
      merged.map((m) => m.memoryId),
      ["a", "b", "c"]
    );
  });

  it("ranks title/note above OCR, honors archive demotion, space/time filters, and OCR space folding", () => {
    const spaces = new Map<string, SpaceRecord>([
      [
        "sp_personal",
        {
          spaceId: "sp_personal",
          ownerId: "u1",
          name: "我的拾忆",
          spaceType: "personal",
          syncVersion: 1,
          isDeleted: false,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      [
        "sp_dining",
        {
          spaceId: "sp_dining",
          ownerId: "u1",
          name: "周末聚餐",
          spaceType: "shared",
          syncVersion: 2,
          isDeleted: false,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
      ],
    ]);

    const memories: MemoryRecord[] = [
      makeMemory({
        memoryId: "m_ocr_only",
        spaceId: "sp_personal",
        title: "团购截图",
        userNote: "周中用",
        aiFields: { category: "coupon" },
      }),
      makeMemory({
        memoryId: "m_title",
        spaceId: "sp_dining",
        title: "西湖炭火烧肉",
        userNote: "带爸妈去有包间",
        aiFields: { category: "dining" },
      }),
      makeMemory({
        memoryId: "m_archived",
        spaceId: "sp_dining",
        title: "西湖炭火烧肉旧券",
        lifecycle: "archived",
        aiFields: { category: "coupon" },
      }),
      makeMemory({
        memoryId: "m_deleted",
        spaceId: "sp_dining",
        title: "西湖烧肉已删除",
        lifecycle: "deleted",
      }),
    ];

    const ocrByMemoryId = new Map<string, string>([
      ["m_ocr_only", "西 湖 炭 火 烧 肉 双人套餐 实付 198 元"],
    ]);

    const res = searchAccessibleMemories({
      memories,
      spacesById: spaces,
      ocrByMemoryId,
      query: "西湖烧肉",
      nowMs,
    });
    assert.equal(res.conflict, false);
    assert.deepEqual(
      res.hits.map((h) => h.memory.memoryId),
      ["m_title", "m_ocr_only"]
    );
    assert.equal(res.hits[0].matchSource, "title_note");
    assert.equal(res.hits[1].matchSource, "ocr");

    const withArch = searchAccessibleMemories({
      memories,
      spacesById: spaces,
      ocrByMemoryId,
      query: "西湖烧肉 archived:",
      nowMs,
    });
    assert.equal(withArch.hits[withArch.hits.length - 1].memory.memoryId, "m_archived");

    const conflictRes = searchAccessibleMemories({
      memories,
      spacesById: spaces,
      ocrByMemoryId,
      query: "券:西湖 停车:B2",
      nowMs,
    });
    assert.equal(conflictRes.conflict, true);
    assert.equal(conflictRes.total, 0);
  });
});

describe("Int8VectorIndex quantized pre-filter and multimodal blending", () => {
  it("quantizes vectors to 4x smaller int8 mirror and filters by space/category/lifecycle", () => {
    const q = quantizeToInt8(new Float32Array([1, 0, -1, 0.5]));
    assert.equal(q[0], 127);
    assert.equal(q[1], 0);
    assert.equal(q[2], -127);

    const index = new Int8VectorIndex();
    index.upsert("v1", [1, 0, 0, 0], { spaceId: "s1", category: "dining", lifecycle: "active" });
    index.upsert("v2", [0.98, 0.2, 0, 0], {
      spaceId: "s2",
      category: "dining",
      lifecycle: "active",
    });
    index.upsert("v3", [0.99, 0.1, 0, 0], {
      spaceId: "s1",
      category: "coupon",
      lifecycle: "archived",
    });
    index.upsert("v4", [0, 1, 0, 0], { spaceId: "s1", category: "dining", lifecycle: "active" });

    assert.equal(index.quantizedMirrorBytes(), 16);

    const hits = index.search([1, 0, 0, 0], {
      spaceIds: new Set(["s1"]),
      category: "dining",
      minScore: 0.6,
    });
    assert.deepEqual(
      hits.map((h) => h.id),
      ["v1"]
    );

    const allDining = index.search([1, 0, 0, 0], {
      category: "dining",
      minScore: 0.6,
      relativeCutoff: 0.1,
    });
    assert.deepEqual(
      allDining.map((h) => h.id),
      ["v1", "v2"]
    );

    const blended = blendVectors([1, 0, 0, 0], [0, 1, 0, 0], 0.7);
    assert.ok(blended[0] > blended[1]);
    const norm = Math.sqrt(
      blended.reduce((acc, v) => acc + v * v, 0)
    );
    assert.ok(Math.abs(norm - 1) < 1e-5);

    // Bounded top-K min-heap prefilter selects exact best vectors when entries >> prefilterLimit
    const largeIdx = new Int8VectorIndex();
    for (let i = 0; i < 40; i++) {
      const angle = (i / 40) * (Math.PI / 3);
      largeIdx.upsert(
        `vec_${i}`,
        [Math.cos(angle), Math.sin(angle), 0, 0, 0, 0, 0, 0],
        { spaceId: "s1", category: "dining", lifecycle: "active" }
      );
    }
    const topPrefiltered = largeIdx.search([1, 0, 0, 0, 0, 0, 0, 0], {
      prefilterLimit: 5,
      topK: 3,
      minScore: 0.7,
      relativeCutoff: 0.5,
    });
    assert.deepEqual(
      topPrefiltered.map((h) => h.id),
      ["vec_0", "vec_1", "vec_2"]
    );
  });
});
