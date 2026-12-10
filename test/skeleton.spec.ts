// Integration tests against real PostgreSQL, Redis and anvil (`docker compose up -d --wait`).
import "reflect-metadata";
import { Controller, Get, INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";

import { AppModule } from "../src/app.module";
import { describe as describeError } from "../src/common";
import { loadConfig } from "../src/config";
import { RedisClient } from "../src/redis";

const env = {
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55433/gateway_test",
  REDIS_URL: process.env.REDIS_URL ?? "redis://127.0.0.1:56380",
  RPC_URL: process.env.RPC_URL ?? "http://127.0.0.1:58546",
  JWT_SECRET: "test-only-secret-at-least-32-characters-long",
};
// Port 1 is reserved and nothing listens there: connections are refused at once.
const NOTHING_LISTENING = "127.0.0.1:1";

/** Only in tests: a route that fails the way a bug would, with internals in the message. */
@Controller("boom")
class BoomController {
  @Get()
  boom() {
    throw new Error("relation users does not exist at postgres://admin:hunter2@db/prod");
  }
}

let app: INestApplication | undefined;

async function start(overrides: Record<string, string> = {}) {
  const config = loadConfig({ ...env, ...overrides });
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule.forConfig(config)],
    controllers: [BoomController],
  }).compile();
  app = moduleRef.createNestApplication();
  await app.init();
  return app;
}

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("GET /health", () => {
  it("is 200 when PostgreSQL, Redis and the chain all answer", async () => {
    const res = await request((await start()).getHttpServer()).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", checks: { postgres: "ok", redis: "ok", chain: "ok" } });
  });

  it("is 503 with redis down when Redis is unreachable, and still answers in time", async () => {
    const server = (await start({ REDIS_URL: `redis://${NOTHING_LISTENING}` })).getHttpServer();
    const started = Date.now();
    const res = await request(server).get("/health");
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: "degraded", checks: { postgres: "ok", redis: "down", chain: "ok" } });
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("is 503 with chain down when the RPC is unreachable, and still answers in time", async () => {
    const server = (await start({ RPC_URL: `http://${NOTHING_LISTENING}` })).getHttpServer();
    const started = Date.now();
    const res = await request(server).get("/health");
    expect(res.status).toBe(503);
    expect(res.body.checks).toEqual({ postgres: "ok", redis: "ok", chain: "down" });
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("is 503 with wrong_chain when the RPC is on another chain than CHAIN_ID", async () => {
    const res = await request((await start({ CHAIN_ID: "1" })).getHttpServer()).get("/health");
    expect(res.status).toBe(503);
    expect(res.body.checks).toEqual({ postgres: "ok", redis: "ok", chain: "wrong_chain" });
  });
});

describe("startup", () => {
  it("fails when PostgreSQL is unreachable (it is the store of record)", async () => {
    await expect(start({ DATABASE_URL: `postgres://postgres@${NOTHING_LISTENING}/gateway_test` })).rejects.toThrow(
      /ECONNREFUSED/,
    );
  });

  it("stops waiting for Redis when the app is closed during startup", async () => {
    const client = new RedisClient(loadConfig({ ...env, REDIS_URL: `redis://${NOTHING_LISTENING}` }));
    const started = Date.now();
    const waiting = client.onModuleInit();
    client.onApplicationShutdown();
    await waiting;
    expect(Date.now() - started).toBeLessThan(1_000); // not the 3 s startup wait
  });
});

describe("error format", () => {
  // Errors from Express's body parser happen before any route; they are the client's fault, like a
  // request for a route that does not exist.
  describe("client errors keep their 4xx status and are not logged as unhandled", () => {
    let logged: jest.SpyInstance;
    beforeEach(() => (logged = jest.spyOn(console, "error")));
    afterEach(() => {
      expect(logged.mock.calls.some((call) => String(call[0]).includes("unhandled error"))).toBe(false);
      logged.mockRestore();
    });

    it("an unknown route is 404 { error: { code: NOT_FOUND, message } }", async () => {
      const res = await request((await start()).getHttpServer()).get("/no-such-route");
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: { code: "NOT_FOUND", message: expect.any(String) } });
    });

    it("a body over the limit is 413 PAYLOAD_TOO_LARGE", async () => {
      const res = await request((await start()).getHttpServer())
        .post("/no-such-route")
        .set("content-type", "application/json")
        .send(`{"padding":"${"x".repeat(300_000)}"}`);
      expect(res.status).toBe(413);
      expect(res.body).toEqual({ error: { code: "PAYLOAD_TOO_LARGE", message: expect.any(String) } });
    });

    it("an unsupported charset is 415 UNSUPPORTED_MEDIA_TYPE", async () => {
      const res = await request((await start()).getHttpServer())
        .post("/no-such-route")
        .set("content-type", "application/json; charset=bogus")
        .send("{}");
      expect(res.status).toBe(415);
      expect(res.body).toEqual({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: expect.any(String) } });
    });

    it("malformed JSON is 400 BAD_REQUEST", async () => {
      const res = await request((await start()).getHttpServer())
        .post("/no-such-route")
        .set("content-type", "application/json")
        .send("{not json");
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: { code: "BAD_REQUEST", message: expect.any(String) } });
    });
  });

  it("answers an unexpected error as a plain 500 without its details", async () => {
    const res = await request((await start()).getHttpServer()).get("/boom");
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: "INTERNAL", message: "Internal error" } });
    expect(res.text).not.toContain("hunter2");
    expect(res.text).not.toContain("postgres");
  });
});

describe("loadConfig", () => {
  it("names a missing setting without printing any value", () => {
    const attempt = () => loadConfig({ DATABASE_URL: "postgres://admin:secret-password@db/prod", RPC_URL: "http://x" });
    expect(attempt).toThrow(/REDIS_URL/);
    expect(attempt).not.toThrow(/secret-password/);
  });

  it("rejects a CHAIN_ID that is not a number", () => {
    expect(() => loadConfig({ ...env, CHAIN_ID: "mainnet" })).toThrow(/CHAIN_ID/);
  });

  it("rejects a PORT outside 1..65535 and a CHAIN_ID that is not a safe integer", () => {
    expect(() => loadConfig({ ...env, PORT: "0" })).toThrow(/PORT/);
    expect(() => loadConfig({ ...env, PORT: "70000" })).toThrow(/PORT/);
    expect(() => loadConfig({ ...env, CHAIN_ID: "9007199254740993" })).toThrow(/CHAIN_ID/);
    expect(loadConfig({ ...env, PORT: "65535", CHAIN_ID: "1" })).toMatchObject({ port: 65535, chainId: 1 });
  });
});

describe("describe() (what errors look like in the log)", () => {
  it("keeps name, code and first line, and replaces URLs", () => {
    const err = Object.assign(new Error("connect failed for postgres://admin:hunter2@db/prod\nstack…"), { code: "ECONNREFUSED" });
    expect(describeError(err)).toBe("Error [ECONNREFUSED]: connect failed for [url]");
  });

  it("works for an error-shaped object from another realm (not instanceof Error)", () => {
    const foreign = { name: "Error", message: "connect ECONNREFUSED 127.0.0.1:1", code: "ECONNREFUSED" };
    expect(describeError(foreign)).toBe("Error [ECONNREFUSED]: connect ECONNREFUSED 127.0.0.1:1");
  });

  it("adds the first inner error of an AggregateError, whose own message is empty", () => {
    const agg = new AggregateError([Object.assign(new Error("connect ECONNREFUSED ::1:1"), { code: "ECONNREFUSED" })], "");
    expect(describeError(agg)).toBe("AggregateError: <- Error [ECONNREFUSED]: connect ECONNREFUSED ::1:1");
  });

  it("says 'unknown error' for anything that is not error-shaped", () => {
    expect(describeError("boom")).toBe("unknown error");
    expect(describeError(undefined)).toBe("unknown error");
  });
});
