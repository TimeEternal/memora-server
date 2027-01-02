import {
  JSON_RPC_INVALID_PARAMS,
  JSON_RPC_INVALID_REQUEST,
  JSON_RPC_METHOD_NOT_FOUND,
  MCP_DEFAULT_DEADLINE_LIMIT,
  MCP_MAX_DEADLINE_LIMIT,
  SEARCH_CANDIDATE_FETCH_LIMIT,
  SEARCH_DEFAULT_LIMIT,
  SERVICE_NAME,
  SERVICE_VERSION,
} from "../config/constants.js";
import { executeAccessibleMemorySearch } from "../services/search/memory-search.service.js";
import {
  asFiniteNumber,
  asOptionalTrimmedString,
  asTrimmedString,
  isPlainObject,
} from "../utils/validation.js";
import type { HttpRequestContext, HttpResponsePayload, RouteDeps } from "./types.js";

const DEFAULT_MCP_VERSION = "2024-11-05";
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

export interface McpToolExecutionResult {
  payload: unknown;
  isError: boolean;
}

export interface McpReadOnlyToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly execute: (
    userId: string,
    args: Record<string, unknown>,
    deps: RouteDeps
  ) => Promise<McpToolExecutionResult>;
}

function negotiateVersion(clientVersion: unknown): string {
  if (typeof clientVersion === "string" && SUPPORTED_MCP_VERSIONS.has(clientVersion)) {
    return clientVersion;
  }
  return DEFAULT_MCP_VERSION;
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

/**
 * Declarative read-only MCP tool registry.
 * Co-locates JSON schema metadata with its handler so adding a new read-only tool
 * requires registering a single descriptor entry.
 */
export const MCP_READ_ONLY_TOOLS: readonly McpReadOnlyToolDescriptor[] = [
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
    async execute(userId, args, deps) {
      if (typeof args.query !== "string") {
        return { payload: { error: "query must be a string" }, isError: true };
      }
      const res = await executeAccessibleMemorySearch(deps.store, userId, {
        query: args.query,
        spaceId: asOptionalTrimmedString(args.spaceId),
        includeArchived: Boolean(args.includeArchived),
        limit: asFiniteNumber(args.limit) ?? SEARCH_DEFAULT_LIMIT,
      });
      return { payload: res, isError: false };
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
    async execute(userId, args, deps) {
      const memoryId = asTrimmedString(args.memoryId);
      if (!memoryId) {
        return { payload: { error: "memoryId is required" }, isError: true };
      }
      const detail = await deps.store.getAccessibleMemoryDetail(userId, memoryId);
      if (!detail) {
        return { payload: { error: "MEMORY_NOT_FOUND" }, isError: true };
      }
      return { payload: detail, isError: false };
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
    async execute(userId, args, deps) {
      const rawLimit = asFiniteNumber(args.limit) ?? MCP_DEFAULT_DEADLINE_LIMIT;
      const limit = Math.max(1, Math.min(MCP_MAX_DEADLINE_LIMIT, Math.floor(rawLimit)));
      const recommendations = await deps.store.computeContextRecommendations(userId, {
        businessDistrict: asOptionalTrimmedString(args.businessDistrict),
        latitude: asFiniteNumber(args.latitude),
        longitude: asFiniteNumber(args.longitude),
        limit,
      });
      return {
        payload: { count: recommendations.length, recommendations },
        isError: false,
      };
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
    async execute(userId, _args, deps) {
      // Run independent space list and active memory count reads concurrently
      const [spaces, accessible] = await Promise.all([
        deps.store.getUserSpaces(userId),
        deps.store.listAccessibleMemories(userId, {
          includeArchived: false,
          limit: SEARCH_CANDIDATE_FETCH_LIMIT,
        }),
      ]);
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
    },
  },
];

const MCP_TOOLS_BY_NAME = new Map<string, McpReadOnlyToolDescriptor>(
  MCP_READ_ONLY_TOOLS.map((tool) => [tool.name, tool])
);

const MCP_TOOL_DEFINITIONS = MCP_READ_ONLY_TOOLS.map((tool) => ({
  name: tool.name,
  description: tool.description,
  inputSchema: tool.inputSchema,
}));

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
    return jsonRpcError(id, JSON_RPC_INVALID_REQUEST, "Invalid JSON-RPC 2.0 request");
  }

  const method = body.method.trim();

  // JSON-RPC notifications omit `id` and never require a result payload.
  if (!hasId || method.startsWith("notifications/")) {
    return { status: 202, body: { ok: true } };
  }

  const params = isPlainObject(body.params) ? body.params : {};

  switch (method) {
    case "initialize":
      return jsonRpcOk(id, {
        protocolVersion: negotiateVersion(params.protocolVersion),
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: SERVICE_NAME,
          version: SERVICE_VERSION,
        },
      });

    case "ping":
      return jsonRpcOk(id, {});

    case "tools/list":
      return jsonRpcOk(id, {
        tools: MCP_TOOL_DEFINITIONS,
      });

    case "tools/call": {
      if (typeof params.name !== "string" || !params.name.trim()) {
        return jsonRpcError(
          id,
          JSON_RPC_INVALID_PARAMS,
          "Invalid tool call params: name is required"
        );
      }
      if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
        return jsonRpcError(
          id,
          JSON_RPC_INVALID_PARAMS,
          "Invalid tool call params: arguments must be an object"
        );
      }
      const toolName = params.name.trim();
      const descriptor = MCP_TOOLS_BY_NAME.get(toolName);
      const toolArgs = (params.arguments as Record<string, unknown> | undefined) ?? {};
      const { payload, isError } = descriptor
        ? await descriptor.execute(userId, toolArgs, deps)
        : { payload: { error: `Unknown tool: ${toolName}` }, isError: true };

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
      return jsonRpcError(id, JSON_RPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}
