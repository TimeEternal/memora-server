-- Memora (拾忆) v0.3 Core Schema
-- Compatible with Amazon Aurora DSQL and Amazon Aurora PostgreSQL (standard SQL, no PG extensions required)

-- 1. Users
CREATE TABLE IF NOT EXISTS users (
  user_id VARCHAR(36) PRIMARY KEY,
  nickname VARCHAR(64) NOT NULL DEFAULT '拾忆用户',
  avatar_key VARCHAR(255),
  status VARCHAR(16) NOT NULL DEFAULT 'active', -- active | deleting
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 2. User Identities (Huawei Account Kit unionId + SMS phone unified mapping)
CREATE TABLE IF NOT EXISTS user_identities (
  identity_id VARCHAR(36) PRIMARY KEY,
  user_id VARCHAR(36) NOT NULL,
  provider VARCHAR(16) NOT NULL,               -- huawei | phone
  identifier VARCHAR(128) NOT NULL,            -- huawei unionId or E.164 phone
  verified_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_identities_provider_identifier
  ON user_identities (provider, identifier);
CREATE INDEX IF NOT EXISTS idx_identities_user_id
  ON user_identities (user_id);

-- 3. Spaces (Personal default space & Shared spaces for people-level organization)
CREATE TABLE IF NOT EXISTS spaces (
  space_id VARCHAR(36) PRIMARY KEY,
  owner_id VARCHAR(36) NOT NULL,
  name VARCHAR(64) NOT NULL,
  space_type VARCHAR(16) NOT NULL DEFAULT 'personal', -- personal | shared
  invite_code VARCHAR(16),
  invite_expires_at TIMESTAMPTZ,
  sync_version BIGINT NOT NULL DEFAULT 1,
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_spaces_owner ON spaces (owner_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_invite_code ON spaces (invite_code);

-- 4. Space Members (People-level org relationship & RBAC)
CREATE TABLE IF NOT EXISTS space_members (
  space_id VARCHAR(36) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  role VARCHAR(16) NOT NULL DEFAULT 'editor',  -- owner | editor | viewer
  status VARCHAR(16) NOT NULL DEFAULT 'active', -- active | left | removed
  joined_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (space_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_space_members_user ON space_members (user_id, status);

-- 5. Memories (Core memory card separating immutable evidence, AI suggestions, and user edits)
CREATE TABLE IF NOT EXISTS memories (
  memory_id VARCHAR(36) PRIMARY KEY,
  space_id VARCHAR(36) NOT NULL,
  thread_id VARCHAR(36),                       -- Content-level thread grouping
  creator_id VARCHAR(36) NOT NULL,
  privacy VARCHAR(16) NOT NULL DEFAULT 'cloud', -- cloud (local_only never uploaded)
  lifecycle VARCHAR(16) NOT NULL DEFAULT 'active', -- active | archived | temp | deleted
  expire_archive_at TIMESTAMPTZ,               -- For temp memories (e.g., parking spot)
  title VARCHAR(120) NOT NULL DEFAULT '',
  user_note TEXT NOT NULL DEFAULT '',
  attached_url VARCHAR(1024),
  location_name VARCHAR(120),                  -- e.g. "西湖大道88号"
  business_district VARCHAR(64),               -- e.g. "西湖商圈" for proactive geofence recall
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  geofence_radius_m INT NOT NULL DEFAULT 500,
  geofence_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ai_fields_json TEXT,                         -- JSON: structured candidate fields & speculative tags
  user_fields_json TEXT,                       -- JSON: user-confirmed overrides (never overwritten by AI)
  sync_version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_memories_space_sync ON memories (space_id, sync_version);
CREATE INDEX IF NOT EXISTS idx_memories_thread ON memories (thread_id);

-- 6. Assets (Image files stored in private S3 bucket)
CREATE TABLE IF NOT EXISTS assets (
  asset_id VARCHAR(36) PRIMARY KEY,
  memory_id VARCHAR(36) NOT NULL,
  space_id VARCHAR(36) NOT NULL,
  sha256 VARCHAR(64) NOT NULL,
  s3_original_key VARCHAR(255) NOT NULL,
  s3_thumb_key VARCHAR(255),
  mime_type VARCHAR(64) NOT NULL,
  byte_size BIGINT NOT NULL,
  width INT,
  height INT,
  ocr_text TEXT NOT NULL DEFAULT '',
  ocr_blocks_json TEXT,
  audit_status VARCHAR(16) NOT NULL DEFAULT 'pending', -- pending | pass | block
  captured_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_assets_memory ON assets (memory_id);
CREATE INDEX IF NOT EXISTS idx_assets_space_sha256 ON assets (space_id, sha256);

-- 7. Memory Links (Content-level org relationships: supersedes / supplement / same_topic)
CREATE TABLE IF NOT EXISTS memory_links (
  link_id VARCHAR(36) PRIMARY KEY,
  space_id VARCHAR(36) NOT NULL,
  from_memory_id VARCHAR(36) NOT NULL,
  to_memory_id VARCHAR(36) NOT NULL,
  relation_type VARCHAR(24) NOT NULL,          -- supersedes | supplement | same_topic
  source VARCHAR(16) NOT NULL DEFAULT 'user',  -- user | ai_suggested
  confirmed BOOLEAN NOT NULL DEFAULT TRUE,
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  sync_version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_links_space_sync ON memory_links (space_id, sync_version);
CREATE INDEX IF NOT EXISTS idx_links_from_to ON memory_links (from_memory_id, to_memory_id);

-- 8. Reminders (Decoupled from coupon expiry dates)
CREATE TABLE IF NOT EXISTS reminders (
  reminder_id VARCHAR(36) PRIMARY KEY,
  memory_id VARCHAR(36) NOT NULL,
  space_id VARCHAR(36) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  remind_at TIMESTAMPTZ NOT NULL,
  timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Shanghai',
  status VARCHAR(16) NOT NULL DEFAULT 'pending', -- pending | done | canceled
  sync_version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_reminders_user_status ON reminders (user_id, status, remind_at);

-- 9. HarmonyOS Push Kit Device Tokens (for shared space updates & proactive context push)
CREATE TABLE IF NOT EXISTS device_push_tokens (
  device_id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(36) NOT NULL,
  push_token VARCHAR(255) NOT NULL,
  platform VARCHAR(16) NOT NULL DEFAULT 'harmonyos',
  proactive_push_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  daily_push_cap INT NOT NULL DEFAULT 3,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_push_tokens_user ON device_push_tokens (user_id);
