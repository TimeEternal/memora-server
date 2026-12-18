import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import crypto from "node:crypto";
import { env } from "../config/env.js";

export interface WebCoverResult {
  imageUrl: string;
  source: "baike" | "wikimedia_s3" | "wikimedia";
  entitySnippet?: string;
}

const s3Client = new S3Client({ region: env.awsRegion });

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
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const resp = await fetch(sourceUrl, {
      method: "GET",
      headers: {
        "User-Agent": "MemoraBot/0.3 (https://github.com/TimeEternal/memora-server)",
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
    if (arrayBuf.byteLength < 1024 || arrayBuf.byteLength > 4 * 1024 * 1024) {
      return null;
    }

    const hash = crypto.createHash("sha256").update(sourceUrl).digest("hex").slice(0, 16);
    const ext = contentType.includes("png") ? "png" : "jpg";
    const key = `spaces/web-covers/cover_${hash}.${ext}`;

    await s3Client.send(
      new PutObjectCommand({
        Bucket: env.awsS3Bucket,
        Key: key,
        Body: Buffer.from(arrayBuf),
        ContentType: contentType,
        ServerSideEncryption: "AES256",
      })
    );

    const signedGet = await getSignedUrl(
      s3Client,
      new GetObjectCommand({ Bucket: env.awsS3Bucket, Key: key }),
      { expiresIn: 7 * 24 * 3600 }
    );
    return signedGet;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Zero-API-key automatic web cover photo finder for pure voice-first memories
 * (e.g. user says "海底捞很好吃" without taking a photo -> finds real restaurant/dish photo
 * and mirrors to private AWS S3 presigned URL for fast reliable loading on HarmonyOS).
 */
export async function findWebCoverImage(
  queryZh: string,
  queryEn: string
): Promise<WebCoverResult | null> {
  const cleanZh = queryZh.trim();
  const cleanEn = queryEn.trim();

  // Tier 1: Baidu Baike Open API (great for Chinese restaurants, landmarks, dishes, brands)
  if (cleanZh.length >= 2) {
    const baikeUrl = `https://baike.baidu.com/api/openapi/BaikeLemmaCardApi?scope=103&format=json&appid=379020&bk_key=${encodeURIComponent(cleanZh)}`;
    const data = await fetchJsonWithTimeout(baikeUrl, 3000);
    if (data && typeof data.image === "string" && data.image.startsWith("http")) {
      const imgUrl = data.image.replace(/^http:\/\//, "https://");
      const snippet = typeof data.abstract === "string" ? data.abstract.slice(0, 80) : undefined;
      const mirrored = await mirrorImageToS3(imgUrl);
      return {
        imageUrl: mirrored ?? imgUrl,
        source: "baike",
        entitySnippet: snippet,
      };
    }
  }

  // Tier 2: Wikimedia Commons API (high-resolution open-license photography, mirrored to AWS S3)
  const searchTerms = [cleanEn, cleanZh].filter((q) => q.length >= 2);
  for (const term of searchTerms) {
    const wikiUrl =
      `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrlimit=6&gsrsearch=${encodeURIComponent(term)}&prop=imageinfo&iiprop=url|mime&iiurlwidth=640&format=json`;
    const data = await fetchJsonWithTimeout(wikiUrl, 3500);
    const queryObj = data?.query as Record<string, unknown> | undefined;
    const pages = queryObj?.pages as Record<string, Record<string, unknown>> | undefined;
    if (!pages) {
      continue;
    }

    for (const page of Object.values(pages)) {
      const infos = page.imageinfo as Array<Record<string, unknown>> | undefined;
      if (!infos || infos.length === 0) {
        continue;
      }
      const info = infos[0];
      const mime = String(info.mime ?? "");
      if (!mime.includes("jpeg") && !mime.includes("png")) {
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
      return {
        imageUrl: thumbUrl,
        source: "wikimedia",
      };
    }
  }

  return null;
}
