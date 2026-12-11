// Module C: swap quotes through a local LI.FI stub, the checks on each quote, exact-amount approvals, and the
// simulation on anvil (snapshot, impersonate, balance changes, revert). No real LI.FI and no public RPC.
import "reflect-metadata";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import Redis from "ioredis";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import request from "supertest";
import {
  Abi,
  Address,
  createTestClient,
  createWalletClient,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  Hex,
  http,
  parseAbi,
  parseEther,
  publicActions,
  walletActions,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";

import { AppModule } from "../src/app.module";
import { CLOCK } from "../src/common";
import { loadConfig } from "../src/config";
import { JWT_AUDIENCE, JWT_ISSUER, signJwt } from "../src/jwt";
import { cooldownSeconds, Lifi, LIFI_COOLDOWN_KEY } from "../src/lifi";
import { RedisClient } from "../src/redis";
import { SIM_QUEUE_LIMIT } from "../src/simulator";
import contracts from "./fixtures/swap-contracts.json";
import { LifiStub, startLifiStub, StubReply } from "./lifi-stub";
import { startProxy, TcpProxy } from "./tcp-proxy";

const SECRET = "test-only-secret-at-least-32-characters-long";
const API_KEY = "lifi-test-key-that-must-never-be-logged-9f2c";
const REDIS_PORT = 56380;
const RPC_PORT = 58546;
const base = {
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55433/gateway_test",
  REDIS_URL: process.env.REDIS_URL ?? `redis://127.0.0.1:${REDIS_PORT}`,
  RPC_URL: process.env.RPC_URL ?? `http://127.0.0.1:${RPC_PORT}`,
  JWT_SECRET: SECRET,
};
const AMOUNT = 10n ** 18n;
const EVIL = getAddress("0x000000000000000000000000000000000000dead");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const ROUTER_ABI = parseAbi([
  "function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut, address recipient)",
  "function swapAndTake(address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut, address extraToken, uint256 extraAmount)",
  "function broken()",
]);
const MINT_ABI = parseAbi(["function mint(address to, uint256 value)"]);

const rpc = http(base.RPC_URL);
// Polling every 50 ms: viem's default (4 s) leaves a 4 s wait pending after a receipt arrives, which keeps
// Jest from exiting when a test ends right after a mint.
const anvil = createTestClient({ mode: "anvil", transport: rpc, pollingInterval: 50 }).extend(publicActions).extend(walletActions);
const deployer = createWalletClient({
  account: privateKeyToAccount(generatePrivateKey()),
  chain: foundry,
  transport: rpc,
  pollingInterval: 50,
});
const redis = new Redis(base.REDIS_URL, { lazyConnect: true });
const db = new Pool({ connectionString: base.DATABASE_URL, max: 2 });

let tokenA: Address; // allowlisted, ordinary ERC-20
let tokenB: Address; // allowlisted, ordinary ERC-20
let usdt: Address; // allowlisted, allowance must go to 0 first
let other: Address; // not allowlisted
let router: Address; // the pinned router and spender
let stub: LifiStub;
let apps: INestApplication[] = [];
let proxies: TcpProxy[] = [];
let now = new Date();
const clock = { now: () => now };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const newAddress = () => privateKeyToAccount(generatePrivateKey()).address;

async function deploy(
  name: "ApprovableToken" | "ResetFirstToken" | "FakeRouter" | "FakeSpender" | "SpenderRouter",
  args: unknown[] = [],
): Promise<Address> {
  const c = contracts[name];
  const hash = await deployer.deployContract({ abi: c.abi as Abi, bytecode: c.bytecode as Hex, args });
  return getAddress((await anvil.waitForTransactionReceipt({ hash })).contractAddress!);
}

async function mint(token: Address, to: Address, value: bigint) {
  const hash = await deployer.writeContract({ address: token, abi: MINT_ABI, functionName: "mint", args: [to, value] });
  await anvil.waitForTransactionReceipt({ hash });
}

/** Sends an approve as `user` (anvil impersonation), to set up an allowance the user already has. */
async function approveAs(user: Address, token: Address, spender: Address, value: bigint) {
  await anvil.impersonateAccount({ address: user });
  const hash = await anvil.writeContract({ account: user, chain: null, address: token, abi: erc20Abi, functionName: "approve", args: [spender, value] });
  await anvil.waitForTransactionReceipt({ hash });
  await anvil.stopImpersonatingAccount({ address: user });
}

/** A fresh address with ETH for gas and 10 of token A (18 decimals). */
async function newUser(eth = parseEther("1")): Promise<Address> {
  const user = newAddress();
  await anvil.setBalance({ address: user, value: eth });
  await mint(tokenA, user, AMOUNT * 10n);
  return user;
}

/** Everything a simulation could change for `user`, and the chain's height. */
async function stateOf(user: Address) {
  const balance = (token: Address) => anvil.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [user] });
  const allowance = (token: Address) =>
    anvil.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [user, router] });
  return {
    a: await balance(tokenA),
    b: await balance(tokenB),
    usdt: await balance(usdt),
    other: await balance(other),
    allowanceA: await allowance(tokenA),
    allowanceUsdt: await allowance(usdt),
    allowanceOther: await allowance(other),
    eth: await anvil.getBalance({ address: user }),
    nonce: await anvil.getTransactionCount({ address: user }),
    block: await anvil.getBlockNumber({ cacheTime: 0 }),
  };
}

const swapData = (tokenIn: Address, tokenOut: Address, amountIn: bigint, amountOut: bigint, recipient: Address) =>
  encodeFunctionData({ abi: ROUTER_ABI, functionName: "swap", args: [tokenIn, tokenOut, amountIn, amountOut, recipient] });

/**
 * What LI.FI would answer for this query: 1 token in gives 2 out, the minimum exactly at the slippage asked
 * for, and calldata for the fake router. Some addresses are lower case, as an API may send them.
 */
function quoteFor(q: URLSearchParams, data?: (amounts: { fromAmount: bigint; toAmount: bigint; toAmountMin: bigint; owner: Address }) => Hex) {
  const fromAmount = BigInt(q.get("fromAmount")!);
  const bps = BigInt(Math.round(Number(q.get("slippage")) * 10_000));
  const toAmount = fromAmount * 2n;
  const toAmountMin = (toAmount * (10_000n - bps) + 9_999n) / 10_000n;
  const owner = getAddress(q.get("fromAddress")!);
  const fromToken = getAddress(q.get("fromToken")!);
  const toToken = getAddress(q.get("toToken")!);
  return {
    id: "stub-quote",
    type: "lifi",
    tool: "stubswap",
    action: {
      fromChainId: Number(q.get("fromChain")),
      toChainId: Number(q.get("toChain")),
      fromToken: { address: fromToken.toLowerCase(), symbol: "A", decimals: 18 },
      toToken: { address: toToken.toLowerCase(), symbol: "B", decimals: 18 },
      fromAmount: fromAmount.toString(),
      slippage: Number(q.get("slippage")),
      fromAddress: owner,
      toAddress: owner,
    },
    estimate: {
      tool: "stubswap",
      fromAmount: fromAmount.toString(),
      toAmount: toAmount.toString(),
      toAmountMin: toAmountMin.toString(),
      approvalAddress: router.toLowerCase(),
      executionDuration: 30,
    },
    transactionRequest: {
      from: owner,
      to: router,
      chainId: Number(q.get("fromChain")),
      value: "0x0",
      gasLimit: "0x30d40",
      data: data ? data({ fromAmount, toAmount, toAmountMin, owner }) : swapData(fromToken, toToken, fromAmount, toAmount, owner),
    },
  };
}
const good = (q: URLSearchParams): StubReply => ({ body: quoteFor(q) });

function bearer(address: string, chainId = 31337): string {
  const iat = Math.floor(now.getTime() / 1000);
  const token = signJwt({ sub: address, chainId, iat, exp: iat + 900, iss: JWT_ISSUER, aud: JWT_AUDIENCE } as never, SECRET);
  return `Bearer ${token}`;
}

async function start(overrides: Record<string, string> = {}) {
  const config = loadConfig({
    ...base,
    SWAP_TOKENS: `${tokenA},${tokenB},${usdt}`,
    SWAP_RESET_APPROVAL_TOKENS: usdt,
    SWAP_ROUTER: router,
    SWAP_SPENDER: router,
    SIM_RPC_URL: base.RPC_URL,
    LIFI_API_URL: stub.url,
    LIFI_API_KEY: API_KEY,
    LIFI_TIMEOUT_MS: "2000",
    ...overrides,
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.forConfig(config)] })
    .overrideProvider(CLOCK)
    .useValue(clock)
    .compile();
  const app = moduleRef.createNestApplication();
  // Listening on 127.0.0.1 (rather than letting supertest listen per request) lets requests run in parallel.
  await app.listen(0, "127.0.0.1");
  apps.push(app);
  return app.getHttpServer();
}

async function proxy(port: number) {
  const p = await startProxy(port);
  proxies.push(p);
  return p;
}

/** A port nothing listens on: a proxy that is started and closed again. */
async function closedPort(): Promise<number> {
  const p = await startProxy(1);
  await p.close();
  return p.port;
}

const quoteBody = (fields: Record<string, unknown> = {}) => ({
  chainId: 31337,
  fromToken: tokenA,
  toToken: tokenB,
  fromAmount: AMOUNT.toString(),
  slippageBps: 50,
  ...fields,
});
const askQuote = (server: any, user: string, fields: Record<string, unknown> = {}) =>
  request(server).post("/swap/quotes").set("authorization", bearer(user)).send(quoteBody(fields));
const build = (server: any, user: string, id: string) =>
  request(server).post(`/swap/quotes/${id}/transactions`).set("authorization", bearer(user));

async function quoted(server: any, user: string, fields: Record<string, unknown> = {}) {
  const res = await askQuote(server, user, fields);
  expect(res.status).toBe(201);
  return res.body as { id: string; validUntil: string };
}

const rowsOf = async (user: string) =>
  Number((await db.query("SELECT count(*) FROM swap_quote WHERE address = $1", [user])).rows[0].count);

beforeAll(async () => {
  await redis.connect();
  await anvil.setBalance({ address: deployer.account.address, value: parseEther("100") });
  tokenA = await deploy("ApprovableToken");
  tokenB = await deploy("ApprovableToken");
  usdt = await deploy("ResetFirstToken");
  other = await deploy("ApprovableToken");
  router = await deploy("FakeRouter");
  stub = await startLifiStub(good);
});

afterAll(async () => {
  await stub.close();
  await redis.quit();
  await db.end();
});

beforeEach(async () => {
  now = new Date();
  stub.reset(good);
  const keys = [...(await redis.keys("rate:*")), LIFI_COOLDOWN_KEY];
  await redis.del(...keys);
});

afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(proxies.map((p) => p.close()));
  proxies = [];
  await Promise.all(apps.map((a) => a.close()));
  apps = [];
});

describe("configuration", () => {
  const swapEnv = () => ({ ...base, SWAP_TOKENS: `${tokenA},${tokenB}`, SWAP_ROUTER: router, SWAP_SPENDER: router, SIM_RPC_URL: base.RPC_URL });

  it("swaps need the pinned router, spender and simulation node once SWAP_TOKENS is set", () => {
    for (const key of ["SWAP_ROUTER", "SWAP_SPENDER", "SIM_RPC_URL"]) {
      expect(() => loadConfig({ ...swapEnv(), [key]: "" })).toThrow(`${key}: required when SWAP_TOKENS is set`);
    }
    expect(loadConfig(swapEnv()).swap?.router).toBe(router);
  });

  it("a reset-first token must be on the allowlist, and the cache must be shorter than a quote's life", () => {
    expect(() => loadConfig({ ...swapEnv(), SWAP_RESET_APPROVAL_TOKENS: other })).toThrow("must be a subset of SWAP_TOKENS");
    expect(() => loadConfig({ ...swapEnv(), QUOTE_CACHE_MS: "30000", QUOTE_TTL_MS: "30000" })).toThrow("must be less than QUOTE_TTL_MS");
  });

  it("LI.FI is reached over https only, except a local stub (the API key travels in a header)", () => {
    expect(() => loadConfig({ ...swapEnv(), LIFI_API_URL: "http://li.quest" })).toThrow("LIFI_API_URL: must be https");
    expect(loadConfig({ ...swapEnv(), LIFI_API_URL: "http://127.0.0.1:8080" }).swap?.lifiApiUrl).toBe("http://127.0.0.1:8080");
    expect(loadConfig(swapEnv()).swap?.lifiApiUrl).toBe("https://li.quest");
  });

  it("the API key is optional and never part of the config error message", () => {
    expect(loadConfig(swapEnv()).swap?.lifiApiKey).toBeUndefined();
    let message = "";
    try {
      loadConfig({ ...swapEnv(), LIFI_API_KEY: API_KEY, SWAP_ROUTER: "" });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("SWAP_ROUTER");
    expect(message).not.toContain(API_KEY);
  });

  it("without SWAP_TOKENS the swap routes answer 503", async () => {
    const server = await start({ SWAP_TOKENS: "", SWAP_RESET_APPROVAL_TOKENS: "" });
    const res = await askQuote(server, newAddress());
    expect(res.status).toBe(503);
    expect(res.body.error.message).toMatch(/not configured/);
    expect(stub.calls).toHaveLength(0);
  });
});

describe("POST /swap/quotes", () => {
  it("returns a checked quote and asks LI.FI for exactly this request, with the API key in its header", async () => {
    const server = await start();
    const user = await newUser();
    const res = await askQuote(server, user);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      chainId: 31337,
      fromToken: tokenA,
      toToken: tokenB,
      fromAmount: AMOUNT.toString(),
      toAmount: (AMOUNT * 2n).toString(),
      toAmountMin: ((AMOUNT * 2n * 9_950n) / 10_000n).toString(),
      slippageBps: 50,
      tool: "stubswap",
      validUntil: new Date(now.getTime() + 30_000).toISOString(),
    });
    expect(res.body.id).toMatch(UUID);
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0].path).toBe("/v1/quote");
    expect(Object.fromEntries(stub.calls[0].query)).toEqual({
      fromChain: "31337",
      toChain: "31337",
      fromToken: tokenA,
      toToken: tokenB,
      fromAmount: AMOUNT.toString(),
      fromAddress: user,
      toAddress: user,
      slippage: "0.005",
    });
    expect(stub.calls[0].headers["x-lifi-api-key"]).toBe(API_KEY);
    const row = (await db.query("SELECT address, chain_id FROM swap_quote WHERE public_id = $1", [res.body.id])).rows[0];
    expect(row).toEqual({ address: user, chain_id: "31337" });
  });

  it("sends no API key header when LIFI_API_KEY is not set", async () => {
    const server = await start({ LIFI_API_KEY: "" });
    expect((await askQuote(server, await newUser())).status).toBe(201);
    expect(stub.calls[0].headers["x-lifi-api-key"]).toBeUndefined();
  });

  it("accepts slippage exactly at the cap", async () => {
    const server = await start();
    expect((await askQuote(server, await newUser(), { slippageBps: 100 })).status).toBe(201);
  });

  // One field changed per case; LI.FI is never asked.
  it.each<[string, () => Record<string, unknown>, RegExp]>([
    ["another chain", () => ({ chainId: 1 }), /^chainId: this chain is not supported$/],
    ["fromToken not on the allowlist", () => ({ fromToken: other }), /^fromToken: not an allowed token$/],
    ["toToken not on the allowlist", () => ({ toToken: other }), /^toToken: not an allowed token$/],
    ["the same token on both sides", () => ({ toToken: tokenA }), /^toToken: must differ from fromToken$/],
    ["slippage above the cap", () => ({ slippageBps: 101 }), /^slippageBps: at most 100$/],
    ["zero slippage", () => ({ slippageBps: 0 }), /^slippageBps:/],
    ["a zero amount", () => ({ fromAmount: "0" }), /^fromAmount:/],
    ["an amount that is not an integer", () => ({ fromAmount: "1.5" }), /^fromAmount:/],
    ["an amount above uint256", () => ({ fromAmount: (2n ** 256n).toString() }), /^fromAmount: too large$/],
    ["an unknown field (a recipient)", () => ({ recipient: EVIL }), /recipient/],
  ])("refuses %s with 400, without asking LI.FI", async (_name, fields, message) => {
    const server = await start();
    const user = await newUser();
    const res = await askQuote(server, user, fields());
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("BAD_REQUEST");
    expect(res.body.error.message).toMatch(message);
    expect(stub.calls).toHaveLength(0);
  });

  // The aggregator's answer is untrusted: one field changed per case, each refused by its own check.
  type Quote = ReturnType<typeof quoteFor>;
  it.each<[string, string, (q: Quote) => void]>([
    ["action.fromChainId", "wrong_chain", (q) => (q.action.fromChainId = 1)],
    ["action.toChainId (a cross-chain route)", "wrong_chain", (q) => (q.action.toChainId = 10)],
    ["transactionRequest.chainId", "wrong_chain", (q) => (q.transactionRequest.chainId = 1)],
    ["action.fromToken", "wrong_from_token", (q) => (q.action.fromToken.address = other)],
    ["action.toToken", "wrong_to_token", (q) => (q.action.toToken.address = other)],
    ["action.fromAmount", "wrong_from_amount", (q) => (q.action.fromAmount = (AMOUNT * 1000n).toString())],
    ["estimate.fromAmount", "wrong_from_amount", (q) => (q.estimate.fromAmount = (AMOUNT * 1000n).toString())],
    ["action.fromAddress", "wrong_sender", (q) => (q.action.fromAddress = EVIL)],
    ["transactionRequest.from", "wrong_sender", (q) => (q.transactionRequest.from = EVIL)],
    ["action.toAddress (the recipient)", "wrong_recipient", (q) => (q.action.toAddress = EVIL)],
    ["estimate.approvalAddress (a malicious spender)", "unexpected_spender", (q) => (q.estimate.approvalAddress = EVIL)],
    ["transactionRequest.to (a malicious router)", "unexpected_router", (q) => (q.transactionRequest.to = EVIL)],
    ["transactionRequest.value (ETH sent along)", "unexpected_value", (q) => (q.transactionRequest.value = "0x1")],
    ["estimate.toAmountMin of 0", "bad_minimum", (q) => (q.estimate.toAmountMin = "0")],
    ["estimate.toAmountMin above toAmount", "bad_minimum", (q) => (q.estimate.toAmountMin = (BigInt(q.estimate.toAmount) + 1n).toString())],
    [
      "estimate.toAmountMin looser than the slippage asked for",
      "minimum_below_slippage",
      (q) => (q.estimate.toAmountMin = (BigInt(q.estimate.toAmountMin) - 1n).toString()),
    ],
    ["a missing transactionRequest", "malformed_response", (q) => delete (q as Partial<Quote>).transactionRequest],
  ])("rejects a quote with another %s (%s): 502, nothing stored", async (_field, reason, tamper) => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    stub.reset((q) => {
      const body = quoteFor(q);
      tamper(body);
      return { body };
    });
    const server = await start();
    const user = await newUser();
    const res = await askQuote(server, user);
    expect(res.status).toBe(502);
    expect(res.body.error).toEqual({ code: "QUOTE_REJECTED", message: `The aggregator's quote failed our checks (${reason})` });
    expect(await rowsOf(user)).toBe(0);
  });

  it("a LI.FI timeout is tried 3 times with backoff between, then 503", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    stub.reset((q) => ({ ...good(q), delayMs: 3_000 }));
    const server = await start({ LIFI_TIMEOUT_MS: "200" });
    const started = Date.now();
    const res = await askQuote(server, await newUser());
    const elapsed = Date.now() - started;
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("UNAVAILABLE");
    expect(stub.calls).toHaveLength(3);
    // 3 timeouts of 200 ms, then waits of at least 200 ms and 400 ms between them.
    expect(elapsed).toBeGreaterThanOrEqual(1_150);
    expect(elapsed).toBeLessThan(2_900);
  });

  it("a 5xx is tried again and the next answer is used", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    stub.reset((q, n) => (n === 1 ? { status: 502, body: { message: "bad gateway" } } : good(q)));
    const server = await start();
    expect((await askQuote(server, await newUser())).status).toBe(201);
    expect(stub.calls).toHaveLength(2);
  });

  it("a 5xx on every attempt: 503, and neither LI.FI's error body nor the API key reaches the client or the log", async () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    stub.reset(() => ({ status: 500, body: { message: "upstream detail SECRET-UPSTREAM-TEXT", code: 1000 } }));
    const server = await start();
    const res = await askQuote(server, await newUser());
    expect(res.status).toBe(503);
    expect(stub.calls).toHaveLength(3);
    const logged = errors.mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("lifi quote (attempt 3/3): HTTP 500");
    for (const secret of [API_KEY, "SECRET-UPSTREAM-TEXT"]) {
      expect(logged).not.toContain(secret);
      expect(JSON.stringify(res.body)).not.toContain(secret);
    }
  });

  it("a 200 that is not JSON is tried again, and its text reaches neither the log nor the client", async () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    stub.reset(() => ({ raw: "key=SECRET-UPSTREAM-TEXT, not JSON" }));
    const server = await start();
    const res = await askQuote(server, await newUser());
    expect(res.status).toBe(503);
    expect(stub.calls).toHaveLength(3);
    const logged = errors.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).toContain("lifi quote (attempt 3/3): unreadable answer (SyntaxError)");
    expect(logged).not.toContain("SECRET");
    expect(JSON.stringify(res.body)).not.toContain("SECRET");
  });

  it("LI.FI unreachable: 503 after 3 attempts, the cause logged without the URL", async () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    const server = await start({ LIFI_API_URL: `http://127.0.0.1:${await closedPort()}` });
    const res = await askQuote(server, await newUser());
    expect(res.status).toBe(503);
    const logged = errors.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).toContain("lifi quote (attempt 3/3): TypeError: fetch failed <- Error [ECONNREFUSED]");
    expect(logged).not.toContain("fromAddress");
  });

  it("a 429 is not retried; quotes pause for every account and instance until LI.FI's reset time, then resume", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    stub.reset((q, n) => (n === 1 ? { status: 429, headers: { "ratelimit-reset": "2" }, body: { code: 1005 } } : good(q)));
    const one = await start();
    const two = await start();
    const first = await askQuote(one, await newUser());
    expect(first.status).toBe(503);
    expect(first.headers["retry-after"]).toBe("2");
    expect(stub.calls).toHaveLength(1);
    const ttl = await redis.pttl(LIFI_COOLDOWN_KEY);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(2_000);

    const second = await askQuote(two, await newUser()); // another account, on another instance
    expect(second.status).toBe(503);
    expect(Number(second.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(stub.calls).toHaveLength(1);

    const deadline = Date.now() + 4_000;
    while ((await redis.exists(LIFI_COOLDOWN_KEY)) && Date.now() < deadline) await sleep(50);
    expect((await askQuote(two, await newUser())).status).toBe(201);
    expect(stub.calls).toHaveLength(2);
  });

  it("the cooldown length: LI.FI's ratelimit-reset, else Retry-After, else 60 s; always within 1 s and 2 h", () => {
    const after = (h: Record<string, string>) => cooldownSeconds(new Headers(h));
    expect(after({ "ratelimit-reset": "30", "retry-after": "5" })).toBe(30);
    expect(after({ "retry-after": "5" })).toBe(5);
    expect(after({})).toBe(60);
    expect(after({ "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" })).toBe(60); // a date form is not read
    expect(after({ "ratelimit-reset": "0" })).toBe(1);
    expect(after({ "ratelimit-reset": "999999" })).toBe(7_200);
  });

  it("LI.FI 401 (our key refused): 503, not tried again, logged with the status only", async () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    stub.reset(() => ({ status: 401, body: { message: "SECRET-UPSTREAM-TEXT" } }));
    const server = await start();
    const res = await askQuote(server, await newUser());
    expect(res.status).toBe(503);
    expect(stub.calls).toHaveLength(1);
    const logged = errors.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).toContain("lifi quote: HTTP 401");
    expect(logged).not.toContain("SECRET-UPSTREAM-TEXT");
    expect(logged).not.toContain(API_KEY);
  });

  it("a redirect from LI.FI is not followed (the API key would go to the other host): 503, not tried again", async () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    const elsewhere = await startLifiStub(good);
    try {
      stub.reset(() => ({ status: 302, headers: { location: `${elsewhere.url}/v1/quote` } }));
      const server = await start();
      const res = await askQuote(server, await newUser());
      expect(res.status).toBe(503);
      expect(stub.calls).toHaveLength(1);
      expect(elsewhere.calls).toHaveLength(0);
      expect(errors.mock.calls.map((args) => args.join(" ")).join("\n")).toContain("lifi quote: HTTP 302");
    } finally {
      await elsewhere.close();
    }
  });

  // Through the HTTP route the swap rate limit already refuses without Redis, before the cooldown is read;
  // so these call Lifi directly, with a Redis whose commands fail.
  describe("the LI.FI cooldown when Redis fails", () => {
    const lifiWith = (redis: { pttl?: () => Promise<number>; set?: () => Promise<unknown> }) =>
      new Lifi(
        loadConfig({
          ...base,
          SWAP_TOKENS: `${tokenA},${tokenB}`,
          SWAP_ROUTER: router,
          SWAP_SPENDER: router,
          SIM_RPC_URL: base.RPC_URL,
          LIFI_API_URL: stub.url,
        }),
        { redis } as unknown as RedisClient,
      );
    const params = () => ({ chainId: 31337, fromToken: tokenA, toToken: tokenB, fromAmount: AMOUNT, owner: EVIL, slippageBps: 50 });

    it.each([
      ["fails", () => Promise.reject(new Error("redis down"))],
      ["never answers", () => new Promise<number>(() => {})],
    ])("the cooldown read %s: 503 and LI.FI is not asked (fail closed)", async (_name, pttl) => {
      const errors = jest.spyOn(console, "error").mockImplementation(() => {});
      await expect(lifiWith({ pttl }).quote(params())).rejects.toMatchObject({ status: 503, code: "UNAVAILABLE" });
      expect(stub.calls).toHaveLength(0);
      expect(errors.mock.calls.map((args) => args.join(" ")).join("\n")).toContain("lifi cooldown:");
    });

    it("a 429 whose cooldown cannot be stored is still refused with LI.FI's reset time, and the failure is logged", async () => {
      const errors = jest.spyOn(console, "error").mockImplementation(() => {});
      stub.reset(() => ({ status: 429, headers: { "ratelimit-reset": "7" }, body: { code: 1005 } }));
      const lifi = lifiWith({ pttl: async () => -2, set: () => Promise.reject(new Error("redis down")) });
      await expect(lifi.quote(params())).rejects.toMatchObject({ status: 503, retryAfterSeconds: 7 });
      expect(stub.calls).toHaveLength(1);
      expect(errors.mock.calls.map((args) => args.join(" ")).join("\n")).toContain("lifi cooldown not stored: Error: redis down");
    });
  });

  it.each([
    [404, "No route found for this swap"],
    [400, "The aggregator cannot quote this swap"],
  ])("LI.FI %i is 'no route' (422), not tried again", async (status, message) => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    stub.reset(() => ({ status, body: { message: "SECRET-UPSTREAM-TEXT" } }));
    const server = await start();
    const res = await askQuote(server, await newUser());
    expect(res.status).toBe(422);
    expect(res.body.error).toEqual({ code: "NO_ROUTE", message });
    expect(stub.calls).toHaveLength(1);
  });

  it("an identical request within QUOTE_CACHE_MS is answered from the cache and keeps the first validity", async () => {
    const server = await start();
    const user = await newUser();
    const t0 = now.getTime();
    const first = await quoted(server, user);
    now = new Date(t0 + 4_999);
    const second = await quoted(server, user);
    expect(stub.calls).toHaveLength(1);
    expect(second.validUntil).toBe(first.validUntil);
    expect(second.id).not.toBe(first.id); // each answer is its own stored quote
    now = new Date(t0 + 5_000);
    const third = await quoted(server, user);
    expect(stub.calls).toHaveLength(2);
    expect(third.validUntil).toBe(new Date(t0 + 35_000).toISOString());
  });

  it("identical requests at once share one LI.FI call (with the cache off)", async () => {
    stub.reset((q) => ({ ...good(q), delayMs: 300 }));
    const server = await start({ QUOTE_CACHE_MS: "0" });
    const user = await newUser();
    const answers = await Promise.all(Array.from({ length: 5 }, () => askQuote(server, user)));
    expect(answers.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    expect(stub.calls).toHaveLength(1);
    // With the cache off, the next request asks again.
    stub.reset(good);
    expect((await askQuote(server, user)).status).toBe(201);
    expect(stub.calls).toHaveLength(1);
  });

  it("another account's identical request, or the same one with another slippage, is not answered from the cache", async () => {
    const server = await start();
    const [alice, bob] = [await newUser(), await newUser()];
    await quoted(server, alice);
    await quoted(server, bob);
    expect(stub.calls.map((c) => c.query.get("fromAddress"))).toEqual([alice, bob]);
    const tighter = await askQuote(server, alice, { slippageBps: 30 });
    expect(tighter.status).toBe(201);
    expect(tighter.body.slippageBps).toBe(30);
    expect(stub.calls).toHaveLength(3);
  });

  it("a rejected quote is not cached", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    stub.reset((q, n) => {
      const body = quoteFor(q);
      if (n === 1) body.estimate.approvalAddress = EVIL;
      return { body };
    });
    const server = await start();
    const user = await newUser();
    expect((await askQuote(server, user)).status).toBe(502);
    expect((await askQuote(server, user)).status).toBe(201);
    expect(stub.calls).toHaveLength(2);
  });

  it("past 20 swap requests a minute an address gets 429 with Retry-After, and LI.FI is not asked", async () => {
    const server = await start();
    const user = await newUser();
    for (let i = 0; i < 20; i++) {
      expect((await askQuote(server, user, { fromAmount: (AMOUNT + BigInt(i)).toString() })).status).toBe(201);
    }
    const res = await askQuote(server, user, { fromAmount: (AMOUNT + 99n).toString() });
    expect(res.status).toBe(429);
    expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(stub.calls).toHaveLength(20);
    expect((await askQuote(server, await newUser())).status).toBe(201); // per address
  });

  it("with Redis unreachable quotes and builds answer 503 (the swap limit fails closed) and LI.FI is not asked", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    const redisProxy = await proxy(REDIS_PORT);
    const server = await start({ REDIS_URL: `redis://127.0.0.1:${redisProxy.port}` });
    await redisProxy.close();
    const user = await newUser();
    const res = await askQuote(server, user);
    expect(res.status).toBe(503);
    expect(stub.calls).toHaveLength(0);
    // A build needs no LI.FI; it is refused by the limit, before the quote is even looked up (else 404).
    expect((await build(server, user, randomUUID())).status).toBe(503);
  });

  it("needs a token", async () => {
    const server = await start();
    expect((await request(server).post("/swap/quotes").send(quoteBody())).status).toBe(401);
    expect((await request(server).post(`/swap/quotes/${randomUUID()}/transactions`)).status).toBe(401);
    expect(stub.calls).toHaveLength(0);
  });
});

describe("POST /swap/quotes/:id/transactions", () => {
  it("returns an exact-amount approve and the swap, unsigned and simulated, and leaves the chain as it was", async () => {
    const server = await start();
    const user = await newUser();
    const q = await quoted(server, user);
    const before = await stateOf(user);
    const res = await build(server, user, q.id);
    expect(res.status).toBe(200);
    const txs = res.body.transactions;
    expect(txs).toHaveLength(2);
    // Unsigned: no nonce, no fees, no signature.
    for (const tx of txs) expect(Object.keys(tx).sort()).toEqual(["chainId", "data", "from", "to", "value"]);
    expect(txs[0]).toMatchObject({ from: user, to: tokenA, value: "0", chainId: 31337 });
    expect(decodeFunctionData({ abi: erc20Abi, data: txs[0].data })).toEqual({ functionName: "approve", args: [router, AMOUNT] });
    expect(txs[1]).toMatchObject({ from: user, to: router, value: "0", chainId: 31337 });
    expect(decodeFunctionData({ abi: ROUTER_ABI, data: txs[1].data })).toEqual({
      functionName: "swap",
      args: [tokenA, tokenB, AMOUNT, AMOUNT * 2n, user],
    });
    expect(res.body).toMatchObject({ quoteId: q.id, validUntil: q.validUntil });
    expect(res.body.simulation).toMatchObject({ paid: AMOUNT.toString(), received: (AMOUNT * 2n).toString() });
    expect(await stateOf(user)).toEqual(before);
    // The impersonation ended with the simulation: anvil no longer sends as this user.
    await expect(anvil.sendTransaction({ account: user, chain: null, to: user, value: 0n })).rejects.toThrow();
  });

  it("needs no approve when the allowance already covers the amount (exactly the amount here)", async () => {
    const server = await start();
    const user = await newUser();
    await approveAs(user, tokenA, router, AMOUNT);
    const q = await quoted(server, user);
    const res = await build(server, user, q.id);
    expect(res.status).toBe(200);
    expect(res.body.transactions.map((t: { to: string }) => t.to)).toEqual([router]);
  });

  it("replaces a smaller allowance with the exact amount: not the difference, not unlimited", async () => {
    const server = await start();
    const user = await newUser();
    await approveAs(user, tokenA, router, 1n);
    const q = await quoted(server, user);
    const res = await build(server, user, q.id);
    expect(res.status).toBe(200);
    expect(res.body.transactions).toHaveLength(2);
    expect(decodeFunctionData({ abi: erc20Abi, data: res.body.transactions[0].data }).args).toEqual([router, AMOUNT]);
  });

  it("a reset-first token (like USDT) with an allowance left gets approve(0), then approve(amount); the simulation passes", async () => {
    const server = await start();
    const user = await newUser();
    await mint(usdt, user, AMOUNT * 10n);
    await approveAs(user, usdt, router, 1n);
    const q = await quoted(server, user, { fromToken: usdt });
    const before = await stateOf(user);
    const res = await build(server, user, q.id);
    expect(res.status).toBe(200);
    const txs = res.body.transactions;
    expect(txs.map((t: { to: string }) => t.to)).toEqual([usdt, usdt, router]);
    expect(decodeFunctionData({ abi: erc20Abi, data: txs[0].data }).args).toEqual([router, 0n]);
    expect(decodeFunctionData({ abi: erc20Abi, data: txs[1].data }).args).toEqual([router, AMOUNT]);
    expect(await stateOf(user)).toEqual(before);
  });

  it("an ordinary token with an allowance left is not reset to 0 first", async () => {
    const server = await start();
    const user = await newUser();
    await approveAs(user, tokenA, router, 1n);
    const q = await quoted(server, user);
    const res = await build(server, user, q.id);
    expect(res.body.transactions.map((t: { to: string }) => t.to)).toEqual([tokenA, router]);
  });

  it("a reset-first token with no allowance needs one approve", async () => {
    const server = await start();
    const user = await newUser();
    await mint(usdt, user, AMOUNT * 10n);
    const q = await quoted(server, user, { fromToken: usdt });
    const res = await build(server, user, q.id);
    expect(res.status).toBe(200);
    expect(res.body.transactions.map((t: { to: string }) => t.to)).toEqual([usdt, router]);
  });

  it("an expired quote is refused with 410; a millisecond before its expiry it is built", async () => {
    const server = await start();
    const user = await newUser();
    const q = await quoted(server, user);
    const expiry = new Date(q.validUntil).getTime();
    now = new Date(expiry - 1);
    expect((await build(server, user, q.id)).status).toBe(200);
    now = new Date(expiry);
    const res = await build(server, user, q.id);
    expect(res.status).toBe(410);
    expect(res.body.error).toEqual({ code: "QUOTE_EXPIRED", message: "This quote has expired; ask for a new one" });
  });

  it("a quote that expires while its simulation runs is refused with 410 afterwards, and the chain is left as it was", async () => {
    const simProxy = await proxy(RPC_PORT);
    const server = await start({ SIM_RPC_URL: `http://127.0.0.1:${simProxy.port}` });
    const user = await newUser();
    const q = await quoted(server, user);
    const before = await stateOf(user);
    now = new Date(new Date(q.validUntil).getTime() - 1);
    // Slow the simulation node, and move the clock past the expiry once the simulated approve is mined.
    simProxy.delay(100);
    const pending = build(server, user, q.id).then((r) => r); // `then` sends it now
    const deadline = Date.now() + 10_000;
    while ((await anvil.getTransactionCount({ address: user })) === before.nonce && Date.now() < deadline) await sleep(5);
    expect(Date.now()).toBeLessThan(deadline);
    now = new Date(q.validUntil);
    const res = await pending;
    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe("QUOTE_EXPIRED");
    expect(await stateOf(user)).toEqual(before);
  });

  it("another account's quote, an unknown id and a malformed id are all 404", async () => {
    const server = await start();
    const alice = await newUser();
    const q = await quoted(server, alice);
    for (const [user, id] of [
      [await newUser(), q.id],
      [alice, randomUUID()],
      [alice, "1"],
    ]) {
      const res = await build(server, user, id);
      expect(res.status).toBe(404);
      expect(res.body.error).toEqual({ code: "NOT_FOUND", message: "Quote not found" });
    }
    // The same address signed in on another chain does not own it either.
    const otherChain = await request(server).post(`/swap/quotes/${q.id}/transactions`).set("authorization", bearer(alice, 1));
    expect(otherChain.status).toBe(404);
  });

  // Calldata that passes every check on the quote's JSON but does something else on chain.
  type Calldata = (a: { fromAmount: bigint; toAmount: bigint; toAmountMin: bigint; owner: Address }) => Hex;
  const noSetup = async () => {};
  it.each<[string, Calldata, RegExp, (user: Address) => Promise<void>]>([
    [
      "pays the output to someone else",
      (a) => swapData(tokenA, tokenB, a.fromAmount, a.toAmount, EVIL),
      /^Simulation refused this swap: it would deliver 0, below the minimum \d+$/,
      noSetup,
    ],
    [
      "delivers less than the minimum",
      (a) => swapData(tokenA, tokenB, a.fromAmount, a.toAmountMin - 1n, a.owner),
      /below the minimum/,
      noSetup,
    ],
    [
      "reverts",
      () => encodeFunctionData({ abi: ROUTER_ABI, functionName: "broken" }),
      /^Simulation refused this swap: transaction 2 of 2 reverted$/,
      noSetup,
    ],
    [
      "takes more than quoted from an account with a larger allowance",
      (a) => swapData(tokenA, tokenB, a.fromAmount + 1n, a.toAmount, a.owner),
      /^Simulation refused this swap: it would take \d+ of the token sold, not the quoted \d+$/,
      (user) => approveAs(user, tokenA, router, AMOUNT * 5n),
    ],
    [
      "also pulls another token the account had approved",
      (a) =>
        encodeFunctionData({
          abi: ROUTER_ABI,
          functionName: "swapAndTake",
          args: [tokenA, tokenB, a.fromAmount, a.toAmount, other, 5n],
        }),
      /^Simulation refused this swap: it would move another asset \(0x[0-9a-fA-F]{40}\) out of the account$/,
      async (user) => {
        await mint(other, user, 5n);
        await approveAs(user, other, router, 5n);
      },
    ],
  ])("a swap that %s is refused (422) and the chain is left as it was", async (_name, calldata, message, setup) => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    stub.reset((q) => ({ body: quoteFor(q, calldata) }));
    const server = await start();
    const user = await newUser();
    await setup(user);
    const q = await quoted(server, user);
    const before = await stateOf(user);
    const res = await build(server, user, q.id);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("SIMULATION_FAILED");
    expect(res.body.error.message).toMatch(message);
    expect(await stateOf(user)).toEqual(before);
  });

  it("an account without ETH for gas: the simulation says so (422)", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    const server = await start();
    const user = await newUser(0n);
    const q = await quoted(server, user);
    const res = await build(server, user, q.id);
    expect(res.status).toBe(422);
    expect(res.body.error.message).toBe("Simulation refused this swap: transaction 1 of 2 cannot pay for gas");
  });

  it("the allowance cannot be read (RPC unreachable): 503, nothing simulated", async () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    const rpcProxy = await proxy(RPC_PORT);
    const server = await start({ RPC_URL: `http://127.0.0.1:${rpcProxy.port}` });
    const user = await newUser();
    const q = await quoted(server, user);
    await rpcProxy.close();
    const res = await build(server, user, q.id);
    expect(res.status).toBe(503);
    expect(errors.mock.calls.flat().map(String).join("\n")).toContain("swap allowance:");
  });

  it("the simulation node is unreachable: 503, and builds work again once it is back", async () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    const simProxy = await proxy(RPC_PORT);
    const server = await start({ SIM_RPC_URL: `http://127.0.0.1:${simProxy.port}` });
    const user = await newUser();
    const q = await quoted(server, user);
    simProxy.blackhole();
    const res = await build(server, user, q.id);
    expect(res.status).toBe(503);
    expect(errors.mock.calls.flat().map(String).join("\n")).toContain("swap simulation:");
    // Same instance: a failed simulation must not leave the one-at-a-time queue stuck.
    simProxy.restore();
    expect((await build(server, user, q.id)).status).toBe(200);
  });

  it("two builds at once, with the simulation node delayed, each see only their own swap and nothing stays", async () => {
    const simProxy = await proxy(RPC_PORT);
    const server = await start({ SIM_RPC_URL: `http://127.0.0.1:${simProxy.port}` });
    const user = await newUser();
    const one = await quoted(server, user, { fromAmount: AMOUNT.toString() });
    const two = await quoted(server, user, { fromAmount: (AMOUNT * 2n).toString() });
    const before = await stateOf(user);
    simProxy.delay(25);
    const [a, b] = await Promise.all([build(server, user, one.id), build(server, user, two.id)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.simulation.paid).toBe(AMOUNT.toString());
    expect(b.body.simulation.paid).toBe((AMOUNT * 2n).toString());
    expect(await stateOf(user)).toEqual(before);
  });

  it("the simulation node fails after the approve is mined: the next simulation first reverts what was left", async () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    const simProxy = await proxy(RPC_PORT);
    const server = await start({ SIM_RPC_URL: `http://127.0.0.1:${simProxy.port}` });
    const [alice, bob] = [await newUser(), await newUser()];
    const qa = await quoted(server, alice);
    const qb = await quoted(server, bob);
    const [aliceBefore, bobBefore] = [await stateOf(alice), await stateOf(bob)];
    // Slow the node, and cut it as soon as the simulated approve (alice's first transaction) is mined.
    simProxy.delay(100);
    const first = build(server, alice, qa.id).then((r) => r); // `then` sends it now
    const deadline = Date.now() + 10_000;
    while ((await anvil.getTransactionCount({ address: alice })) === aliceBefore.nonce && Date.now() < deadline) await sleep(5);
    simProxy.blackhole();
    expect((await first).status).toBe(503);
    // The half-run simulation is still on the chain: the approve stayed, and the clean-up failure is logged.
    expect((await stateOf(alice)).allowanceA).toBe(AMOUNT);
    expect(errors.mock.calls.map((args) => args.join(" ")).join("\n")).toContain("simulation restore after a failure");

    simProxy.restore();
    // Bob's build, the next simulation, reverts alice's leftovers before it runs.
    const second = await build(server, bob, qb.id);
    expect(second.status).toBe(200);
    expect(await stateOf(alice)).toEqual(aliceBefore);
    expect(await stateOf(bob)).toEqual(bobBefore);
    await expect(anvil.sendTransaction({ account: alice, chain: null, to: alice, value: 0n })).rejects.toThrow();
  });

  it("the reply to a revert is lost (anvil did revert): the next simulation sees the node back at the snapshot's block and runs", async () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    const simProxy = await proxy(RPC_PORT);
    const server = await start({ SIM_RPC_URL: `http://127.0.0.1:${simProxy.port}` });
    const [alice, bob] = [await newUser(), await newUser()];
    const qa = await quoted(server, alice);
    const qb = await quoted(server, bob);
    const [aliceBefore, bobBefore] = [await stateOf(alice), await stateOf(bob)];
    simProxy.dropReplyTo('"evm_revert"');
    // The revert runs on anvil, the gateway waits out its 5 s RPC timeout and answers 503.
    expect((await build(server, alice, qa.id)).status).toBe(503);
    expect(await stateOf(alice)).toEqual(aliceBefore);
    // The next simulation's revert of the same snapshot id answers false; the node is at the snapshot's block.
    expect((await build(server, bob, qb.id)).status).toBe(200);
    expect(await stateOf(bob)).toEqual(bobBefore);
    expect(errors.mock.calls.length).toBeGreaterThan(0);
    // Alice's impersonation was stopped on the way.
    await expect(anvil.sendTransaction({ account: alice, chain: null, to: alice, value: 0n })).rejects.toThrow();
  });

  it("a revert answered false while the node is not at the snapshot's block keeps simulations refused (fail closed)", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    const simProxy = await proxy(RPC_PORT);
    const server = await start({ SIM_RPC_URL: `http://127.0.0.1:${simProxy.port}` });
    const [alice, bob] = [await newUser(), await newUser()];
    const qa = await quoted(server, alice);
    const qb = await quoted(server, bob);
    simProxy.dropReplyTo('"evm_revert"');
    expect((await build(server, alice, qa.id)).status).toBe(503);
    await anvil.mine({ blocks: 1 }); // the node moved on: the gateway cannot tell that its revert ran
    expect((await build(server, bob, qb.id)).status).toBe(503);
    expect((await build(server, bob, qb.id)).status).toBe(503);
    await anvil.stopImpersonatingAccount({ address: alice }); // leave anvil as other tests expect it
  });

  it(`at most ${SIM_QUEUE_LIMIT} simulations wait or run per instance; one more is refused at once with 503`, async () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    const simProxy = await proxy(RPC_PORT);
    const server = await start({ SIM_RPC_URL: `http://127.0.0.1:${simProxy.port}` });
    const users: Address[] = [];
    const ids: string[] = [];
    for (let i = 0; i < SIM_QUEUE_LIMIT + 2; i++) {
      users.push(await newUser());
      ids.push((await quoted(server, users[i])).id);
    }
    simProxy.delay(50);
    const answers = await Promise.all(users.map((user, i) => build(server, user, ids[i]).then((r) => r)));
    const statuses = answers.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(SIM_QUEUE_LIMIT);
    expect(statuses.filter((s) => s === 503)).toHaveLength(2);
    expect(errors.mock.calls.map((args) => args.join(" ")).join("\n")).toContain(`simulation queue is full (${SIM_QUEUE_LIMIT})`);
    // Once the queue has drained, a refused build goes through.
    const refused = statuses.indexOf(503);
    expect((await build(server, users[refused], ids[refused])).status).toBe(200);
  });

  it("with a router that pulls through a separate spender: approvals and the allowance read name the spender, the swap goes to the router", async () => {
    const spender = await deploy("FakeSpender");
    const viaSpender = await deploy("SpenderRouter", [spender]);
    stub.reset((q) => {
      const body = quoteFor(q);
      body.estimate.approvalAddress = spender;
      body.transactionRequest.to = viaSpender;
      return { body };
    });
    const server = await start({ SWAP_ROUTER: viaSpender, SWAP_SPENDER: spender });
    const allowanceOf = (user: Address, who: Address) =>
      anvil.readContract({ address: tokenA, abi: erc20Abi, functionName: "allowance", args: [user, who] });

    // No allowance: approve the spender, then call the router; the simulation passes (the spender pulls).
    const fresh = await newUser();
    const one = await build(server, fresh, (await quoted(server, fresh)).id);
    expect(one.status).toBe(200);
    expect(one.body.transactions.map((t: { to: string }) => t.to)).toEqual([tokenA, viaSpender]);
    expect(decodeFunctionData({ abi: erc20Abi, data: one.body.transactions[0].data })).toEqual({
      functionName: "approve",
      args: [spender, AMOUNT],
    });

    // An allowance for the router does not count: the spender still gets its approve.
    const routerApproved = await newUser();
    await approveAs(routerApproved, tokenA, viaSpender, AMOUNT);
    const two = await build(server, routerApproved, (await quoted(server, routerApproved)).id);
    expect(two.status).toBe(200);
    expect(two.body.transactions.map((t: { to: string }) => t.to)).toEqual([tokenA, viaSpender]);

    // An allowance for the spender does: only the swap.
    const spenderApproved = await newUser();
    await approveAs(spenderApproved, tokenA, spender, AMOUNT);
    const three = await build(server, spenderApproved, (await quoted(server, spenderApproved)).id);
    expect(three.status).toBe(200);
    expect(three.body.transactions.map((t: { to: string }) => t.to)).toEqual([viaSpender]);
    expect(await allowanceOf(spenderApproved, spender)).toBe(AMOUNT); // the simulation was reverted
  });
});
