import type { MemoryLifecycle } from "../../types/domain.js";

export interface VectorEntryMeta {
  spaceId: string;
  category?: string;
  lifecycle: MemoryLifecycle;
}

export interface VectorSearchOptions {
  spaceIds?: Set<string>;
  category?: string;
  includeArchived?: boolean;
  prefilterLimit?: number;
  topK?: number;
  minScore?: number;
  relativeCutoff?: number;
}

export interface VectorSearchHit {
  id: string;
  score: number;
  meta: VectorEntryMeta;
}

interface StoredVectorEntry {
  id: string;
  exact: Float32Array;
  quantized: Int8Array;
  meta: VectorEntryMeta;
}

interface CoarseCandidate {
  entry: StoredVectorEntry;
  dot: number;
}

export function normalizeVector(vec: Float32Array | number[]): Float32Array {
  const out = new Float32Array(vec.length);
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    sumSq += v * v;
  }
  if (sumSq === 0 || !Number.isFinite(sumSq)) {
    return out;
  }
  const scale = 1 / Math.sqrt(sumSq);
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i] * scale;
  }
  return out;
}

/**
 * Quantizes a unit-normalized float32 embedding into symmetric int8 (-127..127),
 * reducing in-memory footprint by 4x for rapid candidate prefiltering.
 */
export function quantizeToInt8(unitVec: Float32Array): Int8Array {
  const out = new Int8Array(unitVec.length);
  for (let i = 0; i < unitVec.length; i++) {
    const scaled = Math.round(unitVec[i] * 127);
    if (scaled >= 127) {
      out[i] = 127;
    } else if (scaled <= -127) {
      out[i] = -127;
    } else {
      out[i] = scaled;
    }
  }
  return out;
}

function dotInt8(a: Int8Array, b: Int8Array): number {
  const len = a.length;
  const limit4 = len - (len & 3);
  let acc = 0;
  let i = 0;
  for (; i < limit4; i += 4) {
    acc += a[i] * b[i] + a[i + 1] * b[i + 1] + a[i + 2] * b[i + 2] + a[i + 3] * b[i + 3];
  }
  for (; i < len; i++) {
    acc += a[i] * b[i];
  }
  return acc;
}

/**
 * Exact cosine similarity for two unit-normalized float32 vectors.
 */
export function cosineFloat32(a: Float32Array, b: Float32Array): number {
  const len = a.length;
  if (len !== b.length || len === 0) return -1;
  const limit4 = len - (len & 3);
  let sum = 0;
  let i = 0;
  for (; i < limit4; i += 4) {
    sum += a[i] * b[i] + a[i + 1] * b[i + 1] + a[i + 2] * b[i + 2] + a[i + 3] * b[i + 3];
  }
  for (; i < len; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

/**
 * Combines image and text embeddings with configurable visual weight and
 * re-normalizes to unit length for multimodal search.
 */
export function blendVectors(
  imageVec: Float32Array | number[],
  textVec: Float32Array | number[],
  imageWeight = 0.7
): Float32Array {
  if (imageVec.length !== textVec.length || imageVec.length === 0) {
    throw new Error("VECTOR_DIMENSION_MISMATCH");
  }
  const wImg = Math.max(0, Math.min(1, imageWeight));
  const wTxt = 1 - wImg;
  const imgNorm = normalizeVector(imageVec);
  const txtNorm = normalizeVector(textVec);
  const blended = new Float32Array(imgNorm.length);
  for (let i = 0; i < imgNorm.length; i++) {
    blended[i] = wImg * imgNorm[i] + wTxt * txtNorm[i];
  }
  return normalizeVector(blended);
}

/**
 * Bounded binary min-heap maintaining the top-K highest `dot` candidates in O(N + K log K).
 */
function pushTopKMinHeap(heap: CoarseCandidate[], item: CoarseCandidate, maxK: number): void {
  if (heap.length < maxK) {
    heap.push(item);
    let idx = heap.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (heap[parent].dot <= heap[idx].dot) break;
      const tmp = heap[parent];
      heap[parent] = heap[idx];
      heap[idx] = tmp;
      idx = parent;
    }
    return;
  }

  // Replace root (smallest dot in top-K) and sift down
  heap[0] = item;
  let idx = 0;
  const n = heap.length;
  while (true) {
    const left = (idx << 1) + 1;
    const right = left + 1;
    let smallest = idx;
    if (left < n && heap[left].dot < heap[smallest].dot) {
      smallest = left;
    }
    if (right < n && heap[right].dot < heap[smallest].dot) {
      smallest = right;
    }
    if (smallest === idx) break;
    const tmp = heap[idx];
    heap[idx] = heap[smallest];
    heap[smallest] = tmp;
    idx = smallest;
  }
}

/**
 * Clean-room two-stage vector index:
 * 1. Filters by space/category/lifecycle metadata and scans a compact Int8
 *    quantized mirror using a bounded top-K min-heap to select prefilter candidates in O(N + K log K).
 * 2. Re-scores candidates using exact Float32 cosine similarity with both
 *    absolute floor (`minScore`) and relative peak pruning (`topScore - relativeCutoff`).
 */
export class Int8VectorIndex {
  private readonly entries = new Map<string, StoredVectorEntry>();
  private dimensions = 0;

  size(): number {
    return this.entries.size;
  }

  /**
   * Approximate byte size of the compact quantized mirror currently held for scanning.
   */
  quantizedMirrorBytes(): number {
    return this.entries.size * this.dimensions;
  }

  memoryBytes(): number {
    return this.entries.size * this.dimensions * 5; // 1B int8 + 4B float32
  }

  upsert(id: string, vector: Float32Array | number[], meta: VectorEntryMeta): void {
    if (!id || vector.length === 0) {
      throw new Error("INVALID_VECTOR_ENTRY");
    }
    if (this.dimensions === 0) {
      this.dimensions = vector.length;
    } else if (vector.length !== this.dimensions) {
      throw new Error("VECTOR_DIMENSION_MISMATCH");
    }
    const exact = normalizeVector(vector);
    const quantized = quantizeToInt8(exact);
    this.entries.set(id, { id, exact, quantized, meta });
  }

  remove(id: string): boolean {
    return this.entries.delete(id);
  }

  search(
    queryVec: Float32Array | number[],
    options: VectorSearchOptions = {}
  ): VectorSearchHit[] {
    if (this.entries.size === 0 || queryVec.length !== this.dimensions) {
      return [];
    }

    const qExact = normalizeVector(queryVec);
    const qInt8 = quantizeToInt8(qExact);
    const prefilterLimit = Math.max(1, options.prefilterLimit ?? 256);
    const topK = Math.max(1, options.topK ?? 20);
    const minScore = options.minScore ?? 0.55;
    const relativeCutoff = options.relativeCutoff ?? 0.12;
    const includeArchived = Boolean(options.includeArchived);
    let minInt8Dot = Math.floor((minScore - 0.12) * 127 * 127);

    // Stage 1: Filtered Int8 quantized scan with bounded min-heap threshold ratcheting
    const shortlistHeap: CoarseCandidate[] = [];
    for (const entry of this.entries.values()) {
      if (entry.meta.lifecycle === "deleted") continue;
      if (entry.meta.lifecycle === "archived" && !includeArchived) continue;
      if (options.spaceIds && !options.spaceIds.has(entry.meta.spaceId)) continue;
      if (options.category && entry.meta.category !== options.category) continue;

      const dot = dotInt8(entry.quantized, qInt8);
      if (dot < minInt8Dot) continue;
      if (shortlistHeap.length === prefilterLimit && dot <= shortlistHeap[0].dot) {
        continue;
      }

      pushTopKMinHeap(shortlistHeap, { entry, dot }, prefilterLimit);
      if (shortlistHeap.length === prefilterLimit && shortlistHeap[0].dot > minInt8Dot) {
        minInt8Dot = shortlistHeap[0].dot;
      }
    }

    if (shortlistHeap.length === 0) return [];

    // Stage 2: Exact Float32 cosine re-ranking with peak-relative pruning
    const exactHits: VectorSearchHit[] = [];
    for (const cand of shortlistHeap) {
      const score = cosineFloat32(cand.entry.exact, qExact);
      if (score >= minScore) {
        exactHits.push({
          id: cand.entry.id,
          score,
          meta: cand.entry.meta,
        });
      }
    }

    if (exactHits.length === 0) return [];
    exactHits.sort((a, b) => b.score - a.score);
    const peak = exactHits[0].score;
    const floor = Math.max(minScore, peak - relativeCutoff);

    const pruned: VectorSearchHit[] = [];
    for (const hit of exactHits) {
      if (hit.score < floor) break;
      pruned.push(hit);
      if (pruned.length >= topK) break;
    }
    return pruned;
  }
}
