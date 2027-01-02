import crypto from "node:crypto";
import {
  STORE_DEFAULT_ACCESSIBLE_LIMIT,
  STORE_MAX_ACCESSIBLE_LIMIT,
} from "../config/constants.js";
import type {
  AssetRecord,
  ContextRecommendationItem,
  DevicePushTokenRecord,
  IdentityProvider,
  MemoryLinkRecord,
  MemoryRecord,
  SpaceMemberRecord,
  SpaceRecord,
  SpaceRole,
  SpaceType,
  UserIdentityRecord,
  UserRecord,
} from "../types/domain.js";
import { AppError } from "../utils/errors.js";
import type {
  AccessibleMemoriesResult,
  AccessibleMemoryDetailResult,
  ContextRecommendationInput,
  CreateMemoryLinkInput,
  ListAccessibleMemoriesOptions,
  MemoraStore,
  RegisterAssetInput,
  RegisterDevicePushTokenInput,
  SyncSpaceResult,
  UpsertMemoryInput,
} from "./store.interface.js";
import {
  buildMergedMemoryRecord,
  DEFAULT_PERSONAL_SPACE_NAME,
  DEFAULT_UNNAMED_SPACE_NAME,
  DEFAULT_USER_NICKNAME,
  INVITE_CODE_TTL_MS,
  normalizePushTokenInput,
  rankContextRecommendations,
  SHARED_SPACE_MAX_MEMBERS,
  validateAssetRegistrationInput,
} from "./store.utils.js";

/**
 * In-memory prototype store mirroring sql/001_init.sql.
 * Swap this implementation for Aurora DSQL / PostgreSQL (`pg`) when deploying to AWS.
 */
export class PrototypeStore implements MemoraStore {
  private users = new Map<string, UserRecord>();
  private identities = new Map<string, UserIdentityRecord>(); // key: `${provider}:${identifier}`
  private spaces = new Map<string, SpaceRecord>();
  private members = new Map<string, SpaceMemberRecord>(); // key: `${spaceId}:${userId}`
  private memories = new Map<string, MemoryRecord>();
  private assets = new Map<string, AssetRecord>();
  private links = new Map<string, MemoryLinkRecord>();
  private pushTokens = new Map<string, DevicePushTokenRecord>(); // key: deviceId
  private globalVersion = 1;

  private nextVersion(): number {
    this.globalVersion += 1;
    return this.globalVersion;
  }

  findOrCreateUserByIdentity(
    provider: IdentityProvider,
    identifier: string,
    defaultNickname?: string
  ): { user: UserRecord; isNewUser: boolean; defaultSpace: SpaceRecord } {
    const key = `${provider}:${identifier}`;
    const existingIdentity = this.identities.get(key);
    if (existingIdentity) {
      const user = this.users.get(existingIdentity.userId);
      if (user && user.status === "active") {
        const defaultSpace =
          this.getUserSpaces(user.userId)[0] ??
          this.createSpace(user.userId, DEFAULT_PERSONAL_SPACE_NAME, "personal");
        return { user, isNewUser: false, defaultSpace };
      }
    }

    const now = new Date().toISOString();
    const userId = crypto.randomUUID();
    const user: UserRecord = {
      userId,
      nickname: defaultNickname || DEFAULT_USER_NICKNAME,
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(userId, user);

    this.identities.set(key, {
      identityId: crypto.randomUUID(),
      userId,
      provider,
      identifier,
      verifiedAt: now,
    });

    const defaultSpace = this.createSpace(userId, DEFAULT_PERSONAL_SPACE_NAME, "personal");
    return { user, isNewUser: true, defaultSpace };
  }

  linkIdentityToUser(userId: string, provider: IdentityProvider, identifier: string): void {
    const key = `${provider}:${identifier}`;
    const existing = this.identities.get(key);
    if (existing && existing.userId !== userId) {
      throw new AppError(400, "IDENTITY_ALREADY_BOUND_TO_ANOTHER_USER");
    }
    this.identities.set(key, {
      identityId: existing?.identityId ?? crypto.randomUUID(),
      userId,
      provider,
      identifier,
      verifiedAt: new Date().toISOString(),
    });
  }

  createSpace(ownerId: string, name: string, spaceType: SpaceType): SpaceRecord {
    const now = new Date().toISOString();
    const spaceId = crypto.randomUUID();
    const inviteCode =
      spaceType === "shared"
        ? crypto.randomBytes(4).toString("hex").toUpperCase()
        : undefined;
    const space: SpaceRecord = {
      spaceId,
      ownerId,
      name: name.trim() || DEFAULT_UNNAMED_SPACE_NAME,
      spaceType,
      inviteCode,
      inviteExpiresAt:
        spaceType === "shared"
          ? new Date(Date.now() + INVITE_CODE_TTL_MS).toISOString()
          : undefined,
      syncVersion: this.nextVersion(),
      isDeleted: false,
      createdAt: now,
      updatedAt: now,
    };
    this.spaces.set(spaceId, space);
    this.members.set(`${spaceId}:${ownerId}`, {
      spaceId,
      userId: ownerId,
      role: "owner",
      status: "active",
      joinedAt: now,
      updatedAt: now,
    });
    return space;
  }

  joinSharedSpaceByInviteCode(
    userId: string,
    inviteCode: string
  ): { space: SpaceRecord; member: SpaceMemberRecord } {
    const normalized = inviteCode.trim().toUpperCase();
    if (!normalized) {
      throw new AppError(404, "INVITE_CODE_NOT_FOUND");
    }

    const space = Array.from(this.spaces.values()).find(
      (s) => !s.isDeleted && s.spaceType === "shared" && s.inviteCode === normalized
    );
    if (!space) {
      throw new AppError(404, "INVITE_CODE_NOT_FOUND");
    }
    if (space.inviteExpiresAt && Date.now() > Date.parse(space.inviteExpiresAt)) {
      throw new AppError(400, "INVITE_CODE_EXPIRED");
    }

    const activeMembers = Array.from(this.members.values()).filter(
      (m) => m.spaceId === space.spaceId && m.status === "active"
    );
    const existing = this.members.get(`${space.spaceId}:${userId}`);
    if ((!existing || existing.status !== "active") && activeMembers.length >= SHARED_SPACE_MAX_MEMBERS) {
      throw new AppError(400, "SHARED_SPACE_MEMBER_LIMIT_REACHED");
    }

    const now = new Date().toISOString();
    const member: SpaceMemberRecord = existing
      ? { ...existing, status: "active", updatedAt: now }
      : {
          spaceId: space.spaceId,
          userId,
          role: "editor",
          status: "active",
          joinedAt: now,
          updatedAt: now,
        };
    this.members.set(`${space.spaceId}:${userId}`, member);
    space.syncVersion = this.nextVersion();
    space.updatedAt = now;
    return { space, member };
  }

  getUserSpaces(userId: string): SpaceRecord[] {
    const result: SpaceRecord[] = [];
    for (const member of this.members.values()) {
      if (member.userId === userId && member.status === "active") {
        const space = this.spaces.get(member.spaceId);
        if (space && !space.isDeleted) result.push(space);
      }
    }
    return result;
  }

  getSpaceMembers(spaceId: string): SpaceMemberRecord[] {
    return Array.from(this.members.values()).filter(
      (m) => m.spaceId === spaceId && m.status === "active"
    );
  }

  assertSpaceRole(spaceId: string, userId: string, allowedRoles: SpaceRole[]): SpaceMemberRecord {
    const member = this.members.get(`${spaceId}:${userId}`);
    if (!member || member.status !== "active" || !allowedRoles.includes(member.role)) {
      throw new AppError(403, "FORBIDDEN_SPACE_ACCESS");
    }
    return member;
  }

  upsertMemory(userId: string, input: UpsertMemoryInput): MemoryRecord {
    this.assertSpaceRole(input.spaceId, userId, ["owner", "editor"]);
    const now = new Date().toISOString();
    const id = input.memoryId || crypto.randomUUID();
    const existing = this.memories.get(id);

    const record = buildMergedMemoryRecord({
      id,
      userId,
      input,
      existing,
      syncVersion: this.nextVersion(),
      now,
    });

    this.memories.set(id, record);
    return record;
  }

  registerAsset(userId: string, input: RegisterAssetInput): AssetRecord {
    this.assertSpaceRole(input.spaceId, userId, ["owner", "editor"]);
    validateAssetRegistrationInput(input);
    const now = new Date().toISOString();
    const record: AssetRecord = {
      ...input,
      assetId: input.assetId || crypto.randomUUID(),
      auditStatus: "pass", // Prototype default; wire content moderation worker before public launch
      createdAt: now,
    };
    this.assets.set(record.assetId, record);

    const parent = this.memories.get(input.memoryId);
    if (parent && parent.spaceId === input.spaceId) {
      parent.syncVersion = this.nextVersion();
      parent.updatedAt = now;
    }

    return record;
  }

  createMemoryLink(userId: string, input: CreateMemoryLinkInput): MemoryLinkRecord {
    this.assertSpaceRole(input.spaceId, userId, ["owner", "editor"]);
    if (!input.fromMemoryId || !input.toMemoryId || input.fromMemoryId === input.toMemoryId) {
      throw new AppError(400, "INVALID_MEMORY_LINK");
    }

    const fromMem = this.memories.get(input.fromMemoryId);
    const toMem = this.memories.get(input.toMemoryId);
    if (!fromMem || !toMem || fromMem.spaceId !== input.spaceId || toMem.spaceId !== input.spaceId) {
      throw new AppError(404, "LINK_TARGET_NOT_FOUND_IN_SPACE");
    }

    // Group both memories into a shared threadId for content-level organization.
    const threadId = toMem.threadId || fromMem.threadId || crypto.randomUUID();
    const now = new Date().toISOString();
    fromMem.threadId = threadId;
    toMem.threadId = threadId;
    fromMem.syncVersion = this.nextVersion();
    toMem.syncVersion = this.nextVersion();
    fromMem.updatedAt = now;
    toMem.updatedAt = now;

    const link: MemoryLinkRecord = {
      linkId: crypto.randomUUID(),
      spaceId: input.spaceId,
      fromMemoryId: input.fromMemoryId,
      toMemoryId: input.toMemoryId,
      relationType: input.relationType,
      source: input.source ?? "user",
      confirmed: input.confirmed ?? true,
      isDeleted: false,
      syncVersion: this.nextVersion(),
      createdAt: now,
      updatedAt: now,
    };
    this.links.set(link.linkId, link);
    return link;
  }

  syncSpaceChanges(userId: string, spaceId: string, sinceCursor: number): SyncSpaceResult {
    this.assertSpaceRole(spaceId, userId, ["owner", "editor", "viewer"]);
    const memories = Array.from(this.memories.values()).filter(
      (m) => m.spaceId === spaceId && m.syncVersion > sinceCursor
    );
    const memoryIds = new Set(memories.map((m) => m.memoryId));
    const assets = Array.from(this.assets.values()).filter(
      (a) => a.spaceId === spaceId && (sinceCursor === 0 || memoryIds.has(a.memoryId))
    );
    const links = Array.from(this.links.values()).filter(
      (l) => l.spaceId === spaceId && l.syncVersion > sinceCursor
    );
    const members = this.getSpaceMembers(spaceId);

    const maxVersion = Math.max(
      sinceCursor,
      ...memories.map((m) => m.syncVersion),
      ...links.map((l) => l.syncVersion)
    );

    return { nextCursor: maxVersion, memories, assets, links, members };
  }

  registerDevicePushToken(
    userId: string,
    input: RegisterDevicePushTokenInput
  ): DevicePushTokenRecord {
    const normalized = normalizePushTokenInput(input);
    const record: DevicePushTokenRecord = {
      deviceId: normalized.deviceId,
      userId,
      pushToken: normalized.pushToken,
      proactivePushEnabled: normalized.proactivePushEnabled,
      dailyPushCap: normalized.dailyPushCap,
      updatedAt: new Date().toISOString(),
    };
    this.pushTokens.set(record.deviceId, record);
    return record;
  }

  computeContextRecommendations(
    userId: string,
    input: ContextRecommendationInput
  ): ContextRecommendationItem[] {
    const allowedSpaceIds = new Set(this.getUserSpaces(userId).map((s) => s.spaceId));
    const userMemories: MemoryRecord[] = [];
    for (const mem of this.memories.values()) {
      if (allowedSpaceIds.has(mem.spaceId)) {
        userMemories.push(mem);
      }
    }
    return rankContextRecommendations(userMemories, input);
  }

  listAccessibleMemories(
    userId: string,
    options: ListAccessibleMemoriesOptions = {}
  ): AccessibleMemoriesResult {
    const userSpaces = this.getUserSpaces(userId);
    const spacesById = new Map<string, SpaceRecord>();
    for (const sp of userSpaces) {
      spacesById.set(sp.spaceId, sp);
    }

    if (options.spaceId) {
      this.assertSpaceRole(options.spaceId, userId, ["owner", "editor", "viewer"]);
    }

    const limit = Math.max(
      1,
      Math.min(STORE_MAX_ACCESSIBLE_LIMIT, options.limit ?? STORE_DEFAULT_ACCESSIBLE_LIMIT)
    );
    const memories: MemoryRecord[] = [];
    for (const mem of this.memories.values()) {
      if (mem.lifecycle === "deleted") continue;
      if (mem.lifecycle === "archived" && !options.includeArchived) continue;
      if (!spacesById.has(mem.spaceId)) continue;
      if (options.spaceId && mem.spaceId !== options.spaceId) continue;
      memories.push(mem);
    }
    memories.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const sliced = memories.slice(0, limit);

    const allowedMemoryIds = new Set(sliced.map((m) => m.memoryId));
    const ocrByMemoryId = new Map<string, string>();
    for (const asset of this.assets.values()) {
      if (!allowedMemoryIds.has(asset.memoryId) || !asset.ocrText) continue;
      const existing = ocrByMemoryId.get(asset.memoryId);
      ocrByMemoryId.set(
        asset.memoryId,
        existing ? `${existing}\n${asset.ocrText}` : asset.ocrText
      );
    }

    return { memories: sliced, spacesById, ocrByMemoryId };
  }

  getAccessibleMemoryDetail(
    userId: string,
    memoryId: string
  ): AccessibleMemoryDetailResult | null {
    const mem = this.memories.get(memoryId);
    if (!mem || mem.lifecycle === "deleted") return null;

    const space = this.spaces.get(mem.spaceId);
    if (!space || space.isDeleted) return null;

    const member = this.members.get(`${mem.spaceId}:${userId}`);
    if (!member || member.status !== "active") {
      return null;
    }

    const assets = Array.from(this.assets.values()).filter(
      (a) => a.spaceId === mem.spaceId && a.memoryId === mem.memoryId
    );
    const links = Array.from(this.links.values()).filter(
      (l) =>
        !l.isDeleted &&
        l.spaceId === mem.spaceId &&
        (l.fromMemoryId === mem.memoryId || l.toMemoryId === mem.memoryId)
    );
    return { memory: mem, space, assets, links };
  }

  deleteAccount(userId: string): { deletedObjectKeys: string[] } {
    const user = this.users.get(userId);
    if (user) {
      user.status = "deleting";
      user.updatedAt = new Date().toISOString();
    }

    const deletedObjectKeys: string[] = [];
    for (const [key, identity] of this.identities.entries()) {
      if (identity.userId === userId) this.identities.delete(key);
    }

    for (const space of this.spaces.values()) {
      if (space.ownerId === userId) {
        space.isDeleted = true;
        for (const mem of this.memories.values()) {
          if (mem.spaceId === space.spaceId) {
            mem.lifecycle = "deleted";
            mem.syncVersion = this.nextVersion();
          }
        }
        for (const asset of this.assets.values()) {
          if (asset.spaceId === space.spaceId) {
            deletedObjectKeys.push(asset.s3OriginalKey);
            if (asset.s3ThumbKey) deletedObjectKeys.push(asset.s3ThumbKey);
            this.assets.delete(asset.assetId);
          }
        }
      }
    }

    for (const [deviceId, token] of this.pushTokens.entries()) {
      if (token.userId === userId) {
        this.pushTokens.delete(deviceId);
      }
    }

    for (const member of this.members.values()) {
      if (member.userId === userId) {
        member.status = "left";
      }
    }

    this.users.delete(userId);
    return { deletedObjectKeys };
  }
}

export const store = new PrototypeStore();
