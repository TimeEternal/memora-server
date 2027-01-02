export interface LruTtlCacheOptions<V> {
  maxEntries: number;
  defaultTtlMs: number;
  maxWeight?: number;
  weightOf?: (value: V) => number;
  now?: () => number;
}

export interface LruCacheStats {
  size: number;
  totalWeight: number;
  hits: number;
  misses: number;
  evictions: number;
  inflight: number;
}

interface CacheNode<V> {
  value: V;
  expiresAtMs: number;
  weight: number;
}

/**
 * Bounded O(1) in-memory LRU + TTL cache designed for warm AWS Lambda reuse.
 *
 * Features:
 * - Strict entry-count cap (`maxEntries`) and optional byte/unit budget (`maxWeight`)
 * - Per-entry TTL expiration without background timers (Lambda freeze/thaw safe)
 * - Built-in singleflight `getOrLoad()` coalescing concurrent cache misses for the same key
 */
export class LruTtlCache<K, V> {
  private readonly store = new Map<K, CacheNode<V>>();
  private readonly inflight = new Map<K, Promise<V>>();
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;
  private readonly maxWeight: number;
  private readonly weightOf: (value: V) => number;
  private readonly now: () => number;

  private totalWeight = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(options: LruTtlCacheOptions<V>) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries));
    this.defaultTtlMs = Math.max(1, Math.floor(options.defaultTtlMs));
    this.maxWeight =
      options.maxWeight !== undefined && Number.isFinite(options.maxWeight)
        ? Math.max(1, Math.floor(options.maxWeight))
        : Number.POSITIVE_INFINITY;
    this.weightOf = options.weightOf ?? (() => 1);
    this.now = options.now ?? Date.now;
  }

  get(key: K): V | undefined {
    const node = this.store.get(key);
    if (!node) {
      this.misses += 1;
      return undefined;
    }

    if (this.now() >= node.expiresAtMs) {
      this.deleteNode(key, node);
      this.misses += 1;
      return undefined;
    }

    // Refresh insertion order to mark as most-recently-used in O(1)
    this.store.delete(key);
    this.store.set(key, node);
    this.hits += 1;
    return node.value;
  }

  has(key: K): boolean {
    const node = this.store.get(key);
    if (!node) return false;
    if (this.now() >= node.expiresAtMs) {
      this.deleteNode(key, node);
      return false;
    }
    return true;
  }

  set(key: K, value: V, ttlMs = this.defaultTtlMs): boolean {
    const existing = this.store.get(key);
    if (existing) {
      this.deleteNode(key, existing);
    }

    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      return false;
    }

    const rawWeight = this.weightOf(value);
    if (!Number.isFinite(rawWeight) || rawWeight < 0 || rawWeight > this.maxWeight) {
      return false; // Invalid weight or single item exceeds entire cache budget
    }

    const weight = rawWeight;
    const nowMs = this.now();
    this.evictIfNeeded(weight, nowMs);

    this.store.set(key, {
      value,
      expiresAtMs: nowMs + ttlMs,
      weight,
    });
    this.totalWeight += weight;
    return true;
  }

  /**
   * Returns cached value on hit, or coalesces concurrent misses onto a single `loader` invocation.
   */
  async getOrLoad(
    key: K,
    loader: () => Promise<V>,
    options?: {
      ttlMs?: number | ((value: V) => number);
      shouldCache?: (value: V) => boolean;
    }
  ): Promise<V> {
    const cached = this.get(key);
    if (cached !== undefined) {
      return cached;
    }

    const existingFlight = this.inflight.get(key);
    if (existingFlight) {
      return existingFlight;
    }

    const promise = (async () => {
      try {
        const value = await loader();
        const allowCache = options?.shouldCache ? options.shouldCache(value) : true;
        if (allowCache) {
          const resolvedTtl =
            typeof options?.ttlMs === "function"
              ? options.ttlMs(value)
              : (options?.ttlMs ?? this.defaultTtlMs);
          this.set(key, value, resolvedTtl);
        }
        return value;
      } finally {
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, promise);
    return promise;
  }

  delete(key: K): boolean {
    const existing = this.store.get(key);
    if (!existing) return false;
    this.deleteNode(key, existing);
    return true;
  }

  clear(): void {
    this.store.clear();
    this.inflight.clear();
    this.totalWeight = 0;
  }

  pruneExpired(): number {
    const nowMs = this.now();
    let removed = 0;
    for (const [key, node] of this.store.entries()) {
      if (nowMs >= node.expiresAtMs) {
        this.deleteNode(key, node);
        removed += 1;
      }
    }
    return removed;
  }

  stats(): LruCacheStats {
    return {
      size: this.store.size,
      totalWeight: this.totalWeight,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      inflight: this.inflight.size,
    };
  }

  private deleteNode(key: K, node: CacheNode<V>): void {
    this.store.delete(key);
    this.totalWeight = Math.max(0, this.totalWeight - node.weight);
  }

  private evictIfNeeded(incomingWeight: number, nowMs: number): void {
    if (
      this.store.size < this.maxEntries &&
      this.totalWeight + incomingWeight <= this.maxWeight
    ) {
      return;
    }

    // First sweep any already-expired items before evicting live LRU items
    for (const [key, node] of this.store.entries()) {
      if (nowMs >= node.expiresAtMs) {
        this.deleteNode(key, node);
      }
      if (
        this.store.size < this.maxEntries &&
        this.totalWeight + incomingWeight <= this.maxWeight
      ) {
        return;
      }
    }

    // Evict oldest (head of Map iteration order) until within bounds
    while (
      this.store.size > 0 &&
      (this.store.size >= this.maxEntries ||
        this.totalWeight + incomingWeight > this.maxWeight)
    ) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestNode = this.store.get(oldestKey);
      if (!oldestNode) break;
      this.deleteNode(oldestKey, oldestNode);
      this.evictions += 1;
    }
  }
}
