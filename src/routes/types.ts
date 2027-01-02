import type {
  analyzePhotoVisionFree,
  enrichMotivationFree,
  extractStructuredMemoryFree,
  routeVoiceIntentFree,
} from "../services/ai.openrouter.js";
import type {
  exchangeHuaweiAuthCode,
  issueTokenPair,
  revokeRefreshToken,
  sendSmsOtp,
  verifySmsOtp,
  verifyToken,
} from "../services/auth.service.js";
import type { resolveScenicPoi } from "../services/poi.service.js";
import type {
  createPresignedReadUrl,
  createPresignedUploadUrl,
  deleteS3Objects,
} from "../services/s3.service.js";
import type { readWebCoverFromS3 } from "../services/web-image.service.js";
import type { MemoraStore } from "../store/store.interface.js";

export interface HttpRequestContext {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string | undefined>;
  body: Record<string, unknown>;
}

export interface HttpResponsePayload {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  isBase64Encoded?: boolean;
}

export interface MediaStorageAdapter {
  createPresignedUploadUrl: typeof createPresignedUploadUrl;
  createPresignedReadUrl: typeof createPresignedReadUrl;
  deleteObjects: typeof deleteS3Objects;
  readWebCover: typeof readWebCoverFromS3;
}

export interface AiServiceAdapter {
  extractStructuredMemory: typeof extractStructuredMemoryFree;
  analyzePhotoVision: typeof analyzePhotoVisionFree;
  routeVoiceIntent: typeof routeVoiceIntentFree;
  enrichMotivation: typeof enrichMotivationFree;
}

export interface PoiResolverAdapter {
  resolveScenicPoi: typeof resolveScenicPoi;
}

export interface AuthGatewayAdapter {
  exchangeHuaweiAuthCode: typeof exchangeHuaweiAuthCode;
  sendSmsOtp: typeof sendSmsOtp;
  verifySmsOtp: typeof verifySmsOtp;
  issueTokenPair: typeof issueTokenPair;
  verifyToken: typeof verifyToken;
  revokeRefreshToken: typeof revokeRefreshToken;
}

export interface RouteDeps {
  store: MemoraStore;
  storage?: Partial<MediaStorageAdapter>;
  ai?: Partial<AiServiceAdapter>;
  poi?: Partial<PoiResolverAdapter>;
  auth?: Partial<AuthGatewayAdapter>;
}
