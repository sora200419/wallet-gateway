import { BeforeApplicationShutdown, Inject, Injectable, OnApplicationBootstrap } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { Address, getAddress, Hex, parseAbiItem } from "viem";

import { Chain } from "./chain";
import { describe, within } from "./common";
import { CONFIG, Config } from "./config";
import { RedisClient } from "./redis";
import { TransferBus, TransferEvent, TransferEventSchema, TransferStatus } from "./transfers";

export const TRANSFER_EVENT = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

export const LEADER_KEY = "watcher:leader";
export const CURSOR_KEY = "watcher:cursor"; // the last block scanned: {"number","hash"}
export const PENDING_KEY = "watcher:pending"; // seen, waiting for confirmations: field "<id>|<blockHash>"
/** The leader renews every round (WATCHER_POLL_MS, at most 5 s); a crashed leader is replaced within 15 s. */
export const LEADER_TTL_MS = 15_000;
/** The most blocks one getLogs asks for; many RPC providers refuse wider ranges. A long gap is caught up in steps. */
export const MAX_BLOCK_RANGE = 1_000n;

export interface TransferLog {
  token: Address;
  from: Address;
  to: Address;
  value: bigint;
  txHash: Hex;
  logIndex: number;
  blockNumber: bigint;
  blockHash: Hex;
}

/** The three chain reads the watcher needs. An interface so tests can play a chain that re-orgs or misbehaves. */
export interface ChainReader {
  blockNumber(): Promise<bigint>;
  /** The hash of block n on the node's chain, or undefined when the node does not have that block. */
  blockHash(n: bigint): Promise<Hex | undefined>;
  transferLogs(tokens: Address[], fromBlock: bigint, toBlock: bigint): Promise<TransferLog[]>;
}
export const CHAIN_READER = Symbol("CHAIN_READER");

/** The real ChainReader: viem over the RPC (timeouts and one retry set in src/chain.ts). */
export function viemReader(chain: Chain): ChainReader {
  const client = chain.client;
  return {
    blockNumber: () => client.getBlockNumber({ cacheTime: 0 }),
    async blockHash(n) {
      try {
        return (await client.getBlock({ blockNumber: n })).hash ?? undefined;
      } catch (err) {
        // By name, not instanceof (see describe() in common.ts). Any other failure is an error, not "absent".
        if ((err as { name?: unknown }).name === "BlockNotFoundError") return undefined;
        throw err;
      }
    },
    async transferLogs(tokens, fromBlock, toBlock) {
      // strict: logs whose topics do not decode as this event (another contract's "Transfer") are left out.
      const logs = await client.getLogs({ address: tokens, event: TRANSFER_EVENT, fromBlock, toBlock, strict: true });
      return logs
        .filter((l) => !l.removed && l.blockHash && l.transactionHash && l.logIndex !== null && l.blockNumber !== null)
        .map((l) => ({
          token: getAddress(l.address),
          from: l.args.from,
          to: l.args.to,
          value: l.args.value,
          txHash: l.transactionHash!,
          logIndex: l.logIndex!,
          blockNumber: l.blockNumber!,
          blockHash: l.blockHash!,
        }));
    },
  };
}

/**
 * Keep or take the lock in one script (atomic): renew it if we hold it, take it if nobody does.
 * Renewing only when the value is our own id means an instance whose lock expired and was taken by
 * another cannot extend the other's lock and carry on as a second leader.
 */
const HOLD = `
local holder = redis.call('GET', KEYS[1])
if holder == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
if not holder then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return 1
end
return 0
`;
/** Delete the lock only if it is still ours (it may have expired and been taken). */
const RELEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

interface Cursor {
  number: bigint;
  hash: Hex;
}

/**
 * Follows ERC-20 Transfer logs of WATCH_TOKENS and publishes them: "seen" when found, then "confirmed"
 * once CONFIRMATIONS blocks sit on top, or "removed" if a re-org replaced the block.
 * Every gateway instance runs one, but only the holder of a Redis lock (SET-if-absent with an expiry,
 * renewed each round) follows the chain. A lock can expire while its holder is still working (a slow
 * RPC, a long pause), so two instances can briefly both act as leader: publishOnce makes each message
 * go out once anyway. The lock saves work; it is not what stops duplicates.
 * State lives in Redis (cursor, pending). If Redis loses it, the watcher starts again from the current
 * block: transfers in between get no message, which is fine because clients read balances over REST.
 */
@Injectable()
export class TransferWatcher implements OnApplicationBootstrap, BeforeApplicationShutdown {
  readonly id = randomUUID();
  private leader = false;
  private timer?: NodeJS.Timeout;
  private round?: Promise<void>;

  constructor(
    private readonly redis: RedisClient,
    @Inject(CHAIN_READER) private readonly chain: ChainReader,
    private readonly bus: TransferBus,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.watchTokens.length === 0) return; // nothing to watch: this instance only forwards
    this.timer = setInterval(() => void this.tick(), this.config.watcherPollMs);
    void this.tick();
  }

  get isLeader(): boolean {
    return this.leader;
  }

  /** One round: keep or take the lock, then follow the chain if we lead. Never throws. A round still running is joined, not overlapped. */
  tick(): Promise<void> {
    this.round ??= this.run().finally(() => (this.round = undefined));
    return this.round;
  }

  private async run(): Promise<void> {
    try {
      this.setLeader((await this.redis.redis.eval(HOLD, 1, LEADER_KEY, this.id, LEADER_TTL_MS)) === 1);
    } catch (err) {
      // Without Redis we cannot tell whether another instance leads, and could not publish anyway.
      console.error("watcher lock:", describe(err));
      this.setLeader(false);
      return;
    }
    if (!this.leader) return;
    try {
      await this.follow();
    } catch (err) {
      // The cursor moves only after a scan is published, so the next round repeats what failed.
      console.error("watcher:", describe(err));
    }
  }

  private setLeader(leading: boolean): void {
    if (leading !== this.leader) console.log(`watcher ${this.id}: ${leading ? "leading" : "not leading"}`);
    this.leader = leading;
  }

  /**
   * One pass over the chain as leader: re-org check, settle what was seen, scan new blocks.
   * Public so a test can run it on two instances at once, as two leaders would after a lock expired.
   */
  async follow(): Promise<void> {
    const head = await this.chain.blockNumber();
    let cursor = await this.readCursor();
    if (!cursor) {
      // First run, or Redis lost the cursor: start at the current block.
      const hash = await this.chain.blockHash(head);
      if (hash) await this.saveCursor({ number: head, hash });
      return;
    }

    // A re-org that replaced any block we scanned also replaced the block at the cursor (each block
    // names its parent's hash), so checking that one block finds them all.
    const state = await this.compare(cursor.number, cursor.hash);
    if (state === "unknown") return; // the node does not have that block: not a re-org, ask again next round
    if (state === "different") {
      const depth = BigInt(this.config.confirmations);
      const back = cursor.number > depth ? cursor.number - depth : 0n;
      const hash = await this.chain.blockHash(back);
      if (!hash) return;
      console.log(`watcher: re-org at or below block ${cursor.number}; scanning again from block ${back + 1n}`);
      cursor = { number: back, hash };
      await this.saveCursor(cursor);
    }

    // After a re-org every pending transfer is checked now, before the re-scan: the client hears "removed"
    // for the old block before "seen" for the new one, not CONFIRMATIONS blocks later. (If this round dies
    // here, the cursor already moved back, so the next round settles them at the usual depth instead.)
    await this.settle(head, state === "different");

    if (head <= cursor.number) return;
    const to = head < cursor.number + MAX_BLOCK_RANGE ? head : cursor.number + MAX_BLOCK_RANGE;
    // The hash is read before the logs: if a re-org lands between the two reads, the next round finds
    // this hash gone and scans again, instead of trusting logs from blocks that no longer exist.
    const toHash = await this.chain.blockHash(to);
    if (!toHash) return;
    const logs = await this.chain.transferLogs(this.config.watchTokens, cursor.number + 1n, to);
    for (const event of this.events(logs, "seen")) {
      await this.bus.publishOnce(event);
      // Kept even when publishOnce found it already sent: a run that died after publishing still gets it confirmed.
      await this.redis.redis.hset(PENDING_KEY, `${event.id}|${event.blockHash}`, JSON.stringify(event));
    }
    await this.saveCursor({ number: to, hash: toHash });
  }

  /**
   * Publishes "confirmed" or "removed" for each pending transfer that is CONFIRMATIONS blocks deep. After a
   * re-org (`reorg`), a shallower one whose block was replaced is "removed" at once; one whose block is
   * still there stays pending until it is deep enough.
   */
  private async settle(head: bigint, reorg: boolean): Promise<void> {
    const pending = await this.redis.redis.hgetall(PENDING_KEY);
    for (const [field, text] of Object.entries(pending)) {
      const parsed = TransferEventSchema.safeParse(parseJson(text));
      if (!parsed.success) {
        console.error(`watcher: dropped an unreadable pending entry ${field.slice(0, 80)}`);
        await this.redis.redis.hdel(PENDING_KEY, field);
        continue;
      }
      const seen = parsed.data;
      const deep = head - BigInt(seen.blockNumber) >= BigInt(this.config.confirmations);
      if (!deep && !reorg) continue;
      const state = await this.compare(BigInt(seen.blockNumber), seen.blockHash as Hex);
      if (state === "unknown") continue;
      if (state === "same" && !deep) continue; // still on the chain, not yet deep enough to confirm
      await this.bus.publishOnce({ ...seen, status: state === "same" ? "confirmed" : "removed" });
      await this.redis.redis.hdel(PENDING_KEY, field);
    }
  }

  /**
   * Is block n still the one we saw? A different hash is read twice before it counts: one answer from a
   * load-balanced RPC can come from a node on another fork. A node without the block is "unknown".
   */
  private async compare(n: bigint, expected: Hex): Promise<"same" | "different" | "unknown"> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const hash = await this.chain.blockHash(n);
      if (hash === undefined) return "unknown";
      if (hash === expected) return "same";
    }
    return "different";
  }

  /**
   * Logs in chain order, each exact repeat (same block and log index) once, numbered within their
   * transaction and token: the id survives a re-org into another block, where the log index would not.
   */
  private events(logs: TransferLog[], status: TransferStatus): TransferEvent[] {
    const unique = new Map<string, TransferLog>();
    for (const log of logs) unique.set(`${log.blockHash}:${log.logIndex}`, log);
    const sorted = [...unique.values()].sort((a, b) =>
      a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1,
    );
    const nth = new Map<string, number>();
    return sorted.map((log) => {
      const key = `${log.txHash.toLowerCase()}:${log.token.toLowerCase()}`;
      const n = nth.get(key) ?? 0;
      nth.set(key, n + 1);
      return {
        type: "transfer",
        status,
        id: `${this.config.chainId}:${key}:${n}`,
        chainId: this.config.chainId,
        token: log.token,
        from: log.from,
        to: log.to,
        value: log.value.toString(),
        txHash: log.txHash,
        blockNumber: log.blockNumber.toString(),
        blockHash: log.blockHash,
      };
    });
  }

  private async readCursor(): Promise<Cursor | undefined> {
    const value = parseJson(await this.redis.redis.get(CURSOR_KEY)) as { number?: unknown; hash?: unknown } | undefined;
    if (typeof value?.number !== "string" || !/^\d+$/.test(value.number) || typeof value.hash !== "string") return undefined;
    return { number: BigInt(value.number), hash: value.hash as Hex };
  }

  private async saveCursor(cursor: Cursor): Promise<void> {
    await this.redis.redis.set(CURSOR_KEY, JSON.stringify({ number: cursor.number.toString(), hash: cursor.hash }));
  }

  /** Stops the loop, lets a running round finish (up to 2 s), and gives up the lock if it is still ours. */
  async beforeApplicationShutdown(): Promise<void> {
    clearInterval(this.timer);
    if (this.round) await within(this.round, 2_000, "watcher round").catch((err) => console.error("watcher shutdown:", describe(err)));
    if (!this.leader) return;
    this.leader = false;
    await this.redis.redis.eval(RELEASE, 1, LEADER_KEY, this.id).catch((err) => console.error("watcher release:", describe(err)));
  }
}

function parseJson(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined; // the callers treat a value they cannot read as missing
  }
}
