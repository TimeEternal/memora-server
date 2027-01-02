import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LruTtlCache } from "../src/utils/lru-cache.js";

describe("LruTtlCache bounded warm-Lambda cache", () => {
  it("evicts least-recently-used entries in O(1) and refreshes recency on get()", () => {
    const cache = new LruTtlCache<string, number>({
      maxEntries: 3,
      defaultTtlMs: 10_000,
    });

    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("c", 3);

    // Access "a" so "b" becomes least-recently-used
    assert.equal(cache.get("a"), 1);

    cache.set("d", 4);
    assert.equal(cache.get("b"), undefined);
    assert.equal(cache.get("a"), 1);
    assert.equal(cache.get("c"), 3);
    assert.equal(cache.get("d"), 4);
    assert.equal(cache.stats().evictions, 1);
  });

  it("expires entries strictly according to TTL using injectable clock", () => {
    let clockMs = 1_000;
    const cache = new LruTtlCache<string, string>({
      maxEntries: 10,
      defaultTtlMs: 500,
      now: () => clockMs,
    });

    cache.set("k1", "v1");
    cache.set("k2", "v2", 1_500);

    clockMs = 1_499;
    assert.equal(cache.get("k1"), "v1");

    clockMs = 1_500;
    assert.equal(cache.get("k1"), undefined);
    assert.equal(cache.get("k2"), "v2");

    clockMs = 2_600;
    assert.equal(cache.pruneExpired(), 1);
    assert.equal(cache.stats().size, 0);
  });

  it("enforces maxWeight byte budget and skips single items exceeding total capacity", () => {
    const cache = new LruTtlCache<string, string>({
      maxEntries: 10,
      defaultTtlMs: 10_000,
      maxWeight: 10,
      weightOf: (val) => val.length,
    });

    assert.equal(cache.set("huge", "x".repeat(11)), false);
    assert.equal(cache.stats().size, 0);

    assert.equal(cache.set("p1", "123456"), true); // weight 6
    assert.equal(cache.set("p2", "abcd"), true); // total weight 10
    assert.equal(cache.stats().totalWeight, 10);

    // Adding weight 5 must evict oldest ("p1", weight 6) -> remaining weight 4 + 5 = 9
    assert.equal(cache.set("p3", "zzzzz"), true);
    assert.equal(cache.get("p1"), undefined);
    assert.equal(cache.get("p2"), "abcd");
    assert.equal(cache.get("p3"), "zzzzz");
    assert.equal(cache.stats().totalWeight, 9);

    // Updating an existing key ("p2") with an over-weight value must evict the stale value instead of retaining it
    assert.equal(cache.set("p2", "x".repeat(25)), false);
    assert.equal(cache.get("p2"), undefined);
    assert.equal(cache.stats().totalWeight, 5);

    // Non-finite ttlMs (NaN) or non-finite weightOf values are rejected cleanly and remove stale entries
    assert.equal(cache.set("p3", "valid", Number.NaN), false);
    assert.equal(cache.get("p3"), undefined);
    assert.equal(cache.stats().totalWeight, 0);

    const nanWeightCache = new LruTtlCache<string, number>({
      maxEntries: 5,
      defaultTtlMs: 5_000,
      maxWeight: 100,
      weightOf: (n) => n,
    });
    assert.equal(nanWeightCache.set("k", 10), true);
    assert.equal(nanWeightCache.set("k", Number.NaN), false);
    assert.equal(nanWeightCache.get("k"), undefined);
    assert.equal(nanWeightCache.stats().totalWeight, 0);
  });

  it("coalesces concurrent getOrLoad misses onto a single loader execution and cleans up errors", async () => {
    const cache = new LruTtlCache<string, string>({
      maxEntries: 16,
      defaultTtlMs: 5_000,
    });

    let calls = 0;
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        cache.getOrLoad("scenic:leifeng", async () => {
          calls += 1;
          await new Promise((r) => setTimeout(r, 10));
          return "雷峰塔";
        })
      )
    );

    assert.equal(calls, 1);
    assert.deepEqual(results, Array(8).fill("雷峰塔"));
    assert.equal(cache.get("scenic:leifeng"), "雷峰塔");

    // Failing loader does not poison future retries
    let failAttempts = 0;
    await assert.rejects(() =>
      cache.getOrLoad("transient-key", async () => {
        failAttempts += 1;
        throw new Error("upstream timeout");
      })
    );
    const recovered = await cache.getOrLoad("transient-key", async () => {
      failAttempts += 1;
      return "ok";
    });
    assert.equal(failAttempts, 2);
    assert.equal(recovered, "ok");
  });
});
