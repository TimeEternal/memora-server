import { GEOFENCE_DEFAULT_RADIUS_M } from "../config/constants.js";
import type {
  AssetAuditStatus,
  AssetRecord,
  ExtractedFields,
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
import { parseIsoTimestamp, parseJsonOrNull } from "./store.utils.js";

export function mapUserRow(row: Record<string, unknown>): UserRecord {
  return {
    userId: String(row.user_id),
    nickname: String(row.nickname),
    avatarKey: row.avatar_key ? String(row.avatar_key) : undefined,
    status: row.status === "deleting" ? "deleting" : "active",
    createdAt: parseIsoTimestamp(row.created_at),
    updatedAt: parseIsoTimestamp(row.updated_at),
  };
}

export function mapSpaceRow(row: Record<string, unknown>): SpaceRecord {
  return {
    spaceId: String(row.space_id),
    ownerId: String(row.owner_id),
    name: String(row.name),
    spaceType: row.space_type === "shared" ? "shared" : "personal",
    inviteCode: row.invite_code ? String(row.invite_code) : undefined,
    inviteExpiresAt: row.invite_expires_at ? parseIsoTimestamp(row.invite_expires_at) : undefined,
    syncVersion: Number(row.sync_version ?? 1),
    isDeleted: Boolean(row.is_deleted),
    createdAt: parseIsoTimestamp(row.created_at),
    updatedAt: parseIsoTimestamp(row.updated_at),
  };
}

export function mapSpaceMemberRow(row: Record<string, unknown>): SpaceMemberRecord {
  const status =
    row.status === "left" || row.status === "removed" ? row.status : "active";
  return {
    spaceId: String(row.space_id),
    userId: String(row.user_id),
    role: (row.role as SpaceRole) || "editor",
    status,
    joinedAt: parseIsoTimestamp(row.joined_at),
    updatedAt: parseIsoTimestamp(row.updated_at),
  };
}

export function mapMemoryRow(row: Record<string, unknown>): MemoryRecord {
  const hasLoc = Boolean(
    row.location_name ||
      row.business_district ||
      row.latitude != null ||
      row.longitude != null
  );
  const location: LocationContext | null = hasLoc
    ? {
        locationName: row.location_name ? String(row.location_name) : null,
        businessDistrict: row.business_district ? String(row.business_district) : null,
        latitude: row.latitude != null ? Number(row.latitude) : null,
        longitude: row.longitude != null ? Number(row.longitude) : null,
        geofenceRadiusMeters: Number(row.geofence_radius_m ?? GEOFENCE_DEFAULT_RADIUS_M),
        geofenceEnabled: Boolean(row.geofence_enabled),
      }
    : null;

  return {
    memoryId: String(row.memory_id),
    spaceId: String(row.space_id),
    threadId: row.thread_id ? String(row.thread_id) : null,
    creatorId: String(row.creator_id),
    lifecycle: (row.lifecycle as MemoryLifecycle) || "active",
    expireArchiveAt: row.expire_archive_at ? parseIsoTimestamp(row.expire_archive_at) : null,
    title: String(row.title ?? ""),
    userNote: String(row.user_note ?? ""),
    attachedUrl: row.attached_url ? String(row.attached_url) : null,
    location,
    aiFields: parseJsonOrNull<ExtractedFields>(row.ai_fields_json as string | null),
    userFields: parseJsonOrNull<Partial<ExtractedFields>>(row.user_fields_json as string | null),
    syncVersion: Number(row.sync_version ?? 1),
    createdAt: parseIsoTimestamp(row.created_at),
    updatedAt: parseIsoTimestamp(row.updated_at),
  };
}

export function mapAssetRow(row: Record<string, unknown>): AssetRecord {
  const auditStatus: AssetAuditStatus =
    row.audit_status === "pending" || row.audit_status === "block"
      ? row.audit_status
      : "pass";

  return {
    assetId: String(row.asset_id),
    memoryId: String(row.memory_id),
    spaceId: String(row.space_id),
    sha256: String(row.sha256),
    s3OriginalKey: String(row.s3_original_key),
    s3ThumbKey: row.s3_thumb_key ? String(row.s3_thumb_key) : undefined,
    mimeType: String(row.mime_type),
    byteSize: Number(row.byte_size),
    width: row.width != null ? Number(row.width) : undefined,
    height: row.height != null ? Number(row.height) : undefined,
    ocrText: String(row.ocr_text ?? ""),
    auditStatus,
    capturedAt: row.captured_at ? parseIsoTimestamp(row.captured_at) : undefined,
    createdAt: parseIsoTimestamp(row.created_at),
  };
}

export function mapMemoryLinkRow(row: Record<string, unknown>): MemoryLinkRecord {
  return {
    linkId: String(row.link_id),
    spaceId: String(row.space_id),
    fromMemoryId: String(row.from_memory_id),
    toMemoryId: String(row.to_memory_id),
    relationType: row.relation_type as MemoryRelationType,
    source: row.source === "ai_suggested" ? "ai_suggested" : "user",
    confirmed: Boolean(row.confirmed),
    isDeleted: Boolean(row.is_deleted),
    syncVersion: Number(row.sync_version),
    createdAt: parseIsoTimestamp(row.created_at),
    updatedAt: parseIsoTimestamp(row.updated_at),
  };
}
