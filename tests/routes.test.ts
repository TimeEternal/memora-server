import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handler, routeRequest } from "../src/index.js";
import { PrototypeStore } from "../src/store/memory.store.js";
import type { MemoraStore } from "../src/store/store.interface.js";

describe("HTTP routing and Lambda handler integration", () => {
  it("returns health payload", async () => {
    const res = await routeRequest({
      method: "GET",
      path: "/health",
      query: new URLSearchParams(),
      headers: {},
      body: {},
    });
    assert.equal(res.status, 200);
    const body = res.body as Record<string, unknown>;
    assert.equal(body.service, "memora-server");
    assert.equal(typeof body.freeAiEnabled, "boolean");
  });

  it("executes SMS auth, refresh rotation, workspace CRUD, sync, and account deletion", async () => {
    const testStore = new PrototypeStore();
    const deps = { store: testStore };
    const phone = `+86137${String(Date.now()).slice(-8)}`;

    // 1. Send SMS OTP
    const sendRes = await routeRequest(
      {
        method: "POST",
        path: "/v1/auth/sms/send",
        query: new URLSearchParams(),
        headers: {},
        body: { phone: ` ${phone} ` },
      },
      deps
    );
    assert.equal(sendRes.status, 200);
    const devCode = (sendRes.body as { devCode: string }).devCode;

    // 2. Verify OTP with padded phone -> binds normalized phone
    const verifyRes = await routeRequest(
      {
        method: "POST",
        path: "/v1/auth/sms/verify",
        query: new URLSearchParams(),
        headers: {},
        body: { phone: `  ${phone}  `, code: devCode },
      },
      deps
    );
    assert.equal(verifyRes.status, 200);
    const authData = verifyRes.body as {
      defaultSpaceId: string;
      accessToken: string;
      refreshToken: string;
    };
    assert.ok(authData.accessToken);

    // 3. Using refresh token as Bearer access token fails with 401 WRONG_TOKEN_TYPE
    const wrongTokenRes = await routeRequest(
      {
        method: "GET",
        path: "/v1/spaces",
        query: new URLSearchParams(),
        headers: { Authorization: `Bearer ${authData.refreshToken}` },
        body: {},
      },
      deps
    );
    assert.equal(wrongTokenRes.status, 401);
    assert.deepEqual(wrongTokenRes.body, { error: "WRONG_TOKEN_TYPE" });

    // 4. Refresh rotation revokes old refresh token
    const refreshRes = await routeRequest(
      {
        method: "POST",
        path: "/v1/auth/refresh",
        query: new URLSearchParams(),
        headers: {},
        body: { refreshToken: authData.refreshToken },
      },
      deps
    );
    assert.equal(refreshRes.status, 200);
    const rotatedAccess = (refreshRes.body as { accessToken: string }).accessToken;

    const replayRefreshRes = await routeRequest(
      {
        method: "POST",
        path: "/v1/auth/refresh",
        query: new URLSearchParams(),
        headers: {},
        body: { refreshToken: authData.refreshToken },
      },
      deps
    );
    assert.equal(replayRefreshRes.status, 401);
    assert.deepEqual(replayRefreshRes.body, { error: "TOKEN_REVOKED" });

    const authHeaders = { authorization: `Bearer ${rotatedAccess}` };

    // 5. Reject invalid memory lifecycle
    const badLifecycleRes = await routeRequest(
      {
        method: "POST",
        path: "/v1/memories",
        query: new URLSearchParams(),
        headers: authHeaders,
        body: { spaceId: authData.defaultSpaceId, lifecycle: "bogus" },
      },
      deps
    );
    assert.equal(badLifecycleRes.status, 400);
    assert.deepEqual(badLifecycleRes.body, { error: "INVALID_MEMORY_LIFECYCLE" });

    // 6. Upsert two memories, link them, and sync incrementally
    const futureExpiry = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    const m1Res = await routeRequest(
      {
        method: "POST",
        path: "/v1/memories",
        query: new URLSearchParams(),
        headers: authHeaders,
        body: {
          spaceId: authData.defaultSpaceId,
          title: "海底捞优惠券",
          aiFields: { expiryDate: futureExpiry },
        },
      },
      deps
    );
    assert.equal(m1Res.status, 200);
    const m1Id = (m1Res.body as { memory: { memoryId: string } }).memory.memoryId;

    const m2Res = await routeRequest(
      {
        method: "POST",
        path: "/v1/memories",
        query: new URLSearchParams(),
        headers: authHeaders,
        body: {
          spaceId: authData.defaultSpaceId,
          title: "西湖银泰停车位",
        },
      },
      deps
    );
    const m2Id = (m2Res.body as { memory: { memoryId: string } }).memory.memoryId;

    const linkRes = await routeRequest(
      {
        method: "POST",
        path: "/v1/links",
        query: new URLSearchParams(),
        headers: authHeaders,
        body: {
          spaceId: authData.defaultSpaceId,
          fromMemoryId: m1Id,
          toMemoryId: m2Id,
          relationType: "same_topic",
        },
      },
      deps
    );
    assert.equal(linkRes.status, 201);

    const syncRes = await routeRequest(
      {
        method: "GET",
        path: "/v1/sync",
        query: new URLSearchParams({ spaceId: authData.defaultSpaceId, cursor: "0" }),
        headers: authHeaders,
        body: {},
      },
      deps
    );
    assert.equal(syncRes.status, 200);
    assert.equal((syncRes.body as { memories: unknown[] }).memories.length, 2);

    // 7. Context recommendations
    const recRes = await routeRequest(
      {
        method: "POST",
        path: "/v1/recommendations/context",
        query: new URLSearchParams(),
        headers: authHeaders,
        body: { limit: 3 },
      },
      deps
    );
    assert.equal(recRes.status, 200);
    assert.equal((recRes.body as { recommendations: unknown[] }).recommendations.length, 1);

    // 8. Delete account
    const delRes = await routeRequest(
      {
        method: "DELETE",
        path: "/v1/account",
        query: new URLSearchParams(),
        headers: authHeaders,
        body: {},
      },
      deps
    );
    assert.equal(delRes.status, 200);
    assert.deepEqual(delRes.body, { deleted: true, purgedAssets: 0 });
  });

  it("handles Lambda base64 bodies, rejects non-object JSON, and masks unexpected 500 errors", async () => {
    const testStore = new PrototypeStore();
    const deps = { store: testStore };

    // Non-object JSON body rejected with 400
    const badJson = await handler(
      {
        rawPath: "/v1/geo/resolve-poi",
        requestContext: { http: { method: "POST" } },
        body: "null",
      },
      deps
    );
    assert.equal(badJson.statusCode, 400);
    assert.deepEqual(JSON.parse(badJson.body), { error: "INVALID_JSON_BODY" });

    // Base64-encoded JSON body decoded cleanly
    const encodedPayload = Buffer.from(
      JSON.stringify({ latitude: 0, longitude: 0, rawAddress: "西湖区" }),
      "utf8"
    ).toString("base64");
    const poiRes = await handler(
      {
        rawPath: "/v1/geo/resolve-poi",
        requestContext: { http: { method: "POST" } },
        body: encodedPayload,
        isBase64Encoded: true,
      },
      deps
    );
    assert.equal(poiRes.statusCode, 200);
    assert.equal(JSON.parse(poiRes.body).source, "fallback");

    // Invalid cover key returns 404 COVER_NOT_FOUND
    const coverRes = await handler(
      {
        rawPath: "/v1/media/cover",
        rawQueryString: "key=../secret",
        requestContext: { http: { method: "GET" } },
      },
      deps
    );
    assert.equal(coverRes.statusCode, 404);
    assert.deepEqual(JSON.parse(coverRes.body), { error: "COVER_NOT_FOUND" });

    // Route-intent supports empty utterance fallback without hitting network
    const intentRes = await handler(
      {
        rawPath: "/v1/ai/route-intent",
        requestContext: { http: { method: "POST" } },
        body: JSON.stringify({ utterance: "" }),
      },
      deps
    );
    assert.equal(intentRes.statusCode, 200);
    assert.equal(JSON.parse(intentRes.body).intent, "save");

    // Unexpected DB error returns 500 INTERNAL_ERROR without leaking message
    const brokenStore = {
      ...testStore,
      getUserSpaces: () => {
        throw new Error("FATAL: database cluster credentials rejected");
      },
    } as unknown as MemoraStore;

    const loginRes = await routeRequest(
      {
        method: "POST",
        path: "/v1/auth/sms/send",
        query: new URLSearchParams(),
        headers: {},
        body: { phone: "+8613600000009" },
      },
      { store: testStore }
    );
    const verified = await routeRequest(
      {
        method: "POST",
        path: "/v1/auth/sms/verify",
        query: new URLSearchParams(),
        headers: {},
        body: { phone: "+8613600000009", code: (loginRes.body as { devCode: string }).devCode },
      },
      { store: testStore }
    );
    const token = (verified.body as { accessToken: string }).accessToken;

    const crashRes = await routeRequest(
      {
        method: "GET",
        path: "/v1/spaces",
        query: new URLSearchParams(),
        headers: { Authorization: `Bearer ${token}` },
        body: {},
      },
      { store: brokenStore }
    );
    assert.equal(crashRes.status, 500);
    assert.deepEqual(crashRes.body, { error: "INTERNAL_ERROR" });
  });

  it("supports pluggable RouteDeps adapters and enforces auth-first 403 on asset presign", async () => {
    const testStore = new PrototypeStore();
    const alice = testStore.findOrCreateUserByIdentity("phone", "+8613500000011", "Alice");
    const outsider = testStore.findOrCreateUserByIdentity("phone", "+8613500000022", "Outsider");
    const outsiderToken = (
      await routeRequest(
        {
          method: "POST",
          path: "/v1/auth/huawei",
          query: new URLSearchParams(),
          headers: {},
          body: { authorizationCode: "mock_code_1234" },
        },
        {
          store: testStore,
          auth: {
            exchangeHuaweiAuthCode: async () => ({
              unionId: "hw_union_outsider",
              displayName: "Outsider HW",
            }),
          },
        }
      )
    ).body as { accessToken: string };
    assert.ok(outsiderToken.accessToken);

    let asyncPresignStarted = false;
    const asyncAuthStore: MemoraStore = {
      ...testStore,
      findOrCreateUserByIdentity: testStore.findOrCreateUserByIdentity.bind(testStore),
      createSpace: testStore.createSpace.bind(testStore),
      getUserSpaces: testStore.getUserSpaces.bind(testStore),
      joinSharedSpaceByInviteCode: testStore.joinSharedSpaceByInviteCode.bind(testStore),
      upsertMemory: testStore.upsertMemory.bind(testStore),
      registerAsset: testStore.registerAsset.bind(testStore),
      createMemoryLink: testStore.createMemoryLink.bind(testStore),
      syncSpaceChanges: testStore.syncSpaceChanges.bind(testStore),
      registerDevicePushToken: testStore.registerDevicePushToken.bind(testStore),
      computeContextRecommendations: testStore.computeContextRecommendations.bind(testStore),
      listAccessibleMemories: testStore.listAccessibleMemories.bind(testStore),
      getAccessibleMemoryDetail: testStore.getAccessibleMemoryDetail.bind(testStore),
      deleteAccount: testStore.deleteAccount.bind(testStore),
      assertSpaceRole: async (spaceId, uid, roles) => {
        await new Promise((r) => setTimeout(r, 5));
        return testStore.assertSpaceRole(spaceId, uid, roles);
      },
    };

    // Async store starts presign concurrently, yet non-member still receives 403 FORBIDDEN_SPACE_ACCESS (never 400)
    const unauthPresign = await routeRequest(
      {
        method: "POST",
        path: "/v1/assets/presign-upload",
        query: new URLSearchParams(),
        headers: { authorization: `Bearer ${outsiderToken.accessToken}` },
        body: {
          spaceId: alice.defaultSpace.spaceId,
          mimeType: "image/svg+xml",
          byteSize: -5,
          sha256: "abc",
        },
      },
      {
        store: asyncAuthStore,
        storage: {
          createPresignedUploadUrl: async () => {
            asyncPresignStarted = true;
            throw new Error("UNSUPPORTED_MIME_TYPE");
          },
        },
      }
    );
    assert.equal(asyncPresignStarted, true);
    assert.equal(unauthPresign.status, 403);
    assert.deepEqual(unauthPresign.body, { error: "FORBIDDEN_SPACE_ACCESS" });

    // Even a synchronously throwing custom MediaStorageAdapter cannot preempt 403 space authorization
    const syncThrowPresign = await routeRequest(
      {
        method: "POST",
        path: "/v1/assets/presign-upload",
        query: new URLSearchParams(),
        headers: { authorization: `Bearer ${outsiderToken.accessToken}` },
        body: {
          spaceId: alice.defaultSpace.spaceId,
          mimeType: "image/jpeg",
          byteSize: 1024,
          sha256: "abc",
        },
      },
      {
        store: asyncAuthStore,
        storage: {
          createPresignedUploadUrl: (() => {
            throw new Error("UNSUPPORTED_MIME_TYPE");
          }) as unknown as NonNullable<
            NonNullable<Parameters<typeof routeRequest>[1]>["storage"]
          >["createPresignedUploadUrl"],
        },
      }
    );
    assert.equal(syncThrowPresign.status, 403);
    assert.deepEqual(syncThrowPresign.body, { error: "FORBIDDEN_SPACE_ACCESS" });
    void outsider;

    // Pluggable media cover and POI adapters work via Lambda handler
    const coverRes = await handler(
      {
        rawPath: "/v1/media/cover",
        rawQueryString: "key=spaces/web-covers/photo_mock.webp",
        requestContext: { http: { method: "GET" } },
      },
      {
        store: testStore,
        storage: {
          readWebCover: async (key) => ({
            base64: Buffer.from(`binary:${key}`).toString("base64"),
            contentType: "image/webp",
          }),
        },
      }
    );
    assert.equal(coverRes.statusCode, 200);
    assert.equal(coverRes.isBase64Encoded, true);
    assert.equal(coverRes.headers["Content-Type"], "image/webp");
    assert.equal(coverRes.headers["X-Content-Type-Options"], "nosniff");
  });
});
