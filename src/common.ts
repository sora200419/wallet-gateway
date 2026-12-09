const clean = (text: string) => text.split("\n")[0].replace(/\b\w+:\/\/\S+/g, "[url]").slice(0, 200);

/**
 * Only the name, code, first line and the node's one-line reason (viem's `details`): whole client
 * errors can carry URLs, headers and request bodies, so they are never logged or returned as they are.
 * Checked by shape, not `instanceof Error`, which fails for errors from another realm (Node core
 * errors seen inside Jest). An AggregateError (a dual-stack connect to `localhost`) has an empty
 * message, so its first inner error is added.
 */
export function describe(err: unknown, depth = 0): string {
  if (typeof err !== "object" || err === null || !("message" in err)) return "unknown error";
  const e = err as { name?: unknown; message?: unknown; code?: unknown; details?: unknown; errors?: unknown };
  const name = typeof e.name === "string" ? e.name : "Error";
  const code = typeof e.code === "string" || typeof e.code === "number" ? ` [${e.code}]` : "";
  const message = typeof e.message === "string" ? clean(e.message) : "";
  const reason = typeof e.details === "string" && e.details ? `(${clean(e.details)})` : "";
  const inner = Array.isArray(e.errors) && e.errors.length && depth < 2 ? `<- ${describe(e.errors[0], depth + 1)}` : "";
  return `${name}${code}: ${[message, reason, inner].filter(Boolean).join(" ")}`;
}

/** Rejects if `work` has not settled in time. The work itself is not cancelled. */
export async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Injected so tests can fix the time (SIWE expiry, JWT expiry, quote validity). */
export const CLOCK = Symbol("CLOCK");
export interface Clock {
  now(): Date;
}
export const systemClock: Clock = { now: () => new Date() };
