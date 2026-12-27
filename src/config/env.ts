import dotenv from "dotenv";

dotenv.config();

function readTrimmed(name: string, fallback = ""): string {
  const raw = process.env[name];
  if (raw === undefined) {
    return fallback;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return fallback;
  }
  return parsed;
}

export const DEFAULT_DEV_JWT_SECRET = "dev-prototype-jwt-secret-change-before-deploy";

export const env = {
  port: parsePort(process.env.PORT, 8787),
  nodeEnv: readTrimmed("NODE_ENV", "development"),

  jwtSecret: readTrimmed("JWT_SECRET", DEFAULT_DEV_JWT_SECRET),
  huaweiClientId: readTrimmed("HUAWEI_CLIENT_ID"),
  huaweiClientSecret: readTrimmed("HUAWEI_CLIENT_SECRET"),
  huaweiOAuthTokenUrl: readTrimmed(
    "HUAWEI_OAUTH_TOKEN_URL",
    "https://oauth-login.cloud.huawei.com/oauth2/v3/token"
  ),
  smsPrototypeMode: readTrimmed("SMS_PROTOTYPE_MODE", "true") === "true",

  awsRegion: readTrimmed("AWS_REGION", "us-east-1"),
  awsS3Bucket: readTrimmed("AWS_S3_BUCKET", "memora-assets-dev"),
  cloudFrontDomain: readTrimmed("CLOUDFRONT_DOMAIN"),
  publicApiBaseUrl: readTrimmed("PUBLIC_API_BASE_URL").replace(/\/+$/, ""),

  dsqlClusterEndpoint: readTrimmed("DSQL_CLUSTER_ENDPOINT"),
  databaseUrl: readTrimmed("DATABASE_URL"),

  // Prototype optional free model channel only (server never proxies paid user models in v1)
  openRouterApiKey: readTrimmed("OPENROUTER_API_KEY"),
  openRouterFreeTextModel: readTrimmed(
    "OPENROUTER_FREE_TEXT_MODEL",
    "~z-ai/glm-latest:free"
  ),
  openRouterFreeVisionModel: readTrimmed(
    "OPENROUTER_FREE_VISION_MODEL",
    "nvidia/nemotron-3.5-super-vl:free"
  ),
  modelScopeApiKey: readTrimmed("MODELSCOPE_API_KEY"),
  modelScopeModel: readTrimmed("MODELSCOPE_MODEL", "Qwen/Qwen3.8-Flash-Next"),
  zhipuApiKey: readTrimmed("ZHIPU_API_KEY"),
  zhipuVisionModel: readTrimmed("ZHIPU_VISION_MODEL", "glm-4v-flash"),
};

