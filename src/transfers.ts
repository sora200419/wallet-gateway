import { Injectable, OnApplicationShutdown } from "@nestjs/common";
import Redis from "ioredis";
import { z } from "zod";

import { describe } from "./common";
import { RedisClient } from "./redis";

/** The Redis Pub/Sub channel the watcher publishes to and every gateway instance subscribes to. */
export const TRANSFERS_CHANNEL = "transfers";

/**
 * seen: the log is in a recent block that a re-org can still remove (show it as "pending").
 * confirmed: CONFIRMATIONS blocks sit on top of that block.
 * removed: that block is no longer on the chain (a re-org); the transfer may appear again in another block.
 */
export type TransferStatus = "seen" | "confirmed" | "removed";

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);

export const TransferEventSchema = z.object({
  type: z.literal("transfer"),
  status: z.enum(["seen", "confirmed", "removed"]),
  /**
   * The same transfer keeps its id when a re-org moves it to another block: chain, transaction, token and
   * which Transfer of that token inside the transaction it is (0, 1, ...). Not the log index, which
   * counts logs in the whole block and changes when the transaction lands in a different block.
   */
  id: z.string().min(1).max(200),
  chainId: z.number().int(),
  token: address,
  from: address,
  to: address,
  /** Base units as a decimal string: a uint256 does not fit in a JSON number. */
  value: z.string().regex(/^\d+$/),
  txHash: hash,
  blockNumber: z.string().regex(/^\d+$/),
  blockHash: hash,
});
export type TransferEvent = z.infer<typeof TransferEventSchema>;

/** How long "already published" marks are kept; a re-scan only ever goes back CONFIRMATIONS blocks. */
const SENT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Publish once: mark the (transfer, block, status) as sent and publish it, in one Lua script, which Redis
 * runs as one command. Two watchers that both believe they lead (the lock expired while one was slow) can
 * both try; only the first publishes. If the reply is lost the script either ran whole (mark and message)
 * or not at all, so retrying never sends a second copy and never marks a message that was not sent.
 */
const PUBLISH_ONCE = `
if redis.call('SET', KEYS[1], '1', 'NX', 'PX', ARGV[2]) then
  redis.call('PUBLISH', ARGV[3], ARGV[1])
  return 1
end
return 0
`;

/**
 * Redis Pub/Sub for transfer events. Publishing uses the shared connection; subscribing needs a
 * connection of its own, because a connection in subscribe mode can run no other command.
 * Pub/Sub keeps nothing: an instance that is down or reconnecting misses what was published meanwhile,
 * so a socket message is only a hint and clients read balances over REST after (re)connecting.
 */
@Injectable()
export class TransferBus implements OnApplicationShutdown {
  private readonly subscriber: Redis;
  private readonly listeners = new Set<(event: TransferEvent) => void>();
  private readonly resyncListeners = new Set<() => void>();
  private subscribedBefore = false;
  private lastError = "";

  constructor(private readonly redis: RedisClient) {
    // autoResubscribe off: we subscribe on every "ready" ourselves, the first connection included.
    this.subscriber = redis.redis.duplicate({ autoResubscribe: false });
    this.subscriber.on("error", (err) => {
      const text = describe(err);
      if (text !== this.lastError) console.error("redis subscriber:", text);
      this.lastError = text;
    });
    this.subscriber.on("message", (channel: string, text: string) => this.receive(channel, text));
    // After a disconnect Redis has forgotten our subscription; each new connection subscribes again.
    // Attached here, not in a lifecycle hook: the first "ready" can come while Nest is still starting.
    this.subscriber.on("ready", () => {
      this.lastError = "";
      this.subscriber
        .subscribe(TRANSFERS_CHANNEL)
        .then(() => this.subscribed())
        .catch((err) => console.error("redis subscribe:", describe(err)));
    });
  }

  onTransfer(listener: (event: TransferEvent) => void): void {
    this.listeners.add(listener);
  }

  /** Called after every successful subscription, the first included: events may have been missed before it (see `subscribed`). */
  onResync(listener: () => void): void {
    this.resyncListeners.add(listener);
  }

  /**
   * Until this subscription was in place, events published for this instance's sockets never reached it:
   * Pub/Sub keeps nothing. That is true after a lost connection, and also for the first subscription when
   * the instance started without Redis (sign-in on /ws needs none) or the first SUBSCRIBE failed. So every
   * successful subscription tells the signed-in sockets to resync (at start-up there are none yet), once
   * it is in place, so that what they read next already includes anything published after it.
   */
  private subscribed(): void {
    if (this.subscribedBefore) console.error("redis subscriber: subscribed again after a lost connection; telling clients to resync");
    this.subscribedBefore = true;
    for (const listener of this.resyncListeners) {
      try {
        listener();
      } catch (err) {
        console.error("transfers resync listener:", describe(err));
      }
    }
  }

  /** True if this call published it, false if it had been published before. Throws if Redis fails. */
  async publishOnce(event: TransferEvent): Promise<boolean> {
    const key = `transfer:sent:${event.id}:${event.blockHash}:${event.status}`;
    const result = await this.redis.redis.eval(PUBLISH_ONCE, 1, key, JSON.stringify(event), SENT_TTL_MS, TRANSFERS_CHANNEL);
    return result === 1;
  }

  private receive(channel: string, text: string): void {
    if (channel !== TRANSFERS_CHANNEL) return;
    let event: TransferEvent;
    try {
      event = TransferEventSchema.parse(JSON.parse(text));
    } catch {
      console.error("transfers: dropped a message that is not a transfer event");
      return;
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        console.error("transfers listener:", describe(err));
      }
    }
  }

  onApplicationShutdown(): void {
    this.subscriber.disconnect();
  }
}
