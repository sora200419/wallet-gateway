// The tests run migrations and will write rows, so they get their own database, never the server's.
const { Client } = require("pg");
const Redis = require("ioredis");

/**
 * Rate-limit counters from an earlier run in the same minute would make this run's limits flaky, and a
 * watcher cursor, lock or "already published" mark from an earlier run would change what this run sees.
 */
async function clearRateLimits() {
  const redis = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:56380", { connectTimeout: 5_000, commandTimeout: 5_000 });
  try {
    // The local dev server uses this Redis too: a run also resets its counters and watcher state. KEYS is
    // fine for a handful of local keys.
    const keys = [
      ...(await redis.keys("rate:*")),
      ...(await redis.keys("watcher:*")),
      ...(await redis.keys("transfer:*")),
      ...(await redis.keys("lifi:*")), // a LI.FI cooldown (module C) left by an earlier run
    ];
    if (keys.length) await redis.del(...keys);
  } finally {
    redis.disconnect();
  }
}

module.exports = async () => {
  await clearRateLimits();
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55433/gateway_test");
  const name = url.pathname.slice(1);
  if (!/^\w+$/.test(name)) throw new Error("unexpected test database name");
  url.pathname = "/postgres";
  const client = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    const found = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (!found.rowCount) await client.query(`CREATE DATABASE ${name}`);
  } finally {
    await client.end();
  }
};
