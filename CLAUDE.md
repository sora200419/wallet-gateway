# wallet-gateway

## Mode
The owner's own product (since 2026-12-11): a self-custody mobile wallet on Base, keys on the phone only, with this gateway as its optional backend. It began as interview portfolio work; the interview is over. Plan and phase order: `docs/ROADMAP.md`.
Workflow: follow `~/.claude/skills/new-project/SOP.md`. Goal and scope: `docs/BRIEF.md`. Entities and invariants: `docs/DATA_MODEL.md`. Permissions, threats and external services: `docs/SECURITY.md`. Current slice: `PLAN.md`. The reasoning behind modules A–C, in Chinese, with check questions: `C:\Users\ONG\interview\wallet-gateway-logic.md`.
- Keep it simple (KISS): the most direct code that works. No layers or queues the BRIEF or ROADMAP does not ask for.
- The user must understand every line they ship: before a security-relevant slice (keys, signing, sessions, swaps), agree its check questions with the user; after it, walk the user through the code.

## Stack
- Backend (repo root): NestJS 11, TypeScript 5.9 (ts-jest does not support 7), PostgreSQL 17 (`pg`, plain SQL), Redis 7 (ioredis 5.11.1), viem 2.58.8, Zod 4, anvil (Foundry v1.10.1 image). Node 24.10, pnpm 10.10. Same versions as `~/evm-tx-engine`, whose CI passes with them.
- Phone (`mobile/`, own `package.json` and lockfile, every version pinned exactly): Expo SDK 58 dev client, React Native 0.88, TypeScript 6.0 (its `types` default is `[]`: list type packages in `tsconfig.json`), viem 2.58.8 (same as the backend), @scure/bip39 1.6.0 (the one viem uses), expo-secure-store, expo-local-authentication, react-native-quick-crypto. Add packages with `npx expo install`.
- Hosting: none yet (staging on Base Sepolia is ROADMAP phase 2). Public GitHub repository with GitHub Actions CI.

## Common Commands
- Install: `pnpm install`
- Services: `docker compose up -d --wait` (the Docker daemon in WSL may need `sudo service docker start` first)
- Typecheck: `pnpm typecheck`
- Test: `pnpm test` (needs the services)
- Build: `pnpm build`
- Start: `pnpm start` (reads `.env`)
- Migrate: automatic at startup (`migrations/README.md`)
- Phone (inside `mobile/`): `pnpm install`, `pnpm typecheck`, `pnpm test` (jest-expo), `npx expo-doctor`; JS bundle check `CI=1 npx expo export --platform android --output-dir <temp dir>`; native dev build `pnpm android` (needs the Android SDK, or use EAS)

## Environments
| | Local | CI |
| --- | --- | --- |
| URL | http://127.0.0.1:3000 | — |
| Chain | anvil, chain id 31337 (port 58546); later an anvil fork of a public chain for swap quotes | anvil from docker compose |
| Secrets from | `.env` | none needed |

Ports differ from evm-tx-engine's so both can run: Postgres 55433, Redis 56380, anvil 58546.
Phone: a dev build on a real device or emulator; Base Sepolia from ROADMAP phase 2, Base mainnet only after the phase 3 closed test.

## Conventions
- API errors: `{ "error": { "code": "SNAKE_CASE", "message": "..." } }`; the codes are listed in `src/errors.ts`. A client error (Nest `HttpException` or body-parser error with a 4xx `status` and `expose`) keeps its status and is not logged; unknown errors become a plain 500, logged with `describe()`.
- Validation with Zod at the edge; the current user comes from the verified JWT, never from the request body.
- Tests use a fixed clock (`CLOCK` provider) for anything that expires.
- Logs never contain JWTs, signatures, API keys or full client errors: use `describe()` from `src/common.ts`.
- Every external call (RPC, Redis, PostgreSQL, aggregator API) has a timeout and a message naming the cause.

## Git
- Conventional Commits (`feat(auth): …`); one slice per commit.
- Never commit `.env*` (except `.env.example`), keys or build output.

## Project Structure
- `src/main.ts` start-up · `src/app.module.ts` wiring · `src/config.ts` env schema · `src/common.ts` helpers
- `src/database.ts` PostgreSQL + migrations · `src/redis.ts` Redis · `src/chain.ts` read-only viem client
- `src/errors.ts` error codes and the exception filter · `src/health.ts` GET /health
- Module A: `src/auth.ts` SIWE + AuthGuard · `src/jwt.ts` · `src/rate-limit.ts` · `src/audit.ts`
- Module B: `src/ws.ts` /ws (first-message JWT, heartbeat, forwarding) · `src/transfers.ts` Redis Pub/Sub and publish-once · `src/watcher.ts` leader lock and Transfer watcher · `src/account.ts` GET /account/balances
- Module C: `src/swap.ts` POST /swap/quotes and /swap/quotes/:id/transactions, `checkQuote`, exact approvals · `src/lifi.ts` LI.FI client (timeout, retry, 429 cooldown) · `src/simulator.ts` anvil simulation
- `contracts/TestTokens.sol` test ERC-20 source (ABI and bytecode in `test/fixtures/test-token.json`); `contracts/SwapTestContracts.sol` test tokens and fake router for swaps (`test/fixtures/swap-contracts.json`, solc 0.8.37)
- `test/` integration tests against real services · `migrations/` SQL
- Phone app: `mobile/` Expo (own lockfile; typecheck, tests and expo-doctor run in CI) · `mobile/index.ts` entry, `mobile/src/polyfills.ts` must stay its first import (sets `global.crypto` before @noble captures it) · `mobile/src/__tests__/` jest-expo tests · `mobile/AGENTS.md` Expo-specific agent notes
- Web demo (local only, not in CI): `web/` Vite + React + RainbowKit + wagmi 2 (own `package.json`; `pnpm dev / test / build` inside `web/`) · `scripts/demo-chain.mjs` deploys the demo tokens and router and prints the `.env` lines · `scripts/lifi-stub-server.mjs` local LI.FI stand-in · compose service `anvil-sim` (profile `demo`) is the simulation fork. Stop the gateway before `pnpm test` (shared Redis and anvil).

## Red Lines
- The gateway never holds a user's private key and never signs for a user. It returns unsigned transactions only.
- The phone app never sends a mnemonic or private key off the device (no logs, analytics, crash reports or backend calls), and moving funds never requires the gateway (direct RPC fallback).
- A SIWE nonce is used once (consumed atomically) and bound to our domain, chain id and an expiry.
- Any `approve` the gateway builds is for the exact amount, never unlimited. Router and spender addresses come from our config, never from an aggregator's response.
- Identity, signatures, swaps and the agent: Plan first, test replay / concurrency / expiry / reordering, then `harness-review`.
- README states only what a test has verified.

# Mishaps and Prevention Rules
<!-- Project-specific lessons from harness-postmortem. One rule, at most 2 sentences, with date and source. -->
- **[2026-12-10] One field per rejection case**: When a test checks that one of several checks refuses a request (domain, URI, chain, expiry, signature), change exactly that one field from a valid request and assert the refusal reason. Then remove only that check in a mutation run and confirm the test fails. (F-003)
- **[2026-12-11] A client of an event stream uses the publisher's key**: When writing a consumer (UI reducer, cache) for events another component publishes, take its dedupe and ordering key from the publisher's code, not the message shape. Test every sequence the publisher can emit (repeats, late and reordered events). (F-007)
- **[2026-12-11] Re-check preconditions before every step of a sequence**: When one click or request starts several dependent sends (approve then swap), re-check each precondition (expiry, account, state) before every step. Test a clock or state change between steps. (F-008)
