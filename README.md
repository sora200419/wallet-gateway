# wallet-gateway

A small backend for a **self-custody** EVM wallet. The user's private key never reaches the server: the gateway signs users in by signature (SIWE), pushes live transfer updates over WebSocket, and returns swap and cross-chain quotes as **unsigned** transactions that have passed safety checks. NestJS, PostgreSQL, Redis, viem. It is the non-custodial counterpart to [evm-tx-engine](https://github.com/sora200419/evm-tx-engine), where the server holds the key.

## What works now
- `GET /health` reports PostgreSQL, Redis and the RPC separately (`ok`, `down`, or `wrong_chain` when the RPC is not on `CHAIN_ID`) and answers 503 if any is not `ok`. Once running, it answers within about 2 seconds when Redis or the RPC was down at start (startup itself waits up to 3 s for Redis), and when any of the three goes away mid-run or keeps the connection open but stops answering (each case tested). If PostgreSQL is down at start, the server does not start (it is the store of record; tested).
- Redis commands give up after 2 s and PostgreSQL queries after 12 s on a connection that stops answering, without relying on the `/health` cap.
- Every error has the shape `{ "error": { "code", "message" } }`. A client mistake keeps its 4xx status (malformed JSON 400, oversized body 413 (a 300 KB body is tested), unsupported charset 415, unknown route 404) and is not logged; an unexpected error is a plain 500 without internal details.

### Sign-in with Ethereum (module A)
- `GET /auth/nonce` returns a random one-time nonce, kept in Redis for 5 minutes. The wallet signs an EIP-4361 message containing it; `POST /auth/verify` with `{ message, signature }` returns `{ token, expiresAt, address }`.
- Verify checks the message's domain and URI host against `SIWE_DOMAIN`, its chain id against `CHAIN_ID`, its expiry and not-before times, and the signature; then it consumes the nonce with one `GETDEL`. Refused with 401, each tested: the same signature a second time, five identical requests at once (exactly one signs in), a nonce we never issued, another domain (in the domain line or only in the URI), another chain, an expired or not-yet-valid message, a signature by another key. A refused attempt does not use up the nonce (tested).
- An ordinary wallet's signature is checked locally, without the RPC: sign-in works while the RPC accepts connections but never answers (tested). A smart-contract wallet's signature (ERC-1271 / ERC-6492) is checked on chain through viem; that path is **not tested** here.
- The token is an HS256 JWT valid for 15 minutes, with `iss` and `aud`, and only the address and chain id in it. `GET /auth/me` needs it. Refused, each tested: no or malformed header, a changed payload, another secret, `alg: none`, any header other than HS256 (even with a correct HMAC), another issuer or audience, a subject that is not an address, and the token from 15 minutes after sign-in on (a fixed clock in tests).
- Rate limits in Redis, fixed one-minute windows: 20 sign-in requests (nonce and verify together) per IP, 60 `/auth/me` per address, 60 `/health` per IP; past it, 429 with `Retry-After` (tested). The count and its expiry are set in one Lua script, and a counter found without an expiry gets one (tested by removing a counter's expiry). `X-Forwarded-For` is ignored unless `TRUST_PROXY_HOPS` says how many proxies of ours add to it, and then only the hop our proxy added counts (both tested).
- With Redis unreachable, sign-in and `/auth/me` answer 503 (fail closed, tested); `/health` is let through so it can report Redis down (tested).
- A sign-in that succeeds, or that a check refuses (with its reason), is written to the `audit_log` table with the address, chain id and IP, never the message, signature or token (tested). Not audited: a body that is not `{ message, signature }` (400), a rate-limited request (429), and an attempt that could not be checked because Redis or the RPC was unavailable (503). The table rejects UPDATE, DELETE and TRUNCATE (tested). If the audit write fails for a sign-in that passed, no token is issued: the request fails with 500 (tested with PostgreSQL taken away). If it fails for a refused sign-in, the answer is still 401 and the failure is only logged, so that refusal has no row (tested with PostgreSQL taken away).

### Live transfer updates (module B)
A client reads `GET /account/balances` when it connects or reconnects, then listens on `/ws` for changes. Socket messages are hints: the balance shown should always come from the snapshot, because a message can be missed (see Known limitations).
- `GET /account/balances` (JWT required) returns ETH and each `WATCH_TOKENS` balance of the signed-in address, all read at one block, which is returned with them. Tested: the balance after a mint on anvil; with the gateway told that a block from before a mint and an ETH payment is the latest, both balances are those of that block; 401 without a token; 503 with the RPC unreachable. It shares the per-address limit bucket with `/auth/me` (same bucket in code; the limit itself is tested on `/auth/me`).
- `/ws` takes the JWT as the **first message**, `{"type":"auth","token":"<JWT>"}`, and answers `{"type":"ready","address","expiresAt"}`. A browser cannot set headers on a WebSocket, and a token in the URL ends up in logs, so the URL is never read. Closed with 4408 when no valid message comes within `WS_AUTH_TIMEOUT_MS`, even with a valid token in the URL; with 4401 when the first message is not JSON, another message type, a token signed with another secret, an expired token, or a binary frame (each tested). A connection is closed with 4401 when its token expires (tested). Messages after sign-in are ignored (tested); a message over 8 KiB is closed with 1009 and the instance goes on accepting sign-ins (tested); other paths get 404 (tested). Sign-in on `/ws` needs no Redis: it works with Redis unreachable (tested).
- Heartbeat: a ping every `WS_HEARTBEAT_MS`; a socket that did not answer the previous ping is dropped, one that answers stays (tested at 100 ms). An instance shutting down closes its sockets with 1001 (tested).
- Delivery across instances: the watcher publishes to the Redis Pub/Sub channel `transfers`; every instance subscribes on a connection of its own and forwards each event to the sockets of the sender and the recipient that it holds. Tested with two instances: recipient on one, sender on the other, both get it, a bystander gets nothing; two devices of one address on two instances both get it. After its Redis connections are cut, an instance subscribes again and delivers (tested). A channel message that is not a valid transfer event is dropped (tested). Per instance, a repeat, or a `seen` arriving after `confirmed`, for the same transfer and block is not forwarded; a transfer that a re-org moved to another block is forwarded again (tested).
- The watcher (`WATCH_TOKENS` set) follows ERC-20 `Transfer` logs. Every instance runs one, but only the holder of the Redis lock `watcher:leader` follows the chain: taken if absent and renewed by its holder only, in one Lua script, with a 15 s expiry renewed every round. Tested: two instances starting at once with Redis traffic delayed 40 ms each way, exactly one leads; an instance without the lock reads no logs and publishes nothing; the lock expires within 15 s and each round of its holder resets that; an instance whose lock was taken by another stops leading; on shutdown a leader deletes its lock but not one that is no longer its own; with Redis gone it stops leading without throwing; a slow round is joined by the next tick, not run twice.
- Statuses: `seen` when found; `confirmed` once `CONFIRMATIONS` blocks sit on top (not one block earlier); `removed` when its block was replaced. Tested on anvil: a mint arrives as `seen`, then `confirmed` after 2 blocks; an anvil snapshot and revert turns `seen` into `removed`. Tested on a scripted chain: after a re-org the transfer is `removed` for the old block and `seen` again in its new block under the same id (its log index changed, its id did not); a re-org that lands while a scan is running is found by the next round; a block the node does not have is "unknown", not a re-org; one different block hash is read again before anything counts as removed.
- Each (transfer, block, status) is published once: the "sent" mark and the `PUBLISH` run in one Lua script. Tested: a round that scans published blocks again sends nothing twice and still gets the transfer confirmed; two instances scanning the same blocks at once (as two leaders would after a lock expired), with Redis delayed, publish each transfer once; a log the node returns twice is published once; logs returned out of order get the ids of their place in the transaction and are published in chain order. On anvil, two instances watching one token deliver each status once. If the RPC fails mid-scan the cursor stays and the next round publishes the transfer (tested).

Planned, not built yet: swap and cross-chain quotes through an aggregator with exact-amount approvals and simulation. See `docs/BRIEF.md`.

## Run it
Needs Node 24, pnpm 10 and Docker.

```bash
pnpm install
docker compose up -d --wait   # PostgreSQL, Redis, anvil
pnpm test
```

To run the server: `cp .env.example .env`, add a `JWT_SECRET` line to `.env` (see Configuration; without it the server does not start), then `pnpm build && pnpm start`, and `curl http://127.0.0.1:3000/health`.

## Configuration
Copy `.env.example` to `.env`, then add:
- `JWT_SECRET` (required): a random string of at least 32 characters, for example from `openssl rand -base64 48`. Without it the server does not start.
- `SIWE_DOMAIN` (default `localhost:3000`): the `host[:port]` users sign in to.
- `TRUST_PROXY_HOPS` (default `0`): set it only to the number of proxies you run in front of the gateway.
- `WATCH_TOKENS` (default empty: no watcher): comma-separated ERC-20 addresses to follow.
- `CONFIRMATIONS` (default `12`): blocks on top before a transfer is `confirmed`.
- `WATCHER_POLL_MS` (default `2000`, at most `5000` so the 15 s leader lock is renewed in time).
- `WS_AUTH_TIMEOUT_MS` (default `5000`) and `WS_HEARTBEAT_MS` (default `30000`).

## Known limitations
- Local test chain only so far; no hosting.
- `/health` is public and names which dependency is down. A deployed service would keep that on an internal port and expose only a minimal liveness check.
- A JWT cannot be revoked; it stays valid until it expires (15 minutes). Refresh tokens, stored hashed in PostgreSQL so they can be revoked, are not built.
- Fixed windows let a client send up to twice the limit across a window boundary; a sliding window or token bucket would smooth that.
- Rate-limited requests are not written to the audit log, so a flood cannot fill the table.
- Append-only is enforced by a trigger. Locally the app connects as the database superuser, who could drop it; in production the app's role would have only INSERT and SELECT on `audit_log`.
- Redis Pub/Sub keeps nothing: an instance that is restarting or reconnecting misses what is published meanwhile, so socket messages are at most once and the snapshot is the source of truth. Guaranteed delivery would need Redis Streams or Kafka (a stored log that a consumer reads from its last position).
- A re-org deeper than `CONFIRMATIONS` is not handled: a `confirmed` is never taken back, and the watcher goes back at most `CONFIRMATIONS` blocks.
- The watcher's state (lock, cursor, pending transfers, "sent" marks for 24 h) is in Redis. If Redis loses it, the watcher starts again from the current block and transfers in between get no message; on its very first run it also starts from the current block (no backfill).
- A load-balanced RPC can answer from a node that is behind; a different block hash is read twice, but a `getLogs` from a lagging node is trusted.
- Only ERC-20 `Transfer` logs of `WATCH_TOKENS` are watched, not ETH transfers; balances are read at the latest block, so they can include unconfirmed transfers.
- Anyone who can publish to our Redis can push a well-formed fake event to clients; Redis is assumed internal (no password locally).
- No limit on WebSocket connections per IP, and no cap on a slow client's send buffer (`bufferedAmount`); an unauthenticated socket is closed after `WS_AUTH_TIMEOUT_MS`.
- The order filter per instance remembers the last 10,000 (transfer, block) pairs.
