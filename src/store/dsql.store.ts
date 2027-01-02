import crypto from "node:crypto";
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import {
  CONTEXT_RECOMMENDATION_SCAN_LIMIT,
  GEOFENCE_DEFAULT_RADIUS_M,
  STORE_DEFAULT_ACCESSIBLE_LIMIT,
  STORE_MAX_ACCESSIBLE_LIMIT,
  SYNC_INITIAL_ASSET_LIMIT,
} from "../config/constants.js";
import { env } from "../config/env.js";
import { createDsqlClient, invalidateDsqlAuthToken } from "../services/aws-clients.js";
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
  UserRecord,
} from "../types/domain.js";
import { AppError } from "../utils/errors.js";
import {
  mapAssetRow,
  mapMemoryLinkRow,
  mapMemoryRow,
  mapSpaceMemberRow,
  mapSpaceRow,
  mapUserRow,
} from "./dsql.mappers.js";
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
  createMonotonicVersionGenerator,
  DEFAULT_PERSONAL_SPACE_NAME,
  DEFAULT_UNNAMED_SPACE_NAME,
  DEFAULT_USER_NICKNAME,
  INVITE_CODE_TTL_MS,
  normalizePushTokenInput,
  parseIsoTimestamp,
  rankContextRecommendations,
  SHARED_SPACE_MAX_MEMBERS,
  validateAssetRegistrationInput,
} from "./store.utils.js";

export interface DsqlQueryClient {
  connect(): Promise<void>;
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}

export type DsqlClientFactory = (bypassTokenCache?: boolean) => Promise<DsqlQueryClient>;

function isPgAuthError(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  return code === "28P01" || code === "28000";
}

export class DsqlStore implements MemoraStore {
  private readonly hostname: string;
  private readonly region: string;
  private readonly signer: DsqlSigner;
  private readonly clientFactory?: DsqlClientFactory;
  private readonly nextSyncVersion = createMonotonicVersionGenerator();

  constructor(hostname: string, region: string, clientFactory?: DsqlClientFactory) {
    this.hostname = hostname;
    this.region = region;
    this.signer = new DsqlSigner({ hostname, region });
    this.clientFactory = clientFactory;
  }

  private async openClient(bypassTokenCache = false): Promise<DsqlQueryClient> {
    if (this.clientFactory) {
      return this.clientFactory(bypassTokenCache);
    }
    return createDsqlClient(this.hostname, this.region, this.signer, {
      bypassTokenCache,
    }) as unknown as Promise<DsqlQueryClient>;
  }

  private async withClient<T>(fn: (client: DsqlQueryClient) => Promise<T>): Promise<T> {
    let client = await this.openClient(false);
    try {
      await client.connect();
    } catch (err) {
      await client.end().catch(() => undefined);
      if (!isPgAuthError(err)) {
        throw err;
      }
      invalidateDsqlAuthToken(this.signer);
      client = await this.openClient(true);
      try {
        await client.connect();
      } catch (retryErr) {
        await client.end().catch(() => undefined);
        throw retryErr;
      }
    }

    try {
      return await fn(client);
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  private async withTransaction<T>(fn: (client: DsqlQueryClient) => Promise<T>): Promise<T> {
    return this.withClient(async (client) => {
      await client.query("BEGIN");
      try {
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      }
    });
  }

  async findOrCreateUserByIdentity(
    provider: IdentityProvider,
    identifier: string,
    defaultNickname?: string
  ): Promise<{ user: UserRecord; isNewUser: boolean; defaultSpace: SpaceRecord }> {
    return this.withTransaction(async (db) => {
      const existing = await db.query(
        `SELECT u.user_id, u.nickname, u.avatar_key, u.status, u.created_at, u.updated_at
         FROM user_identities ui
         JOIN users u ON u.user_id = ui.user_id
         WHERE ui.provider = $1 AND ui.identifier = $2 AND u.status = 'active'
         LIMIT 1`,
        [provider, identifier]
      );

      if (existing.rows.length > 0) {
        const user = mapUserRow(existing.rows[0]);
        const spacesRes = await db.query(
          `SELECT s.* FROM spaces s
           JOIN space_members m ON m.space_id = s.space_id
           WHERE m.user_id = $1 AND m.status = 'active' AND s.is_deleted = FALSE
           ORDER BY s.created_at ASC LIMIT 1`,
          [user.userId]
        );
        const defaultSpace =
          spacesRes.rows.length > 0
            ? mapSpaceRow(spacesRes.rows[0])
            : await this.createSpaceWithClient(
                db,
                user.userId,
                DEFAULT_PERSONAL_SPACE_NAME,
                "personal"
              );
        return { user, isNewUser: false, defaultSpace };
      }

      const now = new Date().toISOString();
      const userId = crypto.randomUUID();
      const nickname = defaultNickname || DEFAULT_USER_NICKNAME;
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

      const defaultSpace = await this.createSpaceWithClient(
        db,
        userId,
        DEFAULT_PERSONAL_SPACE_NAME,
        "personal"
      );
      return {
        user: { userId, nickname, status: "active", createdAt: now, updatedAt: now },
        isNewUser: true,
        defaultSpace,
      };
    });
  }

  private async createSpaceWithClient(
    db: DsqlQueryClient,
    ownerId: string,
    name: string,
    spaceType: SpaceType
  ): Promise<SpaceRecord> {
    const now = new Date().toISOString();
    const spaceId = crypto.randomUUID();
    const spaceName = name.trim() || DEFAULT_UNNAMED_SPACE_NAME;
    const inviteCode =
      spaceType === "shared" ? crypto.randomBytes(4).toString("hex").toUpperCase() : null;
    const inviteExpiresAt =
      spaceType === "shared" ? new Date(Date.now() + INVITE_CODE_TTL_MS).toISOString() : null;
    const syncVer = this.nextSyncVersion();

    await db.query(
      `INSERT INTO spaces (space_id, owner_id, name, space_type, invite_code, invite_expires_at, sync_version, is_deleted, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, $8, $8)`,
      [spaceId, ownerId, spaceName, spaceType, inviteCode, inviteExpiresAt, syncVer, now]
    );
    await db.query(
      `INSERT INTO space_members (space_id, user_id, role, status, joined_at, updated_at)
       VALUES ($1, $2, 'owner', 'active', $3, $3)`,
      [spaceId, ownerId, now]
    );

    return {
      spaceId,
      ownerId,
      name: spaceName,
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
    spaceType: SpaceType
  ): Promise<SpaceRecord> {
    return this.withTransaction((db) => this.createSpaceWithClient(db, ownerId, name, spaceType));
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
      return res.rows.map((r) => mapSpaceRow(r));
    });
  }

  async joinSharedSpaceByInviteCode(
    userId: string,
    inviteCode: string
  ): Promise<{ space: SpaceRecord; member: SpaceMemberRecord }> {
    const code = inviteCode.trim().toUpperCase();
    if (!code) {
      throw new AppError(404, "INVITE_CODE_NOT_FOUND");
    }

    return this.withTransaction(async (db) => {
      const sRes = await db.query(
        `SELECT * FROM spaces WHERE invite_code = $1 AND space_type = 'shared' AND is_deleted = FALSE LIMIT 1`,
        [code]
      );
      if (sRes.rows.length === 0) {
        throw new AppError(404, "INVITE_CODE_NOT_FOUND");
      }
      const space = mapSpaceRow(sRes.rows[0]);
      if (space.inviteExpiresAt && Date.now() > Date.parse(space.inviteExpiresAt)) {
        throw new AppError(400, "INVITE_CODE_EXPIRED");
      }

      const now = new Date().toISOString();
      const existingMem = await db.query(
        `SELECT * FROM space_members WHERE space_id = $1 AND user_id = $2 LIMIT 1`,
        [space.spaceId, userId]
      );

      const existingRow = existingMem.rows[0];
      const isAlreadyActive = existingRow?.status === "active";

      if (!isAlreadyActive) {
        const countRes = await db.query(
          `SELECT COUNT(*) AS cnt FROM space_members WHERE space_id = $1 AND status = 'active'`,
          [space.spaceId]
        );
        if (Number(countRes.rows[0]?.cnt ?? 0) >= SHARED_SPACE_MAX_MEMBERS) {
          throw new AppError(400, "SHARED_SPACE_MEMBER_LIMIT_REACHED");
        }
      }

      let role: SpaceRole = "editor";
      if (existingRow) {
        role = (existingRow.role as SpaceRole) || "editor";
        await db.query(
          `UPDATE space_members SET status = 'active', updated_at = $3 WHERE space_id = $1 AND user_id = $2`,
          [space.spaceId, userId, now]
        );
      } else {
        await db.query(
          `INSERT INTO space_members (space_id, user_id, role, status, joined_at, updated_at)
           VALUES ($1, $2, 'editor', 'active', $3, $3)`,
          [space.spaceId, userId, now]
        );
      }

      const syncVer = this.nextSyncVersion();
      await db.query(
        `UPDATE spaces SET sync_version = $2, updated_at = $3 WHERE space_id = $1`,
        [space.spaceId, syncVer, now]
      );
      space.syncVersion = syncVer;
      space.updatedAt = now;

      return {
        space,
        member: {
          spaceId: space.spaceId,
          userId,
          role,
          status: "active",
          joinedAt: existingRow?.joined_at ? parseIsoTimestamp(existingRow.joined_at) : now,
          updatedAt: now,
        },
      };
    });
  }

  private async assertSpaceRoleWithClient(
    db: DsqlQueryClient,
    spaceId: string,
    userId: string,
    allowedRoles: SpaceRole[]
  ): Promise<void> {
    const res = await db.query(
      `SELECT role FROM space_members WHERE space_id = $1 AND user_id = $2 AND status = 'active' LIMIT 1`,
      [spaceId, userId]
    );
    if (res.rows.length === 0 || !allowedRoles.includes(res.rows[0].role as SpaceRole)) {
      throw new AppError(403, "FORBIDDEN_SPACE_ACCESS");
    }
  }

  async assertSpaceRole(
    spaceId: string,
    userId: string,
    allowedRoles: SpaceRole[]
  ): Promise<void> {
    await this.withClient((db) => this.assertSpaceRoleWithClient(db, spaceId, userId, allowedRoles));
  }

  async upsertMemory(userId: string, input: UpsertMemoryInput): Promise<MemoryRecord> {
    return this.withTransaction(async (db) => {
      await this.assertSpaceRoleWithClient(db, input.spaceId, userId, ["owner", "editor"]);
      const now = new Date().toISOString();
      const id = input.memoryId || crypto.randomUUID();
      const existingRes = await db.query(`SELECT * FROM memories WHERE memory_id = $1 LIMIT 1`, [id]);
      const existing =
        existingRes.rows.length > 0 ? mapMemoryRow(existingRes.rows[0]) : undefined;

      const record = buildMergedMemoryRecord({
        id,
        userId,
        input,
        existing,
        syncVersion: this.nextSyncVersion(),
        now,
      });
      const loc = record.location;

      if (existing) {
        await db.query(
          `UPDATE memories SET
            thread_id = $3, lifecycle = $4, expire_archive_at = $5, title = $6, user_note = $7,
            attached_url = $8, location_name = $9, business_district = $10, latitude = $11, longitude = $12,
            geofence_radius_m = $13, geofence_enabled = $14, ai_fields_json = $15, user_fields_json = $16,
            sync_version = $17, updated_at = $18
           WHERE memory_id = $1 AND space_id = $2`,
          [
            record.memoryId,
            record.spaceId,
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
            loc?.geofenceRadiusMeters ?? GEOFENCE_DEFAULT_RADIUS_M,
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
            loc?.geofenceRadiusMeters ?? GEOFENCE_DEFAULT_RADIUS_M,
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

  async registerAsset(userId: string, input: RegisterAssetInput): Promise<AssetRecord> {
    validateAssetRegistrationInput(input);
    return this.withTransaction(async (db) => {
      await this.assertSpaceRoleWithClient(db, input.spaceId, userId, ["owner", "editor"]);
      const now = new Date().toISOString();
      const assetId = input.assetId || crypto.randomUUID();
      await db.query(
        `INSERT INTO assets (
          asset_id, memory_id, space_id, sha256, s3_original_key, s3_thumb_key,
          mime_type, byte_size, width, height, ocr_text, audit_status, captured_at, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pass', $12, $13)`,
        [
          assetId,
          input.memoryId,
          input.spaceId,
          input.sha256,
          input.s3OriginalKey,
          input.s3ThumbKey ?? null,
          input.mimeType,
          input.byteSize,
          input.width ?? null,
          input.height ?? null,
          input.ocrText,
          input.capturedAt ?? null,
          now,
        ]
      );
      await db.query(
        `UPDATE memories SET sync_version = $3, updated_at = $4
         WHERE space_id = $1 AND memory_id = $2`,
        [input.spaceId, input.memoryId, this.nextSyncVersion(), now]
      );
      return { ...input, assetId, auditStatus: "pass", createdAt: now };
    });
  }

  async createMemoryLink(userId: string, input: CreateMemoryLinkInput): Promise<MemoryLinkRecord> {
    if (!input.fromMemoryId || !input.toMemoryId || input.fromMemoryId === input.toMemoryId) {
      throw new AppError(400, "INVALID_MEMORY_LINK");
    }

    return this.withTransaction(async (db) => {
      await this.assertSpaceRoleWithClient(db, input.spaceId, userId, ["owner", "editor"]);
      const mems = await db.query(
        `SELECT memory_id, thread_id FROM memories WHERE space_id = $1 AND memory_id IN ($2, $3)`,
        [input.spaceId, input.fromMemoryId, input.toMemoryId]
      );
      if (mems.rows.length < 2) {
        throw new AppError(404, "LINK_TARGET_NOT_FOUND_IN_SPACE");
      }

      const existingThread = mems.rows.find((r) => r.thread_id)?.thread_id as string | undefined;
      const threadId = existingThread || crypto.randomUUID();
      const syncVer = this.nextSyncVersion();
      const now = new Date().toISOString();

      await db.query(
        `UPDATE memories SET thread_id = $1, sync_version = $2, updated_at = $3
         WHERE space_id = $4 AND memory_id IN ($5, $6)`,
        [threadId, syncVer, now, input.spaceId, input.fromMemoryId, input.toMemoryId]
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
  ): Promise<SyncSpaceResult> {
    return this.withClient(async (db) => {
      await this.assertSpaceRoleWithClient(db, spaceId, userId, ["owner", "editor", "viewer"]);
      const memRes = await db.query(
        `SELECT * FROM memories WHERE space_id = $1 AND sync_version > $2 ORDER BY sync_version ASC`,
        [spaceId, sinceCursor]
      );
      const memories = memRes.rows.map((r) => mapMemoryRow(r));

      let assets: AssetRecord[] = [];
      if (sinceCursor === 0) {
        const assetRes = await db.query(
          `SELECT * FROM assets WHERE space_id = $1 ORDER BY created_at DESC LIMIT $2`,
          [spaceId, SYNC_INITIAL_ASSET_LIMIT]
        );
        assets = assetRes.rows.map((r) => mapAssetRow(r));
      } else if (memories.length > 0) {
        const changedMemoryIds = memories.map((m) => m.memoryId);
        const assetRes = await db.query(
          `SELECT * FROM assets WHERE space_id = $1 AND memory_id = ANY($2::text[]) ORDER BY created_at DESC`,
          [spaceId, changedMemoryIds]
        );
        assets = assetRes.rows.map((r) => mapAssetRow(r));
      }

      const linkRes = await db.query(
        `SELECT * FROM memory_links WHERE space_id = $1 AND sync_version > $2 ORDER BY sync_version ASC`,
        [spaceId, sinceCursor]
      );
      const links = linkRes.rows.map((r) => mapMemoryLinkRow(r));

      const memsRes = await db.query(
        `SELECT * FROM space_members WHERE space_id = $1 AND status = 'active'`,
        [spaceId]
      );
      const members = memsRes.rows.map((r) => mapSpaceMemberRow(r));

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
    input: RegisterDevicePushTokenInput
  ): Promise<DevicePushTokenRecord> {
    const normalized = normalizePushTokenInput(input);
    return this.withTransaction(async (db) => {
      const now = new Date().toISOString();
      const existing = await db.query(
        `SELECT device_id FROM device_push_tokens WHERE device_id = $1 LIMIT 1`,
        [normalized.deviceId]
      );
      if (existing.rows.length > 0) {
        await db.query(
          `UPDATE device_push_tokens SET user_id = $2, push_token = $3, proactive_push_enabled = $4, daily_push_cap = $5, updated_at = $6 WHERE device_id = $1`,
          [
            normalized.deviceId,
            userId,
            normalized.pushToken,
            normalized.proactivePushEnabled,
            normalized.dailyPushCap,
            now,
          ]
        );
      } else {
        await db.query(
          `INSERT INTO device_push_tokens (device_id, user_id, push_token, platform, proactive_push_enabled, daily_push_cap, updated_at)
           VALUES ($1, $2, $3, 'harmonyos', $4, $5, $6)`,
          [
            normalized.deviceId,
            userId,
            normalized.pushToken,
            normalized.proactivePushEnabled,
            normalized.dailyPushCap,
            now,
          ]
        );
      }
      return {
        deviceId: normalized.deviceId,
        userId,
        pushToken: normalized.pushToken,
        proactivePushEnabled: normalized.proactivePushEnabled,
        dailyPushCap: normalized.dailyPushCap,
        updatedAt: now,
      };
    });
  }

  async computeContextRecommendations(
    userId: string,
    input: ContextRecommendationInput
  ): Promise<ContextRecommendationItem[]> {
    return this.withClient(async (db) => {
      const res = await db.query(
        `SELECT mem.* FROM memories mem
         JOIN space_members m ON m.space_id = mem.space_id
         WHERE m.user_id = $1 AND m.status = 'active'
           AND mem.lifecycle IN ('active', 'temp')
           AND mem.privacy = 'cloud'
         ORDER BY mem.updated_at DESC LIMIT $2`,
        [userId, CONTEXT_RECOMMENDATION_SCAN_LIMIT]
      );
      const memories = res.rows.map((row) => mapMemoryRow(row));
      return rankContextRecommendations(memories, input);
    });
  }

  async listAccessibleMemories(
    userId: string,
    options: ListAccessibleMemoriesOptions = {}
  ): Promise<AccessibleMemoriesResult> {
    const limit = Math.max(
      1,
      Math.min(STORE_MAX_ACCESSIBLE_LIMIT, options.limit ?? STORE_DEFAULT_ACCESSIBLE_LIMIT)
    );
    const lifecycles = options.includeArchived ? ["active", "temp", "archived"] : ["active", "temp"];

    return this.withClient(async (db) => {
      if (options.spaceId) {
        await this.assertSpaceRoleWithClient(db, options.spaceId, userId, [
          "owner",
          "editor",
          "viewer",
        ]);
      }

      const spacesRes = await db.query(
        `SELECT s.* FROM spaces s
         JOIN space_members m ON m.space_id = s.space_id
         WHERE m.user_id = $1 AND m.status = 'active' AND s.is_deleted = FALSE`,
        [userId]
      );
      const spacesById = new Map<string, SpaceRecord>();
      for (const row of spacesRes.rows) {
        const sp = mapSpaceRow(row);
        spacesById.set(sp.spaceId, sp);
      }

      const params: unknown[] = [userId, lifecycles, limit];
      let spaceFilter = "";
      if (options.spaceId) {
        params.push(options.spaceId);
        spaceFilter = ` AND mem.space_id = $${params.length}`;
      }

      const memRes = await db.query(
        `SELECT mem.* FROM memories mem
         JOIN space_members m ON m.space_id = mem.space_id
         WHERE m.user_id = $1 AND m.status = 'active'
           AND mem.privacy = 'cloud'
           AND mem.lifecycle = ANY($2::text[])
           ${spaceFilter}
         ORDER BY mem.updated_at DESC LIMIT $3`,
        params
      );
      const memories = memRes.rows.map((row) => mapMemoryRow(row));

      const ocrByMemoryId = new Map<string, string>();
      if (memories.length > 0) {
        const memIds = memories.map((m) => m.memoryId);
        const assetRes = await db.query(
          `SELECT memory_id, ocr_text FROM assets
           WHERE memory_id = ANY($1::text[]) AND ocr_text <> ''`,
          [memIds]
        );
        for (const row of assetRes.rows) {
          const mid = String(row.memory_id);
          const ocr = String(row.ocr_text ?? "");
          if (!ocr) continue;
          const prev = ocrByMemoryId.get(mid);
          ocrByMemoryId.set(mid, prev ? `${prev}\n${ocr}` : ocr);
        }
      }

      return { memories, spacesById, ocrByMemoryId };
    });
  }

  async getAccessibleMemoryDetail(
    userId: string,
    memoryId: string
  ): Promise<AccessibleMemoryDetailResult | null> {
    return this.withClient(async (db) => {
      const memRes = await db.query(
        `SELECT mem.* FROM memories mem
         JOIN space_members m ON m.space_id = mem.space_id
         WHERE mem.memory_id = $1
           AND m.user_id = $2 AND m.status = 'active'
           AND mem.lifecycle <> 'deleted'
           AND mem.privacy = 'cloud'
         LIMIT 1`,
        [memoryId, userId]
      );
      if (memRes.rows.length === 0) return null;
      const memory = mapMemoryRow(memRes.rows[0]);

      const spaceRes = await db.query(
        `SELECT * FROM spaces WHERE space_id = $1 AND is_deleted = FALSE LIMIT 1`,
        [memory.spaceId]
      );
      if (spaceRes.rows.length === 0) return null;
      const space = mapSpaceRow(spaceRes.rows[0]);

      const assetRes = await db.query(
        `SELECT * FROM assets WHERE space_id = $1 AND memory_id = $2`,
        [memory.spaceId, memory.memoryId]
      );
      const assets = assetRes.rows.map((r) => mapAssetRow(r));

      const linkRes = await db.query(
        `SELECT * FROM memory_links
         WHERE space_id = $1 AND is_deleted = FALSE
           AND (from_memory_id = $2 OR to_memory_id = $2)`,
        [memory.spaceId, memory.memoryId]
      );
      const links = linkRes.rows.map((r) => mapMemoryLinkRow(r));

      return { memory, space, assets, links };
    });
  }

  async deleteAccount(userId: string): Promise<{ deletedObjectKeys: string[] }> {
    return this.withTransaction(async (db) => {
      const ownedSpaces = await db.query(`SELECT space_id FROM spaces WHERE owner_id = $1`, [
        userId,
      ]);
      const spaceIds = ownedSpaces.rows.map((r) => String(r.space_id));
      const deletedObjectKeys: string[] = [];

      if (spaceIds.length > 0) {
        const assetRes = await db.query(
          `SELECT s3_original_key, s3_thumb_key FROM assets WHERE space_id = ANY($1::text[])`,
          [spaceIds]
        );
        for (const a of assetRes.rows) {
          if (a.s3_original_key) deletedObjectKeys.push(String(a.s3_original_key));
          if (a.s3_thumb_key) deletedObjectKeys.push(String(a.s3_thumb_key));
        }
        await db.query(`DELETE FROM reminders WHERE space_id = ANY($1::text[])`, [spaceIds]);
        await db.query(`DELETE FROM assets WHERE space_id = ANY($1::text[])`, [spaceIds]);
        await db.query(`DELETE FROM memory_links WHERE space_id = ANY($1::text[])`, [spaceIds]);
        await db.query(`DELETE FROM memories WHERE space_id = ANY($1::text[])`, [spaceIds]);
        await db.query(`DELETE FROM space_members WHERE space_id = ANY($1::text[])`, [spaceIds]);
        await db.query(`DELETE FROM spaces WHERE space_id = ANY($1::text[])`, [spaceIds]);
      }

      await db.query(`DELETE FROM reminders WHERE user_id = $1`, [userId]);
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
