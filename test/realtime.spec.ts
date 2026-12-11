// Module B: /ws (first-message JWT, token expiry, heartbeat), Redis Pub/Sub across gateway instances, and
// the watcher end to end on anvil (a real ERC-20 Transfer, and a real re-org through snapshot / revert).
import "reflect-metadata";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import Redis from "ioredis";
import { randomBytes } from "node:crypto";
import request from "supertest";
import { Address, createPublicClient, createTestClient, createWalletClient, getAddress, Hex, http, parseEther, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { ClientOptions, WebSocket } from "ws";

import { AppModule } from "../src/app.module";
import { Chain } from "../src/chain";
import { loadConfig } from "../src/config";
import { JWT_AUDIENCE, JWT_ISSUER, signJwt } from "../src/jwt";
import { TransferEvent, TRANSFERS_CHANNEL } from "../src/transfers";
import { CURSOR_KEY } from "../src/watcher";
import { CLOSE_AUTH_TIMEOUT, CLOSE_GOING_AWAY, CLOSE_UNAUTHORIZED } from "../src/ws";
import token from "./fixtures/test-token.json";
import { startProxy, TcpProxy } from "./tcp-proxy";

const SECRET = "test-only-secret-at-least-32-characters-long";
const REDIS_PORT = 56380;
const RPC_PORT = 58546;
const env = {
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55433/gateway_test",
  REDIS_URL: process.env.REDIS_URL ?? `redis://127.0.0.1:${REDIS_PORT}`,
  RPC_URL: process.env.RPC_URL ?? `http://127.0.0.1:${RPC_PORT}`,
  JWT_SECRET: SECRET,
  WS_AUTH_TIMEOUT_MS: "300",
  WS_HEARTBEAT_MS: "100",
};

const redis = new Redis(env.REDIS_URL, { lazyConnect: true });
let apps: INestApplication[] = [];
let proxies: TcpProxy[] = [];
let sockets: WebSocket[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const randomHash = () => toHex(randomBytes(32));
const newAddress = () => privateKeyToAccount(generatePrivateKey()).address;

async function waitFor(check: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** Subscribers on the channel beyond those present before the tests (a local dev server may be one). */
let others = 0;
const allSubscribers = async () => Number(((await redis.pubsub("NUMSUB", TRANSFERS_CHANNEL)) as [string, number])[1]);
const subscribers = async () => (await allSubscribers()) - others;

/** Starts one gateway instance; returns its /ws URL and HTTP server. */
async function start(overrides: Record<string, string> = {}) {
  const config = loadConfig({ ...env, ...overrides });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.forConfig(config)] }).compile();
  const app = moduleRef.createNestApplication();
  await app.listen(0, "127.0.0.1");
  apps.push(app);
  const port = app.getHttpServer().address().port as number;
  return { app, ws: `ws://127.0.0.1:${port}/ws`, http: app.getHttpServer() };
}

/** Starts `n` instances and waits until each one's subscriber is on the channel. */
async function startGateways(n: number, overrides: Record<string, string> = {}) {
  const started = [];
  for (let i = 0; i < n; i++) started.push(await start(overrides));
  await waitFor(async () => (await subscribers()) === n, 5_000, `${n} subscribers`);
  return started;
}

function jwt(address: string, fields: Record<string, unknown> = {}, secret = SECRET): string {
  const iat = Math.floor(Date.now() / 1000);
  return signJwt({ sub: address, chainId: 31337, iat, exp: iat + 900, iss: JWT_ISSUER, aud: JWT_AUDIENCE, ...fields } as never, secret);
}

interface Client {
  ws: WebSocket;
  messages: any[];
  closed: Promise<{ code: number; reason: string }>;
  isClosed(): boolean;
}

function connect(url: string, options: ClientOptions = {}): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    sockets.push(ws);
    const messages: any[] = [];
    let done = false;
    const closed = new Promise<{ code: number; reason: string }>((r) =>
      ws.on("close", (code, reason) => {
        done = true;
        r({ code, reason: reason.toString() });
      }),
    );
    ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
    ws.on("error", (err) => reject(err));
    ws.on("open", () => resolve({ ws, messages, closed, isClosed: () => done }));
  });
}

/** Connects and sends the token as the first message; resolves once the server says "ready". */
async function signedIn(url: string, address: string, options: ClientOptions = {}): Promise<Client> {
  const client = await connect(url, options);
  client.ws.send(JSON.stringify({ type: "auth", token: jwt(address) }));
  await waitFor(() => client.messages.some((m) => m.type === "ready"), 2_000, "ready");
  return client;
}

const transfersOf = (client: Client) => client.messages.filter((m) => m.type === "transfer") as TransferEvent[];

function event(fields: Partial<TransferEvent> = {}): TransferEvent {
  const txHash = randomHash();
  const tokenAddress = getAddress("0x00000000000000000000000000000000000000aa");
  return {
    type: "transfer",
    status: "seen",
    id: `31337:${txHash}:${tokenAddress.toLowerCase()}:0`,
    chainId: 31337,
    token: tokenAddress,
    from: newAddress(),
    to: newAddress(),
    value: "5",
    txHash,
    blockNumber: "7",
    blockHash: randomHash(),
    ...fields,
  };
}
const publish = (e: TransferEvent) => redis.publish(TRANSFERS_CHANNEL, JSON.stringify(e));

beforeAll(async () => {
  await redis.connect();
  others = await allSubscribers();
});
afterAll(() => redis.quit());
beforeEach(async () => {
  const keys = [...(await redis.keys("rate:*")), ...(await redis.keys("watcher:*")), ...(await redis.keys("transfer:*"))];
  if (keys.length) await redis.del(...keys);
});
afterEach(async () => {
  for (const ws of sockets) ws.terminate();
  sockets = [];
  await Promise.all(proxies.map((p) => p.close()));
  proxies = [];
  for (const app of apps) await app.close();
  apps = [];
  await waitFor(async () => (await subscribers()) === 0, 5_000, "subscribers gone");
});

describe("WebSocket sign-in: the token is the first message", () => {
  it("a valid token as the first message gets ready with the address", async () => {
    const { ws } = await start();
    const address = newAddress();
    const client = await signedIn(ws, address);
    expect(client.messages[0]).toEqual({ type: "ready", address, expiresAt: expect.any(String) });
  });

  it.each([
    ["not JSON", () => "hello"],
    ["another message type", (a: string) => JSON.stringify({ type: "subscribe", token: jwt(a) })],
    ["a token signed with another secret", (a: string) => JSON.stringify({ type: "auth", token: jwt(a, {}, "another-secret-that-is-at-least-32-characters") })],
    ["an expired token", (a: string) => JSON.stringify({ type: "auth", token: jwt(a, { exp: Math.floor(Date.now() / 1000) - 1 }) })],
  ])("closed with 4401 when the first message is %s", async (_case, firstMessage) => {
    const { ws } = await start();
    const client = await connect(ws);
    client.ws.send(firstMessage(newAddress()));
    expect(await client.closed).toEqual({ code: CLOSE_UNAUTHORIZED, reason: "Invalid or expired token" });
    expect(client.messages).toEqual([]);
  });

  it("closed with 4401 when a valid auth message comes as a binary frame", async () => {
    const { ws } = await start();
    const client = await connect(ws);
    client.ws.send(Buffer.from(JSON.stringify({ type: "auth", token: jwt(newAddress()) })), { binary: true });
    expect((await client.closed).code).toBe(CLOSE_UNAUTHORIZED);
  });

  it("closed with 4408 when nothing is sent in time, even with a valid token in the URL (the URL is never read)", async () => {
    const { ws } = await start();
    const started = Date.now();
    const client = await connect(`${ws}?token=${jwt(newAddress())}`);
    expect((await client.closed).code).toBe(CLOSE_AUTH_TIMEOUT);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(client.messages).toEqual([]);
  });

  it("closed with 4401 when the token expires while connected", async () => {
    const { ws } = await start();
    const client = await connect(ws);
    client.ws.send(JSON.stringify({ type: "auth", token: jwt(newAddress(), { exp: Math.floor(Date.now() / 1000) + 2 }) }));
    await waitFor(() => client.messages.some((m) => m.type === "ready"), 2_000, "ready");
    expect(await client.closed).toEqual({ code: CLOSE_UNAUTHORIZED, reason: "Token expired" });
  });

  it("messages after sign-in are ignored, the socket stays open", async () => {
    const { ws } = await start();
    const client = await signedIn(ws, newAddress());
    client.ws.send("not json at all");
    await sleep(300);
    expect(client.isClosed()).toBe(false);
  });

  it("a message over 8 KiB is closed with 1009, and the instance keeps serving", async () => {
    const { ws } = await start();
    const client = await connect(ws);
    client.ws.send("x".repeat(10_000));
    expect((await client.closed).code).toBe(1009);
    const next = await signedIn(ws, newAddress());
    expect(next.messages[0].type).toBe("ready");
  });

  it("any path other than /ws is refused", async () => {
    const { ws } = await start();
    await expect(connect(ws.replace("/ws", "/other"))).rejects.toThrow(/404/);
  });

  it("a sign-in does not need Redis: it works with Redis unreachable", async () => {
    const proxy = await startProxy(REDIS_PORT);
    proxies.push(proxy);
    const { ws } = await start({ REDIS_URL: `redis://127.0.0.1:${proxy.port}` });
    await proxy.close();
    const client = await signedIn(ws, newAddress());
    expect(client.messages[0].type).toBe("ready");
  });
});

describe("heartbeat", () => {
  it("drops a socket that stops answering pings and keeps one that answers", async () => {
    const { ws } = await start(); // ping every 100 ms
    const silent = await signedIn(ws, newAddress(), { autoPong: false });
    const healthy = await signedIn(ws, newAddress());
    expect((await silent.closed).code).toBe(1006); // cut without a close frame
    await sleep(500);
    expect(healthy.isClosed()).toBe(false);
  });

  it("an instance shutting down closes its sockets with 1001", async () => {
    const { app, ws } = await start();
    const client = await signedIn(ws, newAddress());
    await app.close();
    apps = apps.filter((a) => a !== app);
    expect((await client.closed).code).toBe(CLOSE_GOING_AWAY);
  });
});

describe("Redis Pub/Sub across gateway instances", () => {
  it("an event published once reaches the recipient and the sender, each on a different instance, and no one else", async () => {
    const [g1, g2] = await startGateways(2);
    const alice = newAddress();
    const bob = newAddress();
    const sender = await signedIn(g1.ws, alice);
    const recipient = await signedIn(g2.ws, bob);
    const bystander = await signedIn(g1.ws, newAddress());
    const e = event({ from: alice, to: bob });
    await publish(e);
    await waitFor(() => transfersOf(recipient).length === 1 && transfersOf(sender).length === 1, 2_000, "delivery");
    expect(transfersOf(recipient)).toEqual([e]);
    expect(transfersOf(sender)).toEqual([e]);
    await sleep(200);
    expect(transfersOf(bystander)).toEqual([]);
  });

  it("each socket of the same address gets the event (two devices, two instances)", async () => {
    const [g1, g2] = await startGateways(2);
    const bob = newAddress();
    const phone = await signedIn(g1.ws, bob);
    const laptop = await signedIn(g2.ws, bob);
    await publish(event({ to: bob }));
    await waitFor(() => transfersOf(phone).length === 1 && transfersOf(laptop).length === 1, 2_000, "both devices");
  });

  it("a repeat, or a seen arriving after confirmed, is not forwarded", async () => {
    const [g] = await startGateways(1);
    const bob = newAddress();
    const client = await signedIn(g.ws, bob);
    const e = event({ to: bob });
    await publish({ ...e, status: "confirmed" });
    await publish({ ...e, status: "seen" }); // late
    await publish({ ...e, status: "confirmed" }); // repeat
    const marker = event({ to: bob });
    await publish(marker);
    await waitFor(() => transfersOf(client).some((m) => m.id === marker.id), 2_000, "marker");
    expect(transfersOf(client).filter((m) => m.id === e.id).map((m) => m.status)).toEqual(["confirmed"]);
  });

  it("a transfer moved to another block by a re-org is forwarded again (new block hash)", async () => {
    const [g] = await startGateways(1);
    const bob = newAddress();
    const client = await signedIn(g.ws, bob);
    const e = event({ to: bob });
    await publish(e);
    await publish({ ...e, status: "removed" });
    const moved = { ...e, blockNumber: "8", blockHash: randomHash() };
    await publish(moved);
    await waitFor(() => transfersOf(client).length === 3, 2_000, "three messages");
    expect(transfersOf(client).map((m) => m.status)).toEqual(["seen", "removed", "seen"]);
  });

  it("a message that is not a transfer event is dropped, and the next one still arrives", async () => {
    const [g] = await startGateways(1);
    const bob = newAddress();
    const client = await signedIn(g.ws, bob);
    // Addressed to bob, but without id, token, value, hashes: not a transfer event.
    await redis.publish(TRANSFERS_CHANNEL, JSON.stringify({ type: "transfer", status: "seen", from: bob, to: bob }));
    await redis.publish(TRANSFERS_CHANNEL, "not json");
    const e = event({ to: bob });
    await publish(e);
    await waitFor(() => transfersOf(client).length === 1, 2_000, "the valid event");
    expect(transfersOf(client)).toEqual([e]);
  });

  it("after its Redis connections are cut, an instance subscribes again and delivers", async () => {
    const proxy = await startProxy(REDIS_PORT);
    proxies.push(proxy);
    const [g] = await startGateways(1, { REDIS_URL: `redis://127.0.0.1:${proxy.port}` });
    const bob = newAddress();
    const client = await signedIn(g.ws, bob);
    proxy.cut(); // as if Redis restarted
    await waitFor(async () => (await subscribers()) === 0, 5_000, "the old subscription to go");
    await waitFor(async () => (await subscribers()) === 1, 5_000, "the instance to subscribe again");
    const e = event({ to: bob });
    await publish(e);
    await waitFor(() => transfersOf(client).length === 1, 2_000, "delivery after reconnect");
  });

  it("after it subscribes again, its signed-in sockets get one resync (events may have been missed); a socket not signed in gets none", async () => {
    const proxy = await startProxy(REDIS_PORT);
    proxies.push(proxy);
    // A long sign-in timeout keeps the socket that never signs in open through the reconnect.
    const [g] = await startGateways(1, { REDIS_URL: `redis://127.0.0.1:${proxy.port}`, WS_AUTH_TIMEOUT_MS: "10000" });
    const client = await signedIn(g.ws, newAddress());
    const anonymous = await connect(g.ws);
    await sleep(200);
    expect(client.messages.map((m) => m.type)).toEqual(["ready"]);
    proxy.cut();
    await waitFor(async () => (await subscribers()) === 0, 5_000, "the old subscription to go");
    await waitFor(async () => (await subscribers()) === 1, 5_000, "the instance to subscribe again");
    await waitFor(() => client.messages.some((m) => m.type === "resync"), 2_000, "resync");
    await sleep(200);
    expect(client.messages.map((m) => m.type)).toEqual(["ready", "resync"]);
    expect(anonymous.isClosed()).toBe(false);
    expect(anonymous.messages).toEqual([]);
  });

  it("an instance that started without Redis tells a socket that signed in meanwhile to resync once its first subscription is in place", async () => {
    const proxy = await startProxy(REDIS_PORT);
    proxies.push(proxy);
    proxy.blackhole(); // Redis accepts connections but never answers: no subscription yet
    const { ws } = await start({ REDIS_URL: `redis://127.0.0.1:${proxy.port}` });
    const client = await signedIn(ws, newAddress()); // sign-in on /ws needs no Redis
    expect(await subscribers()).toBe(0);
    proxy.restore();
    proxy.cut(); // the connections stuck in the black hole end; the reconnect reaches Redis
    await waitFor(async () => (await subscribers()) === 1, 10_000, "the first subscription");
    await waitFor(() => client.messages.some((m) => m.type === "resync"), 2_000, "resync");
    expect(client.messages.map((m) => m.type)).toEqual(["ready", "resync"]);
  });
});

describe("watcher end to end on anvil", () => {
  const rpc = http(env.RPC_URL);
  const node = createPublicClient({ transport: rpc, cacheTime: 0 });
  const anvil = createTestClient({ mode: "anvil", transport: rpc });
  const deployer = createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain: foundry, transport: rpc });
  const abi = token.abi as never;
  let tokenAddress: Address;

  const mint = async (to: Address, value: bigint) => {
    const hash = await deployer.writeContract({ address: tokenAddress, abi, functionName: "mint", args: [to, value] } as never);
    return node.waitForTransactionReceipt({ hash, timeout: 20_000, pollingInterval: 50 });
  };
  const watching = { CONFIRMATIONS: "2", WATCHER_POLL_MS: "100" };
  /** The watcher's first round has stored its starting block. */
  const watcherStarted = () => waitFor(async () => (await redis.exists(CURSOR_KEY)) === 1, 5_000, "the watcher to start");

  beforeAll(async () => {
    await anvil.setBalance({ address: deployer.account.address, value: parseEther("100") });
    const hash = await deployer.deployContract({ abi, bytecode: token.bytecode as Hex });
    tokenAddress = getAddress((await node.waitForTransactionReceipt({ hash, timeout: 20_000, pollingInterval: 50 })).contractAddress!);
  });

  it("a mint is pushed as seen, then confirmed after 2 blocks; the snapshot shows the balance", async () => {
    const [g] = await startGateways(1, { ...watching, WATCH_TOKENS: tokenAddress });
    await watcherStarted();
    const bob = newAddress();
    const client = await signedIn(g.ws, bob);
    const receipt = await mint(bob, 1_000n);
    await waitFor(() => transfersOf(client).length === 1, 5_000, "seen");
    expect(transfersOf(client)[0]).toMatchObject({
      status: "seen",
      token: tokenAddress,
      from: "0x0000000000000000000000000000000000000000",
      to: bob,
      value: "1000",
      txHash: receipt.transactionHash,
      blockNumber: receipt.blockNumber.toString(),
      blockHash: receipt.blockHash,
    });
    await anvil.mine({ blocks: 2 });
    await waitFor(() => transfersOf(client).length === 2, 5_000, "confirmed");
    expect(transfersOf(client)[1]).toMatchObject({ status: "confirmed", id: transfersOf(client)[0].id });

    const snapshot = await request(g.http).get("/account/balances").set("authorization", `Bearer ${jwt(bob)}`);
    expect(snapshot.status).toBe(200);
    expect(snapshot.body).toEqual({
      address: bob,
      chainId: 31337,
      blockNumber: expect.stringMatching(/^\d+$/),
      native: "0",
      tokens: [{ token: tokenAddress, balance: "1000" }],
    });
  });

  it("the snapshot reads ETH and token balances at one block, the one it returns", async () => {
    const bob = newAddress();
    const pinned = await node.getBlockNumber();
    await mint(bob, 500n);
    const paid = await deployer.sendTransaction({ to: bob, value: 1n });
    await node.waitForTransactionReceipt({ hash: paid, timeout: 20_000, pollingInterval: 50 });
    // The gateway's chain client, except that the block it is told is latest is the one before both.
    const config = loadConfig({ ...env, WATCH_TOKENS: tokenAddress });
    const real = new Chain(config).client;
    const client = new Proxy(real, { get: (target, key) => (key === "getBlockNumber" ? async () => pinned : Reflect.get(target, key)) });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule.forConfig(config)] })
      .overrideProvider(Chain)
      .useValue({ client })
      .compile();
    const app = moduleRef.createNestApplication();
    await app.listen(0, "127.0.0.1");
    apps.push(app);
    const res = await request(app.getHttpServer()).get("/account/balances").set("authorization", `Bearer ${jwt(bob)}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ blockNumber: pinned.toString(), native: "0", tokens: [{ token: tokenAddress, balance: "0" }] });
    expect(await node.getBalance({ address: bob })).toBe(1n); // at the latest block both are there
  });

  it("two instances watch the same token: one leads, and the client gets each status once", async () => {
    const [, g2] = await startGateways(2, { ...watching, WATCH_TOKENS: tokenAddress });
    await watcherStarted();
    const bob = newAddress();
    const client = await signedIn(g2.ws, bob);
    await mint(bob, 7n);
    await anvil.mine({ blocks: 2 });
    await waitFor(() => transfersOf(client).length >= 2, 5_000, "seen and confirmed");
    await sleep(500);
    expect(transfersOf(client).map((m) => m.status)).toEqual(["seen", "confirmed"]);
  });

  it("after a re-org a transfer whose block was replaced is removed at once, not CONFIRMATIONS blocks later; one still on the chain stays pending", async () => {
    const [g] = await startGateways(1, { CONFIRMATIONS: "12", WATCHER_POLL_MS: "100", WATCH_TOKENS: tokenAddress });
    await watcherStarted();
    const [kept, lost] = [newAddress(), newAddress()];
    const keptClient = await signedIn(g.ws, kept);
    const lostClient = await signedIn(g.ws, lost);
    await mint(kept, 1n);
    await waitFor(() => transfersOf(keptClient).length === 1, 5_000, "seen (kept)");
    const before = await anvil.snapshot(); // the block with kept's mint stays
    await mint(lost, 2n);
    await waitFor(() => transfersOf(lostClient).length === 1, 5_000, "seen (lost)");
    await anvil.revert({ id: before }); // the block with lost's mint is gone
    await anvil.mine({ blocks: 3 }); // far fewer than 12
    await waitFor(() => transfersOf(lostClient).length === 2, 5_000, "removed (lost)");
    expect(transfersOf(lostClient).map((m) => m.status)).toEqual(["seen", "removed"]);
    await sleep(500);
    expect(transfersOf(keptClient).map((m) => m.status)).toEqual(["seen"]); // not confirmed early
  });

  it("a re-org (anvil snapshot and revert) turns seen into removed", async () => {
    const [g] = await startGateways(1, { ...watching, WATCH_TOKENS: tokenAddress });
    await watcherStarted();
    const bob = newAddress();
    const client = await signedIn(g.ws, bob);
    const before = await anvil.snapshot();
    await mint(bob, 9n);
    await waitFor(() => transfersOf(client).length === 1, 5_000, "seen");
    await anvil.revert({ id: before }); // the block with the mint is gone
    await anvil.mine({ blocks: 3 }); // other blocks take its place
    await waitFor(() => transfersOf(client).length === 2, 5_000, "removed");
    expect(transfersOf(client).map((m) => m.status)).toEqual(["seen", "removed"]);
    expect(transfersOf(client)[1].id).toBe(transfersOf(client)[0].id);
  });
});

describe("GET /account/balances", () => {
  it("needs a token", async () => {
    const { http: server } = await start();
    const res = await request(server).get("/account/balances");
    expect(res.status).toBe(401);
  });

  it("answers 503 when the RPC is unreachable", async () => {
    const proxy = await startProxy(RPC_PORT);
    proxies.push(proxy);
    const { http: server } = await start({ RPC_URL: `http://127.0.0.1:${proxy.port}` });
    await proxy.close();
    const res = await request(server).get("/account/balances").set("authorization", `Bearer ${jwt(newAddress())}`);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: { code: "UNAVAILABLE", message: "Balances are temporarily unavailable, try again shortly" } });
  });
});

describe("module B config", () => {
  it("refuses a WATCH_TOKENS entry that is not an address, naming the field but not the value", () => {
    expect(() => loadConfig({ ...env, WATCH_TOKENS: "0x1234,not-an-address" })).toThrow(/WATCH_TOKENS: must be comma-separated 0x addresses/);
    expect(() => loadConfig({ ...env, WATCH_TOKENS: "0x1234,not-an-address" })).not.toThrow(/not-an-address/);
  });

  it("refuses WATCHER_POLL_MS above 5 s, which would let the 15 s leader lock lapse between rounds", () => {
    expect(() => loadConfig({ ...env, WATCHER_POLL_MS: "6000" })).toThrow(/WATCHER_POLL_MS/);
  });

  it("checksums and de-duplicates WATCH_TOKENS", () => {
    const lower = "0x00000000000000000000000000000000000000aa";
    expect(loadConfig({ ...env, WATCH_TOKENS: ` ${lower}, ${getAddress(lower)} ` }).watchTokens).toEqual([getAddress(lower)]);
  });
});
