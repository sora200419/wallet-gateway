// Module B: the Transfer watcher. A scripted chain (re-orgs, repeated and out-of-order logs, a node that
// misses a block or answers from another fork) against real Redis. Where two instances race, their Redis
// traffic goes through a proxy that delays it, so the race really happens (FAILURES.md F-002).
import "reflect-metadata";
import Redis from "ioredis";
import { randomBytes } from "node:crypto";
import { Address, getAddress, Hex, toHex } from "viem";

import { Config, loadConfig } from "../src/config";
import { RedisClient } from "../src/redis";
import { TransferBus, TransferEvent, TRANSFERS_CHANNEL } from "../src/transfers";
import { ChainReader, CURSOR_KEY, LEADER_KEY, PENDING_KEY, TransferLog, TransferWatcher } from "../src/watcher";
import { startProxy, TcpProxy } from "./tcp-proxy";

const REDIS_PORT = 56380;
const REDIS_URL = `redis://127.0.0.1:${REDIS_PORT}`;
const TOKEN = getAddress("0x00000000000000000000000000000000000000aa");
const ALICE = getAddress("0x000000000000000000000000000000000000a11c");
const BOB = getAddress("0x0000000000000000000000000000000000000b0b");
const CONFIRMATIONS = 2;

const randomHash = () => toHex(randomBytes(32));
const config = (redisUrl = REDIS_URL): Config =>
  loadConfig({
    DATABASE_URL: "postgres://unused",
    REDIS_URL: redisUrl,
    RPC_URL: "http://unused",
    JWT_SECRET: "test-only-secret-at-least-32-characters-long",
    WATCH_TOKENS: TOKEN,
    CONFIRMATIONS: String(CONFIRMATIONS),
  });

interface Tx {
  txHash: Hex;
  transfers: { from: Address; to: Address; value: bigint }[];
}
const tx = (...values: number[]): Tx => ({ txHash: randomHash(), transfers: values.map((v) => ({ from: ALICE, to: BOB, value: BigInt(v) })) });

/** A chain the test writes block by block. Block 0 exists from the start. */
class FakeChain implements ChainReader {
  blocks: { hash: Hex; logs: TransferLog[] }[] = [{ hash: randomHash(), logs: [] }];
  /** Per block number: answers blockHash gives first (one per call) before the real hash. */
  hashAnswers = new Map<number, (Hex | undefined)[]>();
  /** transferLogs waits for this before answering: holds a round in the middle. */
  gate?: Promise<void>;
  failLogs = 0; // how many transferLogs calls throw
  reverse = false; // answer logs in reverse order
  repeat = false; // answer every log twice
  logCalls = 0;

  mine(...txs: Tx[]): number {
    const number = this.blocks.length;
    const hash = randomHash();
    let logIndex = 0;
    const logs = txs.flatMap((t) =>
      t.transfers.map((x) => ({ token: TOKEN, ...x, txHash: t.txHash, logIndex: logIndex++, blockNumber: BigInt(number), blockHash: hash })),
    );
    this.blocks.push({ hash, logs });
    return number;
  }
  /** Drops block `from` and everything after it; the test then mines the replacement blocks. */
  reorg(from: number): void {
    this.blocks = this.blocks.slice(0, from);
  }
  async blockNumber() {
    return BigInt(this.blocks.length - 1);
  }
  async blockHash(n: bigint) {
    const queued = this.hashAnswers.get(Number(n));
    if (queued?.length) return queued.shift();
    return this.blocks[Number(n)]?.hash;
  }
  async transferLogs(tokens: Address[], from: bigint, to: bigint) {
    this.logCalls++;
    // Read from the chain as it is now; the gate then holds the answer back, as a slow node would.
    let logs = this.blocks.slice(Number(from), Number(to) + 1).flatMap((b) => b.logs.filter((l) => tokens.includes(l.token)));
    if (this.gate) await this.gate;
    if (this.failLogs > 0) {
      this.failLogs--;
      throw new Error("RPC unavailable");
    }
    if (this.repeat) logs = logs.flatMap((l) => [l, { ...l }]);
    if (this.reverse) logs = [...logs].reverse();
    return logs;
  }
}

const redis = new Redis(REDIS_URL, { lazyConnect: true });
let listener: Redis;
let events: TransferEvent[] = [];
let instances: { client: RedisClient; bus: TransferBus; watcher: TransferWatcher }[] = [];
let proxies: TcpProxy[] = [];

async function newWatcher(chain: ChainReader, redisUrl = REDIS_URL): Promise<TransferWatcher> {
  const cfg = config(redisUrl);
  const client = new RedisClient(cfg);
  await client.onModuleInit();
  const bus = new TransferBus(client);
  const watcher = new TransferWatcher(client, chain, bus, cfg);
  instances.push({ client, bus, watcher });
  return watcher;
}

async function delayedRedis(ms: number): Promise<string> {
  const proxy = await startProxy(REDIS_PORT);
  proxies.push(proxy);
  proxy.delay(ms);
  return `redis://127.0.0.1:${proxy.port}`;
}

/** Waits until every message published so far has reached the test's listener (a PING answers after them). */
async function received(): Promise<TransferEvent[]> {
  await listener.ping();
  return events;
}
const statuses = () => events.map((e) => `${e.status}@${e.blockNumber}`);

beforeAll(async () => {
  await redis.connect();
});
afterAll(() => redis.quit());
beforeEach(async () => {
  const keys = [...(await redis.keys("watcher:*")), ...(await redis.keys("transfer:*"))];
  if (keys.length) await redis.del(...keys);
  events = [];
  listener = new Redis(REDIS_URL);
  await listener.subscribe(TRANSFERS_CHANNEL);
  listener.on("message", (_channel: string, text: string) => events.push(JSON.parse(text)));
});
afterEach(async () => {
  for (const { client, bus, watcher } of instances) {
    await watcher.beforeApplicationShutdown();
    bus.onApplicationShutdown();
    client.onApplicationShutdown();
  }
  instances = [];
  await Promise.all(proxies.map((p) => p.close()));
  proxies = [];
  listener.disconnect();
});

describe("seen and confirmed", () => {
  it("first round starts at the current block and publishes nothing from before it", async () => {
    const chain = new FakeChain();
    chain.mine(tx(5));
    const w = await newWatcher(chain);
    await w.tick();
    expect(w.isLeader).toBe(true);
    expect(await received()).toEqual([]);
    expect(JSON.parse((await redis.get(CURSOR_KEY))!)).toEqual({ number: "1", hash: chain.blocks[1].hash });
  });

  it("a transfer is seen once, then confirmed when CONFIRMATIONS blocks sit on top of it", async () => {
    const chain = new FakeChain();
    const w = await newWatcher(chain);
    await w.tick();
    const t = tx(5);
    const block = chain.mine(t);
    await w.tick();
    expect(await received()).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "transfer",
      status: "seen",
      id: `31337:${t.txHash}:${TOKEN.toLowerCase()}:0`,
      token: TOKEN,
      from: ALICE,
      to: BOB,
      value: "5",
      txHash: t.txHash,
      blockNumber: String(block),
      blockHash: chain.blocks[block].hash,
    });

    chain.mine(); // one block on top: not yet
    await w.tick();
    expect(statuses()).toEqual([`seen@${block}`]);
    chain.mine(); // two on top: confirmed
    await w.tick();
    await w.tick(); // and only once
    expect((await received()).map((e) => e.status)).toEqual(["seen", "confirmed"]);
    expect(events[1]).toMatchObject({ id: events[0].id, blockHash: events[0].blockHash });
    expect(await redis.hlen(PENDING_KEY)).toBe(0);
  });
});

describe("repeats and order", () => {
  it("the same log returned twice by the node is published once", async () => {
    const chain = new FakeChain();
    chain.repeat = true;
    const w = await newWatcher(chain);
    await w.tick();
    chain.mine(tx(5));
    await w.tick();
    expect(await received()).toHaveLength(1);
  });

  it("a round that scans already published blocks again sends nothing twice", async () => {
    const chain = new FakeChain();
    const w = await newWatcher(chain);
    await w.tick();
    const start = await redis.get(CURSOR_KEY);
    chain.mine(tx(5));
    await w.tick();
    expect(await received()).toHaveLength(1);
    // As if the instance died after publishing, before recording it as pending and saving the cursor.
    await redis.set(CURSOR_KEY, start!);
    await redis.del(PENDING_KEY);
    await w.tick();
    expect(await received()).toHaveLength(1);
    expect(await redis.hlen(PENDING_KEY)).toBe(1); // tracked again, so it still gets confirmed
    chain.mine();
    chain.mine();
    await w.tick();
    expect((await received()).map((e) => e.status)).toEqual(["seen", "confirmed"]);
  });

  it("logs answered out of order get the ids of their place in the transaction", async () => {
    const chain = new FakeChain();
    chain.reverse = true;
    const w = await newWatcher(chain);
    await w.tick();
    const t = tx(1, 2, 3); // three Transfers of one token in one transaction
    chain.mine(t);
    await w.tick();
    const byValue = Object.fromEntries((await received()).map((e) => [e.value, e.id]));
    const base = `31337:${t.txHash}:${TOKEN.toLowerCase()}`;
    expect(byValue).toEqual({ "1": `${base}:0`, "2": `${base}:1`, "3": `${base}:2` });
    expect(events.map((e) => e.value)).toEqual(["1", "2", "3"]); // published in chain order
  });
});

describe("re-orgs and unreliable answers", () => {
  it("a re-org: removed for the old block, seen again in its new block with the same id, then confirmed", async () => {
    const chain = new FakeChain();
    const w = await newWatcher(chain);
    await w.tick();
    const t = tx(5);
    chain.mine(t); // block 1
    chain.mine(); // block 2
    await w.tick(); // seen in block 1; cursor at block 2
    chain.reorg(1);
    chain.mine(); // block 1': empty
    // block 2': the same transaction at a height the cursor had already passed, now after another one
    // (so its log index changes from 0 to 1, and its id must not)
    chain.mine(tx(1), t);
    chain.mine(); // block 3'
    await w.tick();
    await received();
    const ofT = () => events.filter((e) => e.txHash === t.txHash);
    expect(ofT().map((e) => `${e.status}@${e.blockNumber}`)).toEqual(["seen@1", "removed@1", "seen@2"]);
    expect(new Set(ofT().map((e) => e.id)).size).toBe(1);
    expect(ofT()[2].blockHash).toBe(chain.blocks[2].hash);
    chain.mine();
    await w.tick();
    await received();
    expect(ofT().map((e) => `${e.status}@${e.blockNumber}`)).toEqual(["seen@1", "removed@1", "seen@2", "confirmed@2"]);
  });

  it("a re-org that lands while a scan is running is found by the next round", async () => {
    const chain = new FakeChain();
    const w = await newWatcher(chain);
    await w.tick();
    const t1 = tx(1);
    chain.mine(t1); // block 1
    let open!: () => void;
    chain.gate = new Promise<void>((r) => (open = r));
    const round = w.tick();
    await new Promise((r) => setTimeout(r, 50)); // the round holds logs of the old block 1
    chain.reorg(1);
    const t2 = tx(2);
    chain.mine(t2); // block 1': another transfer
    chain.gate = undefined;
    open();
    await round;
    await w.tick();
    chain.mine();
    chain.mine();
    await w.tick();
    await received();
    const of = (t: Tx) => events.filter((e) => e.txHash === t.txHash).map((e) => e.status);
    expect(of(t1)).toEqual(["seen", "removed"]);
    expect(of(t2)).toEqual(["seen", "confirmed"]);
  });

  it("a block the node does not have is unknown, not a re-org: no removed, confirmed later", async () => {
    const chain = new FakeChain();
    const w = await newWatcher(chain);
    await w.tick();
    chain.mine(tx(5)); // block 1
    chain.mine(); // block 2
    await w.tick(); // seen; cursor at block 2
    chain.mine(); // block 3: block 1 now has two on top
    chain.hashAnswers.set(1, [undefined, undefined]);
    await w.tick();
    await w.tick();
    expect(statuses()).toEqual(["seen@1"]);
    await w.tick();
    expect((await received()).map((e) => e.status)).toEqual(["seen", "confirmed"]);
  });

  it("one different hash is read again before a transfer counts as removed", async () => {
    const chain = new FakeChain();
    const w = await newWatcher(chain);
    await w.tick();
    chain.mine(tx(5));
    chain.mine();
    await w.tick();
    chain.mine();
    chain.hashAnswers.set(1, [randomHash()]); // one answer from a node on another fork
    await w.tick();
    expect((await received()).map((e) => e.status)).toEqual(["seen", "confirmed"]);
  });
});

describe("failures", () => {
  it("the RPC fails mid-scan: the cursor stays, and the next round publishes the transfer", async () => {
    const chain = new FakeChain();
    const w = await newWatcher(chain);
    await w.tick();
    const before = await redis.get(CURSOR_KEY);
    chain.mine(tx(5));
    chain.failLogs = 1;
    await expect(w.tick()).resolves.toBeUndefined();
    expect(await received()).toEqual([]);
    expect(await redis.get(CURSOR_KEY)).toBe(before);
    await w.tick();
    expect(await received()).toHaveLength(1);
  });

  it("Redis goes away: the watcher stops leading and the round does not throw", async () => {
    const proxy = await startProxy(REDIS_PORT);
    proxies.push(proxy);
    const w = await newWatcher(new FakeChain(), `redis://127.0.0.1:${proxy.port}`);
    await w.tick();
    expect(w.isLeader).toBe(true);
    await proxy.close();
    await expect(w.tick()).resolves.toBeUndefined();
    expect(w.isLeader).toBe(false);
  });

  it("a slow round is joined by the next tick, not run twice at once", async () => {
    const chain = new FakeChain();
    const w = await newWatcher(chain);
    await w.tick();
    chain.mine(tx(5));
    let open!: () => void;
    chain.gate = new Promise<void>((r) => (open = r));
    const first = w.tick();
    const second = w.tick();
    await new Promise((r) => setTimeout(r, 50));
    open();
    await Promise.all([first, second]);
    expect(chain.logCalls).toBe(1);
    expect(await received()).toHaveLength(1);
  });
});

describe("one leader", () => {
  it("two instances starting at once (Redis delayed 40 ms each way): exactly one leads", async () => {
    const url = await delayedRedis(40);
    const [a, b] = await Promise.all([newWatcher(new FakeChain(), url), newWatcher(new FakeChain(), url)]);
    await Promise.all([a.tick(), b.tick()]);
    expect([a.isLeader, b.isLeader].filter(Boolean)).toHaveLength(1);
    await Promise.all([a.tick(), b.tick()]); // and it stays that way
    expect([a.isLeader, b.isLeader].filter(Boolean)).toHaveLength(1);
  });

  it("an instance that does not hold the lock does not read the chain or publish", async () => {
    const chain = new FakeChain();
    await redis.set(CURSOR_KEY, JSON.stringify({ number: "0", hash: chain.blocks[0].hash }));
    await redis.set(LEADER_KEY, "another-instance", "PX", 15_000);
    chain.mine(tx(5));
    const w = await newWatcher(chain);
    await w.tick();
    expect(w.isLeader).toBe(false);
    expect(chain.logCalls).toBe(0);
    expect(await received()).toEqual([]);
    expect(JSON.parse((await redis.get(CURSOR_KEY))!).number).toBe("0");
  });

  it("the lock expires within 15 s, and every round of its holder resets that", async () => {
    const w = await newWatcher(new FakeChain());
    await w.tick();
    const ttl = await redis.pttl(LEADER_KEY);
    expect(ttl).toBeGreaterThan(14_000); // a crashed leader is replaced once this runs out
    expect(ttl).toBeLessThanOrEqual(15_000);
    await redis.pexpire(LEADER_KEY, 1_000); // as if 14 s had passed since the last renewal
    await w.tick();
    expect(await redis.pttl(LEADER_KEY)).toBeGreaterThan(14_000);
  });

  it("an instance whose lock expired and was taken by another stops leading", async () => {
    const w = await newWatcher(new FakeChain());
    await w.tick();
    expect(w.isLeader).toBe(true);
    await redis.set(LEADER_KEY, "another-instance", "PX", 15_000);
    await w.tick();
    expect(w.isLeader).toBe(false);
    expect(await redis.get(LEADER_KEY)).toBe("another-instance");
  });

  it("a leader that shuts down gives up its lock, but not a lock that is no longer its own", async () => {
    const a = await newWatcher(new FakeChain());
    await a.tick();
    expect(await redis.get(LEADER_KEY)).toBe(a.id);
    await a.beforeApplicationShutdown();
    expect(await redis.get(LEADER_KEY)).toBeNull(); // the next instance can take over at once

    const b = await newWatcher(new FakeChain());
    await b.tick();
    expect(b.isLeader).toBe(true);
    await redis.set(LEADER_KEY, "another-instance", "PX", 15_000);
    await b.beforeApplicationShutdown();
    expect(await redis.get(LEADER_KEY)).toBe("another-instance");
  });

  it("two leaders at once (a lock expired mid-round, Redis delayed 40 ms) publish each transfer once", async () => {
    const chain = new FakeChain();
    const url = await delayedRedis(40);
    const [a, b] = await Promise.all([newWatcher(chain, url), newWatcher(chain, url)]);
    await a.tick();
    chain.mine(tx(5), tx(6));
    // Both scan the same blocks at the same time, as two instances would if each believed it held the lock.
    await Promise.all([a.follow(), b.follow()]);
    expect((await received()).map((e) => e.value).sort()).toEqual(["5", "6"]);
  });
});
