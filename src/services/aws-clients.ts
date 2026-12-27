import { S3Client } from "@aws-sdk/client-s3";
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import pg from "pg";
import { env } from "../config/env.js";

const { Client } = pg;

// Initialize S3Client at module scope for AWS Lambda container reuse.
const sharedS3Client = new S3Client({
  region: env.awsRegion,
  maxAttempts: 3,
});

export function getS3Client(): S3Client {
  return sharedS3Client;
}

export interface DsqlConnectionOptions {
  connectionTimeoutMillis?: number;
  queryTimeoutMillis?: number;
}

export async function createDsqlClient(
  hostname: string,
  region: string,
  signer?: DsqlSigner,
  options: DsqlConnectionOptions = {}
): Promise<pg.Client> {
  const effectiveSigner = signer ?? new DsqlSigner({ hostname, region });
  const token = await effectiveSigner.getDbConnectAdminAuthToken();
  return new Client({
    host: hostname,
    port: 5432,
    user: "admin",
    database: "postgres",
    password: token,
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5_000,
    query_timeout: options.queryTimeoutMillis ?? 10_000,
  });
}
