import { Inject, Injectable, OnApplicationShutdown, OnModuleInit } from "@nestjs/common";
import Redis from "ioredis";

import { describe } from "./common";
import { CONFIG, Config } from "./config";

/**
 * One shared Redis connection: nonces, rate-limit counters and pub/sub (later slices).
 * Nothing here is the record of anything; losing Redis costs convenience, not data.
 */
@Injectable()
export class RedisClient implements OnModuleInit, OnApplicationShutdown {
  readonly redis: Redis;
  private lastError = "";

  constructor(@Inject(CONFIG) config: Config) {
    this.redis = new Redis(config.redisUrl, {
      connectTimeout: 5_000,
      // While disconnected, commands fail at once instead of waiting in a queue: a request
      // must not hang because Redis is down.
      enableOfflineQueue: false,
      // A connection can stay "open" while Redis no longer answers (half-open TCP is noticed only
      // after the OS keepalive, hours later). Every command fails after 2 s instead of waiting.
      commandTimeout: 2_000,
      maxRetriesPerRequest: 1,
      retryStrategy: (attempt) => Math.min(attempt * 200, 2_000),
      // On disconnect ioredis ends the socket and waits this long for its "close" before destroying it.
      // When Redis was unreachable, that socket closed long before, so the wait always runs in full
      // and delays exit (default 2 s). 500 ms is plenty for a live socket to close.
      disconnectTimeout: 500,
    });
    this.redis.on("error", (err) => {
      // ioredis reports every reconnect attempt; log each different error once.
      const text = describe(err);
      if (text !== this.lastError) console.error("redis:", text);
      this.lastError = text;
    });
    this.redis.on("ready", () => (this.lastError = ""));
  }

  /**
   * Waits up to 3 s for the first connection, but starts without Redis rather than not at all.
   * Also stops waiting when the client ends: if another module fails to start, the app is closed
   * while Redis may still be connecting, and a pending timer would keep the process alive.
   */
  async onModuleInit(): Promise<void> {
    if (this.redis.status === "ready") return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.redis.off("ready", done);
        this.redis.off("end", done);
        resolve();
      };
      const timer = setTimeout(done, 3_000);
      this.redis.once("ready", done);
      this.redis.once("end", done);
    });
  }

  onApplicationShutdown(): void {
    this.redis.disconnect();
  }
}
