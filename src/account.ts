import { Controller, Get, Inject, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { Address, parseAbi } from "viem";

import { Account, AuthGuard } from "./auth";
import { Chain } from "./chain";
import { describe, within } from "./common";
import { CONFIG, Config } from "./config";
import { AppError } from "./errors";
import { ACCOUNT_LIMIT, RateLimit, RateLimitGuard } from "./rate-limit";

const BALANCE_OF = parseAbi(["function balanceOf(address owner) view returns (uint256)"]);

/**
 * GET /account/balances: the snapshot. A client reads it when it connects or reconnects, then listens on
 * /ws for changes. Socket messages can be missed (Pub/Sub keeps nothing, an instance restarts), so the
 * balance shown always comes from here, never from adding up socket messages.
 */
@Controller("account")
export class AccountController {
  constructor(
    private readonly chain: Chain,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  @Get("balances")
  @UseGuards(AuthGuard, RateLimitGuard) // in this order: the limit counts per address from the token
  @RateLimit(ACCOUNT_LIMIT)
  async balances(@Req() req: Request & { account?: Account }) {
    const owner = req.account!.address as Address;
    try {
      return await within(this.read(owner), 10_000, "balances");
    } catch (err) {
      console.error("balances:", describe(err));
      throw new AppError(503, "UNAVAILABLE", "Balances are temporarily unavailable, try again shortly");
    }
  }

  /** ETH and each watched token, all read at one block (returned), so the numbers belong together. */
  private async read(owner: Address) {
    const client = this.chain.client;
    const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
    const [native, tokens] = await Promise.all([
      client.getBalance({ address: owner, blockNumber }),
      Promise.all(
        this.config.watchTokens.map((token) =>
          client.readContract({ address: token, abi: BALANCE_OF, functionName: "balanceOf", args: [owner], blockNumber }),
        ),
      ),
    ]);
    return {
      address: owner,
      chainId: this.config.chainId,
      blockNumber: blockNumber.toString(),
      native: native.toString(),
      tokens: this.config.watchTokens.map((token, i) => ({ token, balance: tokens[i].toString() })),
    };
  }
}
