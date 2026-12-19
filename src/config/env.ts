import dotenv from "dotenv";

dotenv.config();

export const env = {
  port: Number(process.env.PORT ?? 8787),
  nodeEnv: process.env.NODE_ENV ?? "development",

  jwtSecret: process.env.JWT_SECRET ?? "dev-prototype-jwt-secret-change-before-deploy",
  huaweiClientId: process.env.HUAWEI_CLIENT_ID ?? "",
  huaweiClientSecret: process.env.HUAWEI_CLIENT_SECRET ?? "",
  huaweiOAuthTokenUrl:
    process.env.HUAWEI_OAUTH_TOKEN_URL ??
    "https://oauth-login.cloud.huawei.com/oauth2/v3/token",
  smsPrototypeMode: (process.env.SMS_PROTOTYPE_MODE ?? "true") === "true",

  awsRegion: process.env.AWS_REGION ?? "us-east-1",
  awsS3Bucket: process.env.AWS_S3_BUCKET ?? "memora-assets-dev",
  cloudFrontDomain: process.env.CLOUDFRONT_DOMAIN ?? "",
  publicApiBaseUrl: (process.env.PUBLIC_API_BASE_URL ?? "").replace(/\/+$/, ""),

  dsqlClusterEndpoint: process.env.DSQL_CLUSTER_ENDPOINT ?? "",
  databaseUrl: process.env.DATABASE_URL ?? "",

  // Prototype optional free model channel only (server never proxies paid user models in v1)
  openRouterApiKey: process.env.OPENROUTER_API_KEY ?? "",
  openRouterFreeTextModel:
    process.env.OPENROUTER_FREE_TEXT_MODEL ?? "~z-ai/glm-latest:free",
  openRouterFreeVisionModel:
    process.env.OPENROUTER_FREE_VISION_MODEL ?? "nvidia/nemotron-3.5-super-vl:free",
  modelScopeApiKey: process.env.MODELSCOPE_API_KEY ?? "",
  modelScopeModel: process.env.MODELSCOPE_MODEL ?? "Qwen/Qwen3.8-Flash-Next",
  zhipuApiKey: process.env.ZHIPU_API_KEY ?? "",
  zhipuVisionModel: process.env.ZHIPU_VISION_MODEL ?? "glm-4v-flash",
};
