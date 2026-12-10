// Calls to the gateway through the Vite proxy (/api -> http://127.0.0.1:3000). Every gateway error has the
// shape { error: { code, message } }; anything else (proxy down, HTML error page) becomes a generic error.

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type Options = { method?: "GET" | "POST"; body?: unknown; token?: string | null; timeoutMs?: number };

/** Turns a failed response into an ApiError, reading the gateway's error shape when it is there. */
export async function errorFrom(res: Response): Promise<ApiError> {
  const retry = Number(res.headers.get("retry-after"));
  const retryAfter = Number.isFinite(retry) && retry > 0 ? retry : undefined;
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  if (error && typeof error.code === "string" && typeof error.message === "string") {
    return new ApiError(res.status, error.code, error.message, retryAfter);
  }
  const message = res.status === 502 || res.status === 504 ? "The gateway is not reachable (is pnpm start running?)" : `HTTP ${res.status}`;
  return new ApiError(res.status, "HTTP_ERROR", message, retryAfter);
}

export async function api<T>(path: string, { method = "GET", body, token, timeoutMs = 20_000 }: Options = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timedOut = err instanceof DOMException && err.name === "TimeoutError";
    throw new ApiError(0, "NETWORK", timedOut ? `No answer from the gateway within ${timeoutMs / 1000} s` : "Cannot reach the dev server");
  }
  if (!res.ok) throw await errorFrom(res);
  return (await res.json()) as T;
}

/** A short, plain sentence for an error, for the page. */
export function explain(err: unknown): string {
  if (!(err instanceof ApiError)) return err instanceof Error ? err.message : String(err);
  const wait = err.retryAfterSeconds ? ` Try again in ${err.retryAfterSeconds} s.` : "";
  switch (err.code) {
    case "UNAUTHORIZED":
      return "Session expired or not signed in. Sign in again.";
    case "RATE_LIMITED":
      return `Too many requests.${wait}`;
    case "QUOTE_EXPIRED":
      return "The quote expired. Ask for a new one.";
    case "NO_ROUTE":
      return "No route for this swap.";
    case "QUOTE_REJECTED":
      return "The aggregator's answer failed the gateway's checks, so it was refused.";
    case "SIMULATION_FAILED":
      return `The simulation refused this swap: ${err.message}`;
    default:
      return `${err.message}${wait}`;
  }
}
