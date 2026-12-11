import { Body, CanActivate, Controller, ExecutionContext, Get, HttpCode, Inject, Injectable, Post, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { randomBytes } from "node:crypto";
import { getAddress, hashMessage, Hex } from "viem";
import { parseSiweMessage } from "viem/siwe";
import { z } from "zod";

import { Audit } from "./audit";
import { Chain } from "./chain";
import { CLOCK, Clock, describe, within } from "./common";
import { CONFIG, Config } from "./config";
import { AppError } from "./errors";
import { Jwt } from "./jwt";
import { ACCOUNT_LIMIT, AUTH_LIMIT, RateLimit, RateLimitGuard } from "./rate-limit";
import { RedisClient } from "./redis";

/** The signed-in account, taken from the verified JWT (never from the request body). */
export interface Account {
  address: string;
  chainId: number;
}
type AuthedRequest = Request & { account?: Account };

/** A nonce lives 5 minutes, which also bounds how old a signed message can be. */
export const NONCE_TTL_SECONDS = 300;
const nonceKey = (nonce: string) => `siwe:nonce:${nonce}`;

const VerifyBody = z.object({
  message: z.string().min(1).max(4_000),
  // 65 bytes for an ordinary wallet; smart-contract wallets can send longer signatures.
  signature: z.string().regex(/^0x([0-9a-fA-F]{2})+$/).max(4_000),
});

type Check = { ok: true; address: string; chainId: number } | { ok: false; reason: string; address?: string; chainId?: number };

/** Turns a Redis or RPC failure into a 503: the client may retry, and nothing internal is shown. */
const unavailable = (what: string) => (err: unknown) => {
  console.error(`${what}:`, describe(err));
  throw new AppError(503, "UNAVAILABLE", "Sign-in is temporarily unavailable, try again shortly");
};

/** Requires `Authorization: Bearer <JWT>`; puts the account from the token on the request. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly jwt: Jwt) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
    const claims = match ? this.jwt.verify(match[1]) : undefined;
    if (!claims) throw new AppError(401, "UNAUTHORIZED", "Missing, invalid or expired token");
    req.account = { address: claims.sub, chainId: claims.chainId };
    return true;
  }
}

/**
 * Sign-In with Ethereum (EIP-4361):
 * 1. GET /auth/nonce: a random one-time nonce, kept in Redis for 5 minutes.
 * 2. The wallet signs a SIWE message containing our domain, the chain id and that nonce.
 * 3. POST /auth/verify: every field is checked, the signature is checked, the nonce is consumed
 *    (once only), and a short-lived JWT is returned.
 * Audit: a success and a refusal by a check are written to audit_log. Not written: a malformed body (400),
 * a rate-limited request (429), an attempt Redis or the RPC could not serve (503), and a refusal whose
 * audit write failed (still answered 401; the failure is logged). A success whose write fails gets no token.
 */
@Controller("auth")
export class AuthController {
  constructor(
    private readonly redis: RedisClient,
    private readonly chain: Chain,
    private readonly jwt: Jwt,
    private readonly audit: Audit,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Get("nonce")
  @UseGuards(RateLimitGuard)
  @RateLimit(AUTH_LIMIT)
  async nonce() {
    const nonce = randomBytes(16).toString("hex"); // 128 random bits; SIWE needs 8+ alphanumerics
    await this.redis.redis.set(nonceKey(nonce), "1", "EX", NONCE_TTL_SECONDS).catch(unavailable("nonce store"));
    return { nonce };
  }

  @Post("verify")
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @RateLimit(AUTH_LIMIT)
  async verify(@Body() body: unknown, @Req() req: Request) {
    const input = VerifyBody.safeParse(body);
    if (!input.success) throw new AppError(400, "BAD_REQUEST", "Expected { message, signature }");
    const ip = req.ip ?? req.socket.remoteAddress;

    const check = await this.check(input.data.message, input.data.signature as Hex);
    if (!check.ok) {
      // A refusal is still answered as a refusal if the audit write fails; the failure is logged.
      await this.audit
        .record({ action: "sign_in", result: "refused", reason: check.reason, address: check.address, chainId: check.chainId, ip })
        .catch((err) => console.error("audit write (refused sign-in):", describe(err)));
      throw new AppError(401, "UNAUTHORIZED", "Sign-in refused");
    }
    // No token without an audit row: if this write fails, the request fails (500) and the user signs in again.
    await this.audit.record({ action: "sign_in", result: "ok", address: check.address, chainId: check.chainId, ip });
    const { token, expiresAt } = this.jwt.issue(check.address, check.chainId);
    return { token, expiresAt: expiresAt.toISOString(), address: check.address };
  }

  @Get("me")
  @UseGuards(AuthGuard, RateLimitGuard) // in this order: the limit counts per address from the token
  @RateLimit(ACCOUNT_LIMIT)
  me(@Req() req: AuthedRequest): Account {
    return req.account!;
  }

  /**
   * Cheap checks first, then whether we issued the nonce, then the signature, and the nonce is consumed
   * last: a request that fails any check does not use up the nonce. The nonce is consumed with GETDEL, one
   * Redis command, so two requests carrying the same signature cannot both find it (GET then DEL would let
   * both read it before either deletes it).
   */
  private async check(message: string, signature: Hex): Promise<Check> {
    const siwe = parseSiweMessage(message); // {} when the text is not a SIWE message
    if (!siwe.address || !siwe.domain || !siwe.uri || !siwe.nonce || siwe.chainId === undefined || siwe.version !== "1") {
      return { ok: false, reason: "malformed" };
    }
    const address = getAddress(siwe.address);
    const refuse = (reason: string): Check => ({ ok: false, reason, address, chainId: siwe.chainId });

    // Binds the signature to our site: a message signed for another domain (a phishing site) is useless here.
    if (siwe.domain !== this.config.siweDomain || hostOf(siwe.uri) !== this.config.siweDomain) return refuse("wrong_domain");
    if (siwe.chainId !== this.config.chainId) return refuse("wrong_chain");
    const now = this.clock.now();
    // Written as "not valid" so that an unparseable date (NaN, every comparison false) is refused too.
    if (siwe.expirationTime && !(now < siwe.expirationTime)) return refuse("expired");
    if (siwe.notBefore && !(now >= siwe.notBefore)) return refuse("not_yet_valid");

    // Before the signature: a signature that does not recover locally makes viem ask the chain (an eth_call,
    // with calldata the sender chooses, for ERC-6492), so a nonce we never issued or that is used up does not
    // get that far. EXISTS does not use the nonce up; GETDEL below still decides, once, who gets it. A bad
    // signature with a nonce we did issue still reaches the chain, and keeps the nonce (a refused attempt
    // does not use it up), so one nonce can be tried again: only the per-IP sign-in limit bounds that.
    const issued = await this.redis.redis.exists(nonceKey(siwe.nonce)).catch(unavailable("nonce check"));
    if (issued === 0) return refuse("nonce_unknown_or_used");

    // mode "eoa": recover the signer locally first (an ordinary wallet; no RPC call). Only if that does
    // not match does viem ask the chain (ERC-1271 / ERC-6492, for smart-contract wallets).
    const valid = await within(
      this.chain.client.verifyHash({ address, hash: hashMessage(message), signature, mode: "eoa" }),
      12_000,
      "signature check",
    ).catch(unavailable("signature check"));
    if (!valid) return refuse("bad_signature");

    const consumed = await this.redis.redis.getdel(nonceKey(siwe.nonce)).catch(unavailable("nonce consume"));
    if (consumed === null) return refuse("nonce_unknown_or_used");
    return { ok: true, address, chainId: siwe.chainId };
  }
}

function hostOf(uri: string): string {
  try {
    return new URL(uri).host;
  } catch {
    return "";
  }
}
