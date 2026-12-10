import { Address, getAddress, isAddress } from "viem";
import { z } from "zod";

/** A decimal integer string between min and max inclusive. */
const integer = (min: number, max: number) =>
  z
    .string()
    .regex(/^\d+$/, "must be a non-negative integer")
    .refine((v) => Number(v) >= min && Number(v) <= max, `must be between ${min} and ${max}`);

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  RPC_URL: z.string().min(1),
  /** The chain the RPC must be on; /health reports any other as wrong_chain. */
  CHAIN_ID: integer(1, Number.MAX_SAFE_INTEGER).default("31337"),
  PORT: integer(1, 65535).default("3000"),
  /** Signs the JWTs. Secret: from the environment only, never in code or logs. */
  JWT_SECRET: z.string().min(32, "must be at least 32 characters"),
  /** The site users sign in to (host[:port]); a SIWE message for any other domain is refused. */
  SIWE_DOMAIN: z
    .string()
    .regex(/^[a-zA-Z0-9.-]+(:\d{1,5})?$/, "must be host or host:port")
    .default("localhost:3000"),
  /**
   * How many proxies in front of us append to X-Forwarded-For. 0: use the socket address and ignore the
   * header (a client can write anything there). Set it only to the number of proxies we run ourselves.
   */
  TRUST_PROXY_HOPS: integer(0, 10).default("0"),
  /** ERC-20 contracts whose Transfer events the watcher follows, comma-separated. Empty: no watcher. */
  WATCH_TOKENS: z
    .string()
    .default("")
    .refine((v) => tokenList(v).every((a) => isAddress(a)), "must be comma-separated 0x addresses"),
  /** A transfer is "confirmed" once this many blocks sit on top of its block. */
  CONFIRMATIONS: integer(1, 1000).default("12"),
  /** How often the watcher polls the chain. At most 5 s, so the 15 s leader lock is renewed in time. */
  WATCHER_POLL_MS: integer(50, 5_000).default("2000"),
  /** A WebSocket that has not sent a valid token within this time is closed. */
  WS_AUTH_TIMEOUT_MS: integer(100, 60_000).default("5000"),
  /** Ping interval; a socket that has not answered the previous ping is dropped. */
  WS_HEARTBEAT_MS: integer(50, 600_000).default("30000"),
});

function tokenList(v: string): string[] {
  return v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface Config {
  databaseUrl: string;
  redisUrl: string;
  rpcUrl: string;
  chainId: number;
  port: number;
  jwtSecret: string;
  siweDomain: string;
  trustProxyHops: number;
  watchTokens: Address[];
  confirmations: number;
  watcherPollMs: number;
  wsAuthTimeoutMs: number;
  wsHeartbeatMs: number;
}

export const CONFIG = Symbol("CONFIG");

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Names and reasons only, never the values: they can be secrets.
    const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${problems}`);
  }
  const v = parsed.data;
  return {
    databaseUrl: v.DATABASE_URL,
    redisUrl: v.REDIS_URL,
    rpcUrl: v.RPC_URL,
    chainId: Number(v.CHAIN_ID),
    port: Number(v.PORT),
    jwtSecret: v.JWT_SECRET,
    siweDomain: v.SIWE_DOMAIN,
    trustProxyHops: Number(v.TRUST_PROXY_HOPS),
    // Checksummed and without repeats, so "0xabc..,0xABC.." is one token.
    watchTokens: [...new Set(tokenList(v.WATCH_TOKENS).map((a) => getAddress(a)))],
    confirmations: Number(v.CONFIRMATIONS),
    watcherPollMs: Number(v.WATCHER_POLL_MS),
    wsAuthTimeoutMs: Number(v.WS_AUTH_TIMEOUT_MS),
    wsHeartbeatMs: Number(v.WS_HEARTBEAT_MS),
  };
}
