import { Controller, Get, Inject, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";

import { Chain } from "./chain";
import { describe, within } from "./common";
import { CONFIG, Config } from "./config";
import { Database } from "./database";
import { HEALTH_LIMIT, RateLimit, RateLimitGuard } from "./rate-limit";
import { RedisClient } from "./redis";

const CHECK_TIMEOUT_MS = 2_000;

type Status = "ok" | "down" | "wrong_chain";

/**
 * GET /health: 200 when PostgreSQL, Redis and the RPC all answer in time (and the RPC is on CHAIN_ID),
 * otherwise 503 with which one failed. The reasons go to the log, not the response.
 */
@Controller("health")
export class HealthController {
  constructor(
    private readonly db: Database,
    private readonly redis: RedisClient,
    private readonly chain: Chain,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  @Get()
  // Public and it touches all three dependencies, so it is limited per IP too; fail open, because
  // with Redis down it must still answer and say so.
  @UseGuards(RateLimitGuard)
  @RateLimit(HEALTH_LIMIT)
  async health(@Res({ passthrough: true }) res: Response) {
    const [postgres, redis, chain] = await Promise.all([
      this.check("postgres", async () => {
        await this.db.query("SELECT 1");
        return "ok";
      }),
      this.check("redis", async () => {
        await this.redis.redis.ping();
        return "ok";
      }),
      this.check("chain", async () => ((await this.chain.client.getChainId()) === this.config.chainId ? "ok" : "wrong_chain")),
    ]);
    const checks = { postgres, redis, chain };
    const ok = Object.values(checks).every((s) => s === "ok");
    res.status(ok ? 200 : 503);
    return { status: ok ? "ok" : "degraded", checks };
  }

  private async check(name: string, work: () => Promise<Status>): Promise<Status> {
    try {
      return await within(work(), CHECK_TIMEOUT_MS, `${name} health check`);
    } catch (err) {
      console.error(`health ${name}:`, describe(err));
      return "down";
    }
  }
}
