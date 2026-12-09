import { DynamicModule, Module, OnApplicationShutdown } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";

import { Chain } from "./chain";
import { CLOCK, systemClock } from "./common";
import { CONFIG, Config } from "./config";
import { Database } from "./database";
import { ErrorFilter } from "./errors";
import { HealthController } from "./health";
import { RedisClient } from "./redis";

/** The root module. Built from a config object so tests can pass their own. */
@Module({})
export class AppModule implements OnApplicationShutdown {
  /**
   * Nest runs the providers' shutdown hooks (PostgreSQL pool, Redis) before the module's own,
   * so this line in the log shows that a shutdown finished cleaning up.
   */
  onApplicationShutdown(signal?: string): void {
    if (signal) console.log(`shutdown complete (${signal})`);
  }

  static forConfig(config: Config): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController],
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: CLOCK, useValue: systemClock },
        // Registered here rather than in main.ts so that tests get the same error format.
        { provide: APP_FILTER, useClass: ErrorFilter },
        Database,
        RedisClient,
        Chain,
      ],
    };
  }
}
