import { GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import crypto from "node:crypto";
import { env } from "../config/env.js";
import {
  BROWSER_UA,
  fetchJsonWithTimeout,
  fetchTextWithTimeout,
  fetchWithTimeout,
  type FetchLike,
} from "../utils/http.js";
import { isPlainObject } from "../utils/validation.js";
import { getS3Client } from "./aws-clients.js";

export interface WebCoverResult {
  imageUrl: string;
  source: "bing_s3" | "wikimedia_s3" | "wikimedia";
  entitySnippet?: string;
}

const WEB_COVER_KEY_RE = /^spaces\/web-covers\/[a-zA-Z0-9_.-]+$/;
const ALLOWED_COVER_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MIN_COVER_BYTES = 4096;
const MAX_COVER_BYTES = 4 * 1024 * 1024;
const SEARCH_TIMEOUT_MS = 2800;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 3500;

export function isValidWebCoverKey(key: string): boolean {
  return WEB_COVER_KEY_RE.test(key) && !key.includes("..");
}

export async function readWebCoverFromS3(
  key: string,
  client: S3Client = getS3Client()
): Promise<{ base64: string; contentType: string } | null> {
  if (!env.awsS3Bucket || !isValidWebCoverKey(key)) {
    return null;
  }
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
}

export function buildSceneSearchQuery(
  queryZh: string,
  queryEn: string,
  category: string
): string {
  const cleanZh = queryZh.trim();
  const cleanEn = queryEn.trim();
  // Append real-scene photography hint so restaurant queries return dishes/interiors, never brand logos.
  const sceneSuffix =
    category === "dining" || category === "recipe"
      ? " 美食 菜品 实拍"
      : category === "travel"
        ? " 风景 实拍"
        : category === "parking"
          ? " 地下车库"
          : " 实拍";

  return cleanZh.length >= 2 ? `${cleanZh}${sceneSuffix}` : cleanEn;
}

export function extractBingImageCandidates(html: string, maxCandidates = 4): string[] {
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
    if (!mime.includes("jpeg") || !Number.isFinite(width) || width < 400) {
      continue;
    }

    const thumbUrl = typeof info.thumburl === "string" ? info.thumburl : String(info.url ?? "");
    if (thumbUrl.startsWith("https://")) {
      urls.push(thumbUrl);
    }
  }
  return urls;
}

async function mirrorImageToS3(
  sourceUrl: string,
  fetchImpl: FetchLike = fetch,
  client: S3Client = getS3Client()
): Promise<string | null> {
  if (!env.awsS3Bucket) {
    return null;
  }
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
    const normalizedMime = rawContentType.split(";")[0].trim().toLowerCase();
    if (!ALLOWED_COVER_MIME_TYPES.has(normalizedMime)) {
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

    const hash = crypto.createHash("sha256").update(sourceUrl).digest("hex").slice(0, 16);
    const ext =
      normalizedMime === "image/png" ? "png" : normalizedMime === "image/webp" ? "webp" : "jpg";
    const key = `spaces/web-covers/photo_${hash}.${ext}`;

    await client.send(
      new PutObjectCommand({
        Bucket: env.awsS3Bucket,
        Key: key,
        Body: Buffer.from(arrayBuf),
        ContentType: normalizedMime,
        ServerSideEncryption: "AES256",
      })
    );

    const pathUrl = `/v1/media/cover?key=${encodeURIComponent(key)}`;
    return env.publicApiBaseUrl ? `${env.publicApiBaseUrl}${pathUrl}` : pathUrl;
  } catch {
    return null;
  }
}

/**
 * Photo-only web image finder (filters out brand logos & icons).
 * Tier 1: Bing Image Search with photo-only filter (+filterui:photo-photo), mirrored to private AWS S3.
 * Tier 2: Wikimedia Commons bitmap photography (filtering out logos/icons/diagrams), mirrored to S3.
 */
export async function findWebCoverImage(
  queryZh: string,
  queryEn: string,
  category: string = "other"
): Promise<WebCoverResult | null> {
  const cleanZh = queryZh.trim();
  const cleanEn = queryEn.trim();

  // Tier 1: Bing Image Search (photo-only filter)
  const bingQuery = buildSceneSearchQuery(cleanZh, cleanEn, category);
  if (bingQuery.length >= 2) {
    const bingUrl = `https://www.bing.com/images/search?q=${encodeURIComponent(bingQuery)}&qft=+filterui:photo-photo+filterui:imagesize-medium&form=IRFLTR`;
    const html = await fetchTextWithTimeout(bingUrl, SEARCH_TIMEOUT_MS);
    if (html) {
      for (const candidateUrl of extractBingImageCandidates(html, 4)) {
        const mirrored = await mirrorImageToS3(candidateUrl);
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
    const data = await fetchJsonWithTimeout(wikiUrl, SEARCH_TIMEOUT_MS);
    for (const candidateUrl of selectWikimediaImageCandidates(data)) {
      const mirrored = await mirrorImageToS3(candidateUrl);
      if (mirrored) {
        return {
          imageUrl: mirrored,
          source: "wikimedia_s3",
        };
      }
    }
  }

  return null;
}
