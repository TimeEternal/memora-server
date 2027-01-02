import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DsqlSigner } from "@aws-sdk/dsql-signer";
import {
  getCachedDsqlAuthToken,
  invalidateDsqlAuthToken,
} from "../src/services/aws-clients.js";
import {
  mapAssetRow,
  mapMemoryLinkRow,
  mapMemoryRow,
  mapSpaceRow,
  mapUserRow,
} from "../src/store/dsql.mappers.js";
import { DsqlStore, type DsqlQueryClient } from "../src/store/dsql.store.js";

describe("DSQL row mappers and IAM auth token caching", () => {
  it("maps DSQL rows cleanly including asset width/height and memory geofence fields", () => {
    const user = mapUserRow({
      user_id: "u-1",
      nickname: "拾忆测试",
      avatar_key: "avatars/u-1.jpg",
      status: "active",
      created_at: new Date("2027-01-01T00:00:00.000Z"),
      updated_at: new Date("2027-01-01T00:00:00.000Z"),
    });
    assert.equal(user.avatarKey, "avatars/u-1.jpg");

    const space = mapSpaceRow({
      space_id: "sp-1",
      owner_id: "u-1",
      name: "家庭共享",
      space_type: "shared",
      invite_code: "ABCD1234",
      sync_version: "42",
      is_deleted: false,
      created_at: "2027-01-01T00:00:00.000Z",
      updated_at: "2027-01-01T00:00:00.000Z",
    });
    assert.equal(space.syncVersion, 42);
    assert.equal(space.spaceType, "shared");

    const asset = mapAssetRow({
      asset_id: "as-1",
      memory_id: "m-1",
      space_id: "sp-1",
      sha256: "f".repeat(64),
      s3_original_key: "spaces/sp-1/original/as-1.jpg",
      s3_thumb_key: "spaces/sp-1/thumb/as-1.jpg",
      mime_type: "image/jpeg",
      byte_size: "204800",
      width: 1920,
      height: 1080,
      ocr_text: "测试文本",
      audit_status: "pass",
      captured_at: "2027-01-01T08:00:00.000Z",
      created_at: "2027-01-01T08:01:00.000Z",
    });
    assert.equal(asset.width, 1920);
    assert.equal(asset.height, 1080);
    assert.equal(asset.byteSize, 204800);

    const mem = mapMemoryRow({
      memory_id: "m-1",
      space_id: "sp-1",
      thread_id: "th-1",
      creator_id: "u-1",
      lifecycle: "active",
      title: "雷峰塔打卡",
      user_note: "夕阳很美",
      location_name: "雷峰塔",
      business_district: "西湖风景区",
      latitude: 30.2314,
      longitude: 120.1489,
      geofence_radius_m: 600,
      geofence_enabled: true,
      ai_fields_json: JSON.stringify({ category: "travel" }),
      user_fields_json: null,
      sync_version: 10,
      created_at: "2027-01-01T08:00:00.000Z",
      updated_at: "2027-01-01T08:00:00.000Z",
    });
    assert.equal(mem.location?.geofenceRadiusMeters, 600);
    assert.equal(mem.aiFields?.category, "travel");

    const link = mapMemoryLinkRow({
      link_id: "lk-1",
      space_id: "sp-1",
      from_memory_id: "m-1",
      to_memory_id: "m-2",
      relation_type: "supplement",
      source: "ai_suggested",
      confirmed: true,
      is_deleted: false,
      sync_version: 11,
      created_at: "2027-01-01T08:00:00.000Z",
      updated_at: "2027-01-01T08:00:00.000Z",
    });
    assert.equal(link.source, "ai_suggested");
  });

  it("caches and coalesces DsqlSigner auth token generation across concurrent calls", async () => {
    let signCalls = 0;
    const mockSigner = {
      getDbConnectAdminAuthToken: async () => {
        signCalls += 1;
        await new Promise((r) => setTimeout(r, 5));
        return `signed-token-${signCalls}`;
      },
    } as unknown as DsqlSigner;

    const tokens = await Promise.all(
      Array.from({ length: 6 }, () => getCachedDsqlAuthToken(mockSigner))
    );
    assert.equal(signCalls, 1);
    assert.deepEqual(tokens, Array(6).fill("signed-token-1"));

    invalidateDsqlAuthToken(mockSigner);
    const refreshed = await getCachedDsqlAuthToken(mockSigner);
    assert.equal(signCalls, 2);
    assert.equal(refreshed, "signed-token-2");
  });
});

describe("DsqlStore SQL batching, connection reuse, and auth retry", () => {
  it("skips asset scan on empty incremental sync, batches account deletion, and reuses single connection on listAccessibleMemories", async () => {
    const executedSql: string[] = [];
    let connectCount = 0;

    const mockClient: DsqlQueryClient = {
      async connect() {
        connectCount += 1;
      },
      async query(sql: string) {
        const normalized = sql.replace(/\s+/g, " ").trim();
        executedSql.push(normalized);

        if (normalized.startsWith("SELECT role FROM space_members")) {
          return { rows: [{ role: "owner" }] };
        }
        if (normalized.startsWith("SELECT * FROM memories WHERE space_id = $1 AND sync_version > $2")) {
          return { rows: [] };
        }
        if (normalized.startsWith("SELECT * FROM memory_links WHERE space_id = $1 AND sync_version > $2")) {
          return { rows: [] };
        }
        if (normalized.startsWith("SELECT * FROM space_members WHERE space_id = $1")) {
          return { rows: [] };
        }
        if (normalized.startsWith("SELECT s.* FROM spaces s")) {
          return {
            rows: [
              {
                space_id: "sp-1",
                owner_id: "u-1",
                name: "我的拾忆",
                space_type: "personal",
                sync_version: 1,
                is_deleted: false,
                created_at: "2027-01-01T00:00:00.000Z",
                updated_at: "2027-01-01T00:00:00.000Z",
              },
            ],
          };
        }
        if (normalized.startsWith("SELECT mem.* FROM memories mem")) {
          return { rows: [] };
        }
        if (normalized.startsWith("SELECT space_id FROM spaces WHERE owner_id = $1")) {
          return {
            rows: [{ space_id: "sp-1" }, { space_id: "sp-2" }, { space_id: "sp-3" }],
          };
        }
        if (normalized.startsWith("SELECT s3_original_key, s3_thumb_key FROM assets")) {
          return {
            rows: [
              { s3_original_key: "spaces/sp-1/orig.jpg", s3_thumb_key: "spaces/sp-1/thumb.jpg" },
              { s3_original_key: "spaces/sp-2/orig.jpg", s3_thumb_key: null },
            ],
          };
        }
        return { rows: [] };
      },
      async end() {},
    };

    const dsql = new DsqlStore("test.dsql.us-east-1.on.aws", "us-east-1", async () => mockClient);

    // 1. Incremental sync (cursor = 50, 0 changed memories) must NOT query `assets`
    const syncRes = await dsql.syncSpaceChanges("u-1", "sp-1", 50);
    assert.equal(syncRes.nextCursor, 50);
    assert.deepEqual(syncRes.assets, []);
    assert.equal(
      executedSql.some((s) => s.includes("FROM assets")),
      false
    );

    // 2. listAccessibleMemories with spaceId filter uses a SINGLE client connection
    connectCount = 0;
    await dsql.listAccessibleMemories("u-1", { spaceId: "sp-1", limit: 50 });
    assert.equal(connectCount, 1);

    // 3. deleteAccount across 3 owned spaces uses batched ANY($1::text[]) instead of 3x7 loop
    executedSql.length = 0;
    const delRes = await dsql.deleteAccount("u-1");
    assert.deepEqual(delRes.deletedObjectKeys, [
      "spaces/sp-1/orig.jpg",
      "spaces/sp-1/thumb.jpg",
      "spaces/sp-2/orig.jpg",
    ]);
    const deleteFromSpacesQueries = executedSql.filter((s) =>
      s.startsWith("DELETE FROM spaces WHERE space_id = ANY")
    );
    assert.equal(deleteFromSpacesQueries.length, 1);
    // Total statements inside transaction: BEGIN + SELECT owned + SELECT assets + 6 space DELETEs + 5 user DELETEs + COMMIT = 15
    assert.equal(executedSql.length, 15);
  });

  it("retries connection once with bypassed token cache on PostgreSQL 28P01 auth error", async () => {
    const bypassFlags: boolean[] = [];

    const dsql = new DsqlStore(
      "test.dsql.us-east-1.on.aws",
      "us-east-1",
      async (bypass = false) => {
        bypassFlags.push(bypass);
        return {
          async connect() {
            if (!bypass) {
              const authErr = Object.assign(new Error("expired token"), { code: "28P01" });
              throw authErr;
            }
          },
          async query() {
            return { rows: [] };
          },
          async end() {},
        };
      }
    );

    const spaces = await dsql.getUserSpaces("u-1");
    assert.deepEqual(spaces, []);
    assert.deepEqual(bypassFlags, [false, true]);
  });
});
