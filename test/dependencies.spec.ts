// What happens when PostgreSQL, Redis or the RPC goes away or stops answering while the app runs.
// The app reaches each one through a TCP proxy (test/tcp-proxy.ts) that the test closes or turns
// into a black hole (connection open, no answer: a half-open connection).
import "reflect-metadata";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

import { AppModule } from "../src/app.module";
import { within } from "../src/common";
import { loadConfig } from "../src/config";
import { Database } from "../src/database";
import { RedisClient } from "../src/redis";
import { startProxy, TcpProxy } from "./tcp-proxy";

const PG_PORT = 55433;
const REDIS_PORT = 56380;
const RPC_PORT = 58546;

let app: INestApplication | undefined;
let proxies: TcpProxy[] = [];

/** Starts the app with each dependency behind its own proxy. */
async function start() {
  const [pg, redis, rpc] = await Promise.all([startProxy(PG_PORT), startProxy(REDIS_PORT), startProxy(RPC_PORT)]);
  proxies = [pg, redis, rpc];
  const config = loadConfig({
    DATABASE_URL: `postgres://postgres@127.0.0.1:${pg.port}/gateway_test`,
    REDIS_URL: `redis://127.0.0.1:${redis.port}`,
    RPC_URL: `http://127.0.0.1:${rpc.port}`,
    JWT_SECRET: "test-only-secret-at-least-32-characters-long",
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.forConfig(config)] }).compile();
  app = moduleRef.createNestApplication();
  await app.init();
  const healthy = await request(app.getHttpServer()).get("/health");
  expect(healthy.status).toBe(200); // everything works through the proxies before we break one
  return { app, pg, redis, rpc };
}

/** GET /health, with how long it took. */
async function health() {
  const started = Date.now();
  const res = await request(app!.getHttpServer()).get("/health");
  return { res, ms: Date.now() - started };
}

afterEach(async () => {
  // Proxies first: cutting their sockets ends any request still hanging, so close() does not wait.
  await Promise.all(proxies.map((p) => p.close()));
  proxies = [];
  await app?.close();
  app = undefined;
});

describe("GET /health while a dependency fails mid-run", () => {
  it("PostgreSQL goes away: 503 with postgres down, within 3 s", async () => {
    const { pg } = await start();
    await pg.close();
    const { res, ms } = await health();
    expect(res.status).toBe(503);
    expect(res.body.checks).toEqual({ postgres: "down", redis: "ok", chain: "ok" });
    expect(ms).toBeLessThan(3_000);
  });

  it("PostgreSQL stops answering: 503 with postgres down, within 3 s", async () => {
    const { pg } = await start();
    pg.blackhole();
    const { res, ms } = await health();
    expect(res.status).toBe(503);
    expect(res.body.checks).toEqual({ postgres: "down", redis: "ok", chain: "ok" });
    expect(ms).toBeLessThan(3_000);
  });

  it("Redis goes away: 503 with redis down, within 3 s", async () => {
    const { redis } = await start();
    await redis.close();
    const { res, ms } = await health();
    expect(res.status).toBe(503);
    expect(res.body.checks).toEqual({ postgres: "ok", redis: "down", chain: "ok" });
    expect(ms).toBeLessThan(3_000);
  });

  it("Redis stops answering: 503 with redis down, within 3 s", async () => {
    const { redis } = await start();
    redis.blackhole();
    const { res, ms } = await health();
    expect(res.status).toBe(503);
    expect(res.body.checks).toEqual({ postgres: "ok", redis: "down", chain: "ok" });
    expect(ms).toBeLessThan(3_000);
  });

  it("the RPC goes away: 503 with chain down, within 3 s", async () => {
    const { rpc } = await start();
    await rpc.close();
    const { res, ms } = await health();
    expect(res.status).toBe(503);
    expect(res.body.checks).toEqual({ postgres: "ok", redis: "ok", chain: "down" });
    expect(ms).toBeLessThan(3_000);
  });

  it("the RPC stops answering: 503 with chain down, within 3 s", async () => {
    const { rpc } = await start();
    rpc.blackhole();
    const { res, ms } = await health();
    expect(res.status).toBe(503);
    expect(res.body.checks).toEqual({ postgres: "ok", redis: "ok", chain: "down" });
    expect(ms).toBeLessThan(3_000);
  });
});

// /health has its own 2 s cap; these check that the clients give up on their own, which later
// slices rely on when they call Redis and PostgreSQL directly.
describe("client timeouts on a connection that stops answering", () => {
  it("a Redis command fails with 'Command timed out' after about 2 s", async () => {
    const { app, redis } = await start();
    redis.blackhole();
    const started = Date.now();
    // The outer 6 s limit only stops the test from hanging if the client never gives up.
    await expect(within(app.get(RedisClient).redis.ping(), 6_000, "test guard")).rejects.toThrow("Command timed out");
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("a PostgreSQL query fails with 'Query read timeout' after about 12 s", async () => {
    const { app, pg } = await start();
    pg.blackhole();
    const started = Date.now();
    await expect(within(app.get(Database).query("SELECT 1"), 20_000, "test guard")).rejects.toThrow("Query read timeout");
    expect(Date.now() - started).toBeLessThan(14_000);
  });
});
