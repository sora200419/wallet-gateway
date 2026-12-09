import { Inject, Injectable } from "@nestjs/common";
import { createPublicClient, http, PublicClient } from "viem";

import { CONFIG, Config } from "./config";

/** Read-only access to the chain. The gateway holds no private key and never signs. */
@Injectable()
export class Chain {
  readonly client: PublicClient;

  constructor(@Inject(CONFIG) config: Config) {
    this.client = createPublicClient({
      transport: http(config.rpcUrl, { timeout: 5_000, retryCount: 1 }),
      cacheTime: 0,
    });
  }
}
