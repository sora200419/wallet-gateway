# wallet-gateway

A small backend for a **self-custody** EVM wallet. The user's private key never reaches the server: the gateway signs users in by signature (SIWE), pushes live transfer updates over WebSocket, and returns swap and cross-chain quotes as **unsigned** transactions that have passed safety checks. NestJS, PostgreSQL, Redis, viem. It is the non-custodial counterpart to [evm-tx-engine](https://github.com/sora200419/evm-tx-engine), where the server holds the key.

## What works now
- `GET /health` reports PostgreSQL, Redis and the RPC separately (`ok`, `down`, or `wrong_chain` when the RPC is not on `CHAIN_ID`) and answers 503 if any is not `ok`. Once running, it answers within about 2 seconds when Redis or the RPC was down at start (startup itself waits up to 3 s for Redis), and when any of the three goes away mid-run or keeps the connection open but stops answering (each case tested). If PostgreSQL is down at start, the server does not start (it is the store of record; tested).
- Redis commands give up after 2 s and PostgreSQL queries after 12 s on a connection that stops answering, without relying on the `/health` cap.
- Every error has the shape `{ "error": { "code", "message" } }`. A client mistake keeps its 4xx status (malformed JSON 400, oversized body 413 (a 300 KB body is tested), unsupported charset 415, unknown route 404) and is not logged; an unexpected error is a plain 500 without internal details.

Planned, not built yet: sign-in with Ethereum and JWT, rate limiting and an audit log; WebSocket updates fanned out through Redis Pub/Sub; swap and cross-chain quotes through an aggregator with exact-amount approvals and simulation. See `docs/BRIEF.md`.

## Run it
Needs Node 24, pnpm 10 and Docker.

```bash
pnpm install
docker compose up -d --wait   # PostgreSQL, Redis, anvil
pnpm test
```

To run the server: `cp .env.example .env`, then `pnpm build && pnpm start`, and `curl http://127.0.0.1:3000/health`.

## Configuration
Copy `.env.example` to `.env`. Nothing secret is needed yet.

## Known limitations
- Local test chain only so far; no hosting.
- `/health` is public and names which dependency is down. A deployed service would keep that on an internal port and expose only a minimal liveness check.
