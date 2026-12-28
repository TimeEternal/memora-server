import {
  parseMemoryQuery,
  searchAccessibleMemories,
} from "../services/search/memory-search.service.js";
import { asFiniteNumber, asOptionalTrimmedString, asTrimmedString } from "../utils/validation.js";
import type { HttpRequestContext, HttpResponsePayload, RouteDeps } from "./types.js";

const SUPPORTED_MCP_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);

interface JsonRpcErrorPayload {
  code: number;
  message: string;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcErrorPayload;
}

function negotiateVersion(clientVersion: unknown): string {
  if (typeof clientVersion === "string" && SUPPORTED_MCP_VERSIONS.has(clientVersion)) {
    return clientVersion;
  }
  return "2024-11-05";
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  status = 200
): HttpResponsePayload {
  const payload: JsonRpcResponse = {
    jsonrpc: "2.0",
    id,
    error: { code, message },
  };
  return { status, body: payload };
}

function jsonRpcOk(id: string | number | null, result: unknown): HttpResponsePayload {
  const payload: JsonRpcResponse = {
    jsonrpc: "2.0",
    id,
    result,
  };
  return { status: 200, body: payload };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getMcpToolDefinitions(): Array<Record<string, unknown>> {
  return [
    {
      name: "search_memories",
      description:
        "Search the authenticated user's accessible cloud memories (title, user notes, location, tags, OCR text). Supports OCR-space-tolerant Chinese matching, Pinyin initials/syllables, and inline filters such as '券:西湖', 'in:周末聚餐', '7d', '上个月', and 'archived:'. Read-only.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Natural-language keywords, Pinyin, and/or inline filters.",
          },
          spaceId: {
            type: "string",
            description: "Optional space ID filter.",
          },
          includeArchived: {
            type: "boolean",
            description: "Whether to include archived/used memories (default false).",
          },
          limit: {
            type: "integer",
            description: "Maximum number of hits to return (default 20, max 100).",
          },
        },
        required: ["query"],
      },
    },
    {
      name: "get_memory_detail",
      description:
        "Fetch full structured detail, OCR evidence, and related thread links for a single accessible memory by ID. Strictly read-only and scoped to spaces the user belongs to.",
      inputSchema: {
        type: "object",
        properties: {
          memoryId: {
            type: "string",
            description: "ID of the memory to retrieve.",
          },
        },
        required: ["memoryId"],
      },
    },
    {
      name: "list_upcoming_deadlines",
      description:
        "List proactive upcoming deadline and nearby geofence recommendations for the authenticated user.",
      inputSchema: {
        type: "object",
        properties: {
          businessDistrict: {
            type: "string",
            description: "Optional current district name (e.g. '西湖商圈').",
          },
          latitude: {
            type: "number",
            description: "Optional current latitude.",
          },
          longitude: {
            type: "number",
            description: "Optional current longitude.",
          },
          limit: {
            type: "integer",
            description: "Maximum number of items (default 5, max 20).",
          },
        },
      },
    },
    {
      name: "list_spaces",
      description:
        "List personal and shared memory spaces the authenticated user has access to, including active memory counts.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
  ];
}

async function executeReadOnlyTool(
  userId: string,
  name: string,
  args: Record<string, unknown>,
  deps: RouteDeps
): Promise<{ payload: unknown; isError: boolean }> {
  const activeStore = deps.store;

  switch (name) {
    case "search_memories": {
      if (typeof args.query !== "string") {
        return { payload: { error: "query must be a string" }, isError: true };
      }
      const query = args.query.trim();
      const spaceId = asOptionalTrimmedString(args.spaceId);
      const parsed = parseMemoryQuery(query);
      const includeArchived = Boolean(args.includeArchived) || parsed.includeArchived;
      const rawLimit = asFiniteNumber(args.limit) ?? 20;
      const limit = Math.max(1, Math.min(100, Math.floor(rawLimit)));

      const accessible = await activeStore.listAccessibleMemories(userId, {
        spaceId,
        includeArchived,
        limit: 500,
      });
      const res = searchAccessibleMemories({
        memories: accessible.memories,
        spacesById: accessible.spacesById,
        ocrByMemoryId: accessible.ocrByMemoryId,
        query,
        spaceId,
        includeArchived,
        limit,
      });
      return {
        payload: {
          query,
          parsedFilters: res.parsedFilters,
          conflict: res.conflict,
          total: res.total,
          hits: res.hits,
        },
        isError: false,
      };
    }

    case "get_memory_detail": {
      const memoryId = asTrimmedString(args.memoryId);
      if (!memoryId) {
        return { payload: { error: "memoryId is required" }, isError: true };
      }
      const detail = await activeStore.getAccessibleMemoryDetail(userId, memoryId);
      if (!detail) {
        return { payload: { error: "MEMORY_NOT_FOUND" }, isError: true };
      }
      return { payload: detail, isError: false };
    }

    case "list_upcoming_deadlines": {
      const rawLimit = asFiniteNumber(args.limit) ?? 5;
      const limit = Math.max(1, Math.min(20, Math.floor(rawLimit)));
      const recommendations = await activeStore.computeContextRecommendations(userId, {
        businessDistrict: asOptionalTrimmedString(args.businessDistrict),
        latitude: asFiniteNumber(args.latitude),
        longitude: asFiniteNumber(args.longitude),
        limit,
      });
      return {
        payload: { count: recommendations.length, recommendations },
        isError: false,
      };
    }

    case "list_spaces": {
      const spaces = await activeStore.getUserSpaces(userId);
      const accessible = await activeStore.listAccessibleMemories(userId, {
        includeArchived: false,
        limit: 500,
      });
      const counts = new Map<string, number>();
      for (const mem of accessible.memories) {
        counts.set(mem.spaceId, (counts.get(mem.spaceId) ?? 0) + 1);
      }
      const enriched = spaces.map((sp) => ({
        spaceId: sp.spaceId,
        name: sp.name,
        spaceType: sp.spaceType,
        activeMemoryCount: counts.get(sp.spaceId) ?? 0,
        updatedAt: sp.updatedAt,
      }));
      return { payload: { count: enriched.length, spaces: enriched }, isError: false };
    }

    default:
      return { payload: { error: `Unknown tool: ${name}` }, isError: true };
  }
}

/**
 * Authenticated, strictly read-only remote MCP endpoint (`POST /v1/mcp`)
 * over JSON-RPC 2.0 so personal AI agents can query Memora safely.
 */
export async function handleMcpRoutes(
  ctx: HttpRequestContext,
  userId: string,
  deps: RouteDeps
): Promise<HttpResponsePayload | null> {
  if (ctx.method !== "POST" || ctx.path !== "/v1/mcp") {
    return null;
  }

  const body = ctx.body;
  const hasId = Object.prototype.hasOwnProperty.call(body, "id") && body.id !== undefined;
  const rawId = hasId ? body.id : null;
  const id: string | number | null =
    typeof rawId === "string" || typeof rawId === "number" || rawId === null ? rawId : null;

  if (body.jsonrpc !== "2.0" || typeof body.method !== "string" || !body.method.trim()) {
    return jsonRpcError(id, -32600, "Invalid JSON-RPC 2.0 request");
  }

  const method = body.method.trim();

  // JSON-RPC notifications omit `id` and never require a result payload.
  if (!hasId || method.startsWith("notifications/")) {
    return { status: 202, body: { ok: true } };
  }

  const params = isObjectRecord(body.params) ? body.params : {};

  switch (method) {
    case "initialize":
      return jsonRpcOk(id, {
        protocolVersion: negotiateVersion(params.protocolVersion),
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: "memora-server",
          version: "0.3-prototype",
        },
      });

    case "ping":
      return jsonRpcOk(id, {});

    case "tools/list":
      return jsonRpcOk(id, {
        tools: getMcpToolDefinitions(),
      });

    case "tools/call": {
      if (typeof params.name !== "string" || !params.name.trim()) {
        return jsonRpcError(id, -32602, "Invalid tool call params: name is required");
      }
      if (params.arguments !== undefined && !isObjectRecord(params.arguments)) {
        return jsonRpcError(id, -32602, "Invalid tool call params: arguments must be an object");
      }
      const toolArgs = (params.arguments as Record<string, unknown> | undefined) ?? {};
      const { payload, isError } = await executeReadOnlyTool(
        userId,
        params.name.trim(),
        toolArgs,
        deps
      );
      return jsonRpcOk(id, {
        content: [
          {
            type: "text",
            text: JSON.stringify(payload, null, 2),
          },
        ],
        isError,
      });
    }

    default:
      return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }
}
