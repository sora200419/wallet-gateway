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
});

export interface Config {
  databaseUrl: string;
  redisUrl: string;
  rpcUrl: string;
  chainId: number;
  port: number;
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
  };
}
