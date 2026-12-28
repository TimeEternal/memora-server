import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { routeRequest } from "../src/index.js";
import { issueTokenPair } from "../src/services/auth.service.js";
import { PrototypeStore } from "../src/store/memory.store.js";

describe("GET /v1/memories/search and read-only POST /v1/mcp", () => {
  it("enforces auth, isolates spaces across users, and serves all 4 read-only MCP tools", async () => {
    const store = new PrototypeStore();
    const alice = store.findOrCreateUserByIdentity("phone", "+8613800001001", "Alice");
    const bob = store.findOrCreateUserByIdentity("phone", "+8613800001002", "Bob");

    const aliceTokens = issueTokenPair(alice.user.userId);
    const bobTokens = issueTokenPair(bob.user.userId);

    const sharedSpace = store.createSpace(alice.user.userId, "周末聚餐", "shared");

    const diningMem = store.upsertMemory(alice.user.userId, {
      spaceId: sharedSpace.spaceId,
      title: "湖边炭火烧肉",
      userNote: "带爸妈去有包间",
      location: {
        locationName: "西湖大道88号",
        businessDistrict: "西湖商圈",
        latitude: 30.2512,
        longitude: 120.1684,
        geofenceEnabled: true,
        geofenceRadiusMeters: 500,
      },
      aiFields: {
        category: "dining",
        implicitTags: ["烤肉", "包间"],
      },
    });
    store.registerAsset(alice.user.userId, {
      memoryId: diningMem.memoryId,
      spaceId: sharedSpace.spaceId,
      sha256: "a".repeat(64),
      s3OriginalKey: `spaces/${sharedSpace.spaceId}/orig.jpg`,
      mimeType: "image/jpeg",
      byteSize: 12345,
      ocrText: "西 湖 炭 火 烧 肉 营业至 22:00",
    });

    const deletedMem = store.upsertMemory(alice.user.userId, {
      spaceId: alice.defaultSpace.spaceId,
      title: "已删除的烧肉",
      lifecycle: "deleted",
    });

    const bobMem = store.upsertMemory(bob.user.userId, {
      spaceId: bob.defaultSpace.spaceId,
      title: "Bob 私密烧肉笔记",
    });

    // 1. Unauthorized MCP call -> 401
    const unauth = await routeRequest(
      {
        method: "POST",
        path: "/v1/mcp",
        query: new URLSearchParams(),
        headers: {},
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      },
      { store }
    );
    assert.equal(unauth.status, 401);

    // 2. REST GET /v1/memories/search with OCR-space folding & Pinyin
    const restSearch = await routeRequest(
      {
        method: "GET",
        path: "/v1/memories/search",
        query: new URLSearchParams("q=xihu"),
        headers: { authorization: `Bearer ${aliceTokens.accessToken}` },
        body: {},
      },
      { store }
    );
    assert.equal(restSearch.status, 200);
    const restBody = restSearch.body as {
      total: number;
      hits: Array<{ memory: { memoryId: string } }>;
    };
    assert.equal(restBody.total, 1);
    assert.equal(restBody.hits[0].memory.memoryId, diningMem.memoryId);

    // 3. MCP initialize + tools/list
    const initRes = await routeRequest(
      {
        method: "POST",
        path: "/v1/mcp",
        query: new URLSearchParams(),
        headers: { authorization: `Bearer ${aliceTokens.accessToken}` },
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26" },
        },
      },
      { store }
    );
    assert.equal(initRes.status, 200);
    const initBody = initRes.body as { result: { protocolVersion: string } };
    assert.equal(initBody.result.protocolVersion, "2025-03-26");

    const listRes = await routeRequest(
      {
        method: "POST",
        path: "/v1/mcp",
        query: new URLSearchParams(),
        headers: { authorization: `Bearer ${aliceTokens.accessToken}` },
        body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
      },
      { store }
    );
    const tools = (listRes.body as { result: { tools: Array<{ name: string }> } }).result.tools;
    assert.deepEqual(
      tools.map((t) => t.name),
      ["search_memories", "get_memory_detail", "list_upcoming_deadlines", "list_spaces"]
    );

    // 4. MCP notifications return 202 without error
    const notifRes = await routeRequest(
      {
        method: "POST",
        path: "/v1/mcp",
        query: new URLSearchParams(),
        headers: { authorization: `Bearer ${aliceTokens.accessToken}` },
        body: { jsonrpc: "2.0", method: "notifications/initialized" },
      },
      { store }
    );
    assert.equal(notifRes.status, 202);

    // 5. MCP search_memories excludes deleted and Bob's memories
    const callSearch = await routeRequest(
      {
        method: "POST",
        path: "/v1/mcp",
        query: new URLSearchParams(),
        headers: { authorization: `Bearer ${aliceTokens.accessToken}` },
        body: {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "search_memories", arguments: { query: "烧肉" } },
        },
      },
      { store }
    );
    const searchPayload = JSON.parse(
      (callSearch.body as { result: { content: Array<{ text: string }> } }).result.content[0].text
    ) as { total: number; hits: Array<{ memory: { memoryId: string } }> };
    assert.equal(searchPayload.total, 1);
    assert.equal(searchPayload.hits[0].memory.memoryId, diningMem.memoryId);

    // 6. MCP get_memory_detail enforces IDOR & tombstone exclusion
    const detailOk = await routeRequest(
      {
        method: "POST",
        path: "/v1/mcp",
        query: new URLSearchParams(),
        headers: { authorization: `Bearer ${aliceTokens.accessToken}` },
        body: {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "get_memory_detail", arguments: { memoryId: diningMem.memoryId } },
        },
      },
      { store }
    );
    assert.equal((detailOk.body as { result: { isError: boolean } }).result.isError, false);

    const detailOtherUser = await routeRequest(
      {
        method: "POST",
        path: "/v1/mcp",
        query: new URLSearchParams(),
        headers: { authorization: `Bearer ${aliceTokens.accessToken}` },
        body: {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "get_memory_detail", arguments: { memoryId: bobMem.memoryId } },
        },
      },
      { store }
    );
    assert.equal((detailOtherUser.body as { result: { isError: boolean } }).result.isError, true);

    const detailDeleted = await routeRequest(
      {
        method: "POST",
        path: "/v1/mcp",
        query: new URLSearchParams(),
        headers: { authorization: `Bearer ${aliceTokens.accessToken}` },
        body: {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "get_memory_detail", arguments: { memoryId: deletedMem.memoryId } },
        },
      },
      { store }
    );
    assert.equal((detailDeleted.body as { result: { isError: boolean } }).result.isError, true);

    // 7. MCP list_spaces and list_upcoming_deadlines
    const listSpacesRes = await routeRequest(
      {
        method: "POST",
        path: "/v1/mcp",
        query: new URLSearchParams(),
        headers: { authorization: `Bearer ${aliceTokens.accessToken}` },
        body: {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "list_spaces", arguments: {} },
        },
      },
      { store }
    );
    const spacesPayload = JSON.parse(
      (listSpacesRes.body as { result: { content: Array<{ text: string }> } }).result.content[0]
        .text
    ) as { count: number; spaces: Array<{ name: string; activeMemoryCount: number }> };
    assert.equal(spacesPayload.count, 2);
    const diningSpace = spacesPayload.spaces.find((s) => s.name === "周末聚餐");
    assert.equal(diningSpace?.activeMemoryCount, 1);

    const deadlinesRes = await routeRequest(
      {
        method: "POST",
        path: "/v1/mcp",
        query: new URLSearchParams(),
        headers: { authorization: `Bearer ${bobTokens.accessToken}` },
        body: {
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: {
            name: "list_upcoming_deadlines",
            arguments: { businessDistrict: "西湖商圈", limit: 5 },
          },
        },
      },
      { store }
    );
    const deadlinesPayload = JSON.parse(
      (deadlinesRes.body as { result: { content: Array<{ text: string }> } }).result.content[0]
        .text
    ) as { count: number };
    assert.equal(deadlinesPayload.count, 0);

    // 8. Invalid JSON-RPC method -> -32601
    const unknownMethod = await routeRequest(
      {
        method: "POST",
        path: "/v1/mcp",
        query: new URLSearchParams(),
        headers: { authorization: `Bearer ${aliceTokens.accessToken}` },
        body: { jsonrpc: "2.0", id: 9, method: "resources/write" },
      },
      { store }
    );
    assert.equal((unknownMethod.body as { error: { code: number } }).error.code, -32601);
  });
});
