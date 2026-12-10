import { Inject, Injectable } from "@nestjs/common";
import { createHmac, timingSafeEqual } from "node:crypto";
import { isAddress } from "viem";

import { CLOCK, Clock } from "./common";
import { CONFIG, Config } from "./config";

export const JWT_ISSUER = "wallet-gateway";
export const JWT_AUDIENCE = "wallet-app";
/** Short on purpose: a JWT cannot be revoked, so this is how long a stolen one stays useful. */
export const JWT_TTL_SECONDS = 15 * 60;

/** What the token says. Not secret: anyone holding the token can decode it, so no email or key here. */
export interface Claims {
  sub: string; // the checksummed address that signed in
  chainId: number;
  iat: number; // issued at, seconds
  exp: number; // expires at, seconds
  iss: string;
  aud: string;
}

const b64 = (text: string) => Buffer.from(text).toString("base64url");
const HEADER = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
const hmac = (secret: string, input: string) => createHmac("sha256", secret).update(input).digest();

/** header.payload.signature, each part base64url; the signature is HMAC-SHA256 over "header.payload". */
export function signJwt(claims: Claims, secret: string): string {
  const payload = b64(JSON.stringify(claims));
  return `${HEADER}.${payload}.${hmac(secret, `${HEADER}.${payload}`).toString("base64url")}`;
}

/**
 * The claims if the token is ours and still valid, otherwise undefined.
 * The algorithm is pinned: we never let the token's header choose it (the `alg: none` and key-confusion
 * attacks rely on that), we always compute HS256 and refuse any header that says otherwise.
 */
export function verifyJwt(token: string, secret: string, nowSeconds: number): Claims | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  const [header, payload, signature] = parts;
  try {
    const h = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
    if (h?.alg !== "HS256") return undefined;
    const expected = hmac(secret, `${header}.${payload}`);
    const given = Buffer.from(signature, "base64url");
    // timingSafeEqual: comparing byte by byte and stopping at the first difference would leak, through
    // the response time, how many leading bytes of a forged signature were right.
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
    const c = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<Claims>;
    if (c.iss !== JWT_ISSUER || c.aud !== JWT_AUDIENCE) return undefined;
    if (typeof c.exp !== "number" || nowSeconds >= c.exp) return undefined;
    if (typeof c.iat !== "number" || typeof c.chainId !== "number") return undefined;
    if (typeof c.sub !== "string" || !isAddress(c.sub)) return undefined;
    return c as Claims;
  } catch {
    return undefined; // not base64url JSON: not a token we issued
  }
}

/** Issues and checks access tokens with the secret from config and the injected clock. */
@Injectable()
export class Jwt {
  constructor(
    @Inject(CONFIG) private readonly config: Config,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  issue(address: string, chainId: number): { token: string; expiresAt: Date } {
    const iat = Math.floor(this.clock.now().getTime() / 1000);
    const exp = iat + JWT_TTL_SECONDS;
    const claims: Claims = { sub: address, chainId, iat, exp, iss: JWT_ISSUER, aud: JWT_AUDIENCE };
    return { token: signJwt(claims, this.config.jwtSecret), expiresAt: new Date(exp * 1000) };
  }

  verify(token: string): Claims | undefined {
    return verifyJwt(token, this.config.jwtSecret, Math.floor(this.clock.now().getTime() / 1000));
  }
}
