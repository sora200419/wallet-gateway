import { CanActivate, ExecutionContext, Injectable, SetMetadata } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Request, Response } from "express";
import { isIPv6 } from "node:net";

import type { Account } from "./auth";
import { describe, within } from "./common";
import { AppError } from "./errors";
import { RedisClient } from "./redis";

export interface Limit {
  /** Routes with the same bucket share one counter. */
  bucket: string;
  /** Requests allowed per window. */
  limit: number;
  windowMs: number;
  /** "ip" before sign-in; "address" after (needs AuthGuard to run first). */
  by: "ip" | "address";
  /**
   * When Redis cannot be reached: false refuses the request (fail closed, for sign-in and accounts);
   * true lets it through (fail open, only for /health, whose job is to report that Redis is down).
   */
  failOpen: boolean;
}

/** Sign-in (nonce + verify share it): about 10 sign-ins a minute from one IP. */
export const AUTH_LIMIT: Limit = { bucket: "auth", limit: 20, windowMs: 60_000, by: "ip", failOpen: false };
export const ACCOUNT_LIMIT: Limit = { bucket: "account", limit: 60, windowMs: 60_000, by: "address", failOpen: false };
export const HEALTH_LIMIT: Limit = { bucket: "health", limit: 60, windowMs: 60_000, by: "ip", failOpen: true };
/**
 * Quotes and swap transactions together, per address. Our LI.FI allowance is shared by every user, so one
 * account must not be able to use it up; and each swap build runs a simulation.
 */
export const SWAP_LIMIT: Limit = { bucket: "swap", limit: 20, windowMs: 60_000, by: "address", failOpen: false };

/**
 * What an IP limit counts by. IPv6: the /64 network, because one home or phone line is usually given a
 * whole /64 and can pick a new address in it for every request. An IPv4 address written as IPv6
 * (::ffff:a.b.c.d, as a dual-stack socket reports it) counts as that IPv4 address.
 */
export function ipBucket(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  const addr = ip.split("%")[0]; // drop a zone id (fe80::1%eth0)
  if (!isIPv6(addr)) return ip;
  const [head, tail] = addr.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  // An embedded IPv4 tail (::1.2.3.4) is two groups; it is never in the first four.
  const groups = (parts: string[]) => parts.reduce((n, p) => n + (p.includes(".") ? 2 : 1), 0);
  const full = tail === undefined ? left : [...left, ...Array(8 - groups(left) - groups(right)).fill("0"), ...right];
  return `${full.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

const LIMIT = Symbol("rate limit");
export const RateLimit = (limit: Limit) => SetMetadata(LIMIT, limit);

/**
 * Fixed window: count requests per key; the first request starts the window by giving the key an expiry.
 * INCR and the expiry run in one Lua script, which Redis runs as one command: if they were two
 * commands and the process died between them, the key would never expire and that client would be
 * blocked for good. The expiry is set whenever the key has none (not only when the count is 1), so a key
 * left without one, by older code or by hand, also gets one on its next request.
 */
const SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if redis.call('PTTL', KEYS[1]) < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {count, redis.call('PTTL', KEYS[1])}
`;

/** Local Redis answers in about a millisecond; past this we stop waiting and apply failOpen. */
const REDIS_WAIT_MS = 250;

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly redis: RedisClient,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const limit = this.reflector.get<Limit | undefined>(LIMIT, context.getHandler());
    if (!limit) throw new Error("RateLimitGuard needs @RateLimit(...) on the route");
    const req = context.switchToHttp().getRequest<Request & { account?: Account }>();
    // req.ip follows Express's "trust proxy" setting (TRUST_PROXY_HOPS): with 0 hops it is the socket
    // address and X-Forwarded-For is ignored, because a client can write anything there.
    const ip = req.ip ?? req.socket.remoteAddress;
    const who = limit.by === "ip" ? ip && ipBucket(ip) : req.account?.address;
    if (!who) throw new Error(`rate limit by ${limit.by}: nothing to count by`);

    let count: number;
    let ttlMs: number;
    try {
      const key = `rate:${limit.bucket}:${limit.by}:${who}`;
      const reply = this.redis.redis.eval(SCRIPT, 1, key, limit.windowMs) as Promise<[number, number]>;
      [count, ttlMs] = await within(reply, REDIS_WAIT_MS, "rate limit");
    } catch (err) {
      console.error(`rate limit ${limit.bucket}:`, describe(err));
      if (limit.failOpen) return true;
      throw new AppError(503, "UNAVAILABLE", "Temporarily unavailable, try again shortly");
    }
    if (count > limit.limit) {
      const res = context.switchToHttp().getResponse<Response>();
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil(ttlMs / 1000))));
      throw new AppError(429, "RATE_LIMITED", "Too many requests");
    }
    return true;
  }
}
