-- Memora (拾忆) v0.3 Core Schema for Amazon Aurora DSQL (PostgreSQL wire-compatible)
-- Note: Aurora DSQL creates secondary indexes asynchronously with `CREATE [UNIQUE] INDEX ASYNC`.

CREATE TABLE IF NOT EXISTS users (
  user_id VARCHAR(36) PRIMARY KEY,
  nickname VARCHAR(64) NOT NULL DEFAULT '拾忆用户',
  avatar_key VARCHAR(255),
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_identities (
  identity_id VARCHAR(36) PRIMARY KEY,
  user_id VARCHAR(36) NOT NULL,
  provider VARCHAR(16) NOT NULL,
  identifier VARCHAR(128) NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX ASYNC IF NOT EXISTS idx_identities_provider_identifier
  ON user_identities (provider, identifier);
CREATE INDEX ASYNC IF NOT EXISTS idx_identities_user_id
  ON user_identities (user_id);

CREATE TABLE IF NOT EXISTS spaces (
  space_id VARCHAR(36) PRIMARY KEY,
  owner_id VARCHAR(36) NOT NULL,
  name VARCHAR(64) NOT NULL,
  space_type VARCHAR(16) NOT NULL DEFAULT 'personal',
  invite_code VARCHAR(16),
  invite_expires_at TIMESTAMPTZ,
  sync_version BIGINT NOT NULL DEFAULT 1,
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ASYNC IF NOT EXISTS idx_spaces_owner ON spaces (owner_id);
CREATE INDEX ASYNC IF NOT EXISTS idx_spaces_invite_code ON spaces (invite_code);

CREATE TABLE IF NOT EXISTS space_members (
  space_id VARCHAR(36) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  role VARCHAR(16) NOT NULL DEFAULT 'editor',
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  joined_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (space_id, user_id)
);
CREATE INDEX ASYNC IF NOT EXISTS idx_space_members_user ON space_members (user_id, status);

CREATE TABLE IF NOT EXISTS memories (
  memory_id VARCHAR(36) PRIMARY KEY,
  space_id VARCHAR(36) NOT NULL,
  thread_id VARCHAR(36),
  creator_id VARCHAR(36) NOT NULL,
  privacy VARCHAR(16) NOT NULL DEFAULT 'cloud',
  lifecycle VARCHAR(16) NOT NULL DEFAULT 'active',
  expire_archive_at TIMESTAMPTZ,
  title VARCHAR(120) NOT NULL DEFAULT '',
  user_note TEXT NOT NULL DEFAULT '',
  attached_url VARCHAR(1024),
  location_name VARCHAR(120),
  business_district VARCHAR(64),
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  geofence_radius_m INT NOT NULL DEFAULT 500,
  geofence_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ai_fields_json TEXT,
  user_fields_json TEXT,
  sync_version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ASYNC IF NOT EXISTS idx_memories_space_sync ON memories (space_id, sync_version);
CREATE INDEX ASYNC IF NOT EXISTS idx_memories_thread ON memories (thread_id);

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
  audit_status VARCHAR(16) NOT NULL DEFAULT 'pending',
  captured_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ASYNC IF NOT EXISTS idx_assets_memory ON assets (memory_id);
CREATE INDEX ASYNC IF NOT EXISTS idx_assets_space_sha256 ON assets (space_id, sha256);

CREATE TABLE IF NOT EXISTS memory_links (
  link_id VARCHAR(36) PRIMARY KEY,
  space_id VARCHAR(36) NOT NULL,
  from_memory_id VARCHAR(36) NOT NULL,
  to_memory_id VARCHAR(36) NOT NULL,
  relation_type VARCHAR(24) NOT NULL,
  source VARCHAR(16) NOT NULL DEFAULT 'user',
  confirmed BOOLEAN NOT NULL DEFAULT TRUE,
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  sync_version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ASYNC IF NOT EXISTS idx_links_space_sync ON memory_links (space_id, sync_version);
CREATE INDEX ASYNC IF NOT EXISTS idx_links_from_to ON memory_links (from_memory_id, to_memory_id);

CREATE TABLE IF NOT EXISTS reminders (
  reminder_id VARCHAR(36) PRIMARY KEY,
  memory_id VARCHAR(36) NOT NULL,
  space_id VARCHAR(36) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  remind_at TIMESTAMPTZ NOT NULL,
  timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Shanghai',
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  sync_version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ASYNC IF NOT EXISTS idx_reminders_user_status ON reminders (user_id, status, remind_at);

CREATE TABLE IF NOT EXISTS device_push_tokens (
  device_id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(36) NOT NULL,
  push_token VARCHAR(255) NOT NULL,
  platform VARCHAR(16) NOT NULL DEFAULT 'harmonyos',
  proactive_push_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  daily_push_cap INT NOT NULL DEFAULT 3,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ASYNC IF NOT EXISTS idx_push_tokens_user ON device_push_tokens (user_id);
