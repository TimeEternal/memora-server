export const SERVICE_NAME = "memora-server";
export const SERVICE_VERSION = "0.3-prototype";

// HTTP Headers & Content Types
export const JSON_UTF8_CONTENT_TYPE = "application/json; charset=utf-8";
export const COVER_CACHE_CONTROL_HEADER = "public, max-age=86400";
export const CONTENT_TYPE_NOSNIFF_HEADER = "nosniff";

// Local HTTP & Lambda Payload Limits
export const MAX_LOCAL_BODY_BYTES = 5 * 1024 * 1024; // 5 MB cap (covers 2.8 MB base64 photo + metadata)

// JSON-RPC 2.0 Standard Error Codes
export const JSON_RPC_INVALID_REQUEST = -32600;
export const JSON_RPC_METHOD_NOT_FOUND = -32601;
export const JSON_RPC_INVALID_PARAMS = -32602;

// S3 Presign & Batch Operations
export const S3_PRESIGN_UPLOAD_TTL_SECONDS = 300; // 5 minutes
export const S3_PRESIGN_READ_TTL_SECONDS = 900; // 15 minutes
export const S3_MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB cap per asset
export const S3_DELETE_BATCH_SIZE = 1000;
export const S3_DELETE_CONCURRENCY = 4;

// Aurora DSQL Connection & Token Caching
export const DSQL_DEFAULT_PORT = 5432;
export const DSQL_CONNECT_TIMEOUT_MS = 5_000;
export const DSQL_QUERY_TIMEOUT_MS = 10_000;
export const DSQL_AUTH_TOKEN_CACHE_TTL_MS = 10 * 60_000; // 10 min (within AWS 15 min token validity)

// Geofencing & Recommendations
export const EARTH_RADIUS_METERS = 6_371_000;
export const GEOFENCE_DEFAULT_RADIUS_M = 500;
export const GEOFENCE_MIN_RADIUS_M = 50;
export const GEOFENCE_MAX_RADIUS_M = 50_000;
export const DEFAULT_DAILY_PUSH_CAP = 3;
export const MAX_DAILY_PUSH_CAP = 5;
export const DEFAULT_RECOMMENDATION_LIMIT = 3;
export const MAX_RECOMMENDATION_LIMIT = 10;
export const MCP_DEFAULT_DEADLINE_LIMIT = 5;
export const MCP_MAX_DEADLINE_LIMIT = 20;

// Search & Sync Pagination
export const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 100;
export const SEARCH_CANDIDATE_FETCH_LIMIT = 500;
export const STORE_DEFAULT_ACCESSIBLE_LIMIT = 300;
export const STORE_MAX_ACCESSIBLE_LIMIT = 500;
export const SYNC_INITIAL_ASSET_LIMIT = 200;
export const CONTEXT_RECOMMENDATION_SCAN_LIMIT = 200;
export const SEARCH_DEFAULT_EXCERPT_LENGTH = 88;
