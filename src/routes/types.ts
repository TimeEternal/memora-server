import type { MemoraStore } from "../store/store.interface.js";

export interface HttpRequestContext {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string | undefined>;
  body: Record<string, unknown>;
}

export interface HttpResponsePayload {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  isBase64Encoded?: boolean;
}

export interface RouteDeps {
  store: MemoraStore;
}
