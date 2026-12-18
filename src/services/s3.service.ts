import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectsCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env } from "../config/env.js";

const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/heic"]);
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB cap per screenshot

let s3Client: S3Client | null = null;

function getS3Client(): S3Client {
  if (!s3Client) {
    s3Client = new S3Client({ region: env.awsRegion });
  }
  return s3Client;
}

export interface PresignUploadRequest {
  spaceId: string;
  assetId: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
  kind: "original" | "thumb";
}

export interface PresignUploadResult {
  objectKey: string;
  uploadUrl: string;
  expiresInSeconds: number;
  requiredHeaders: Record<string, string>;
}

export async function createPresignedUploadUrl(
  req: PresignUploadRequest
): Promise<PresignUploadResult> {
  if (!ALLOWED_MIME_TYPES.has(req.mimeType)) {
    throw new Error("UNSUPPORTED_MIME_TYPE");
  }
  if (req.byteSize <= 0 || req.byteSize > MAX_UPLOAD_BYTES) {
    throw new Error("INVALID_FILE_SIZE");
  }

  const ext = req.mimeType.split("/")[1] || "bin";
  const objectKey = `spaces/${req.spaceId}/${req.kind}/${req.assetId}.${ext}`;
  const expiresInSeconds = 300; // 5 minutes short-lived URL

  const command = new PutObjectCommand({
    Bucket: env.awsS3Bucket,
    Key: objectKey,
    ContentType: req.mimeType,
    ContentLength: req.byteSize,
    ServerSideEncryption: "AES256",
    Metadata: {
      sha256: req.sha256,
      space_id: req.spaceId,
    },
  });

  const uploadUrl = await getSignedUrl(getS3Client(), command, {
    expiresIn: expiresInSeconds,
  });

  return {
    objectKey,
    uploadUrl,
    expiresInSeconds,
    requiredHeaders: {
      "Content-Type": req.mimeType,
      "x-amz-server-side-encryption": "AES256",
    },
  };
}

export async function createPresignedReadUrl(objectKey: string): Promise<{
  readUrl: string;
  expiresInSeconds: number;
}> {
  const expiresInSeconds = 900; // 15 minutes
  const command = new GetObjectCommand({
    Bucket: env.awsS3Bucket,
    Key: objectKey,
  });
  const readUrl = await getSignedUrl(getS3Client(), command, {
    expiresIn: expiresInSeconds,
  });
  return { readUrl, expiresInSeconds };
}

export async function deleteS3Objects(objectKeys: string[]): Promise<void> {
  const validKeys = objectKeys.filter(Boolean);
  if (validKeys.length === 0) return;

  await getS3Client().send(
    new DeleteObjectsCommand({
      Bucket: env.awsS3Bucket,
      Delete: {
        Objects: validKeys.map((Key) => ({ Key })),
        Quiet: true,
      },
    })
  );
}
