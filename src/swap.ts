import { Body, Controller, HttpCode, Inject, Param, Post, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { Address, encodeFunctionData, erc20Abi, getAddress, Hex, isAddress } from "viem";
import { z } from "zod";

import { Account, AuthGuard } from "./auth";
import { Chain } from "./chain";
import { CLOCK, Clock, describe, within } from "./common";
import { CONFIG, Config, SwapConfig } from "./config";
import { Database } from "./database";
import { AppError } from "./errors";
import { Lifi, QuoteParams } from "./lifi";
import { RateLimit, RateLimitGuard, SWAP_LIMIT } from "./rate-limit";
import { Simulator, UnsignedTx } from "./simulator";

type AuthedRequest = Request & { account?: Account };

const MAX_UINT256 = 2n ** 256n - 1n;
const anyAddress = z.string().refine((v) => isAddress(v, { strict: false }), "must be a 0x address");

const QuoteBody = z
  .object({
    chainId: z.number().int().positive(),
    fromToken: anyAddress,
    toToken: anyAddress,
    fromAmount: z
      .string()
      .regex(/^[1-9]\d{0,77}$/, "must be a positive integer in the token's smallest unit")
      // Zod runs this even when the regex failed, so it must not assume digits.
      .refine((v) => !/^\d+$/.test(v) || BigInt(v) <= MAX_UINT256, "too large"),
    slippageBps: z.number().int().min(1),
  })
  .strict();

/** The parts of LI.FI's quote (a "Step") that we use and check. Other fields are ignored. */
const amount = z.string().regex(/^\d{1,78}$/);
const LifiQuote = z.object({
  tool: z.string().max(100).optional(),
  action: z.object({
    fromChainId: z.number(),
    toChainId: z.number(),
    fromToken: z.object({ address: anyAddress }),
    toToken: z.object({ address: anyAddress }),
    fromAmount: amount,
    fromAddress: anyAddress.optional(),
    toAddress: anyAddress.optional(),
  }),
  estimate: z.object({ fromAmount: amount, toAmount: amount, toAmountMin: amount, approvalAddress: anyAddress }),
  transactionRequest: z.object({
    to: anyAddress,
    // At least a 4-byte function selector.
    data: z.string().regex(/^0x([0-9a-fA-F]{2}){4,}$/).max(200_000),
    value: z.string().regex(/^(0x[0-9a-fA-F]+|\d+)$/),
    chainId: z.number().optional(),
    from: anyAddress.optional(),
  }),
});

export interface CheckedQuote {
  toAmount: bigint;
  toAmountMin: bigint;
  data: Hex;
  tool?: string;
}

/** A quote that failed one of our checks; `reason` names the check. */
export class QuoteRejected extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "QuoteRejected";
  }
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
function reject(reason: string): never {
  throw new QuoteRejected(reason);
}

/**
 * Checks an aggregator's answer against what we asked for and against our config. The aggregator is a third
 * party: if it is compromised (or its DNS is), its answer is the attacker's. So the router (`to`) and the
 * approval spender must equal the addresses pinned in config; the chain, tokens, amount, sender and
 * recipient must be ours; the transaction may not carry ETH; and the minimum output may not be looser than
 * the slippage the user asked for. What the calldata really does is not readable here: the simulation checks it.
 */
export function checkQuote(raw: unknown, p: QuoteParams, swap: SwapConfig): CheckedQuote {
  const parsed = LifiQuote.safeParse(raw);
  if (!parsed.success) reject("malformed_response");
  const { action, estimate, transactionRequest: tx } = parsed.data;
  if (action.fromChainId !== p.chainId) reject("wrong_chain");
  if (action.toChainId !== p.chainId) reject("wrong_chain");
  if (tx.chainId !== undefined && tx.chainId !== p.chainId) reject("wrong_chain");
  if (!same(action.fromToken.address, p.fromToken)) reject("wrong_from_token");
  if (!same(action.toToken.address, p.toToken)) reject("wrong_to_token");
  if (BigInt(action.fromAmount) !== p.fromAmount) reject("wrong_from_amount");
  if (BigInt(estimate.fromAmount) !== p.fromAmount) reject("wrong_from_amount");
  if (action.fromAddress !== undefined && !same(action.fromAddress, p.owner)) reject("wrong_sender");
  if (tx.from !== undefined && !same(tx.from, p.owner)) reject("wrong_sender");
  if (action.toAddress !== undefined && !same(action.toAddress, p.owner)) reject("wrong_recipient");
  if (!same(estimate.approvalAddress, swap.spender)) reject("unexpected_spender");
  if (!same(tx.to, swap.router)) reject("unexpected_router");
  if (BigInt(tx.value) !== 0n) reject("unexpected_value");
  const toAmount = BigInt(estimate.toAmount);
  const toAmountMin = BigInt(estimate.toAmountMin);
  if (toAmountMin === 0n || toAmountMin > toAmount) reject("bad_minimum");
  // toAmountMin >= toAmount * (1 - slippage), in integers.
  if (toAmountMin * 10_000n < toAmount * BigInt(10_000 - p.slippageBps)) reject("minimum_below_slippage");
  return { toAmount, toAmountMin, data: tx.data as Hex, tool: parsed.data.tool };
}

/**
 * The approvals a swap needs, for exactly `amount`, never unlimited: an unlimited approval left behind can
 * be drained later through any bug in the spender (LI.FI, July 2024). None if the current allowance covers
 * it. A token that only changes an allowance from zero (USDT) first gets an approve to 0.
 */
export function approvals(owner: Address, token: Address, spender: Address, current: bigint, amount: bigint, resetFirst: boolean): UnsignedTx[] {
  if (current >= amount) return [];
  const approve = (value: bigint): UnsignedTx => ({
    from: owner,
    to: token,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, value] }),
  });
  return resetFirst && current > 0n ? [approve(0n), approve(amount)] : [approve(amount)];
}

interface Fetched {
  quote: CheckedQuote;
  /** When it was asked for; its validity counts from here, also when it is served again from the cache. */
  fetchedAt: number;
}

interface QuoteRow {
  from_token: string;
  to_token: string;
  from_amount: string;
  to_amount_min: string;
  tx_data: Hex;
  valid_until: Date;
}

const CACHE_ENTRIES = 1_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bad = (message: string) => new AppError(400, "BAD_REQUEST", message);
const unavailable = () => new AppError(503, "UNAVAILABLE", "Swaps are temporarily unavailable, try again shortly");

/**
 * Same-chain swaps, in two steps, both with a JWT and the per-address swap limit:
 * 1. POST /swap/quotes: checks the request (allowlisted chain and tokens, slippage cap), gets a quote from
 *    LI.FI (or the cache), checks it (checkQuote), stores it and returns it with `validUntil`.
 * 2. POST /swap/quotes/:id/transactions: for the owner's unexpired quote, reads the allowance, builds the
 *    exact-amount approvals and the swap, simulates them, and returns them unsigned. The gateway never signs.
 */
@Controller("swap")
export class SwapController {
  private readonly cache = new Map<string, Fetched>();
  /** Requests waiting for the same LI.FI answer share it: one call for identical requests at once. */
  private readonly inflight = new Map<string, Promise<Fetched>>();

  constructor(
    @Inject(CONFIG) private readonly config: Config,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly lifi: Lifi,
    private readonly simulator: Simulator,
    private readonly chain: Chain,
    private readonly db: Database,
  ) {}

  @Post("quotes")
  @UseGuards(AuthGuard, RateLimitGuard) // in this order: the limit counts per address from the token
  @RateLimit(SWAP_LIMIT)
  async quote(@Req() req: AuthedRequest, @Body() body: unknown) {
    const swap = this.swapConfig();
    const params = this.parse(body, swap, getAddress(req.account!.address));
    const { quote, fetchedAt } = await this.fetchChecked(params, swap);
    const validUntil = new Date(fetchedAt + swap.quoteTtlMs);
    let id: string;
    try {
      const rows = await this.db.query<{ public_id: string }>(
        `INSERT INTO swap_quote (address, chain_id, from_token, to_token, from_amount, to_amount, to_amount_min,
           slippage_bps, tx_data, tool, valid_until)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING public_id`,
        [
          params.owner,
          params.chainId,
          params.fromToken,
          params.toToken,
          params.fromAmount.toString(),
          quote.toAmount.toString(),
          quote.toAmountMin.toString(),
          params.slippageBps,
          quote.data,
          quote.tool ?? null,
          validUntil,
        ],
      );
      id = rows[0].public_id;
    } catch (err) {
      console.error("swap quote store:", describe(err));
      throw unavailable();
    }
    return {
      id,
      chainId: params.chainId,
      fromToken: params.fromToken,
      toToken: params.toToken,
      fromAmount: params.fromAmount.toString(),
      toAmount: quote.toAmount.toString(),
      toAmountMin: quote.toAmountMin.toString(),
      slippageBps: params.slippageBps,
      tool: quote.tool ?? null,
      validUntil: validUntil.toISOString(),
    };
  }

  @Post("quotes/:id/transactions")
  @HttpCode(200)
  @UseGuards(AuthGuard, RateLimitGuard)
  @RateLimit(SWAP_LIMIT)
  async transactions(@Req() req: AuthedRequest, @Param("id") id: string) {
    const swap = this.swapConfig();
    const owner = getAddress(req.account!.address);
    // Another account's quote is "not found", the same as one that does not exist.
    const notFound = new AppError(404, "NOT_FOUND", "Quote not found");
    if (!UUID.test(id)) throw notFound;
    let rows: QuoteRow[];
    try {
      rows = await this.db.query<QuoteRow>(
        `SELECT from_token, to_token, from_amount, to_amount_min, tx_data, valid_until FROM swap_quote
         WHERE public_id = $1 AND address = $2 AND chain_id = $3`,
        // The owner is the address and chain id in the JWT, as stored when the quote was made.
        [id, owner, req.account!.chainId],
      );
    } catch (err) {
      console.error("swap quote load:", describe(err));
      throw unavailable();
    }
    const row = rows[0];
    if (!row) throw notFound;
    const expired = () => this.clock.now().getTime() >= row.valid_until.getTime();
    const quoteExpired = () => new AppError(410, "QUOTE_EXPIRED", "This quote has expired; ask for a new one");
    if (expired()) throw quoteExpired();

    const fromToken = getAddress(row.from_token);
    const fromAmount = BigInt(row.from_amount);
    let allowance: bigint;
    try {
      const read = this.chain.client.readContract({
        address: fromToken,
        abi: erc20Abi,
        functionName: "allowance",
        args: [owner, swap.spender],
      });
      allowance = await within(read, 10_000, "allowance");
    } catch (err) {
      console.error("swap allowance:", describe(err));
      throw unavailable();
    }
    const transactions: UnsignedTx[] = [
      ...approvals(owner, fromToken, swap.spender, allowance, fromAmount, swap.resetApprovalTokens.includes(fromToken)),
      // The router address from config, never from the aggregator's answer (checkQuote also required them equal).
      { from: owner, to: swap.router, data: row.tx_data },
    ];

    let result;
    try {
      const run = this.simulator.run({
        owner,
        transactions,
        fromToken,
        toToken: getAddress(row.to_token),
        fromAmount,
        toAmountMin: BigInt(row.to_amount_min),
      });
      result = await within(run, 30_000, "simulation");
    } catch (err) {
      console.error("swap simulation:", describe(err));
      throw unavailable();
    }
    if (!result.ok) {
      // Logged: a quote that passed checkQuote but fails here may come from a compromised aggregator.
      console.error(`swap simulation refused quote ${id}: ${result.reason}`);
      throw new AppError(422, "SIMULATION_FAILED", `Simulation refused this swap: ${result.reason}`);
    }
    // Checked again: the simulation may wait in the queue and run for up to 30 s, and the swap calldata has
    // no on-chain deadline, so a quote that expired meanwhile is not handed out to be signed.
    if (expired()) throw quoteExpired();
    return {
      quoteId: id,
      validUntil: row.valid_until.toISOString(),
      // Unsigned: no nonce, no fees, no signature. The wallet fills those in and the user signs.
      transactions: transactions.map((tx) => ({ ...tx, value: "0", chainId: this.config.chainId })),
      simulation: { blockNumber: result.blockNumber.toString(), paid: result.paid.toString(), received: result.received.toString() },
    };
  }

  private swapConfig(): SwapConfig {
    if (!this.config.swap) throw new AppError(503, "UNAVAILABLE", "Swaps are not configured on this server");
    return this.config.swap;
  }

  private parse(body: unknown, swap: SwapConfig, owner: Address): QuoteParams {
    const parsed = QuoteBody.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw bad(`${issue.path.join(".") || "body"}: ${issue.message}`);
    }
    const b = parsed.data;
    if (b.chainId !== this.config.chainId) throw bad("chainId: this chain is not supported");
    const fromToken = getAddress(b.fromToken);
    const toToken = getAddress(b.toToken);
    if (!swap.tokens.includes(fromToken)) throw bad("fromToken: not an allowed token");
    if (!swap.tokens.includes(toToken)) throw bad("toToken: not an allowed token");
    if (fromToken === toToken) throw bad("toToken: must differ from fromToken");
    if (b.slippageBps > swap.maxSlippageBps) throw bad(`slippageBps: at most ${swap.maxSlippageBps}`);
    return { chainId: b.chainId, fromToken, toToken, fromAmount: BigInt(b.fromAmount), owner, slippageBps: b.slippageBps };
  }

  /**
   * A checked quote from the cache if one for the same request is younger than QUOTE_CACHE_MS, else from
   * LI.FI. Only checked quotes are cached; errors and rejections are not. Per instance, in memory.
   */
  private async fetchChecked(p: QuoteParams, swap: SwapConfig): Promise<Fetched> {
    const key = [p.chainId, p.fromToken, p.toToken, p.fromAmount, p.owner, p.slippageBps].join(":");
    const hit = this.cache.get(key);
    if (hit && this.clock.now().getTime() - hit.fetchedAt < swap.quoteCacheMs) return hit;
    const pending = this.inflight.get(key);
    if (pending) return pending;

    const work = (async (): Promise<Fetched> => {
      const fetchedAt = this.clock.now().getTime();
      const raw = await this.lifi.quote(p);
      let quote: CheckedQuote;
      try {
        quote = checkQuote(raw, p, swap);
      } catch (err) {
        if (!(err instanceof QuoteRejected)) throw err;
        // Logged: a quote that fails these checks may mean the aggregator (or the path to it) is compromised.
        console.error(`lifi quote rejected: ${err.reason}`);
        throw new AppError(502, "QUOTE_REJECTED", `The aggregator's quote failed our checks (${err.reason})`);
      }
      const entry = { quote, fetchedAt };
      this.cache.delete(key);
      if (this.cache.size >= CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(key, entry);
      return entry;
    })();
    this.inflight.set(key, work);
    try {
      return await work;
    } finally {
      if (this.inflight.get(key) === work) this.inflight.delete(key);
    }
  }
}
