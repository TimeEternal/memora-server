import crypto from "node:crypto";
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
  UserIdentityRecord,
  UserRecord,
} from "../types/domain.js";

function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

/**
 * In-memory prototype store mirroring sql/001_init.sql.
 * Swap this implementation for Aurora DSQL / PostgreSQL (`pg`) when deploying to AWS.
 */
export class PrototypeStore {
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
        const defaultSpace = this.getUserSpaces(user.userId)[0] ?? this.createSpace(user.userId, "我的拾忆", "personal");
        return { user, isNewUser: false, defaultSpace };
      }
    }

    const now = new Date().toISOString();
    const userId = crypto.randomUUID();
    const user: UserRecord = {
      userId,
      nickname: defaultNickname || "拾忆用户",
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

    const defaultSpace = this.createSpace(userId, "我的拾忆", "personal");
    return { user, isNewUser: true, defaultSpace };
  }

  linkIdentityToUser(userId: string, provider: IdentityProvider, identifier: string): void {
    const key = `${provider}:${identifier}`;
    const existing = this.identities.get(key);
    if (existing && existing.userId !== userId) {
      throw new Error("IDENTITY_ALREADY_BOUND_TO_ANOTHER_USER");
    }
    this.identities.set(key, {
      identityId: existing?.identityId ?? crypto.randomUUID(),
      userId,
      provider,
      identifier,
      verifiedAt: new Date().toISOString(),
    });
  }

  createSpace(
    ownerId: string,
    name: string,
    spaceType: "personal" | "shared"
  ): SpaceRecord {
    const now = new Date().toISOString();
    const spaceId = crypto.randomUUID();
    const inviteCode =
      spaceType === "shared"
        ? crypto.randomBytes(4).toString("hex").toUpperCase()
        : undefined;
    const space: SpaceRecord = {
      spaceId,
      ownerId,
      name: name.trim() || "未命名空间",
      spaceType,
      inviteCode,
      inviteExpiresAt:
        spaceType === "shared"
          ? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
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
    const space = Array.from(this.spaces.values()).find(
      (s) => !s.isDeleted && s.spaceType === "shared" && s.inviteCode === normalized
    );
    if (!space) throw new Error("INVITE_CODE_NOT_FOUND");
    if (space.inviteExpiresAt && Date.now() > Date.parse(space.inviteExpiresAt)) {
      throw new Error("INVITE_CODE_EXPIRED");
    }

    const activeMembers = Array.from(this.members.values()).filter(
      (m) => m.spaceId === space.spaceId && m.status === "active"
    );
    const existing = this.members.get(`${space.spaceId}:${userId}`);
    if (!existing && activeMembers.length >= 20) {
      throw new Error("SHARED_SPACE_MEMBER_LIMIT_REACHED");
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
      throw new Error("FORBIDDEN_SPACE_ACCESS");
    }
    return member;
  }

  upsertMemory(
    userId: string,
    input: {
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
  ): MemoryRecord {
    this.assertSpaceRole(input.spaceId, userId, ["owner", "editor"]);
    const now = new Date().toISOString();
    const id = input.memoryId || crypto.randomUUID();
    const existing = this.memories.get(id);

    // Tombstone guard: late updates/AI callbacks cannot resurrect a deleted memory
    if (existing && existing.lifecycle === "deleted" && input.lifecycle !== "deleted") {
      throw new Error("MEMORY_ALREADY_DELETED");
    }

    const record: MemoryRecord = {
      memoryId: id,
      spaceId: input.spaceId,
      threadId: input.threadId !== undefined ? input.threadId : existing?.threadId ?? null,
      creatorId: existing?.creatorId ?? userId,
      lifecycle: input.lifecycle ?? existing?.lifecycle ?? "active",
      expireArchiveAt:
        input.expireArchiveAt !== undefined
          ? input.expireArchiveAt
          : existing?.expireArchiveAt ?? null,
      title: input.title !== undefined ? input.title : existing?.title ?? "",
      userNote: input.userNote !== undefined ? input.userNote : existing?.userNote ?? "",
      attachedUrl:
        input.attachedUrl !== undefined ? input.attachedUrl : existing?.attachedUrl ?? null,
      location: input.location !== undefined ? input.location : existing?.location ?? null,
      aiFields: input.aiFields !== undefined ? input.aiFields : existing?.aiFields ?? null,
      // User overrides are merged and never wiped by AI fields
      userFields:
        input.userFields !== undefined
          ? { ...(existing?.userFields ?? {}), ...(input.userFields ?? {}) }
          : existing?.userFields ?? null,
      syncVersion: this.nextVersion(),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    this.memories.set(id, record);
    return record;
  }

  registerAsset(
    userId: string,
    input: Omit<AssetRecord, "assetId" | "auditStatus" | "createdAt"> & { assetId?: string }
  ): AssetRecord {
    this.assertSpaceRole(input.spaceId, userId, ["owner", "editor"]);
    const record: AssetRecord = {
      ...input,
      assetId: input.assetId || crypto.randomUUID(),
      auditStatus: "pass", // Prototype default; wire content moderation worker before public launch
      createdAt: new Date().toISOString(),
    };
    this.assets.set(record.assetId, record);
    return record;
  }

  createMemoryLink(
    userId: string,
    input: {
      spaceId: string;
      fromMemoryId: string;
      toMemoryId: string;
      relationType: MemoryRelationType;
      source?: "user" | "ai_suggested";
      confirmed?: boolean;
    }
  ): MemoryLinkRecord {
    this.assertSpaceRole(input.spaceId, userId, ["owner", "editor"]);
    const fromMem = this.memories.get(input.fromMemoryId);
    const toMem = this.memories.get(input.toMemoryId);
    if (!fromMem || !toMem || fromMem.spaceId !== input.spaceId || toMem.spaceId !== input.spaceId) {
      throw new Error("LINK_TARGET_NOT_FOUND_IN_SPACE");
    }

    // Group both memories into a shared threadId for content-level organization
    const threadId = toMem.threadId || fromMem.threadId || crypto.randomUUID();
    fromMem.threadId = threadId;
    toMem.threadId = threadId;
    fromMem.syncVersion = this.nextVersion();
    toMem.syncVersion = this.nextVersion();

    const now = new Date().toISOString();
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

  syncSpaceChanges(
    userId: string,
    spaceId: string,
    sinceCursor: number
  ): {
    nextCursor: number;
    memories: MemoryRecord[];
    assets: AssetRecord[];
    links: MemoryLinkRecord[];
    members: SpaceMemberRecord[];
  } {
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
    input: {
      deviceId: string;
      pushToken: string;
      proactivePushEnabled?: boolean;
      dailyPushCap?: number;
    }
  ): DevicePushTokenRecord {
    if (!input.deviceId || !input.pushToken) {
      throw new Error("INVALID_PUSH_TOKEN_PAYLOAD");
    }
    const record: DevicePushTokenRecord = {
      deviceId: input.deviceId.trim(),
      userId,
      pushToken: input.pushToken.trim(),
      proactivePushEnabled: input.proactivePushEnabled !== false,
      dailyPushCap: Math.min(Math.max(Number(input.dailyPushCap ?? 3), 0), 5),
      updatedAt: new Date().toISOString(),
    };
    this.pushTokens.set(record.deviceId, record);
    return record;
  }

  computeContextRecommendations(
    userId: string,
    input: {
      businessDistrict?: string;
      latitude?: number;
      longitude?: number;
      limit?: number;
    }
  ): ContextRecommendationItem[] {
    const allowedSpaceIds = new Set(this.getUserSpaces(userId).map((s) => s.spaceId));
    const results: ContextRecommendationItem[] = [];
    const maxItems = Math.min(Math.max(Number(input.limit ?? 3), 1), 10);

    for (const mem of this.memories.values()) {
      if (!allowedSpaceIds.has(mem.spaceId)) continue;
      if (mem.lifecycle !== "active" && mem.lifecycle !== "temp") continue;

      const loc = mem.location;
      if (loc && loc.geofenceEnabled) {
        let distanceMeters: number | undefined;
        let matched = false;

        if (
          typeof input.latitude === "number" &&
          typeof input.longitude === "number" &&
          typeof loc.latitude === "number" &&
          typeof loc.longitude === "number"
        ) {
          distanceMeters = haversineMeters(
            input.latitude,
            input.longitude,
            loc.latitude,
            loc.longitude
          );
          if (distanceMeters <= (loc.geofenceRadiusMeters ?? 500)) {
            matched = true;
          }
        } else if (
          input.businessDistrict &&
          loc.businessDistrict &&
          loc.businessDistrict.includes(input.businessDistrict)
        ) {
          matched = true;
        }

        if (matched) {
          results.push({
            memoryId: mem.memoryId,
            spaceId: mem.spaceId,
            title: mem.title,
            userNote: mem.userNote,
            triggerType: "geofence",
            distanceMeters,
            pushTitle: `到达${loc.businessDistrict || loc.locationName || "附近"}`,
            pushBody: `想起你存过的《${mem.title}》，点此查看原图`,
          });
          continue;
        }
      }

      if (mem.aiFields?.bookingDeadline || mem.aiFields?.expiryDate) {
        results.push({
          memoryId: mem.memoryId,
          spaceId: mem.spaceId,
          title: mem.title,
          userNote: mem.userNote,
          triggerType: "deadline",
          pushTitle: "行动时机提醒",
          pushBody: `《${mem.title}》有期限/预约要求，点此核对原图`,
        });
      }
    }

    // Prioritize geofence matches first, then deadlines
    results.sort((a, b) => {
      if (a.triggerType !== b.triggerType) {
        return a.triggerType === "geofence" ? -1 : 1;
      }
      return (a.distanceMeters ?? 999999) - (b.distanceMeters ?? 999999);
    });

    return results.slice(0, maxItems);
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
