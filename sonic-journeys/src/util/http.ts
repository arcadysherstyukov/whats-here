export class HttpError extends Error {
  constructor(
    public readonly service: string,
    public readonly status: number,
    public readonly body: string,
    message?: string,
  ) {
    super(message ?? `${service} HTTP ${status}: ${body.slice(0, 300)}`);
    this.name = "HttpError";
  }
}

export interface RetryOptions {
  service: string;
  retries?: number;
  baseDelayMs?: number;
  /** Override for tests. */
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * fetch with retries on network errors, 429 and 5xx (exponential backoff, honours Retry-After).
 * Returns the parsed JSON body (or null for 204). Throws HttpError on other statuses.
 */
export async function requestJson<T = unknown>(url: string, init: RequestInit, opts: RetryOptions): Promise<T> {
  const retries = opts.retries ?? 4;
  const base = opts.baseDelayMs ?? 1000;
  const sleep = opts.sleep ?? defaultSleep;
  const f = opts.fetchImpl ?? fetch;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let res: Response;
    try {
      res = await f(url, { ...init, signal: init.signal ?? AbortSignal.timeout(30_000) });
    } catch (e) {
      lastErr = e;
      if (attempt < retries) {
        await sleep(base * 2 ** attempt);
        continue;
      }
      throw new Error(`${opts.service} network error: ${(e as Error).message}`);
    }
    if (res.ok) {
      if (res.status === 204) return null as T;
      const text = await res.text();
      return (text ? JSON.parse(text) : null) as T;
    }
    const body = await res.text().catch(() => "");
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < retries) {
      const ra = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 60_000) : base * 2 ** attempt);
      lastErr = new HttpError(opts.service, res.status, body);
      continue;
    }
    throw new HttpError(opts.service, res.status, body);
  }
  throw lastErr instanceof Error ? lastErr : new Error(`${opts.service} request failed`);
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
