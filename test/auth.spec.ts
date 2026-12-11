// Module A: sign-in with Ethereum, JWT, rate limits and the audit log, against real PostgreSQL, Redis and anvil.
// The test plays the wallet: it holds throwaway keys and signs; the gateway never sees a key.
import "reflect-metadata";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import Redis from "ioredis";
import request from "supertest";
import { generatePrivateKey, privateKeyToAccount, PrivateKeyAccount } from "viem/accounts";
import { createSiweMessage, CreateSiweMessageParameters } from "viem/siwe";

import { AppModule } from "../src/app.module";
import { CLOCK } from "../src/common";
import { loadConfig } from "../src/config";
import { Database } from "../src/database";
import { JWT_AUDIENCE, JWT_ISSUER, signJwt } from "../src/jwt";
import { ipBucket } from "../src/rate-limit";
import { startProxy, TcpProxy } from "./tcp-proxy";

const SECRET = "test-only-secret-at-least-32-characters-long";
const env = {
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55433/gateway_test",
  REDIS_URL: process.env.REDIS_URL ?? "redis://127.0.0.1:56380",
  RPC_URL: process.env.RPC_URL ?? "http://127.0.0.1:58546",
  JWT_SECRET: SECRET,
};
const DOMAIN = "localhost:3000"; // SIWE_DOMAIN's default
const CHAIN_ID = 31337;
const NOTHING_LISTENING = "127.0.0.1:1";

// A fixed clock for SIWE and JWT times; tests move it forward by assigning `now`.
const START = new Date("2026-12-10T10:00:00.000Z");
let now = START;
const clock = { now: () => now };

let app: INestApplication | undefined;
let proxies: TcpProxy[] = [];
const redis = new Redis(env.REDIS_URL, { lazyConnect: true });

async function start(overrides: Record<string, string> = {}) {
  const config = loadConfig({ ...env, ...overrides });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.forConfig(config)] })
    .overrideProvider(CLOCK)
    .useValue(clock)
    .compile();
  app = moduleRef.createNestApplication();
  // Listening on 127.0.0.1 (rather than letting supertest listen per request) lets requests run in parallel.
  await app.listen(0, "127.0.0.1");
  return app.getHttpServer();
}

beforeAll(() => redis.connect());
afterAll(() => redis.quit());
beforeEach(async () => {
  now = START;
  const keys = await redis.keys("rate:*");
  if (keys.length) await redis.del(...keys);
});
afterEach(async () => {
  await Promise.all(proxies.map((p) => p.close()));
  proxies = [];
  await app?.close();
  app = undefined;
});

const newAccount = () => privateKeyToAccount(generatePrivateKey());

async function getNonce(server: unknown): Promise<string> {
  const res = await request(server as never).get("/auth/nonce");
  expect(res.status).toBe(200);
  return res.body.nonce;
}

/** What a wallet would sign; `fields` overrides any part of it. */
function siweMessage(account: PrivateKeyAccount, nonce: string, fields: Partial<CreateSiweMessageParameters> = {}) {
  return createSiweMessage({
    address: account.address,
    domain: DOMAIN,
    uri: `http://${DOMAIN}`,
    version: "1",
    chainId: CHAIN_ID,
    nonce,
    statement: "Sign in to wallet-gateway",
    issuedAt: now,
    expirationTime: new Date(now.getTime() + 5 * 60_000),
    ...fields,
  });
}

async function signed(account: PrivateKeyAccount, nonce: string, fields: Partial<CreateSiweMessageParameters> = {}) {
  const message = siweMessage(account, nonce, fields);
  return { message, signature: await account.signMessage({ message }) };
}

const verify = (server: unknown, body: object) => request(server as never).post("/auth/verify").send(body);
const me = (server: unknown, token: string) => request(server as never).get("/auth/me").set("authorization", `Bearer ${token}`);

async function signIn(server: unknown, account = newAccount()) {
  const res = await verify(server, await signed(account, await getNonce(server)));
  expect(res.status).toBe(200);
  return { account, token: res.body.token as string };
}

async function auditRows(address: string) {
  return app!
    .get(Database)
    .query<{ result: string; reason: string | null; ip: string | null; chain_id: string | null }>(
      "SELECT result, reason, ip, chain_id FROM audit_log WHERE address = $1 ORDER BY id",
      [address],
    );
}

/** A token with these claims (valid ones by default), signed with `secret`. */
function token(claims: Partial<Record<string, unknown>> = {}, secret = SECRET) {
  const iat = Math.floor(now.getTime() / 1000);
  const base = { sub: newAccount().address, chainId: CHAIN_ID, iat, exp: iat + 900, iss: JWT_ISSUER, aud: JWT_AUDIENCE };
  return signJwt({ ...base, ...claims } as never, secret);
}

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

describe("sign-in with Ethereum", () => {
  it("a signed message gets a JWT that /auth/me accepts, and the sign-in is audited", async () => {
    const server = await start();
    const account = newAccount();
    const res = await verify(server, await signed(account, await getNonce(server)));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ token: expect.any(String), expiresAt: "2026-12-10T10:15:00.000Z", address: account.address });

    const who = await me(server, res.body.token);
    expect(who.status).toBe(200);
    expect(who.body).toEqual({ address: account.address, chainId: CHAIN_ID });
    expect(await auditRows(account.address)).toEqual([{ result: "ok", reason: null, ip: "127.0.0.1", chain_id: "31337" }]);
  });

  it("keeps the nonce in Redis for at most 5 minutes", async () => {
    const nonce = await getNonce(await start());
    const ttl = await redis.pttl(`siwe:nonce:${nonce}`);
    expect(ttl).toBeGreaterThan(290_000);
    expect(ttl).toBeLessThanOrEqual(300_000);
  });

  it("refuses the same signature a second time (replay)", async () => {
    const server = await start();
    const account = newAccount();
    const body = await signed(account, await getNonce(server));
    expect((await verify(server, body)).status).toBe(200);
    const again = await verify(server, body);
    expect(again.status).toBe(401);
    expect(again.body).toEqual({ error: { code: "UNAUTHORIZED", message: "Sign-in refused" } });
    expect((await auditRows(account.address)).map((r) => r.reason)).toEqual([null, "nonce_unknown_or_used"]);
  });

  it("lets only one of five identical requests sent at once sign in, even with slow Redis round trips", async () => {
    // Against local Redis each request finishes its nonce lookup in well under a millisecond, before the
    // next one starts, so GET-then-DEL would pass too. Delaying Redis traffic 40 ms each way makes the
    // requests overlap: with GET then DEL, all five would read the nonce before any deleted it.
    const redisProxy = await startProxy(56380);
    proxies = [redisProxy];
    const server = await start({ REDIS_URL: `redis://127.0.0.1:${redisProxy.port}` });
    const body = await signed(newAccount(), await getNonce(server));
    redisProxy.delay(40);
    const results = await Promise.all(Array.from({ length: 5 }, () => verify(server, body)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 401, 401, 401, 401]);
  });

  it("refuses a nonce the server never issued", async () => {
    const server = await start();
    const account = newAccount();
    expect((await verify(server, await signed(account, "abcdef0123456789abcdef0123456789"))).status).toBe(401);
    expect((await auditRows(account.address)).map((r) => r.reason)).toEqual(["nonce_unknown_or_used"]);
  });

  it("refuses a message signed for another domain, in the domain or in the URI", async () => {
    const server = await start();
    const account = newAccount();
    const nonce = await getNonce(server);
    // Each case changes one field, so each check is tested on its own.
    const domainOnly = await signed(account, nonce, { domain: "evil.example" });
    const uriOnly = await signed(account, nonce, { uri: "https://evil.example/login" });
    expect((await verify(server, domainOnly)).status).toBe(401);
    expect((await verify(server, uriOnly)).status).toBe(401);
    expect((await auditRows(account.address)).map((r) => r.reason)).toEqual(["wrong_domain", "wrong_domain"]);
  });

  it("refuses a message for another chain", async () => {
    const server = await start();
    const account = newAccount();
    expect((await verify(server, await signed(account, await getNonce(server), { chainId: 1 }))).status).toBe(401);
    expect(await auditRows(account.address)).toEqual([expect.objectContaining({ reason: "wrong_chain", chain_id: "1" })]);
  });

  it("refuses an expired message and one that is not valid yet", async () => {
    const server = await start();
    const account = newAccount();
    const nonce = await getNonce(server);
    const expired = await signed(account, nonce, {
      issuedAt: new Date(START.getTime() - 10 * 60_000),
      expirationTime: new Date(START.getTime() - 1_000),
    });
    const early = await signed(account, nonce, { notBefore: new Date(START.getTime() + 60_000) });
    expect((await verify(server, expired)).status).toBe(401);
    expect((await verify(server, early)).status).toBe(401);
    expect((await auditRows(account.address)).map((r) => r.reason)).toEqual(["expired", "not_yet_valid"]);
  });

  it("refuses a message signed by another key", async () => {
    const server = await start();
    const victim = newAccount();
    const message = siweMessage(victim, await getNonce(server));
    const res = await verify(server, { message, signature: await newAccount().signMessage({ message }) });
    expect(res.status).toBe(401);
    expect((await auditRows(victim.address)).map((r) => r.reason)).toEqual(["bad_signature"]);
  });

  it("a refused attempt does not use up the nonce", async () => {
    const server = await start();
    const account = newAccount();
    const nonce = await getNonce(server);
    const message = siweMessage(account, nonce);
    expect((await verify(server, { message, signature: await newAccount().signMessage({ message }) })).status).toBe(401);
    expect((await verify(server, { message, signature: await account.signMessage({ message }) })).status).toBe(200);
  });

  it("answers 400 to a body that is not { message, signature }, and 401 to text that is not a SIWE message", async () => {
    const server = await start();
    expect((await verify(server, { message: "hello" })).status).toBe(400);
    expect((await verify(server, { message: "hello", signature: "not hex" })).status).toBe(400);
    const account = newAccount();
    const res = await verify(server, { message: "hello", signature: await account.signMessage({ message: "hello" }) });
    expect(res.status).toBe(401);
    // Not a SIWE message, so no address to file it under; tests run one at a time, so the newest row is this one.
    const [latest] = await app!.get(Database).query<{ reason: string; address: string | null }>(
      "SELECT reason, address FROM audit_log ORDER BY id DESC LIMIT 1",
    );
    expect(latest).toEqual({ reason: "malformed", address: null });
  });

  it("an ordinary wallet signs in without the RPC: the signature is checked locally", async () => {
    const rpc = await startProxy(58546);
    proxies = [rpc];
    const server = await start({ RPC_URL: `http://127.0.0.1:${rpc.port}` });
    rpc.blackhole(); // the RPC accepts connections but never answers
    const nonce = await getNonce(server);
    const started = Date.now();
    const res = await verify(server, await signed(newAccount(), nonce));
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(2_000); // not the ~10 s an RPC call would take to give up
  });

  it("a nonce we never issued is refused before the signature check: its bad signature never reaches the RPC", async () => {
    const rpc = await startProxy(58546);
    proxies = [rpc];
    const server = await start({ RPC_URL: `http://127.0.0.1:${rpc.port}` });
    rpc.blackhole(); // a call to the RPC would hang until the 12 s signature-check limit, then 503
    const victim = newAccount();
    const message = siweMessage(victim, "abcdef0123456789abcdef0123456789");
    // Signed by another key: it does not recover to the victim, which is when viem would ask the chain.
    const started = Date.now();
    const res = await verify(server, { message, signature: await newAccount().signMessage({ message }) });
    expect(res.status).toBe(401);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect((await auditRows(victim.address)).map((r) => r.reason)).toEqual(["nonce_unknown_or_used"]);
  });
});

describe("JWT", () => {
  it("accepts a token with valid claims signed with our secret (control for the cases below)", async () => {
    expect((await me(await start(), token())).status).toBe(200);
  });

  it("refuses a missing or malformed Authorization header", async () => {
    const server = await start();
    expect((await request(server).get("/auth/me")).status).toBe(401);
    expect((await me(server, "not-a-jwt")).status).toBe(401);
    expect((await request(server).get("/auth/me").set("authorization", token())).status).toBe(401); // no "Bearer "
  });

  it("refuses a token whose payload was changed after signing", async () => {
    const server = await start();
    const [header, , signature] = token().split(".");
    const iat = Math.floor(now.getTime() / 1000);
    const forged = b64({ sub: newAccount().address, chainId: CHAIN_ID, iat, exp: iat + 900, iss: JWT_ISSUER, aud: JWT_AUDIENCE });
    expect((await me(server, `${header}.${forged}.${signature}`)).status).toBe(401);
  });

  it("refuses a token signed with another secret", async () => {
    expect((await me(await start(), token({}, "another-secret-that-is-also-32-characters"))).status).toBe(401);
  });

  it("refuses alg none, and any header but HS256 even when the HMAC is right", async () => {
    const server = await start();
    const [, payload] = token().split(".");
    expect((await me(server, `${b64({ alg: "none", typ: "JWT" })}.${payload}.`)).status).toBe(401);

    const { createHmac } = await import("node:crypto");
    const header = b64({ alg: "RS256", typ: "JWT" });
    const mac = createHmac("sha256", SECRET).update(`${header}.${payload}`).digest("base64url");
    expect((await me(server, `${header}.${payload}.${mac}`)).status).toBe(401);
  });

  it("refuses a token for another issuer or audience, or whose subject is not an address", async () => {
    const server = await start();
    expect((await me(server, token({ iss: "someone-else" }))).status).toBe(401);
    expect((await me(server, token({ aud: "another-app" }))).status).toBe(401);
    expect((await me(server, token({ sub: "not-an-address" }))).status).toBe(401);
  });

  it("expires 15 minutes after sign-in", async () => {
    const server = await start();
    const { token: t } = await signIn(server);
    now = new Date(START.getTime() + 15 * 60_000 - 1_000);
    expect((await me(server, t)).status).toBe(200);
    now = new Date(START.getTime() + 15 * 60_000);
    expect((await me(server, t)).status).toBe(401);
  });
});

describe("rate limits", () => {
  it("allows 20 sign-in requests a minute per IP, then 429 with Retry-After, for nonce and verify alike", async () => {
    const server = await start();
    for (let i = 0; i < 20; i++) await getNonce(server);
    const over = await request(server).get("/auth/nonce");
    expect(over.status).toBe(429);
    expect(over.body).toEqual({ error: { code: "RATE_LIMITED", message: "Too many requests" } });
    expect(Number(over.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(Number(over.headers["retry-after"])).toBeLessThanOrEqual(60);
    expect((await verify(server, { message: "x", signature: "0x00" })).status).toBe(429); // same bucket
    const ttl = await redis.pttl("rate:auth:ip:127.0.0.1");
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60_000);
  });

  it("gives an expiry to a counter left without one (as a crash between INCR and EXPIRE would leave it)", async () => {
    const server = await start();
    await getNonce(server);
    await redis.persist("rate:auth:ip:127.0.0.1"); // the counter now has no expiry
    expect(await redis.pttl("rate:auth:ip:127.0.0.1")).toBe(-1);
    await getNonce(server);
    expect(await redis.pttl("rate:auth:ip:127.0.0.1")).toBeGreaterThan(0);
  });

  it("ignores X-Forwarded-For by default: a client cannot get a fresh counter by writing a new address", async () => {
    const server = await start();
    for (let i = 0; i < 20; i++) {
      expect((await request(server).get("/auth/nonce").set("x-forwarded-for", `198.51.100.${i}`)).status).toBe(200);
    }
    expect((await request(server).get("/auth/nonce").set("x-forwarded-for", "198.51.100.99")).status).toBe(429);
  });

  it("with TRUST_PROXY_HOPS=1, counts the address our proxy added, not the ones the client wrote", async () => {
    const server = await start({ TRUST_PROXY_HOPS: "1" });
    // Our proxy appends the real client address last; anything before it came from the client.
    for (let i = 0; i < 20; i++) {
      expect((await request(server).get("/auth/nonce").set("x-forwarded-for", `198.51.100.${i}, 203.0.113.7`)).status).toBe(200);
    }
    expect((await request(server).get("/auth/nonce").set("x-forwarded-for", "198.51.100.99, 203.0.113.7")).status).toBe(429);
    expect((await request(server).get("/auth/nonce").set("x-forwarded-for", "198.51.100.99, 203.0.113.8")).status).toBe(200);
  });

  it("counts an IPv6 client by its /64: new addresses in the same network share one counter", async () => {
    const server = await start({ TRUST_PROXY_HOPS: "1" });
    const from = (ip: string) => request(server).get("/auth/nonce").set("x-forwarded-for", ip);
    for (let i = 1; i <= 20; i++) expect((await from(`2001:db8:1:2::${i.toString(16)}`)).status).toBe(200);
    expect((await from("2001:db8:1:2:ffff:ffff:ffff:ffff")).status).toBe(429);
    expect((await from("2001:0DB8:0001:0002:0:0:0:abc")).status).toBe(429); // the same /64, written in full
    expect((await from("2001:db8:1:3::1")).status).toBe(200); // the next /64
  });

  it("counts ::ffff:a.b.c.d (IPv4 through a dual-stack socket) as the IPv4 address", async () => {
    const server = await start({ TRUST_PROXY_HOPS: "1" });
    const from = (ip: string) => request(server).get("/auth/nonce").set("x-forwarded-for", ip);
    for (let i = 0; i < 10; i++) expect((await from("203.0.113.7")).status).toBe(200);
    for (let i = 0; i < 10; i++) expect((await from("::ffff:203.0.113.7")).status).toBe(200);
    expect((await from("203.0.113.7")).status).toBe(429);
  });

  it("ipBucket: the forms an IPv6 address can take", () => {
    expect(ipBucket("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ipBucket("::1")).toBe("0:0:0:0::/64");
    expect(ipBucket("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(ipBucket("64:ff9b::192.0.2.1")).toBe("64:ff9b:0:0::/64");
    expect(ipBucket("::FFFF:198.51.100.4")).toBe("198.51.100.4");
    expect(ipBucket("198.51.100.4")).toBe("198.51.100.4");
  });

  it("limits /auth/me to 60 a minute per address, not per IP", async () => {
    const server = await start();
    const a = await signIn(server);
    const b = await signIn(server);
    for (let i = 0; i < 60; i++) expect((await me(server, a.token)).status).toBe(200);
    const over = await me(server, a.token);
    expect(over.status).toBe(429);
    expect(Number(over.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(Number(over.headers["retry-after"])).toBeLessThanOrEqual(60);
    expect((await me(server, b.token)).status).toBe(200); // same IP, other address
  });

  it("fails closed when Redis is unreachable: sign-in and /auth/me answer 503, not 200", async () => {
    const server = await start({ REDIS_URL: `redis://${NOTHING_LISTENING}` });
    const nonce = await request(server).get("/auth/nonce");
    expect(nonce.status).toBe(503);
    expect(nonce.body.error.code).toBe("UNAVAILABLE");
    expect((await verify(server, await signed(newAccount(), "abcdef0123456789"))).status).toBe(503);
    expect((await me(server, token())).status).toBe(503);
  });

  // With Redis unreachable /health still answers with its checks (fail open): skeleton.spec.ts
  // "is 503 with redis down" and dependencies.spec.ts "Redis stops answering" cover that.
  it("limits /health to 60 a minute per IP", async () => {
    const server = await start();
    for (let i = 0; i < 60; i++) expect((await request(server).get("/health")).status).toBe(200);
    const over = await request(server).get("/health");
    expect(over.status).toBe(429);
    expect(Number(over.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(Number(over.headers["retry-after"])).toBeLessThanOrEqual(60);
  });
});

describe("audit log", () => {
  it("cannot be updated, deleted or truncated", async () => {
    await start();
    const db = app!.get(Database);
    await db.query("INSERT INTO audit_log (action, result) VALUES ('sign_in', 'refused')");
    await expect(db.query("UPDATE audit_log SET result = 'ok'")).rejects.toThrow(/append-only/);
    await expect(db.query("DELETE FROM audit_log")).rejects.toThrow(/append-only/);
    await expect(db.query("TRUNCATE audit_log")).rejects.toThrow(/append-only/);
  });

  it("no token without an audit row: PostgreSQL down at sign-in means 500 and no token", async () => {
    const pg = await startProxy(55433);
    proxies = [pg];
    const server = await start({ DATABASE_URL: `postgres://postgres@127.0.0.1:${pg.port}/gateway_test` });
    const body = await signed(newAccount(), await getNonce(server));
    await pg.close();
    const res = await verify(server, body);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: "INTERNAL", message: "Internal error" } });
  });

  it("a refused sign-in stays refused (401) when its audit write fails", async () => {
    const pg = await startProxy(55433);
    proxies = [pg];
    const server = await start({ DATABASE_URL: `postgres://postgres@127.0.0.1:${pg.port}/gateway_test` });
    const phishing = await signed(newAccount(), await getNonce(server), { domain: "evil.example" });
    await pg.close();
    const res = await verify(server, phishing);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: { code: "UNAUTHORIZED", message: "Sign-in refused" } });
  });
});

describe("config for module A", () => {
  it("requires a JWT_SECRET of at least 32 characters, without printing it", () => {
    expect(() => loadConfig({ ...env, JWT_SECRET: undefined })).toThrow(/JWT_SECRET/);
    const attempt = () => loadConfig({ ...env, JWT_SECRET: "short-secret-value" });
    expect(attempt).toThrow(/JWT_SECRET/);
    expect(attempt).not.toThrow(/short-secret-value/);
  });

  it("rejects a SIWE_DOMAIN that is not host[:port] and TRUST_PROXY_HOPS outside 0..10", () => {
    expect(() => loadConfig({ ...env, SIWE_DOMAIN: "https://localhost:3000" })).toThrow(/SIWE_DOMAIN/);
    expect(() => loadConfig({ ...env, TRUST_PROXY_HOPS: "11" })).toThrow(/TRUST_PROXY_HOPS/);
    expect(loadConfig({ ...env, SIWE_DOMAIN: "wallet.example:8443", TRUST_PROXY_HOPS: "2" })).toMatchObject({
      siweDomain: "wallet.example:8443",
      trustProxyHops: 2,
    });
  });
});
