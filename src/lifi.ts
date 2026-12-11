import { Inject, Injectable } from "@nestjs/common";
import { Address } from "viem";

import { describe, within } from "./common";
import { CONFIG, Config } from "./config";
import { AppError } from "./errors";
import { RedisClient } from "./redis";

/** Set after LI.FI answers 429; while it exists no instance sends LI.FI a quote request. */
export const LIFI_COOLDOWN_KEY = "lifi:cooldown";
/** Tries per quote. Retrying is safe because a quote is a read: nothing is sent on chain. */
export const LIFI_ATTEMPTS = 3;
const BACKOFF_MS = 200;
/** When a 429 carries no usable reset time. */
const DEFAULT_COOLDOWN_S = 60;
/** LI.FI counts quotes over two hours; no cooldown is longer than that. */
const MAX_COOLDOWN_S = 7_200;
const REDIS_WAIT_MS = 250;

export interface QuoteParams {
  chainId: number;
  fromToken: Address;
  toToken: Address;
  fromAmount: bigint;
  /** The signed-in account: it pays and it receives. */
  owner: Address;
  slippageBps: number;
}

const unavailable = (retryAfterSeconds?: number) =>
  new AppError(503, "UNAVAILABLE", "Quotes are temporarily unavailable, try again shortly", retryAfterSeconds);

type Attempt = { ok: true; body: unknown } | { ok: false; retry: boolean; error: AppError };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `fetch` reports "fetch failed" and puts the reason (ECONNREFUSED, a TLS error...) in `cause`. */
function describeFetch(err: unknown): string {
  const cause = typeof err === "object" && err !== null && "cause" in err ? (err as { cause: unknown }).cause : undefined;
  return cause ? `${describe(err)} <- ${describe(cause)}` : describe(err);
}

/** Seconds until LI.FI accepts quotes again: its `ratelimit-reset` header, else `Retry-After`, within 1 s to 2 h. */
export function cooldownSeconds(headers: Headers): number {
  for (const name of ["ratelimit-reset", "retry-after"]) {
    const value = headers.get(name)?.trim();
    if (value && /^\d+$/.test(value)) return Math.min(Math.max(Number(value), 1), MAX_COOLDOWN_S);
  }
  return DEFAULT_COOLDOWN_S;
}

/** An answer we will not read: release the connection, and only log if even that fails. */
async function discard(res: Response): Promise<void> {
  await res.body?.cancel().catch((err: unknown) => console.error("lifi: discarding a response body:", describe(err)));
}

/**
 * LI.FI's `GET /v1/quote`. Each attempt has its own timeout (`LIFI_TIMEOUT_MS`); a network error, a timeout
 * or a 5xx is tried again after 200 ms, then 400 ms (plus up to 200 ms at random, so instances do not retry
 * in step), at most 3 attempts. A 429 is not retried: it starts a shared cooldown in Redis, as long as LI.FI's
 * reset header says, during which no instance calls LI.FI and clients get 503 with Retry-After.
 * Nothing LI.FI sends back (error bodies, headers) is logged or returned: only the status and our own words.
 * The API key goes in the `x-lifi-api-key` header, never in the URL, and is never logged.
 */
@Injectable()
export class Lifi {
  constructor(
    @Inject(CONFIG) private readonly config: Config,
    private readonly redis: RedisClient,
  ) {}

  async quote(params: QuoteParams): Promise<unknown> {
    const swap = this.config.swap;
    if (!swap) throw unavailable();
    await this.refuseDuringCooldown();

    const url = new URL("/v1/quote", swap.lifiApiUrl);
    url.search = new URLSearchParams({
      fromChain: String(params.chainId),
      toChain: String(params.chainId),
      fromToken: params.fromToken,
      toToken: params.toToken,
      fromAmount: params.fromAmount.toString(),
      fromAddress: params.owner,
      toAddress: params.owner,
      // LI.FI takes a fraction: 0.005 is 0.5%.
      slippage: String(params.slippageBps / 10_000),
    }).toString();
    const headers: Record<string, string> = { accept: "application/json" };
    if (swap.lifiApiKey) headers["x-lifi-api-key"] = swap.lifiApiKey;

    for (let attempt = 1; ; attempt++) {
      const result = await this.attempt(url, headers, swap.lifiTimeoutMs, attempt);
      if (result.ok) return result.body;
      if (!result.retry || attempt >= LIFI_ATTEMPTS) throw result.error;
      await sleep(BACKOFF_MS * 2 ** (attempt - 1) + Math.random() * BACKOFF_MS);
    }
  }

  private async attempt(url: URL, headers: Record<string, string>, timeoutMs: number, attempt: number): Promise<Attempt> {
    const which = `attempt ${attempt}/${LIFI_ATTEMPTS}`;
    let res: Response;
    try {
      // The signal covers reading the body too: a server that sends headers and then stalls also times out.
      // redirect "manual": a 3xx is not followed. fetch would send our headers, the API key included, to
      // whatever host it names (it strips only authorization and cookie headers), and that host may be
      // plain http or internal. A 3xx then counts as an unexpected status below: 503, not tried again.
      res = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      console.error(`lifi quote (${which}):`, describeFetch(err));
      return { ok: false, retry: true, error: unavailable() };
    }
    if (res.ok) {
      try {
        return { ok: true, body: await res.json() };
      } catch (err) {
        // The name only: a JSON parse error's message quotes the start of LI.FI's answer.
        // By shape, not `instanceof`: errors from fetch's body parser may come from another realm (as under Jest).
        const name = typeof err === "object" && err !== null && "name" in err ? String(err.name) : "unknown error";
        console.error(`lifi quote (${which}): unreadable answer (${name})`);
        return { ok: false, retry: true, error: unavailable() };
      }
    }
    await discard(res);
    if (res.status === 429) {
      const seconds = await this.startCooldown(res.headers);
      console.error(`lifi quote: HTTP 429, no quote requests for ${seconds} s`);
      return { ok: false, retry: false, error: unavailable(seconds) };
    }
    if (res.status >= 500) {
      console.error(`lifi quote (${which}): HTTP ${res.status}`);
      return { ok: false, retry: true, error: unavailable() };
    }
    if (res.status === 404) {
      return { ok: false, retry: false, error: new AppError(422, "NO_ROUTE", "No route found for this swap") };
    }
    // 400: LI.FI refused the parameters we built; 401 / 403: our key. Either way, our side to look at.
    console.error(`lifi quote: HTTP ${res.status}`);
    const error =
      res.status === 400 ? new AppError(422, "NO_ROUTE", "The aggregator cannot quote this swap") : unavailable();
    return { ok: false, retry: false, error };
  }

  /** Refuses at once while a cooldown is set. Without Redis we cannot know, so we refuse (fail closed). */
  private async refuseDuringCooldown(): Promise<void> {
    let ms: number;
    try {
      ms = await within(this.redis.redis.pttl(LIFI_COOLDOWN_KEY), REDIS_WAIT_MS, "lifi cooldown");
    } catch (err) {
      console.error("lifi cooldown:", describe(err));
      throw unavailable();
    }
    if (ms > 0) throw unavailable(Math.ceil(ms / 1000));
  }

  /** The request that got the 429 is refused either way; if Redis cannot store the cooldown, that is only logged. */
  private async startCooldown(headers: Headers): Promise<number> {
    const seconds = cooldownSeconds(headers);
    try {
      await within(this.redis.redis.set(LIFI_COOLDOWN_KEY, "1", "EX", seconds), REDIS_WAIT_MS, "lifi cooldown");
    } catch (err) {
      console.error("lifi cooldown not stored:", describe(err));
    }
    return seconds;
  }
}
