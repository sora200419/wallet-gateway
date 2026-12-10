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

Planned, not built yet: WebSocket updates fanned out through Redis Pub/Sub; swap and cross-chain quotes through an aggregator with exact-amount approvals and simulation. See `docs/BRIEF.md`.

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

## Known limitations
- Local test chain only so far; no hosting.
- `/health` is public and names which dependency is down. A deployed service would keep that on an internal port and expose only a minimal liveness check.
- A JWT cannot be revoked; it stays valid until it expires (15 minutes). Refresh tokens, stored hashed in PostgreSQL so they can be revoked, are not built.
- Fixed windows let a client send up to twice the limit across a window boundary; a sliding window or token bucket would smooth that.
- Rate-limited requests are not written to the audit log, so a flood cannot fill the table.
- Append-only is enforced by a trigger. Locally the app connects as the database superuser, who could drop it; in production the app's role would have only INSERT and SELECT on `audit_log`.
