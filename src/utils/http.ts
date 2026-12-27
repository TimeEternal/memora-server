export const MEMORA_BOT_UA = "MemoraBot/0.3 (https://github.com/TimeEternal/memora-server)";
export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

export type FetchLike = typeof fetch;

export async function fetchWithTimeout(
  url: string,
  init: Omit<RequestInit, "signal">,
  timeoutMs: number,
  fetchImpl: FetchLike = fetch
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchTextWithTimeout(
  url: string,
  timeoutMs: number,
  headers: Record<string, string> = {
    "User-Agent": BROWSER_UA,
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  },
  fetchImpl: FetchLike = fetch
): Promise<string | null> {
  try {
    const resp = await fetchWithTimeout(
      url,
      { method: "GET", headers },
      timeoutMs,
      fetchImpl
    );
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => undefined);
      return null;
    }
    return await resp.text();
  } catch {
    return null;
  }
}

export async function fetchJsonWithTimeout<T = Record<string, unknown>>(
  url: string,
  timeoutMs: number,
  headers: Record<string, string> = {
    "User-Agent": MEMORA_BOT_UA,
    Accept: "application/json",
  },
  fetchImpl: FetchLike = fetch
): Promise<T | null> {
  try {
    const resp = await fetchWithTimeout(
      url,
      { method: "GET", headers },
      timeoutMs,
      fetchImpl
    );
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => undefined);
      return null;
    }
    return (await resp.json()) as T;
  } catch {
    return null;
  }
}
