import { DynamicModule, Inject, Module, OnApplicationShutdown, OnModuleInit } from "@nestjs/common";
import { APP_FILTER, HttpAdapterHost } from "@nestjs/core";

import { AccountController } from "./account";
import { Audit } from "./audit";
import { AuthController, AuthGuard } from "./auth";
import { Chain } from "./chain";
import { CLOCK, systemClock } from "./common";
import { CONFIG, Config } from "./config";
import { Database } from "./database";
import { ErrorFilter } from "./errors";
import { HealthController } from "./health";
import { Jwt } from "./jwt";
import { Lifi } from "./lifi";
import { RateLimitGuard } from "./rate-limit";
import { RedisClient } from "./redis";
import { Simulator } from "./simulator";
import { SwapController } from "./swap";
import { TransferBus } from "./transfers";
import { CHAIN_READER, TransferWatcher, viemReader } from "./watcher";
import { WsGateway } from "./ws";

/** The root module. Built from a config object so tests can pass their own. */
@Module({})
export class AppModule implements OnModuleInit, OnApplicationShutdown {
  constructor(
    private readonly adapterHost: HttpAdapterHost,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /**
   * Express's "trust proxy": how many proxy hops of X-Forwarded-For to believe when working out req.ip
   * (rate limits and the audit log use it). Set here so the server and the tests get the same setting.
   */
  onModuleInit(): void {
    this.adapterHost.httpAdapter?.getInstance().set("trust proxy", this.config.trustProxyHops);
  }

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
      controllers: [HealthController, AuthController, AccountController, SwapController],
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: CLOCK, useValue: systemClock },
        // Registered here rather than in main.ts so that tests get the same error format.
        { provide: APP_FILTER, useClass: ErrorFilter },
        Database,
        RedisClient,
        Chain,
        Jwt,
        Audit,
        AuthGuard,
        RateLimitGuard,
        // Module B: realtime transfers. Every instance forwards; one at a time (the lock holder) watches.
        { provide: CHAIN_READER, useFactory: viemReader, inject: [Chain] },
        TransferBus,
        TransferWatcher,
        WsGateway,
        // Module C: swap quotes (LI.FI) and their simulation. Idle unless SWAP_TOKENS is set.
        Lifi,
        Simulator,
      ],
    };
  }
}
