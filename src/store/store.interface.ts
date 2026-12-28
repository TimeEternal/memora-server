import type {
  AssetRecord,
  ContextRecommendationItem,
  DevicePushTokenRecord,
  ExtractedFields,
  IdentityProvider,
  LocationContext,
  MemoryLifecycle,
  MemoryLinkRecord,
  MemoryRecord,
  MemoryRelationType,
  SpaceMemberRecord,
  SpaceRecord,
  SpaceRole,
  SpaceType,
  UserRecord,
} from "../types/domain.js";

export type MaybePromise<T> = T | Promise<T>;

export interface UpsertMemoryInput {
  memoryId?: string;
  spaceId: string;
  threadId?: string | null;
  lifecycle?: MemoryLifecycle;
  expireArchiveAt?: string | null;
  title?: string;
  userNote?: string;
  attachedUrl?: string | null;
  location?: LocationContext | null;
  aiFields?: ExtractedFields | null;
  userFields?: Partial<ExtractedFields> | null;
}

export type RegisterAssetInput = Omit<AssetRecord, "assetId" | "auditStatus" | "createdAt"> & {
  assetId?: string;
};

export interface CreateMemoryLinkInput {
  spaceId: string;
  fromMemoryId: string;
  toMemoryId: string;
  relationType: MemoryRelationType;
  source?: "user" | "ai_suggested";
  confirmed?: boolean;
}

export interface SyncSpaceResult {
  nextCursor: number;
  memories: MemoryRecord[];
  assets: AssetRecord[];
  links: MemoryLinkRecord[];
  members: SpaceMemberRecord[];
}

export interface RegisterDevicePushTokenInput {
  deviceId: string;
  pushToken: string;
  proactivePushEnabled?: boolean;
  dailyPushCap?: number;
}

export interface ContextRecommendationInput {
  businessDistrict?: string;
  latitude?: number;
  longitude?: number;
  limit?: number;
}

export interface ListAccessibleMemoriesOptions {
  spaceId?: string;
  includeArchived?: boolean;
  limit?: number;
}

export interface AccessibleMemoriesResult {
  memories: MemoryRecord[];
  spacesById: Map<string, SpaceRecord>;
  ocrByMemoryId: Map<string, string>;
}

export interface AccessibleMemoryDetailResult {
  memory: MemoryRecord;
  space: SpaceRecord;
  assets: AssetRecord[];
  links: MemoryLinkRecord[];
}

export interface MemoraStore {
  findOrCreateUserByIdentity(
    provider: IdentityProvider,
    identifier: string,
    defaultNickname?: string
  ): MaybePromise<{ user: UserRecord; isNewUser: boolean; defaultSpace: SpaceRecord }>;

  createSpace(
    ownerId: string,
    name: string,
    spaceType: SpaceType
  ): MaybePromise<SpaceRecord>;

  getUserSpaces(userId: string): MaybePromise<SpaceRecord[]>;

  joinSharedSpaceByInviteCode(
    userId: string,
    inviteCode: string
  ): MaybePromise<{ space: SpaceRecord; member: SpaceMemberRecord }>;

  assertSpaceRole(
    spaceId: string,
    userId: string,
    allowedRoles: SpaceRole[]
  ): MaybePromise<unknown>;

  upsertMemory(userId: string, input: UpsertMemoryInput): MaybePromise<MemoryRecord>;

  registerAsset(userId: string, input: RegisterAssetInput): MaybePromise<AssetRecord>;

  createMemoryLink(
    userId: string,
    input: CreateMemoryLinkInput
  ): MaybePromise<MemoryLinkRecord>;

  syncSpaceChanges(
    userId: string,
    spaceId: string,
    sinceCursor: number
  ): MaybePromise<SyncSpaceResult>;

  registerDevicePushToken(
    userId: string,
    input: RegisterDevicePushTokenInput
  ): MaybePromise<DevicePushTokenRecord>;

  computeContextRecommendations(
    userId: string,
    input: ContextRecommendationInput
  ): MaybePromise<ContextRecommendationItem[]>;

  listAccessibleMemories(
    userId: string,
    options?: ListAccessibleMemoriesOptions
  ): MaybePromise<AccessibleMemoriesResult>;

  getAccessibleMemoryDetail(
    userId: string,
    memoryId: string
  ): MaybePromise<AccessibleMemoryDetailResult | null>;

  deleteAccount(userId: string): MaybePromise<{ deletedObjectKeys: string[] }>;
}
