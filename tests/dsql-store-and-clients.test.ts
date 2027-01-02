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

    // Concurrent bypassCache=true refreshes (e.g. simultaneous 28P01 retries) coalesce onto 1 inflight sign call
    const concurrentBypassTokens = await Promise.all(
      Array.from({ length: 6 }, () => getCachedDsqlAuthToken(mockSigner, true))
    );
    assert.equal(signCalls, 3);
    assert.deepEqual(concurrentBypassTokens, Array(6).fill("signed-token-3"));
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

  it("closes both initial and retry DSQL clients when retry connect() also fails after 28P01", async () => {
    let endCount = 0;

    const dsql = new DsqlStore("test.dsql.us-east-1.on.aws", "us-east-1", async (bypass = false) => ({
      async connect() {
        if (!bypass) {
          throw Object.assign(new Error("expired token"), { code: "28P01" });
        }
        throw new Error("network unreachable on retry");
      },
      async query() {
        return { rows: [] };
      },
      async end() {
        endCount += 1;
      },
    }));

    await assert.rejects(() => dsql.getUserSpaces("u-1"), /network unreachable on retry/);
    assert.equal(endCount, 2);
  });

  it("bumps parent memory sync_version on registerAsset so two-step upload delivers asset on incremental sync", async () => {
    const executedSql: string[] = [];
    let storedMemoryRow: Record<string, unknown> | null = null;
    const storedAssetRows: Record<string, unknown>[] = [];

    const mockClient: DsqlQueryClient = {
      async connect() {},
      async query(sql: string, values: unknown[] = []) {
        const normalized = sql.replace(/\s+/g, " ").trim();
        executedSql.push(normalized);

        if (normalized.startsWith("SELECT role FROM space_members")) {
          return { rows: [{ role: "owner" }] };
        }
        if (normalized.startsWith("SELECT * FROM memories WHERE memory_id = $1")) {
          return { rows: storedMemoryRow ? [storedMemoryRow] : [] };
        }
        if (normalized.startsWith("INSERT INTO memories")) {
          storedMemoryRow = {
            memory_id: values[0],
            space_id: values[1],
            thread_id: values[2],
            creator_id: values[3],
            lifecycle: values[4],
            expire_archive_at: values[5],
            title: values[6],
            user_note: values[7],
            attached_url: values[8],
            location_name: values[9],
            business_district: values[10],
            latitude: values[11],
            longitude: values[12],
            geofence_radius_m: values[13],
            geofence_enabled: values[14],
            ai_fields_json: values[15],
            user_fields_json: values[16],
            sync_version: values[17],
            created_at: values[18],
            updated_at: values[18],
          };
          return { rows: [] };
        }
        if (normalized.startsWith("INSERT INTO assets")) {
          storedAssetRows.push({
            asset_id: values[0],
            memory_id: values[1],
            space_id: values[2],
            sha256: values[3],
            s3_original_key: values[4],
            s3_thumb_key: values[5],
            mime_type: values[6],
            byte_size: values[7],
            width: values[8],
            height: values[9],
            ocr_text: values[10],
            audit_status: "pass",
            captured_at: values[11],
            created_at: values[12],
          });
          return { rows: [] };
        }
        if (normalized.startsWith("UPDATE memories SET sync_version = $3, updated_at = $4")) {
          if (
            storedMemoryRow &&
            storedMemoryRow.space_id === values[0] &&
            storedMemoryRow.memory_id === values[1]
          ) {
            storedMemoryRow = {
              ...storedMemoryRow,
              sync_version: values[2],
              updated_at: values[3],
            };
          }
          return { rows: [] };
        }
        if (normalized.startsWith("SELECT * FROM memories WHERE space_id = $1 AND sync_version > $2")) {
          const since = Number(values[1]);
          return {
            rows:
              storedMemoryRow && Number(storedMemoryRow.sync_version) > since
                ? [storedMemoryRow]
                : [],
          };
        }
        if (normalized.startsWith("SELECT * FROM assets WHERE space_id = $1 ORDER BY")) {
          return { rows: storedAssetRows.slice() };
        }
        if (normalized.startsWith("SELECT * FROM assets WHERE space_id = $1 AND memory_id = ANY")) {
          const targetIds = new Set(values[1] as string[]);
          return {
            rows: storedAssetRows.filter((a) => targetIds.has(String(a.memory_id))),
          };
        }
        if (normalized.startsWith("SELECT * FROM memory_links WHERE space_id = $1 AND sync_version > $2")) {
          return { rows: [] };
        }
        if (normalized.startsWith("SELECT * FROM space_members WHERE space_id = $1")) {
          return { rows: [] };
        }
        return { rows: [] };
      },
      async end() {},
    };

    const dsql = new DsqlStore("test.dsql.us-east-1.on.aws", "us-east-1", async () => mockClient);

    // Step 1: Client A creates memory card before S3 upload completes
    const mem = await dsql.upsertMemory("u-1", {
      spaceId: "sp-1",
      title: "演唱会电子票",
    });

    // Step 2: Client B syncs cursor 0 -> gets memory at cursor1, 0 assets yet
    const sync1 = await dsql.syncSpaceChanges("u-1", "sp-1", 0);
    assert.equal(sync1.memories.length, 1);
    assert.equal(sync1.assets.length, 0);
    const cursor1 = sync1.nextCursor;

    // Step 3: Client A finishes S3 PUT and registers asset -> bumps parent memory sync_version in transaction
    const asset = await dsql.registerAsset("u-1", {
      memoryId: mem.memoryId,
      spaceId: "sp-1",
      sha256: "a".repeat(64),
      s3OriginalKey: "spaces/sp-1/original/ticket.jpg",
      mimeType: "image/jpeg",
      byteSize: 40960,
      width: 1080,
      height: 2400,
      ocrText: "内场 A 区",
    });

    // Step 4: Client B incremental sync(cursor1) MUST deliver the newly registered asset
    const sync2 = await dsql.syncSpaceChanges("u-1", "sp-1", cursor1);
    assert.ok(sync2.nextCursor > cursor1);
    assert.equal(sync2.memories.length, 1);
    assert.equal(sync2.assets.length, 1);
    assert.equal(sync2.assets[0].assetId, asset.assetId);
    assert.equal(sync2.assets[0].width, 1080);

    // Step 5: Subsequent sync(cursor2) sees 0 changed memories and skips the assets table scan
    executedSql.length = 0;
    const sync3 = await dsql.syncSpaceChanges("u-1", "sp-1", sync2.nextCursor);
    assert.equal(sync3.memories.length, 0);
    assert.equal(sync3.assets.length, 0);
    assert.equal(
      executedSql.some((s) => s.includes("FROM assets")),
      false
    );
  });
});
