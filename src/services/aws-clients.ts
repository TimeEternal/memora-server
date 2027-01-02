import { S3Client } from "@aws-sdk/client-s3";
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import pg from "pg";
import {
  DSQL_AUTH_TOKEN_CACHE_TTL_MS,
  DSQL_CONNECT_TIMEOUT_MS,
  DSQL_DEFAULT_PORT,
  DSQL_QUERY_TIMEOUT_MS,
} from "../config/constants.js";
import { env } from "../config/env.js";
import { LruTtlCache } from "../utils/lru-cache.js";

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
  bypassTokenCache?: boolean;
}

interface SignerTokenState {
  token?: string;
  expiresAtMs: number;
  inflight?: Promise<string>;
}

const sharedSignersCache = new LruTtlCache<string, DsqlSigner>({
  maxEntries: 16,
  defaultTtlMs: 60 * 60_000,
});

const signerTokenCache = new WeakMap<DsqlSigner, SignerTokenState>();

function getOrCreateSharedSigner(hostname: string, region: string): DsqlSigner {
  const key = `${region}::${hostname}`;
  const existing = sharedSignersCache.get(key);
  if (existing) return existing;
  const created = new DsqlSigner({ hostname, region });
  sharedSignersCache.set(key, created);
  return created;
}

export function invalidateDsqlAuthToken(signer: DsqlSigner): void {
  signerTokenCache.delete(signer);
}

export function clearDsqlAuthTokenCache(): void {
  sharedSignersCache.clear();
}

export async function getCachedDsqlAuthToken(
  signer: DsqlSigner,
  bypassCache = false
): Promise<string> {
  const state = signerTokenCache.get(signer);
  if (state?.inflight) {
    return state.inflight;
  }
  if (!bypassCache && state?.token && Date.now() < state.expiresAtMs) {
    return state.token;
  }
  if (bypassCache && state) {
    signerTokenCache.delete(signer);
  }

  const inflight = (async () => {
    try {
      const token = await signer.getDbConnectAdminAuthToken();
      signerTokenCache.set(signer, {
        token,
        expiresAtMs: Date.now() + DSQL_AUTH_TOKEN_CACHE_TTL_MS,
      });
      return token;
    } catch (err) {
      signerTokenCache.delete(signer);
      throw err;
    }
  })();

  signerTokenCache.set(signer, { expiresAtMs: 0, inflight });
  return inflight;
}

export async function createDsqlClient(
  hostname: string,
  region: string,
  signer?: DsqlSigner,
  options: DsqlConnectionOptions = {}
): Promise<pg.Client> {
  const effectiveSigner = signer ?? getOrCreateSharedSigner(hostname, region);
  const token = await getCachedDsqlAuthToken(effectiveSigner, Boolean(options.bypassTokenCache));
  return new Client({
    host: hostname,
    port: DSQL_DEFAULT_PORT,
    user: "admin",
    database: "postgres",
    password: token,
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? DSQL_CONNECT_TIMEOUT_MS,
    query_timeout: options.queryTimeoutMillis ?? DSQL_QUERY_TIMEOUT_MS,
  });
}
