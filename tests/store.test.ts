import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PrototypeStore } from "../src/store/memory.store.js";
import {
  createMonotonicVersionGenerator,
  haversineMeters,
  parseIsoTimestamp,
  rankContextRecommendations,
} from "../src/store/store.utils.js";
import type { MemoryRecord } from "../src/types/domain.js";
import { AppError } from "../src/utils/errors.js";

describe("store utilities", () => {
  it("computes haversine distance accurately", () => {
    assert.equal(haversineMeters(30.2314, 120.1489, 30.2314, 120.1489), 0);
    const oneDegLat = haversineMeters(30, 120, 31, 120);
    assert.ok(oneDegLat > 110_000 && oneDegLat < 112_000);
  });

  it("preserves millisecond precision when formatting Date timestamps", () => {
    const dt = new Date("2026-12-27T14:30:00.456Z");
    assert.equal(parseIsoTimestamp(dt), "2026-12-27T14:30:00.456Z");
    assert.equal(parseIsoTimestamp("2026-12-27T14:30:00.789Z"), "2026-12-27T14:30:00.789Z");
  });

  it("generates strictly monotonic sync versions even within the same millisecond", () => {
    const nextVer = createMonotonicVersionGenerator();
    const v1 = nextVer();
    const v2 = nextVer();
    const v3 = nextVer();
    assert.ok(v2 > v1);
    assert.ok(v3 > v2);
  });

  it("ranks geofence recommendations by distance before deadlines and ignores deleted cards", () => {
    const base: Omit<MemoryRecord, "memoryId" | "title" | "location" | "aiFields" | "lifecycle"> = {
      spaceId: "s1",
      creatorId: "u1",
      userNote: "",
      syncVersion: 1,
      createdAt: "2026-12-27T00:00:00.000Z",
      updatedAt: "2026-12-27T00:00:00.000Z",
    };

    const memories: MemoryRecord[] = [
      {
        ...base,
        memoryId: "deadline-1",
        title: "烤肉双人券",
        lifecycle: "active",
        aiFields: { expiryDate: "2026-12-31" },
      },
      {
        ...base,
        memoryId: "geo-far",
        title: "稍远餐厅",
        lifecycle: "active",
        location: {
          locationName: "远店",
          latitude: 30.234,
          longitude: 120.1489,
          geofenceRadiusMeters: 500,
          geofenceEnabled: true,
        },
      },
      {
        ...base,
        memoryId: "geo-near",
        title: "近处火锅",
        lifecycle: "active",
        location: {
          locationName: "近店",
          latitude: 30.2315,
          longitude: 120.1489,
          geofenceRadiusMeters: 500,
          geofenceEnabled: true,
        },
      },
      {
        ...base,
        memoryId: "deleted-card",
        title: "已删除卡片",
        lifecycle: "deleted",
        aiFields: { expiryDate: "2026-12-31" },
      },
    ];

    const ranked = rankContextRecommendations(memories, {
      latitude: 30.2314,
      longitude: 120.1489,
      limit: 5,
    });

    assert.deepEqual(
      ranked.map((r) => r.memoryId),
      ["geo-near", "geo-far", "deadline-1"]
    );
    assert.equal(ranked[0].triggerType, "geofence");
    assert.equal(ranked[2].triggerType, "deadline");
  });
});

describe("PrototypeStore invariants and security", () => {
  it("prevents cross-space memory overwrite (IDOR) and preserves tombstone guard", () => {
    const s = new PrototypeStore();
    const userA = s.findOrCreateUserByIdentity("phone", "+8613800000001");
    const userB = s.findOrCreateUserByIdentity("phone", "+8613800000002");

    const memA = s.upsertMemory(userA.user.userId, {
      spaceId: userA.defaultSpace.spaceId,
      title: "A private note",
      userFields: { merchantOrPlace: "西湖餐厅" },
    });

    // User B tries to overwrite User A's memory using User B's own spaceId
    assert.throws(
      () =>
        s.upsertMemory(userB.user.userId, {
          memoryId: memA.memoryId,
          spaceId: userB.defaultSpace.spaceId,
          title: "hijacked",
        }),
      (err: unknown) =>
        err instanceof AppError && err.status === 403 && err.code === "FORBIDDEN_SPACE_ACCESS"
    );

    // Merge userFields without losing existing user overrides
    const updatedA = s.upsertMemory(userA.user.userId, {
      memoryId: memA.memoryId,
      spaceId: userA.defaultSpace.spaceId,
      userFields: { amountPaid: "198元" },
    });
    assert.equal(updatedA.userFields?.merchantOrPlace, "西湖餐厅");
    assert.equal(updatedA.userFields?.amountPaid, "198元");

    // Soft-delete and ensure tombstone blocks resurrection
    s.upsertMemory(userA.user.userId, {
      memoryId: memA.memoryId,
      spaceId: userA.defaultSpace.spaceId,
      lifecycle: "deleted",
    });
    assert.throws(
      () =>
        s.upsertMemory(userA.user.userId, {
          memoryId: memA.memoryId,
          spaceId: userA.defaultSpace.spaceId,
          lifecycle: "active",
        }),
      (err: unknown) =>
        err instanceof AppError && err.status === 400 && err.code === "MEMORY_ALREADY_DELETED"
    );
  });

  it("handles shared space joins, linking, incremental sync, push tokens, and account deletion", () => {
    const s = new PrototypeStore();
    const owner = s.findOrCreateUserByIdentity("phone", "+8613900000001");
    const friend = s.findOrCreateUserByIdentity("phone", "+8613900000002");

    const shared = s.createSpace(owner.user.userId, "家庭空间", "shared");
    assert.ok(shared.inviteCode);

    const joined = s.joinSharedSpaceByInviteCode(
      friend.user.userId,
      ` ${shared.inviteCode.toLowerCase()} `
    );
    assert.equal(joined.space.spaceId, shared.spaceId);
    assert.equal(joined.member.role, "editor");

    const m1 = s.upsertMemory(owner.user.userId, {
      spaceId: shared.spaceId,
      title: "机票订单",
    });
    const m2 = s.upsertMemory(friend.user.userId, {
      spaceId: shared.spaceId,
      title: "酒店预订",
    });

    // Self-link is rejected
    assert.throws(
      () =>
        s.createMemoryLink(owner.user.userId, {
          spaceId: shared.spaceId,
          fromMemoryId: m1.memoryId,
          toMemoryId: m1.memoryId,
          relationType: "same_topic",
        }),
      (err: unknown) => err instanceof AppError && err.code === "INVALID_MEMORY_LINK"
    );

    const link = s.createMemoryLink(owner.user.userId, {
      spaceId: shared.spaceId,
      fromMemoryId: m1.memoryId,
      toMemoryId: m2.memoryId,
      relationType: "supplement",
    });
    assert.equal(link.relationType, "supplement");

    const firstSync = s.syncSpaceChanges(friend.user.userId, shared.spaceId, 0);
    assert.equal(firstSync.memories.length, 2);
    assert.equal(firstSync.links.length, 1);
    assert.ok(firstSync.memories[0].threadId);
    assert.equal(firstSync.memories[0].threadId, firstSync.memories[1].threadId);

    // Subsequent sync at nextCursor returns empty delta
    const deltaSync = s.syncSpaceChanges(friend.user.userId, shared.spaceId, firstSync.nextCursor);
    assert.equal(deltaSync.memories.length, 0);
    assert.equal(deltaSync.assets.length, 0);
    assert.equal(deltaSync.links.length, 0);

    // Late asset registration after initial sync bumps parent memory syncVersion so delta sync delivers the asset
    const registeredAsset = s.registerAsset(owner.user.userId, {
      memoryId: m1.memoryId,
      spaceId: shared.spaceId,
      sha256: "abc123",
      s3OriginalKey: `spaces/${shared.spaceId}/original/a1.jpg`,
      s3ThumbKey: `spaces/${shared.spaceId}/thumb/a1.jpg`,
      mimeType: "image/jpeg",
      byteSize: 1024,
      ocrText: "test",
    });

    const postAssetSync = s.syncSpaceChanges(
      friend.user.userId,
      shared.spaceId,
      firstSync.nextCursor
    );
    assert.ok(postAssetSync.nextCursor > firstSync.nextCursor);
    assert.equal(postAssetSync.memories.length, 1);
    assert.equal(postAssetSync.memories[0].memoryId, m1.memoryId);
    assert.equal(postAssetSync.assets.length, 1);
    assert.equal(postAssetSync.assets[0].assetId, registeredAsset.assetId);

    const postAssetQuietSync = s.syncSpaceChanges(
      friend.user.userId,
      shared.spaceId,
      postAssetSync.nextCursor
    );
    assert.equal(postAssetQuietSync.memories.length, 0);
    assert.equal(postAssetQuietSync.assets.length, 0);

    const tokenRec = s.registerDevicePushToken(owner.user.userId, {
      deviceId: " dev-01 ",
      pushToken: " tok-01 ",
      dailyPushCap: Number.NaN,
    });
    assert.equal(tokenRec.deviceId, "dev-01");
    assert.equal(tokenRec.dailyPushCap, 3);

    const purged = s.deleteAccount(owner.user.userId);
    assert.deepEqual(purged.deletedObjectKeys, [
      `spaces/${shared.spaceId}/original/a1.jpg`,
      `spaces/${shared.spaceId}/thumb/a1.jpg`,
    ]);
  });
});
