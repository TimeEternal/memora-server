import http, { type IncomingMessage, type ServerResponse } from "node:http";
import {
  JSON_UTF8_CONTENT_TYPE,
  MAX_LOCAL_BODY_BYTES,
  SERVICE_NAME,
  SERVICE_VERSION,
} from "./config/constants.js";
import { DEFAULT_DEV_JWT_SECRET, env } from "./config/env.js";
import { handlePublicAiGeoRoutes } from "./routes/ai-geo.routes.js";
import { handleAuthRoutes } from "./routes/auth.routes.js";
import { handleMcpRoutes } from "./routes/mcp.routes.js";
import type { HttpRequestContext, HttpResponsePayload, RouteDeps } from "./routes/types.js";
import { handleWorkspaceRoutes } from "./routes/workspace.routes.js";
import { verifyToken } from "./services/auth.service.js";
import { createDsqlStoreFromEnv } from "./store/dsql.store.js";
import { store } from "./store/memory.store.js";
import type { MemoraStore } from "./store/store.interface.js";
import { AppError, toHttpError } from "./utils/errors.js";
import { parseJsonObject } from "./utils/validation.js";

export type { HttpRequestContext, HttpResponsePayload, RouteDeps };

const activeStore: MemoraStore = createDsqlStoreFromEnv() ?? store;

function findHeaderCaseInsensitive(
  headers: Record<string, string | undefined>,
  target: string
): string {
  const direct = headers[target];
  if (direct !== undefined) return direct;
  const targetLower = target.toLowerCase();
  const directLower = headers[targetLower];
  if (directLower !== undefined) return directLower;

  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === targetLower && value !== undefined) {
      return value;
    }
  }
  return "";
}

function getBearerUserId(
  headers: Record<string, string | undefined>,
  deps: RouteDeps
): string {
  const authHeader = findHeaderCaseInsensitive(headers, "authorization");
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    throw new AppError(401, "UNAUTHORIZED");
  }
  const verifyFn = deps.auth?.verifyToken ?? verifyToken;
  const payload = verifyFn(match[1].trim(), "access");
  return payload.sub;
}

export async function routeRequest(
  ctx: HttpRequestContext,
  deps: RouteDeps = { store: activeStore }
): Promise<HttpResponsePayload> {
  const { method, path, headers } = ctx;

  try {
    // Health
    if (method === "GET" && path === "/health") {
      return {
        status: 200,
        body: {
          service: SERVICE_NAME,
          version: SERVICE_VERSION,
          storageBackend: env.dsqlClusterEndpoint ? "aurora-dsql" : "in-memory-prototype",
          freeAiEnabled: Boolean(
            env.modelScopeApiKey || env.openRouterApiKey || env.zhipuApiKey
          ),
          freeTextModel: env.openRouterFreeTextModel,
          awsRegion: env.awsRegion,
        },
      };
    }

    const authResponse = await handleAuthRoutes(ctx, deps);
    if (authResponse) return authResponse;

    const publicAiGeoResponse = await handlePublicAiGeoRoutes(ctx, deps);
    if (publicAiGeoResponse) return publicAiGeoResponse;

    // Protected routes below
    const userId = getBearerUserId(headers, deps);

    const mcpResponse = await handleMcpRoutes(ctx, userId, deps);
    if (mcpResponse) return mcpResponse;

    const workspaceResponse = await handleWorkspaceRoutes(ctx, userId, deps);
    if (workspaceResponse) return workspaceResponse;

    return { status: 404, body: { error: "NOT_FOUND" } };
  } catch (err) {
    const mapped = toHttpError(err);
    if (mapped.isUnexpected) {
      console.error(
        `[memora-server] Unexpected error on ${method} ${path}:`,
        err instanceof Error ? err.name : "UnknownError"
      );
    }
    return { status: mapped.status, body: { error: mapped.code } };
  }
}

export interface ApiGatewayV2Event {
  rawPath?: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  body?: string | null;
  isBase64Encoded?: boolean;
  requestContext?: { http?: { method?: string } };
}

export interface ApiGatewayV2Result {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  isBase64Encoded?: boolean;
}

// AWS API Gateway HTTP API (v2) Lambda Handler
export async function handler(
  event: ApiGatewayV2Event,
  deps: RouteDeps = { store: activeStore }
): Promise<ApiGatewayV2Result> {
  const method = event.requestContext?.http?.method ?? "GET";
  const path = event.rawPath ?? "/";
  const query = new URLSearchParams(event.rawQueryString ?? "");

  let parsedBody: Record<string, unknown> = {};
  if (event.body) {
    try {
      const rawBody = event.isBase64Encoded
        ? Buffer.from(event.body, "base64").toString("utf8")
        : event.body;
      parsedBody = parseJsonObject(rawBody);
    } catch {
      return {
        statusCode: 400,
        headers: { "Content-Type": JSON_UTF8_CONTENT_TYPE },
        body: JSON.stringify({ error: "INVALID_JSON_BODY" }),
      };
    }
  }

  const res = await routeRequest(
    {
      method,
      path,
      query,
      headers: event.headers ?? {},
      body: parsedBody,
    },
    deps
  );

  if (res.isBase64Encoded && typeof res.body === "string") {
    return {
      statusCode: res.status,
      headers: res.headers ?? {},
      body: res.body,
      isBase64Encoded: true,
    };
  }

  return {
    statusCode: res.status,
    headers: {
      "Content-Type": JSON_UTF8_CONTENT_TYPE,
      ...(res.headers ?? {}),
    },
    body: JSON.stringify(res.body),
  };
}

// Local prototype server entrypoint
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const declaredLen = Number(req.headers["content-length"]);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_LOCAL_BODY_BYTES) {
    throw new AppError(413, "PAYLOAD_TOO_LARGE");
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_LOCAL_BODY_BYTES) {
      throw new AppError(413, "PAYLOAD_TOO_LARGE");
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) {
    return {};
  }
  const raw =
    chunks.length === 1
      ? chunks[0].toString("utf8")
      : Buffer.concat(chunks, totalBytes).toString("utf8");
  return parseJsonObject(raw);
}

async function handleLocalHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", `http://localhost:${env.port}`);
  let body: Record<string, unknown> = {};

  if (req.method && !["GET", "HEAD"].includes(req.method)) {
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const mapped = toHttpError(err);
      res.writeHead(mapped.status, { "Content-Type": JSON_UTF8_CONTENT_TYPE });
      res.end(JSON.stringify({ error: mapped.code }));
      return;
    }
  }

  const result = await routeRequest({
    method: req.method ?? "GET",
    path: url.pathname,
    query: url.searchParams,
    headers: req.headers as Record<string, string | undefined>,
    body,
  });

  if (result.isBase64Encoded && typeof result.body === "string") {
    res.writeHead(result.status, result.headers ?? {});
    res.end(Buffer.from(result.body, "base64"));
    return;
  }

  res.writeHead(result.status, {
    "Content-Type": JSON_UTF8_CONTENT_TYPE,
    ...(result.headers ?? {}),
  });
  res.end(JSON.stringify(result.body));
}

const isMain = process.argv[1]?.endsWith("index.ts") || process.argv[1]?.endsWith("index.js");
if (isMain) {
  if (env.nodeEnv === "production" && env.jwtSecret === DEFAULT_DEV_JWT_SECRET) {
    console.warn("[memora-server] WARNING: JWT_SECRET is using the development prototype default.");
  }

  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleLocalHttpRequest(req, res).catch((err) => {
      console.error(
        "[memora-server] Unhandled HTTP error:",
        err instanceof Error ? err.name : "UnknownError"
      );
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": JSON_UTF8_CONTENT_TYPE });
        res.end(JSON.stringify({ error: "INTERNAL_ERROR" }));
      } else {
        res.end();
      }
    });
  });

  server.listen(env.port, () => {
    console.log(`[memora-server] Prototype API listening on http://localhost:${env.port}`);
  });
}
