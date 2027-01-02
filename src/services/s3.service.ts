import {
  DeleteObjectsCommand,
  GetObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  S3_DELETE_BATCH_SIZE,
  S3_DELETE_CONCURRENCY,
  S3_MAX_UPLOAD_BYTES,
  S3_PRESIGN_READ_TTL_SECONDS,
  S3_PRESIGN_UPLOAD_TTL_SECONDS,
} from "../config/constants.js";
import { env } from "../config/env.js";
import { AppError } from "../utils/errors.js";
import { isSafePathSegment } from "../utils/validation.js";
import { getS3Client } from "./aws-clients.js";

const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/heic"]);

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

export function validatePresignUploadInput(req: PresignUploadRequest): void {
  if (!isSafePathSegment(req.spaceId) || !isSafePathSegment(req.assetId)) {
    throw new AppError(400, "INVALID_ASSET_IDENTIFIER");
  }
  if (!ALLOWED_MIME_TYPES.has(req.mimeType)) {
    throw new AppError(400, "UNSUPPORTED_MIME_TYPE");
  }
  if (
    !Number.isFinite(req.byteSize) ||
    !Number.isInteger(req.byteSize) ||
    req.byteSize <= 0 ||
    req.byteSize > S3_MAX_UPLOAD_BYTES
  ) {
    throw new AppError(400, "INVALID_FILE_SIZE");
  }
}

export async function createPresignedUploadUrl(
  req: PresignUploadRequest,
  client: S3Client = getS3Client()
): Promise<PresignUploadResult> {
  validatePresignUploadInput(req);

  const ext = req.mimeType.split("/")[1] || "bin";
  const objectKey = `spaces/${req.spaceId}/${req.kind}/${req.assetId}.${ext}`;
  const expiresInSeconds = S3_PRESIGN_UPLOAD_TTL_SECONDS;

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

  const uploadUrl = await getSignedUrl(client, command, {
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

export async function createPresignedReadUrl(
  objectKey: string,
  client: S3Client = getS3Client()
): Promise<{
  readUrl: string;
  expiresInSeconds: number;
}> {
  if (!objectKey || objectKey.includes("..")) {
    throw new AppError(403, "FORBIDDEN_ASSET_KEY");
  }
  const expiresInSeconds = S3_PRESIGN_READ_TTL_SECONDS;
  const command = new GetObjectCommand({
    Bucket: env.awsS3Bucket,
    Key: objectKey,
  });
  const readUrl = await getSignedUrl(client, command, {
    expiresIn: expiresInSeconds,
  });
  return { readUrl, expiresInSeconds };
}

export async function deleteS3Objects(
  objectKeys: string[],
  client: S3Client = getS3Client()
): Promise<void> {
  const uniqueKeys = Array.from(new Set(objectKeys.filter((k) => Boolean(k && k.trim()))));
  if (uniqueKeys.length === 0) return;

  const batches: string[][] = [];
  for (let i = 0; i < uniqueKeys.length; i += S3_DELETE_BATCH_SIZE) {
    batches.push(uniqueKeys.slice(i, i + S3_DELETE_BATCH_SIZE));
  }

  // Execute independent 1,000-key DeleteObjects batches with bounded concurrency
  for (let i = 0; i < batches.length; i += S3_DELETE_CONCURRENCY) {
    const window = batches.slice(i, i + S3_DELETE_CONCURRENCY);
    await Promise.all(
      window.map((batch) =>
        client.send(
          new DeleteObjectsCommand({
            Bucket: env.awsS3Bucket,
            Delete: {
              Objects: batch.map((Key) => ({ Key })),
              Quiet: true,
            },
          })
        )
      )
    );
  }
}
