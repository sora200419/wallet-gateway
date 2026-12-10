import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, errorFrom, explain } from "./api";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

afterEach(() => vi.unstubAllGlobals());

describe("errorFrom", () => {
  it("reads the gateway's error shape and Retry-After", async () => {
    const err = await errorFrom(json(429, { error: { code: "RATE_LIMITED", message: "Too many requests" } }, { "retry-after": "12" }));
    expect(err).toMatchObject({ status: 429, code: "RATE_LIMITED", message: "Too many requests", retryAfterSeconds: 12 });
  });

  it("turns a body that is not the gateway's shape into a generic error", async () => {
    const err = await errorFrom(new Response("<html>bad gateway</html>", { status: 502 }));
    expect(err).toMatchObject({ status: 502, code: "HTTP_ERROR" });
    expect(err.message).toMatch(/not reachable/);
    expect(err.retryAfterSeconds).toBeUndefined();
  });
});

describe("api", () => {
  it("sends the JWT as a Bearer header and the body as JSON, under /api", async () => {
    const fetchMock = vi.fn(async () => json(201, { id: "q1" }));
    vi.stubGlobal("fetch", fetchMock);
    const out = await api<{ id: string }>("/swap/quotes", { method: "POST", body: { a: 1 }, token: "jwt" });
    expect(out).toEqual({ id: "q1" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/swap/quotes");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer jwt");
    expect(init.body).toBe(JSON.stringify({ a: 1 }));
  });

  it("sends no Authorization header without a token", async () => {
    const fetchMock = vi.fn(async () => json(200, { nonce: "n" }));
    vi.stubGlobal("fetch", fetchMock);
    await api("/auth/nonce");
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it("throws an ApiError with status 401 for an expired token", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(401, { error: { code: "UNAUTHORIZED", message: "Missing or invalid token" } })));
    const err = await api("/account/balances", { token: "old" }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 401, code: "UNAUTHORIZED" });
  });

  it("reports a network failure as NETWORK", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    await expect(api("/health")).rejects.toMatchObject({ status: 0, code: "NETWORK" });
  });
});

describe("explain", () => {
  it("says when to retry a rate-limited call", () => {
    expect(explain(new ApiError(429, "RATE_LIMITED", "x", 7))).toBe("Too many requests. Try again in 7 s.");
  });

  it("explains an expired quote", () => {
    expect(explain(new ApiError(410, "QUOTE_EXPIRED", "x"))).toMatch(/expired/);
  });
});
