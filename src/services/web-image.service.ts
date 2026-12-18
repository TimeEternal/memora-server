import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import crypto from "node:crypto";
import { env } from "../config/env.js";

const PUBLIC_API_BASE = "https://64shc1nvu7.execute-api.ap-southeast-2.amazonaws.com";

export interface WebCoverResult {
  imageUrl: string;
  source: "bing_s3" | "wikimedia_s3" | "wikimedia";
  entitySnippet?: string;
}

const s3Client = new S3Client({ region: env.awsRegion });

export async function readWebCoverFromS3(
  key: string
): Promise<{ base64: string; contentType: string } | null> {
  if (!env.awsS3Bucket || !/^spaces\/web-covers\/[a-zA-Z0-9_.-]+$/.test(key)) {
    return null;
  }
  try {
    const resp = await s3Client.send(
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

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

async function fetchTextWithTimeout(url: string, timeoutMs: number): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: "GET",
      headers: {
        "User-Agent": BROWSER_UA,
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      },
      signal: controller.signal,
    });
    if (!resp.ok) {
      return null;
    }
    return await resp.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJsonWithTimeout(url: string, timeoutMs: number): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: "GET",
      headers: {
        "User-Agent": "MemoraBot/0.3 (https://github.com/TimeEternal/memora-server)",
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!resp.ok) {
      return null;
    }
    return (await resp.json()) as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function mirrorImageToS3(sourceUrl: string): Promise<string | null> {
  if (!env.awsS3Bucket) {
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const resp = await fetch(sourceUrl, {
      method: "GET",
      headers: {
        "User-Agent": BROWSER_UA,
      },
      signal: controller.signal,
    });
    if (!resp.ok) {
      return null;
    }
    const contentType = resp.headers.get("content-type") ?? "image/jpeg";
    if (!contentType.startsWith("image/")) {
      return null;
    }
    const arrayBuf = await resp.arrayBuffer();
    if (arrayBuf.byteLength < 4096 || arrayBuf.byteLength > 4 * 1024 * 1024) {
      return null;
    }

    const hash = crypto.createHash("sha256").update(sourceUrl).digest("hex").slice(0, 16);
    const ext = contentType.includes("png") ? "png" : "jpg";
    const key = `spaces/web-covers/photo_${hash}.${ext}`;

    await s3Client.send(
      new PutObjectCommand({
        Bucket: env.awsS3Bucket,
        Key: key,
        Body: Buffer.from(arrayBuf),
        ContentType: contentType,
        ServerSideEncryption: "AES256",
      })
    );

    // Return clean short API Gateway proxy URL (100% reachable on China phones, zero 1200-char S3 SigV4 query!)
    return `${PUBLIC_API_BASE}/v1/media/cover?key=${encodeURIComponent(key)}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Photo-only web image finder (filters out brand logos & icons!).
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

  // Append real-scene photography hint so restaurant queries return delicious dishes/interiors, NEVER brand logos!
  const sceneSuffix =
    category === "dining" || category === "recipe"
      ? " 美食 菜品 实拍"
      : category === "travel"
        ? " 风景 实拍"
        : category === "parking"
          ? " 地下车库"
          : " 实拍";

  // Tier 1: Bing Image Search (photo-only filter) -> fast & accurate for Chinese restaurants/places!
  const bingQuery = cleanZh.length >= 2 ? `${cleanZh}${sceneSuffix}` : cleanEn;
  if (bingQuery.length >= 2) {
    const bingUrl = `https://www.bing.com/images/search?q=${encodeURIComponent(bingQuery)}&qft=+filterui:photo-photo+filterui:imagesize-medium&form=IRFLTR`;
    const html = await fetchTextWithTimeout(bingUrl, 2800);
    if (html) {
      // Extract Bing high-res CDN thumbnails (tse*.mm.bing.net/th/id/OIP...)
      const regex = /https:\/\/tse\d+\.mm\.bing\.net\/th\/id\/OIP\.[A-Za-z0-9_-]+/g;
      const seen = new Set<string>();
      const candidates: string[] = [];
      let match: RegExpExecArray | null = regex.exec(html);
      while (match !== null && candidates.length < 4) {
        const baseUrl = match[0];
        if (!seen.has(baseUrl)) {
          seen.add(baseUrl);
          candidates.push(`${baseUrl}?w=640&h=480&c=7&r=0&o=5&pid=1.7`);
        }
        match = regex.exec(html);
      }

      for (const candidateUrl of candidates) {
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
    const data = await fetchJsonWithTimeout(wikiUrl, 2800);
    const queryObj = data?.query as Record<string, unknown> | undefined;
    const pages = queryObj?.pages as Record<string, Record<string, unknown>> | undefined;
    if (!pages) {
      continue;
    }

    for (const page of Object.values(pages)) {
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
      const infos = page.imageinfo as Array<Record<string, unknown>> | undefined;
      if (!infos || infos.length === 0) {
        continue;
      }
      const info = infos[0];
      const mime = String(info.mime ?? "");
      const width = Number(info.width ?? 0);
      if (!mime.includes("jpeg") || width < 400) {
        continue;
      }
      const thumbUrl = typeof info.thumburl === "string" ? info.thumburl : String(info.url ?? "");
      if (!thumbUrl.startsWith("https://")) {
        continue;
      }
      const mirrored = await mirrorImageToS3(thumbUrl);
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
