import crypto from "node:crypto";
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import pg from "pg";
import { env } from "../config/env.js";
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
  UserRecord,
} from "../types/domain.js";

const { Client } = pg;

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

function parseJsonOrNull<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function nextSyncVersion(): number {
  return Date.now();
}

export class DsqlStore {
  private readonly hostname: string;
  private readonly region: string;
  private readonly signer: DsqlSigner;

  constructor(hostname: string, region: string) {
    this.hostname = hostname;
    this.region = region;
    this.signer = new DsqlSigner({ hostname, region });
  }

  private async withClient<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const token = await this.signer.getDbConnectAdminAuthToken();
    const client = new Client({
      host: this.hostname,
      port: 5432,
      user: "admin",
      database: "postgres",
      password: token,
      ssl: { rejectUnauthorized: true },
    });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  private mapSpace(row: Record<string, unknown>): SpaceRecord {
    return {
      spaceId: String(row.space_id),
      ownerId: String(row.owner_id),
      name: String(row.name),
      spaceType: row.space_type === "shared" ? "shared" : "personal",
      inviteCode: row.invite_code ? String(row.invite_code) : undefined,
      inviteExpiresAt: row.invite_expires_at ? new Date(String(row.invite_expires_at)).toISOString() : undefined,
      syncVersion: Number(row.sync_version ?? 1),
      isDeleted: Boolean(row.is_deleted),
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }

  private mapMemory(row: Record<string, unknown>): MemoryRecord {
    const hasLoc =
      row.location_name || row.business_district || row.latitude !== null || row.longitude !== null;
    const location: LocationContext | null = hasLoc
      ? {
          locationName: row.location_name ? String(row.location_name) : null,
          businessDistrict: row.business_district ? String(row.business_district) : null,
          latitude: row.latitude !== null && row.latitude !== undefined ? Number(row.latitude) : null,
          longitude: row.longitude !== null && row.longitude !== undefined ? Number(row.longitude) : null,
          geofenceRadiusMeters: Number(row.geofence_radius_m ?? 500),
          geofenceEnabled: Boolean(row.geofence_enabled),
        }
      : null;

    return {
      memoryId: String(row.memory_id),
      spaceId: String(row.space_id),
      threadId: row.thread_id ? String(row.thread_id) : null,
      creatorId: String(row.creator_id),
      lifecycle: (row.lifecycle as MemoryLifecycle) || "active",
      expireArchiveAt: row.expire_archive_at ? new Date(String(row.expire_archive_at)).toISOString() : null,
      title: String(row.title ?? ""),
      userNote: String(row.user_note ?? ""),
      attachedUrl: row.attached_url ? String(row.attached_url) : null,
      location,
      aiFields: parseJsonOrNull<ExtractedFields>(row.ai_fields_json as string | null),
      userFields: parseJsonOrNull<Partial<ExtractedFields>>(row.user_fields_json as string | null),
      syncVersion: Number(row.sync_version ?? 1),
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }

  async findOrCreateUserByIdentity(
    provider: IdentityProvider,
    identifier: string,
    defaultNickname?: string
  ): Promise<{ user: UserRecord; isNewUser: boolean; defaultSpace: SpaceRecord }> {
    return this.withClient(async (db) => {
      const existing = await db.query(
        `SELECT u.user_id, u.nickname, u.avatar_key, u.status, u.created_at, u.updated_at
         FROM user_identities ui
         JOIN users u ON u.user_id = ui.user_id
         WHERE ui.provider = $1 AND ui.identifier = $2 AND u.status = 'active'
         LIMIT 1`,
        [provider, identifier]
      );

      if (existing.rows.length > 0) {
        const r = existing.rows[0];
        const user: UserRecord = {
          userId: String(r.user_id),
          nickname: String(r.nickname),
          avatarKey: r.avatar_key ? String(r.avatar_key) : undefined,
          status: "active",
          createdAt: new Date(String(r.created_at)).toISOString(),
          updatedAt: new Date(String(r.updated_at)).toISOString(),
        };
        const spacesRes = await db.query(
          `SELECT s.* FROM spaces s
           JOIN space_members m ON m.space_id = s.space_id
           WHERE m.user_id = $1 AND m.status = 'active' AND s.is_deleted = FALSE
           ORDER BY s.created_at ASC LIMIT 1`,
          [user.userId]
        );
        const defaultSpace =
          spacesRes.rows.length > 0
            ? this.mapSpace(spacesRes.rows[0])
            : await this.createSpaceWithClient(db, user.userId, "我的拾忆", "personal");
        return { user, isNewUser: false, defaultSpace };
      }

      const now = new Date().toISOString();
      const userId = crypto.randomUUID();
      const nickname = defaultNickname || "拾忆用户";
      await db.query(
        `INSERT INTO users (user_id, nickname, status, created_at, updated_at)
         VALUES ($1, $2, 'active', $3, $3)`,
        [userId, nickname, now]
      );
      await db.query(
        `INSERT INTO user_identities (identity_id, user_id, provider, identifier, verified_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $5)`,
        [crypto.randomUUID(), userId, provider, identifier, now]
      );

      const defaultSpace = await this.createSpaceWithClient(db, userId, "我的拾忆", "personal");
      return {
        user: { userId, nickname, status: "active", createdAt: now, updatedAt: now },
        isNewUser: true,
        defaultSpace,
      };
    });
  }

  private async createSpaceWithClient(
    db: pg.Client,
    ownerId: string,
    name: string,
    spaceType: "personal" | "shared"
  ): Promise<SpaceRecord> {
    const now = new Date().toISOString();
    const spaceId = crypto.randomUUID();
    const inviteCode =
      spaceType === "shared" ? crypto.randomBytes(4).toString("hex").toUpperCase() : null;
    const inviteExpiresAt =
      spaceType === "shared"
        ? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
        : null;
    const syncVer = nextSyncVersion();

    await db.query(
      `INSERT INTO spaces (space_id, owner_id, name, space_type, invite_code, invite_expires_at, sync_version, is_deleted, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, $8, $8)`,
      [spaceId, ownerId, name.trim() || "未命名空间", spaceType, inviteCode, inviteExpiresAt, syncVer, now]
    );
    await db.query(
      `INSERT INTO space_members (space_id, user_id, role, status, joined_at, updated_at)
       VALUES ($1, $2, 'owner', 'active', $3, $3)`,
      [spaceId, ownerId, now]
    );

    return {
      spaceId,
      ownerId,
      name: name.trim() || "未命名空间",
      spaceType,
      inviteCode: inviteCode ?? undefined,
      inviteExpiresAt: inviteExpiresAt ?? undefined,
      syncVersion: syncVer,
      isDeleted: false,
      createdAt: now,
      updatedAt: now,
    };
  }

  async createSpace(
    ownerId: string,
    name: string,
    spaceType: "personal" | "shared"
  ): Promise<SpaceRecord> {
    return this.withClient((db) => this.createSpaceWithClient(db, ownerId, name, spaceType));
  }

  async getUserSpaces(userId: string): Promise<SpaceRecord[]> {
    return this.withClient(async (db) => {
      const res = await db.query(
        `SELECT s.* FROM spaces s
         JOIN space_members m ON m.space_id = s.space_id
         WHERE m.user_id = $1 AND m.status = 'active' AND s.is_deleted = FALSE
         ORDER BY s.created_at ASC`,
        [userId]
      );
      return res.rows.map((r) => this.mapSpace(r));
    });
  }

  async joinSharedSpaceByInviteCode(
    userId: string,
    inviteCode: string
  ): Promise<{ space: SpaceRecord; member: SpaceMemberRecord }> {
    return this.withClient(async (db) => {
      const code = inviteCode.trim().toUpperCase();
      const sRes = await db.query(
        `SELECT * FROM spaces WHERE invite_code = $1 AND space_type = 'shared' AND is_deleted = FALSE LIMIT 1`,
        [code]
      );
      if (sRes.rows.length === 0) throw new Error("INVITE_CODE_NOT_FOUND");
      const space = this.mapSpace(sRes.rows[0]);
      if (space.inviteExpiresAt && Date.now() > Date.parse(space.inviteExpiresAt)) {
        throw new Error("INVITE_CODE_EXPIRED");
      }

      const now = new Date().toISOString();
      const existingMem = await db.query(
        `SELECT * FROM space_members WHERE space_id = $1 AND user_id = $2 LIMIT 1`,
        [space.spaceId, userId]
      );

      let role: SpaceRole = "editor";
      if (existingMem.rows.length > 0) {
        role = (existingMem.rows[0].role as SpaceRole) || "editor";
        await db.query(
          `UPDATE space_members SET status = 'active', updated_at = $3 WHERE space_id = $1 AND user_id = $2`,
          [space.spaceId, userId, now]
        );
      } else {
        const countRes = await db.query(
          `SELECT COUNT(*) AS cnt FROM space_members WHERE space_id = $1 AND status = 'active'`,
          [space.spaceId]
        );
        if (Number(countRes.rows[0].cnt) >= 20) {
          throw new Error("SHARED_SPACE_MEMBER_LIMIT_REACHED");
        }
        await db.query(
          `INSERT INTO space_members (space_id, user_id, role, status, joined_at, updated_at)
           VALUES ($1, $2, 'editor', 'active', $3, $3)`,
          [space.spaceId, userId, now]
        );
      }

      const syncVer = nextSyncVersion();
      await db.query(
        `UPDATE spaces SET sync_version = $2, updated_at = $3 WHERE space_id = $1`,
        [space.spaceId, syncVer, now]
      );
      space.syncVersion = syncVer;
      space.updatedAt = now;

      return {
        space,
        member: { spaceId: space.spaceId, userId, role, status: "active", joinedAt: now, updatedAt: now },
      };
    });
  }

  private async assertSpaceRoleWithClient(
    db: pg.Client,
    spaceId: string,
    userId: string,
    allowedRoles: SpaceRole[]
  ): Promise<void> {
    const res = await db.query(
      `SELECT role FROM space_members WHERE space_id = $1 AND user_id = $2 AND status = 'active' LIMIT 1`,
      [spaceId, userId]
    );
    if (res.rows.length === 0 || !allowedRoles.includes(res.rows[0].role as SpaceRole)) {
      throw new Error("FORBIDDEN_SPACE_ACCESS");
    }
  }

  async assertSpaceRole(spaceId: string, userId: string, allowedRoles: SpaceRole[]): Promise<void> {
    await this.withClient((db) => this.assertSpaceRoleWithClient(db, spaceId, userId, allowedRoles));
  }

  async upsertMemory(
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
  ): Promise<MemoryRecord> {
    return this.withClient(async (db) => {
      await this.assertSpaceRoleWithClient(db, input.spaceId, userId, ["owner", "editor"]);
      const now = new Date().toISOString();
      const id = input.memoryId || crypto.randomUUID();
      const existingRes = await db.query(`SELECT * FROM memories WHERE memory_id = $1 LIMIT 1`, [id]);
      const existing = existingRes.rows.length > 0 ? this.mapMemory(existingRes.rows[0]) : undefined;

      if (existing && existing.lifecycle === "deleted" && input.lifecycle !== "deleted") {
        throw new Error("MEMORY_ALREADY_DELETED");
      }

      const mergedUserFields =
        input.userFields !== undefined
          ? { ...(existing?.userFields ?? {}), ...(input.userFields ?? {}) }
          : existing?.userFields ?? null;
      const loc = input.location !== undefined ? input.location : existing?.location ?? null;
      const syncVer = nextSyncVersion();

      const record: MemoryRecord = {
        memoryId: id,
        spaceId: input.spaceId,
        threadId: input.threadId !== undefined ? input.threadId : existing?.threadId ?? null,
        creatorId: existing?.creatorId ?? userId,
        lifecycle: input.lifecycle ?? existing?.lifecycle ?? "active",
        expireArchiveAt:
          input.expireArchiveAt !== undefined ? input.expireArchiveAt : existing?.expireArchiveAt ?? null,
        title: input.title !== undefined ? input.title : existing?.title ?? "",
        userNote: input.userNote !== undefined ? input.userNote : existing?.userNote ?? "",
        attachedUrl: input.attachedUrl !== undefined ? input.attachedUrl : existing?.attachedUrl ?? null,
        location: loc,
        aiFields: input.aiFields !== undefined ? input.aiFields : existing?.aiFields ?? null,
        userFields: mergedUserFields,
        syncVersion: syncVer,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };

      if (existing) {
        await db.query(
          `UPDATE memories SET
            thread_id = $2, lifecycle = $3, expire_archive_at = $4, title = $5, user_note = $6,
            attached_url = $7, location_name = $8, business_district = $9, latitude = $10, longitude = $11,
            geofence_radius_m = $12, geofence_enabled = $13, ai_fields_json = $14, user_fields_json = $15,
            sync_version = $16, updated_at = $17
           WHERE memory_id = $1`,
          [
            record.memoryId,
            record.threadId,
            record.lifecycle,
            record.expireArchiveAt,
            record.title,
            record.userNote,
            record.attachedUrl,
            loc?.locationName ?? null,
            loc?.businessDistrict ?? null,
            loc?.latitude ?? null,
            loc?.longitude ?? null,
            loc?.geofenceRadiusMeters ?? 500,
            Boolean(loc?.geofenceEnabled),
            record.aiFields ? JSON.stringify(record.aiFields) : null,
            record.userFields ? JSON.stringify(record.userFields) : null,
            record.syncVersion,
            record.updatedAt,
          ]
        );
      } else {
        await db.query(
          `INSERT INTO memories (
            memory_id, space_id, thread_id, creator_id, privacy, lifecycle, expire_archive_at,
            title, user_note, attached_url, location_name, business_district, latitude, longitude,
            geofence_radius_m, geofence_enabled, ai_fields_json, user_fields_json, sync_version, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, 'cloud', $5, $6,
            $7, $8, $9, $10, $11, $12, $13,
            $14, $15, $16, $17, $18, $19, $19
          )`,
          [
            record.memoryId,
            record.spaceId,
            record.threadId,
            record.creatorId,
            record.lifecycle,
            record.expireArchiveAt,
            record.title,
            record.userNote,
            record.attachedUrl,
            loc?.locationName ?? null,
            loc?.businessDistrict ?? null,
            loc?.latitude ?? null,
            loc?.longitude ?? null,
            loc?.geofenceRadiusMeters ?? 500,
            Boolean(loc?.geofenceEnabled),
            record.aiFields ? JSON.stringify(record.aiFields) : null,
            record.userFields ? JSON.stringify(record.userFields) : null,
            record.syncVersion,
            record.createdAt,
          ]
        );
      }
      return record;
    });
  }

  async registerAsset(
    userId: string,
    input: Omit<AssetRecord, "assetId" | "auditStatus" | "createdAt"> & { assetId?: string }
  ): Promise<AssetRecord> {
    return this.withClient(async (db) => {
      await this.assertSpaceRoleWithClient(db, input.spaceId, userId, ["owner", "editor"]);
      const now = new Date().toISOString();
      const assetId = input.assetId || crypto.randomUUID();
      await db.query(
        `INSERT INTO assets (
          asset_id, memory_id, space_id, sha256, s3_original_key, s3_thumb_key,
          mime_type, byte_size, ocr_text, audit_status, captured_at, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pass', $10, $11)`,
        [
          assetId,
          input.memoryId,
          input.spaceId,
          input.sha256,
          input.s3OriginalKey,
          input.s3ThumbKey ?? null,
          input.mimeType,
          input.byteSize,
          input.ocrText,
          input.capturedAt ?? null,
          now,
        ]
      );
      return { ...input, assetId, auditStatus: "pass", createdAt: now };
    });
  }

  async createMemoryLink(
    userId: string,
    input: {
      spaceId: string;
      fromMemoryId: string;
      toMemoryId: string;
      relationType: MemoryRelationType;
      source?: "user" | "ai_suggested";
      confirmed?: boolean;
    }
  ): Promise<MemoryLinkRecord> {
    return this.withClient(async (db) => {
      await this.assertSpaceRoleWithClient(db, input.spaceId, userId, ["owner", "editor"]);
      const mems = await db.query(
        `SELECT memory_id, thread_id FROM memories WHERE space_id = $1 AND memory_id IN ($2, $3)`,
        [input.spaceId, input.fromMemoryId, input.toMemoryId]
      );
      if (mems.rows.length < 2) throw new Error("LINK_TARGET_NOT_FOUND_IN_SPACE");

      const existingThread = mems.rows.find((r) => r.thread_id)?.thread_id as string | undefined;
      const threadId = existingThread || crypto.randomUUID();
      const syncVer = nextSyncVersion();
      const now = new Date().toISOString();

      await db.query(
        `UPDATE memories SET thread_id = $1, sync_version = $2, updated_at = $3 WHERE memory_id IN ($4, $5)`,
        [threadId, syncVer, now, input.fromMemoryId, input.toMemoryId]
      );

      const linkId = crypto.randomUUID();
      const link: MemoryLinkRecord = {
        linkId,
        spaceId: input.spaceId,
        fromMemoryId: input.fromMemoryId,
        toMemoryId: input.toMemoryId,
        relationType: input.relationType,
        source: input.source ?? "user",
        confirmed: input.confirmed ?? true,
        isDeleted: false,
        syncVersion: syncVer,
        createdAt: now,
        updatedAt: now,
      };
      await db.query(
        `INSERT INTO memory_links (
          link_id, space_id, from_memory_id, to_memory_id, relation_type,
          source, confirmed, is_deleted, sync_version, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, $8, $9, $9)`,
        [
          link.linkId,
          link.spaceId,
          link.fromMemoryId,
          link.toMemoryId,
          link.relationType,
          link.source,
          link.confirmed,
          link.syncVersion,
          now,
        ]
      );
      return link;
    });
  }

  async syncSpaceChanges(
    userId: string,
    spaceId: string,
    sinceCursor: number
  ): Promise<{
    nextCursor: number;
    memories: MemoryRecord[];
    assets: AssetRecord[];
    links: MemoryLinkRecord[];
    members: SpaceMemberRecord[];
  }> {
    return this.withClient(async (db) => {
      await this.assertSpaceRoleWithClient(db, spaceId, userId, ["owner", "editor", "viewer"]);
      const memRes = await db.query(
        `SELECT * FROM memories WHERE space_id = $1 AND sync_version > $2 ORDER BY sync_version ASC`,
        [spaceId, sinceCursor]
      );
      const memories = memRes.rows.map((r) => this.mapMemory(r));

      const assetRes = await db.query(
        `SELECT * FROM assets WHERE space_id = $1 ORDER BY created_at DESC LIMIT 200`,
        [spaceId]
      );
      const assets: AssetRecord[] = assetRes.rows.map((r) => ({
        assetId: String(r.asset_id),
        memoryId: String(r.memory_id),
        spaceId: String(r.space_id),
        sha256: String(r.sha256),
        s3OriginalKey: String(r.s3_original_key),
        s3ThumbKey: r.s3_thumb_key ? String(r.s3_thumb_key) : undefined,
        mimeType: String(r.mime_type),
        byteSize: Number(r.byte_size),
        ocrText: String(r.ocr_text ?? ""),
        auditStatus: (r.audit_status as "pending" | "pass" | "block") || "pass",
        capturedAt: r.captured_at ? new Date(String(r.captured_at)).toISOString() : undefined,
        createdAt: new Date(String(r.created_at)).toISOString(),
      }));

      const linkRes = await db.query(
        `SELECT * FROM memory_links WHERE space_id = $1 AND sync_version > $2 ORDER BY sync_version ASC`,
        [spaceId, sinceCursor]
      );
      const links: MemoryLinkRecord[] = linkRes.rows.map((r) => ({
        linkId: String(r.link_id),
        spaceId: String(r.space_id),
        fromMemoryId: String(r.from_memory_id),
        toMemoryId: String(r.to_memory_id),
        relationType: r.relation_type as MemoryRelationType,
        source: r.source === "ai_suggested" ? "ai_suggested" : "user",
        confirmed: Boolean(r.confirmed),
        isDeleted: Boolean(r.is_deleted),
        syncVersion: Number(r.sync_version),
        createdAt: new Date(String(r.created_at)).toISOString(),
        updatedAt: new Date(String(r.updated_at)).toISOString(),
      }));

      const memsRes = await db.query(
        `SELECT * FROM space_members WHERE space_id = $1 AND status = 'active'`,
        [spaceId]
      );
      const members: SpaceMemberRecord[] = memsRes.rows.map((r) => ({
        spaceId: String(r.space_id),
        userId: String(r.user_id),
        role: r.role as SpaceRole,
        status: "active",
        joinedAt: new Date(String(r.joined_at)).toISOString(),
        updatedAt: new Date(String(r.updated_at)).toISOString(),
      }));

      const nextCursor = Math.max(
        sinceCursor,
        ...memories.map((m) => m.syncVersion),
        ...links.map((l) => l.syncVersion)
      );
      return { nextCursor, memories, assets, links, members };
    });
  }

  async registerDevicePushToken(
    userId: string,
    input: {
      deviceId: string;
      pushToken: string;
      proactivePushEnabled?: boolean;
      dailyPushCap?: number;
    }
  ): Promise<DevicePushTokenRecord> {
    if (!input.deviceId || !input.pushToken) {
      throw new Error("INVALID_PUSH_TOKEN_PAYLOAD");
    }
    return this.withClient(async (db) => {
      const now = new Date().toISOString();
      const cap = Math.min(Math.max(Number(input.dailyPushCap ?? 3), 0), 5);
      const enabled = input.proactivePushEnabled !== false;
      const existing = await db.query(
        `SELECT device_id FROM device_push_tokens WHERE device_id = $1 LIMIT 1`,
        [input.deviceId.trim()]
      );
      if (existing.rows.length > 0) {
        await db.query(
          `UPDATE device_push_tokens SET user_id = $2, push_token = $3, proactive_push_enabled = $4, daily_push_cap = $5, updated_at = $6 WHERE device_id = $1`,
          [input.deviceId.trim(), userId, input.pushToken.trim(), enabled, cap, now]
        );
      } else {
        await db.query(
          `INSERT INTO device_push_tokens (device_id, user_id, push_token, platform, proactive_push_enabled, daily_push_cap, updated_at)
           VALUES ($1, $2, $3, 'harmonyos', $4, $5, $6)`,
          [input.deviceId.trim(), userId, input.pushToken.trim(), enabled, cap, now]
        );
      }
      return {
        deviceId: input.deviceId.trim(),
        userId,
        pushToken: input.pushToken.trim(),
        proactivePushEnabled: enabled,
        dailyPushCap: cap,
        updatedAt: now,
      };
    });
  }

  async computeContextRecommendations(
    userId: string,
    input: {
      businessDistrict?: string;
      latitude?: number;
      longitude?: number;
      limit?: number;
    }
  ): Promise<ContextRecommendationItem[]> {
    return this.withClient(async (db) => {
      const res = await db.query(
        `SELECT mem.* FROM memories mem
         JOIN space_members m ON m.space_id = mem.space_id
         WHERE m.user_id = $1 AND m.status = 'active'
           AND mem.lifecycle IN ('active', 'temp')
           AND mem.privacy = 'cloud'
         ORDER BY mem.updated_at DESC LIMIT 200`,
        [userId]
      );

      const results: ContextRecommendationItem[] = [];
      const maxItems = Math.min(Math.max(Number(input.limit ?? 3), 1), 10);

      for (const row of res.rows) {
        const mem = this.mapMemory(row);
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

      results.sort((a, b) => {
        if (a.triggerType !== b.triggerType) {
          return a.triggerType === "geofence" ? -1 : 1;
        }
        return (a.distanceMeters ?? 999999) - (b.distanceMeters ?? 999999);
      });
      return results.slice(0, maxItems);
    });
  }

  async deleteAccount(userId: string): Promise<{ deletedObjectKeys: string[] }> {
    return this.withClient(async (db) => {
      const ownedSpaces = await db.query(`SELECT space_id FROM spaces WHERE owner_id = $1`, [userId]);
      const spaceIds = ownedSpaces.rows.map((r) => String(r.space_id));
      const deletedObjectKeys: string[] = [];

      for (const sid of spaceIds) {
        const assetRes = await db.query(
          `SELECT s3_original_key, s3_thumb_key FROM assets WHERE space_id = $1`,
          [sid]
        );
        for (const a of assetRes.rows) {
          if (a.s3_original_key) deletedObjectKeys.push(String(a.s3_original_key));
          if (a.s3_thumb_key) deletedObjectKeys.push(String(a.s3_thumb_key));
        }
        await db.query(`DELETE FROM assets WHERE space_id = $1`, [sid]);
        await db.query(`DELETE FROM memory_links WHERE space_id = $1`, [sid]);
        await db.query(`DELETE FROM memories WHERE space_id = $1`, [sid]);
        await db.query(`DELETE FROM space_members WHERE space_id = $1`, [sid]);
        await db.query(`DELETE FROM spaces WHERE space_id = $1`, [sid]);
      }

      await db.query(`DELETE FROM device_push_tokens WHERE user_id = $1`, [userId]);
      await db.query(`DELETE FROM space_members WHERE user_id = $1`, [userId]);
      await db.query(`DELETE FROM user_identities WHERE user_id = $1`, [userId]);
      await db.query(`DELETE FROM users WHERE user_id = $1`, [userId]);
      return { deletedObjectKeys };
    });
  }
}

export function createDsqlStoreFromEnv(): DsqlStore | null {
  if (!env.dsqlClusterEndpoint) return null;
  return new DsqlStore(env.dsqlClusterEndpoint, env.awsRegion);
}
