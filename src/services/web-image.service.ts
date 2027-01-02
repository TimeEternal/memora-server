import { GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import crypto from "node:crypto";
import { env } from "../config/env.js";
import { getCategorySceneSuffix } from "../domain/memory-categories.js";
import {
  BROWSER_UA,
  fetchJsonWithTimeout,
  fetchTextWithTimeout,
  fetchWithTimeout,
  MEMORA_BOT_UA,
  type FetchLike,
} from "../utils/http.js";
import { parseImageMetadata } from "../utils/image-metadata.js";
import { LruTtlCache } from "../utils/lru-cache.js";
import { isPlainObject } from "../utils/validation.js";
import { getS3Client } from "./aws-clients.js";

export interface WebCoverResult {
  imageUrl: string;
  source: "bing_s3" | "wikimedia_s3" | "wikimedia";
  entitySnippet?: string;
}

export interface WebCoverBinaryPayload {
  base64: string;
  contentType: string;
}

export interface WebCoverLookupOptions {
  fetchImpl?: FetchLike;
  s3Client?: S3Client;
  queryCache?: LruTtlCache<string, WebCoverResult | null> | null;
  mirrorCache?: LruTtlCache<string, string | null> | null;
}

const WEB_COVER_KEY_RE = /^spaces\/web-covers\/[a-zA-Z0-9_.-]+$/;
const ALLOWED_COVER_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MIN_COVER_BYTES = 4096;
const MAX_COVER_BYTES = 4 * 1024 * 1024;
const MIN_COVER_DIMENSION_PX = 200;
const SEARCH_TIMEOUT_MS = 2800;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 3500;
const MAX_BING_CANDIDATES = 4;
const WIKIMEDIA_MIN_WIDTH_PX = 400;

const S3_COVER_CACHE_MAX_ENTRIES = 32;
const S3_COVER_CACHE_MAX_WEIGHT_BYTES = 8 * 1024 * 1024; // 8 MB hard RAM ceiling
const S3_COVER_CACHE_MAX_SINGLE_B64_LEN = 700_000; // ~512 KB binary cover cap
const S3_COVER_CACHE_TTL_MS = 15 * 60_000;

const QUERY_COVER_CACHE_MAX_ENTRIES = 256;
const QUERY_COVER_CACHE_TTL_MS = 60 * 60_000;
const SOURCE_MIRROR_CACHE_MAX_ENTRIES = 512;
const SOURCE_MIRROR_CACHE_TTL_MS = 30 * 60_000;

const sharedS3CoverCache = new LruTtlCache<string, WebCoverBinaryPayload>({
  maxEntries: S3_COVER_CACHE_MAX_ENTRIES,
  defaultTtlMs: S3_COVER_CACHE_TTL_MS,
  maxWeight: S3_COVER_CACHE_MAX_WEIGHT_BYTES,
  weightOf: (item) => item.base64.length,
});

const sharedQueryCoverCache = new LruTtlCache<string, WebCoverResult | null>({
  maxEntries: QUERY_COVER_CACHE_MAX_ENTRIES,
  defaultTtlMs: QUERY_COVER_CACHE_TTL_MS,
});

const sharedSourceMirrorCache = new LruTtlCache<string, string | null>({
  maxEntries: SOURCE_MIRROR_CACHE_MAX_ENTRIES,
  defaultTtlMs: SOURCE_MIRROR_CACHE_TTL_MS,
});

export function clearWebImageCaches(): void {
  sharedS3CoverCache.clear();
  sharedQueryCoverCache.clear();
  sharedSourceMirrorCache.clear();
}

export function isValidWebCoverKey(key: string): boolean {
  return WEB_COVER_KEY_RE.test(key) && !key.includes("..");
}

export async function readWebCoverFromS3(
  key: string,
  client: S3Client = getS3Client(),
  cache?: LruTtlCache<string, WebCoverBinaryPayload> | null
): Promise<WebCoverBinaryPayload | null> {
  if (!env.awsS3Bucket || !isValidWebCoverKey(key)) {
    return null;
  }

  const activeCache =
    cache !== undefined ? cache : client === getS3Client() ? sharedS3CoverCache : null;
  const cacheKey = `${env.awsS3Bucket}::${key}`;

  const loadFromS3 = async (): Promise<WebCoverBinaryPayload | null> => {
    try {
      const resp = await client.send(
        new GetObjectCommand({ Bucket: env.awsS3Bucket, Key: key })
      );
      if (!resp.Body) {
        return null;
      }
      const bytes = await resp.Body.transformToByteArray();
      return {
        base64: Buffer.from(bytes).toString("base64"),
        contentType: resp.ContentType ?? "image/jpeg",
      };
    } catch {
      return null;
    }
  };

  if (!activeCache) {
    return loadFromS3();
  }

  const cached = activeCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const loaded = await loadFromS3();
  if (loaded && loaded.base64.length <= S3_COVER_CACHE_MAX_SINGLE_B64_LEN) {
    activeCache.set(cacheKey, loaded);
  }
  return loaded;
}

export function buildSceneSearchQuery(
  queryZh: string,
  queryEn: string,
  category: string
): string {
  const cleanZh = queryZh.trim();
  const cleanEn = queryEn.trim();
  // Append real-scene photography hint so restaurant queries return dishes/interiors, never brand logos.
  const sceneSuffix = getCategorySceneSuffix(category);
  return cleanZh.length >= 2 ? `${cleanZh}${sceneSuffix}` : cleanEn;
}

export function extractBingImageCandidates(
  html: string,
  maxCandidates = MAX_BING_CANDIDATES
): string[] {
  const regex = /https:\/\/tse\d+\.mm\.bing\.net\/th\/id\/OIP\.[A-Za-z0-9_-]+/g;
  const seen = new Set<string>();
  const candidates: string[] = [];
  let match: RegExpExecArray | null = regex.exec(html);
  while (match !== null && candidates.length < maxCandidates) {
    const baseUrl = match[0];
    if (!seen.has(baseUrl)) {
      seen.add(baseUrl);
      candidates.push(`${baseUrl}?w=640&h=480&c=7&r=0&o=5&pid=1.7`);
    }
    match = regex.exec(html);
  }
  return candidates;
}

export function selectWikimediaImageCandidates(data: unknown): string[] {
  if (!isPlainObject(data) || !isPlainObject(data.query) || !isPlainObject(data.query.pages)) {
    return [];
  }

  const urls: string[] = [];
  for (const page of Object.values(data.query.pages)) {
    if (!isPlainObject(page)) continue;
    const titleLower = String(page.title ?? "").toLowerCase();
    if (
      titleLower.includes("logo") ||
      titleLower.includes("icon") ||
      titleLower.includes("symbol") ||
      titleLower.includes("map") ||
      titleLower.includes("flag")
    ) {
      continue;
    }

    if (!Array.isArray(page.imageinfo) || page.imageinfo.length === 0) {
      continue;
    }
    const info = page.imageinfo[0];
    if (!isPlainObject(info)) continue;

    const mime = String(info.mime ?? "").toLowerCase();
    const width = Number(info.width ?? 0);
    if (!mime.includes("jpeg") || !Number.isFinite(width) || width < WIKIMEDIA_MIN_WIDTH_PX) {
      continue;
    }

    const thumbUrl = typeof info.thumburl === "string" ? info.thumburl : String(info.url ?? "");
    if (thumbUrl.startsWith("https://")) {
      urls.push(thumbUrl);
    }
  }
  return urls;
}

export async function mirrorImageToS3(
  sourceUrl: string,
  fetchImpl: FetchLike = fetch,
  client: S3Client = getS3Client(),
  mirrorCache?: LruTtlCache<string, string | null> | null
): Promise<string | null> {
  if (!env.awsS3Bucket) {
    return null;
  }

  const activeCache =
    mirrorCache !== undefined
      ? mirrorCache
      : fetchImpl === fetch && client === getS3Client()
        ? sharedSourceMirrorCache
        : null;

  if (activeCache && activeCache.has(sourceUrl)) {
    return activeCache.get(sourceUrl) ?? null;
  }

  const doMirror = async (): Promise<string | null> => {
    try {
      const resp = await fetchWithTimeout(
        sourceUrl,
        {
          method: "GET",
          headers: { "User-Agent": BROWSER_UA },
        },
        IMAGE_DOWNLOAD_TIMEOUT_MS,
        fetchImpl
      );
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => undefined);
        return null;
      }

      const rawContentType = resp.headers.get("content-type") ?? "image/jpeg";
      const declaredMime = rawContentType.split(";")[0].trim().toLowerCase();
      if (!ALLOWED_COVER_MIME_TYPES.has(declaredMime)) {
        await resp.body?.cancel().catch(() => undefined);
        return null;
      }

      const contentLengthHeader = resp.headers.get("content-length");
      if (contentLengthHeader) {
        const declaredBytes = Number(contentLengthHeader);
        if (
          Number.isFinite(declaredBytes) &&
          (declaredBytes < MIN_COVER_BYTES || declaredBytes > MAX_COVER_BYTES)
        ) {
          await resp.body?.cancel().catch(() => undefined);
          return null;
        }
      }

      const arrayBuf = await resp.arrayBuffer();
      if (arrayBuf.byteLength < MIN_COVER_BYTES || arrayBuf.byteLength > MAX_COVER_BYTES) {
        return null;
      }

      const bodyBuf = Buffer.from(arrayBuf);
      // Verify actual binary magic bytes and dimensions so spoofed HTML pages or tiny icons are rejected
      const headerMeta = parseImageMetadata(bodyBuf);
      if (!headerMeta.mimeType || !ALLOWED_COVER_MIME_TYPES.has(headerMeta.mimeType)) {
        return null;
      }
      if (
        (headerMeta.width !== undefined && headerMeta.width < MIN_COVER_DIMENSION_PX) ||
        (headerMeta.height !== undefined && headerMeta.height < MIN_COVER_DIMENSION_PX)
      ) {
        return null;
      }

      const verifiedMime = headerMeta.mimeType;
      const hash = crypto.createHash("sha256").update(sourceUrl).digest("hex").slice(0, 16);
      const ext =
        verifiedMime === "image/png" ? "png" : verifiedMime === "image/webp" ? "webp" : "jpg";
      const key = `spaces/web-covers/photo_${hash}.${ext}`;

      await client.send(
        new PutObjectCommand({
          Bucket: env.awsS3Bucket,
          Key: key,
          Body: bodyBuf,
          ContentType: verifiedMime,
          ServerSideEncryption: "AES256",
        })
      );

      const pathUrl = `/v1/media/cover?key=${encodeURIComponent(key)}`;
      return env.publicApiBaseUrl ? `${env.publicApiBaseUrl}${pathUrl}` : pathUrl;
    } catch {
      return null;
    }
  };

  if (!activeCache) {
    return doMirror();
  }
  return activeCache.getOrLoad(sourceUrl, doMirror);
}

/**
 * Photo-only web image finder (filters out brand logos & icons).
 * Tier 1: Bing Image Search with photo-only filter (+filterui:photo-photo), mirrored to private AWS S3.
 * Tier 2: Wikimedia Commons bitmap photography (filtering out logos/icons/diagrams), mirrored to S3.
 */
export async function findWebCoverImage(
  queryZh: string,
  queryEn: string,
  category: string = "other",
  options: WebCoverLookupOptions = {}
): Promise<WebCoverResult | null> {
  const cleanZh = queryZh.trim();
  const cleanEn = queryEn.trim();
  if (cleanZh.length < 2 && cleanEn.length < 2) {
    return null;
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const s3Client = options.s3Client ?? getS3Client();
  const usesCustomIo = options.fetchImpl !== undefined || options.s3Client !== undefined;
  const activeQueryCache =
    options.queryCache !== undefined
      ? options.queryCache
      : usesCustomIo
        ? null
        : sharedQueryCoverCache;
  const activeMirrorCache =
    options.mirrorCache !== undefined
      ? options.mirrorCache
      : usesCustomIo
        ? null
        : sharedSourceMirrorCache;

  const searchAndMirror = async (): Promise<WebCoverResult | null> => {
    // Tier 1: Bing Image Search (photo-only filter)
    const bingQuery = buildSceneSearchQuery(cleanZh, cleanEn, category);
    if (bingQuery.length >= 2) {
      const bingUrl = `https://www.bing.com/images/search?q=${encodeURIComponent(bingQuery)}&qft=+filterui:photo-photo+filterui:imagesize-medium&form=IRFLTR`;
      const html = await fetchTextWithTimeout(
        bingUrl,
        SEARCH_TIMEOUT_MS,
        {
          "User-Agent": BROWSER_UA,
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
        fetchImpl
      );
      if (html) {
        for (const candidateUrl of extractBingImageCandidates(html, MAX_BING_CANDIDATES)) {
          const mirrored = await mirrorImageToS3(
            candidateUrl,
            fetchImpl,
            s3Client,
            activeMirrorCache
          );
          if (mirrored) {
            return {
              imageUrl: mirrored,
              source: "bing_s3",
            };
          }
        }
      }
    }

    // Tier 2: Wikimedia Commons real photography (strictly skip logos, icons, maps, SVGs)
    const searchTerms = [cleanEn, cleanZh].filter((q) => q.length >= 2);
    for (const term of searchTerms) {
      const wikiUrl =
        `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrlimit=8&gsrsearch=${encodeURIComponent(`${term} filetype:bitmap`)}&prop=imageinfo&iiprop=url|mime|size&iiurlwidth=640&format=json`;
      const data = await fetchJsonWithTimeout(
        wikiUrl,
        SEARCH_TIMEOUT_MS,
        {
          "User-Agent": MEMORA_BOT_UA,
          Accept: "application/json",
        },
        fetchImpl
      );
      for (const candidateUrl of selectWikimediaImageCandidates(data)) {
        const mirrored = await mirrorImageToS3(
          candidateUrl,
          fetchImpl,
          s3Client,
          activeMirrorCache
        );
        if (mirrored) {
          return {
            imageUrl: mirrored,
            source: "wikimedia_s3",
          };
        }
      }
    }

    return null;
  };

  if (!activeQueryCache) {
    return searchAndMirror();
  }

  const cacheKey = `${category.toLowerCase()}::${cleanZh.toLowerCase()}::${cleanEn.toLowerCase()}`;
  return activeQueryCache.getOrLoad(cacheKey, searchAndMirror, {
    shouldCache: (res) => res !== null,
  });
}
