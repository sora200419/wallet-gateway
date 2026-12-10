import { Address, getAddress, isAddress } from "viem";
import { z } from "zod";

/** A decimal integer string between min and max inclusive. */
const integer = (min: number, max: number) =>
  z
    .string()
    .regex(/^\d+$/, "must be a non-negative integer")
    .refine((v) => Number(v) >= min && Number(v) <= max, `must be between ${min} and ${max}`);

/** Comma-separated 0x addresses; empty by default. */
const addressList = () =>
  z
    .string()
    .default("")
    .refine((v) => tokenList(v).every((a) => isAddress(a)), "must be comma-separated 0x addresses");

/** One 0x address, or empty. */
const optionalAddress = () =>
  z
    .string()
    .default("")
    .refine((v) => v === "" || isAddress(v), "must be a 0x address");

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

  // Module C: swap quotes. Swaps are off while SWAP_TOKENS is empty.
  /** ERC-20 tokens that can be swapped, comma-separated (the allowlist). */
  SWAP_TOKENS: addressList(),
  /** Of SWAP_TOKENS, those whose allowance must go to 0 before another non-zero value (USDT on Ethereum). */
  SWAP_RESET_APPROVAL_TOKENS: addressList(),
  /** The aggregator's router: a swap transaction must be sent to exactly this address. */
  SWAP_ROUTER: optionalAddress(),
  /** The approval spender: the only address the gateway ever builds an approve for. */
  SWAP_SPENDER: optionalAddress(),
  /** Highest slippage a client may ask for, in basis points (100 = 1%). */
  SWAP_MAX_SLIPPAGE_BPS: integer(1, 500).default("100"),
  /** A quote can be turned into transactions until this long after it was fetched. */
  QUOTE_TTL_MS: integer(5_000, 120_000).default("30000"),
  /** An identical quote request within this time is answered from memory, not sent to the aggregator. */
  QUOTE_CACHE_MS: integer(0, 30_000).default("5000"),
  /** https only (the API key travels in a header), except a local address for a stub. */
  LIFI_API_URL: z
    .string()
    .url()
    .default("https://li.quest")
    .refine((v) => /^https:\/\//.test(v) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(v), "must be https"),
  /** Optional; raises LI.FI's rate limit. Secret: from the environment only, never in code, logs or responses. */
  LIFI_API_KEY: z.string().default(""),
  /** Per attempt; a quote is tried at most 3 times. */
  LIFI_TIMEOUT_MS: integer(100, 30_000).default("5000"),
  /** The anvil (a fork of the chain in production) that swaps are simulated on before they are returned. */
  SIM_RPC_URL: z.string().default(""),
});

/** Cross-field rules: swaps need their pinned addresses, and only allowlisted tokens get special handling. */
const checked = schema.superRefine((v, ctx) => {
  const swapTokens = tokenList(v.SWAP_TOKENS).map((a) => a.toLowerCase());
  if (swapTokens.length === 0) return;
  for (const key of ["SWAP_ROUTER", "SWAP_SPENDER", "SIM_RPC_URL"] as const) {
    if (!v[key]) ctx.addIssue({ code: "custom", path: [key], message: "required when SWAP_TOKENS is set" });
  }
  if (tokenList(v.SWAP_RESET_APPROVAL_TOKENS).some((a) => !swapTokens.includes(a.toLowerCase()))) {
    ctx.addIssue({ code: "custom", path: ["SWAP_RESET_APPROVAL_TOKENS"], message: "must be a subset of SWAP_TOKENS" });
  }
  if (Number(v.QUOTE_CACHE_MS) >= Number(v.QUOTE_TTL_MS)) {
    ctx.addIssue({ code: "custom", path: ["QUOTE_CACHE_MS"], message: "must be less than QUOTE_TTL_MS" });
  }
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
  /** Module C; undefined while SWAP_TOKENS is empty (swap routes then answer 503). */
  swap?: SwapConfig;
}

export interface SwapConfig {
  tokens: Address[];
  resetApprovalTokens: Address[];
  router: Address;
  spender: Address;
  maxSlippageBps: number;
  quoteTtlMs: number;
  quoteCacheMs: number;
  lifiApiUrl: string;
  /** Undefined when not set: LI.FI's quote endpoint works without a key, at a lower limit. */
  lifiApiKey?: string;
  lifiTimeoutMs: number;
  simRpcUrl: string;
}

export const CONFIG = Symbol("CONFIG");

/** Checksummed and without repeats, so "0xabc..,0xABC.." is one token. */
const addresses = (v: string) => [...new Set(tokenList(v).map((a) => getAddress(a)))];

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = checked.safeParse(env);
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
    swap: addresses(v.SWAP_TOKENS).length
      ? {
          tokens: addresses(v.SWAP_TOKENS),
          resetApprovalTokens: addresses(v.SWAP_RESET_APPROVAL_TOKENS),
          router: getAddress(v.SWAP_ROUTER),
          spender: getAddress(v.SWAP_SPENDER),
          maxSlippageBps: Number(v.SWAP_MAX_SLIPPAGE_BPS),
          quoteTtlMs: Number(v.QUOTE_TTL_MS),
          quoteCacheMs: Number(v.QUOTE_CACHE_MS),
          lifiApiUrl: v.LIFI_API_URL,
          lifiApiKey: v.LIFI_API_KEY || undefined,
          lifiTimeoutMs: Number(v.LIFI_TIMEOUT_MS),
          simRpcUrl: v.SIM_RPC_URL,
        }
      : undefined,
  };
}
