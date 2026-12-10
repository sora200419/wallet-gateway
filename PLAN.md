# Plan: current slice

## Slice 0: skeleton
- [x] Scaffold: CLAUDE.md, docs (BRIEF, DATA_MODEL, SECURITY), PLAN, README, .gitignore, .env.example, .claude/settings.json, CI
- [x] NestJS app: config (`src/config.ts`), PostgreSQL with migrations (`src/database.ts`), Redis (`src/redis.ts`), read-only chain client (`src/chain.ts`)
- [x] One error format and exception filter (`src/errors.ts`); `GET /health` per dependency (`src/health.ts`)
- [x] Tests (`test/skeleton.spec.ts`): all up; Redis down; RPC down; wrong chain; 404 shape; 500 without details; config errors without values
- [x] `pnpm install`, `pnpm typecheck`
- [x] `pnpm test` against docker compose services: exit 0, Jest exits cleanly (ioredis `disconnectTimeout` lowered: with Redis down its 2 s default delayed exit)
- [x] Review round 1 fixes: 4xx client errors kept (413, 415, 400); each dependency taken away and black-holed mid-run through a TCP proxy (`test/dependencies.spec.ts`); Redis `commandTimeout` and pg `query_timeout`; `describe()` by shape; config ranges. Removing each guard made its test fail
- [x] Review round 2 fixes: README no longer claims `/health` with PostgreSQL down at start; a test shows startup fails then; the Redis startup wait ends when the app closes mid-start (it kept Jest alive 3 s); 404 checked for no error log. 26 passed, exit 0, no lingering process
- [x] `pnpm build`; built server answers `/health` (200, and 503 with Redis unreachable); SIGTERM logs `shutdown complete (SIGTERM)` with Redis up and unreachable; SIGKILL control logs nothing
- [x] git init (files staged)
- [x] First commit, push to a public repo, CI green (commit a423839, CI run 48363273413)

## Slice A: sign in (SIWE + JWT + rate limits + audit)
- [x] The user answered check questions 2.2, 2.3 and 2.4 in their own words (2026-12-10)
- [x] `GET /auth/nonce`, `POST /auth/verify`, `GET /auth/me` (`src/auth.ts`); HS256 JWT with pinned algorithm (`src/jwt.ts`); Lua fixed-window limiter with fail closed / fail open per route (`src/rate-limit.ts`); audit writer (`src/audit.ts`) and append-only table (`migrations/001_audit_log.sql`)
- [x] Config: `JWT_SECRET` (required, ≥ 32 chars), `SIWE_DOMAIN`, `TRUST_PROXY_HOPS`; Express `trust proxy` set in `AppModule`
- [x] Tests (`test/auth.spec.ts`): replay, concurrent replay, unknown nonce, domain, URI, chain, expiry, not-before, other key, refused attempt keeps nonce, EOA without RPC; JWT forgeries and expiry; 429 and Retry-After, counter without expiry, XFF default and with 1 hop, per address, Redis down; audit append-only and no token without audit row; config
- [x] `pnpm typecheck`, `pnpm test` (57 passed, exit 0)
- [x] Mutation check for each guard (`tools/mutate.js A`): 32 of 32 caught, every file restored with a matching hash (full run in review round 3). The first run found two gaps, now closed: the domain test changed domain and URI together, so the URI check hid the domain check; and the concurrent-replay test could not tell GETDEL from GET-then-DEL against fast local Redis, so it now runs with Redis traffic delayed 40 ms each way (`delay()` in `test/tcp-proxy.ts`)
- [x] `pnpm build`; the built server answers `/health` 200, `/auth/nonce` 200, `/auth/me` without a token 401; SIGTERM logs `shutdown complete (SIGTERM)`
- [x] `harness-review`: PASS in round 3 (round 1: R1 README overclaimed audit coverage, R2 run steps lacked `JWT_SECRET`, R3 Retry-After asserted for one bucket only: fixed. Round 2: R1 one more copy of the claim in `src/auth.ts`, R11 a refusal whose audit write fails had no doc or test: fixed, 57 tests)
- [ ] Commit and push, CI green (waiting for the user's go-ahead)
- [ ] `.env.example` still lacks `JWT_SECRET`, `SIWE_DOMAIN`, `TRUST_PROXY_HOPS` (the user chose not to change it now; README lists them)

## Verification gate
- [ ] Typecheck
- [ ] Tests, including failure cases
- [ ] Build
- [ ] CI green
- [ ] Ran it by hand
