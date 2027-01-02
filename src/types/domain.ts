import type { MemoryCategory } from "../domain/memory-categories.js";

export type { MemoryCategory };

export type IdentityProvider = "huawei" | "phone";
export type UserStatus = "active" | "deleting";
export type SpaceType = "personal" | "shared";
export type SpaceRole = "owner" | "editor" | "viewer";
export type SpaceMemberStatus = "active" | "left" | "removed";
export type MemoryLifecycle = "active" | "archived" | "temp" | "deleted";
export type MemoryRelationType = "supersedes" | "supplement" | "same_topic";
export type MemoryLinkSource = "user" | "ai_suggested";
export type AssetAuditStatus = "pending" | "pass" | "block";
export type ReminderStatus = "pending" | "done" | "canceled";
export type RecommendationTriggerType = "geofence" | "deadline" | "shared_recent";
export type CoverImageSource = "none" | "bing_s3" | "wikimedia_s3" | "wikimedia";
export type VoiceIntent = "save" | "ask";

export interface UserRecord {
  userId: string;
  nickname: string;
  avatarKey?: string;
  status: UserStatus;
  createdAt: string;
  updatedAt: string;
}

export interface UserIdentityRecord {
  identityId: string;
  userId: string;
  provider: IdentityProvider;
  identifier: string; // huawei unionId or E.164 phone
  verifiedAt: string;
}

export interface SpaceRecord {
  spaceId: string;
  ownerId: string;
  name: string;
  spaceType: SpaceType;
  inviteCode?: string;
  inviteExpiresAt?: string;
  syncVersion: number;
  isDeleted: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SpaceMemberRecord {
  spaceId: string;
  userId: string;
  role: SpaceRole;
  status: SpaceMemberStatus;
  joinedAt: string;
  updatedAt: string;
}

export interface ExtractedFields {
  title?: string;
  category?: MemoryCategory;
  expiryDate?: string | null;       // ISO date or partial e.g. "12-31"
  expiryYearConfirmed?: boolean;
  bookingDeadline?: string | null;  // Distinct from expiryDate
  eventAt?: string | null;          // Concrete absolute ISO event time (never frozen "下周一")
  remindAt?: string | null;         // Concrete absolute ISO reminder trigger time
  expireArchiveAt?: string | null;  // Auto-archive timestamp once event passes
  actionConditions?: string[];      // e.g. ["提前一天预约", "周末不可用"]
  merchantOrPlace?: string | null;
  phoneNumber?: string | null;
  pickupOrVoucherCode?: string | null;
  amountPaid?: string | null;       // Never mix with crossed-out original price
  implicitTags?: string[];          // e.g. ["烤肉", "聚餐", "亲子"]
  speculativeVisualTags?: string[]; // Clearly marked as guesses for textless photos
  suggestedRemindHint?: string | null;
  modelSource?: string;
}

export interface LocationContext {
  locationName?: string | null;
  businessDistrict?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  geofenceRadiusMeters?: number;
  geofenceEnabled?: boolean;
}

export interface MemoryRecord {
  memoryId: string;
  spaceId: string;
  threadId?: string | null;
  creatorId: string;
  lifecycle: MemoryLifecycle;
  expireArchiveAt?: string | null;
  title: string;
  userNote: string;
  attachedUrl?: string | null;
  location?: LocationContext | null;
  aiFields?: ExtractedFields | null;
  userFields?: Partial<ExtractedFields> | null;
  syncVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface DevicePushTokenRecord {
  deviceId: string;
  userId: string;
  pushToken: string;
  proactivePushEnabled: boolean;
  dailyPushCap: number;
  updatedAt: string;
}

export interface ContextRecommendationItem {
  memoryId: string;
  spaceId: string;
  title: string;
  userNote: string;
  triggerType: RecommendationTriggerType;
  distanceMeters?: number;
  pushTitle: string;
  pushBody: string;
}

export interface AssetRecord {
  assetId: string;
  memoryId: string;
  spaceId: string;
  sha256: string;
  s3OriginalKey: string;
  s3ThumbKey?: string;
  mimeType: string;
  byteSize: number;
  width?: number;
  height?: number;
  ocrText: string;
  auditStatus: AssetAuditStatus;
  capturedAt?: string;
  createdAt: string;
}

export interface MemoryLinkRecord {
  linkId: string;
  spaceId: string;
  fromMemoryId: string;
  toMemoryId: string;
  relationType: MemoryRelationType;
  source: MemoryLinkSource;
  confirmed: boolean;
  isDeleted: boolean;
  syncVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface ReminderRecord {
  reminderId: string;
  memoryId: string;
  spaceId: string;
  userId: string;
  remindAt: string;
  timezone: string;
  status: ReminderStatus;
  syncVersion: number;
  createdAt: string;
  updatedAt: string;
}
