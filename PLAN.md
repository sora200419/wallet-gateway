# Plan: current slice

> 2026-12-11: the interview build below is finished. The product plan is [docs/ROADMAP.md](docs/ROADMAP.md);
> its phase 1 is the phone core in `mobile/`.

## Phase 1, slice 0: `mobile/` scaffold
- [x] Expo SDK 58 TypeScript template; own `package.json` and lockfile like `web/` (no root workspace, so the backend's CI install is untouched); every version exact (`mobile/.npmrc` `save-exact`)
- [x] Packages: expo-secure-store, expo-local-authentication, expo-dev-client, react-native-quick-crypto with its peers react-native-nitro-modules and react-native-quick-base64, viem 2.58.8 (same as the backend), @scure/bip39 1.6.0 (the version viem uses, so one copy); jest-expo for tests
- [x] `src/polyfills.ts` (quick-crypto `install()`) as the first import of `index.ts`; test `entry-order.test.ts` (reordering the imports makes it fail: checked, file restored with a matching hash); `derivation.test.ts` (anvil mnemonic → accounts #0 and #1, checksum refusals, a generated mnemonic validates)
- [x] `app.json`: placeholder name and ids `com.sora200419.wallet.dev`; Android backup off; storage and overlay permissions blocked
- [x] `pnpm typecheck`, `pnpm test` (4 passed), `npx expo-doctor` (20/20), Android JS bundle export (covers the entry, the polyfill and quick-crypto only; viem and @scure are not imported by the app yet, so not bundled); backend `pnpm typecheck` unaffected
- [x] CI job `mobile` (install, typecheck, test, expo-doctor 1.21.9)
- [ ] Not verified: a native build and running on a device (needs the Android SDK or EAS); this is phase 1's first gate in ROADMAP
- [ ] Next slices: keys (generate, store, restore, biometric change), then send with nonce handling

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
- [x] Commit and push, CI green (commit 362df6d, CI run 48486438062)
- [ ] `.env.example` still lacks `JWT_SECRET`, `SIWE_DOMAIN`, `TRUST_PROXY_HOPS` (the user chose not to change it now; README lists them)

## Slice B: live transfer updates (WebSocket + Redis Pub/Sub + Transfer watcher)
- [x] The user answered check questions 3.2 and 3.3 in their own words (2026-12-10; 3.2 needed a second try: Redis broadcasts, each gateway checks its own sockets)
- [x] `ws@8.21.0` (the version viem already pulled into the lockfile) and `@types/ws@8.18.2`
- [x] `/ws` with first-message JWT, auth timeout, close at token expiry, heartbeat, 8 KiB limit, 1001 on shutdown (`src/ws.ts`); Pub/Sub on its own connection, resubscribe on every ready, publish-once Lua (`src/transfers.ts`); watcher with leader lock (Lua hold and release), cursor with block hash, seen / confirmed / removed, ids that survive a re-org (`src/watcher.ts`); `GET /account/balances` snapshot (`src/account.ts`)
- [x] Config: `WATCH_TOKENS`, `CONFIRMATIONS`, `WATCHER_POLL_MS` (≤ 5 s), `WS_AUTH_TIMEOUT_MS`, `WS_HEARTBEAT_MS`
- [x] Tests: `test/watcher.spec.ts` (18, scripted chain + real Redis, delayed through the proxy where two instances race) and `test/realtime.spec.ts` (29: /ws, two gateway instances, Redis cut and down, anvil end to end with a real mint and a snapshot / revert re-org). Test ERC-20 copied from evm-tx-engine (`contracts/TestTokens.sol`, `test/fixtures/test-token.json`)
- [x] `pnpm typecheck`, `pnpm test` (104 passed, exit 0), `pnpm build`
- [x] Mutation check (`tools/mutate.js B`): 44 of 44 caught (39 in the first run, 5 added in review round 1), every file restored with a matching hash. Writing the list found four tests that could not catch their mutation, strengthened before the run: a malformed channel message lacked `from` (so it failed elsewhere), the re-included transfer kept its log index, the re-scan test did not remove the pending entry, and no test covered reading the block hash before the logs (new test: a re-org during a scan)
- [x] `harness-review`: PASS in round 2 (round 1: R1 nothing showed that only the lock holder follows the chain, R2 lock expiry and renewal untested, R3 "read at one block" untested: tests and mutations B34–B36, B45, B46 added. R4 the ws error listener is guarded only by the suite failing on an unhandled error, not by a named test: test step added, no mutation entry. R5 SECURITY wording fixed. R6, R7 not adopted)
- [x] Commit and push, CI green (commit 73b8d30, CI run 48501515243)

## Slice C: same-chain swap quotes (LI.FI + exact approvals + simulation)
- [x] The user answered check questions 4.1–4.4 in their own words (2026-12-10; 4.1 and 4.3 needed a second try)
- [x] No new dependency: Node 24's `fetch` and viem's test client. Test contracts compiled with the cached solc 0.8.37 (`contracts/SwapTestContracts.sol` → `test/fixtures/swap-contracts.json`)
- [x] `src/lifi.ts` (timeout, 3 attempts with backoff, 429 cooldown in Redis, sanitised logs), `src/swap.ts` (request checks, `checkQuote`, cache and single-flight, exact approvals, both routes), `src/simulator.ts` (snapshot, impersonate, checks, revert, one at a time), `migrations/002_swap_quote.sql`, `SWAP_LIMIT`, `Retry-After` from `AppError`
- [x] Config: `SWAP_TOKENS`, `SWAP_RESET_APPROVAL_TOKENS`, `SWAP_ROUTER`, `SWAP_SPENDER`, `SWAP_MAX_SLIPPAGE_BPS`, `QUOTE_TTL_MS`, `QUOTE_CACHE_MS`, `LIFI_API_URL`, `LIFI_API_KEY`, `LIFI_TIMEOUT_MS`, `SIM_RPC_URL`
- [x] Tests (`test/swap.spec.ts`, local LI.FI stub `test/lifi-stub.ts`). Running them found two bugs, fixed: a non-integer amount gave 500 (Zod runs `.refine` after a failed regex), and a build looked the quote up by the server's chain id instead of the JWT's
- [x] Mutation check (`tools/mutate.js C`): 91 of 91 caught, every file restored with a matching hash. The guard list (`C:\Users\ONG\interview\tools\module-c-checklist.md`) also names what is not covered. Writing it added tests (cooldown read failing or hanging and store failing, called on the LI.FI client directly; 401; the build route without a token and without Redis; another slippage not served from the cache; an allowance equal to the amount). The first run missed 4: the LI.FI stub crashed the suite when its handler threw (now a 500); the revert test is refused by the receipt check, not the revert mapping (mutation retargeted, mapping listed as not covered); one mutation did not compile; one matched 3 places
- [x] `pnpm typecheck`, `pnpm test` (174 passed, exit 0; 181 after review rounds 1 and 2), `pnpm build`
- [x] `harness-review`: PASS after 3 rounds. Round 1 (CHANGES_REQUIRED) handled: R1 a snapshot not reverted after the node failed mid-run is now reverted before the next simulation (test + C91b); R2, R3 documented (one simulation node per instance; not the chain the gateway reads); R4 a 200 that is not JSON logged by error name only (test + C22, C23); R5 a separate spender contract (`FakeSpender`, `SpenderRouter`) tells router and spender apart (test + C67–C69); R6 simulation queue capped at 10 (test + C90b, C90c); S1 https-only `LIFI_API_URL` (test + C24); S4, S5, S7 documented. Mutations: 100 of 100 caught. 179 tests pass. Round 2 (PASS) raised R7: a lost reply to `evm_revert` would have kept simulations refused until restart; now the snapshot's block hash tells a revert that ran from one that did not (2 tests + C91c, C91d)
- [x] Commit and push, CI green (commits e10b61e and 0577e18, CI runs 48574634590 and 48578558381; the R7 tests make 181)
- Cut for time: cross-chain quotes and the pending status from `/v1/status`

## Slice F: web demo (RainbowKit + wagmi on anvil)
- [x] `scripts/demo-chain.mjs` (deploy TKA, TKB, FakeRouter from anvil #9; top up #0 and #1; clear a stale watcher cursor; write `web/public/demo-tokens.json`; print the `.env` lines), run twice (second run reuses the contracts)
- [x] `scripts/lifi-stub-server.mjs` (same answer as `quoteFor()` in `test/swap.spec.ts`); `anvil-sim` fork in compose under profile `demo`
- [x] `web/`: Vite 8, React 19, RainbowKit 2.2.11, wagmi 2.19.5 (RainbowKit needs wagmi 2), viem 2.58.8; SIWE adapter; balances, live feed with Mine button, Send, Swap
- [x] Gateway suite alone (gateway stopped): typecheck 0, 181 passed, build 0
- [x] `web/`: typecheck, 67 tests, build; the built bundle has no test wallet or Mine button
- [x] Review rounds 1 and 2 of the web demo: re-org feed state per (transfer, block), built swaps checked against the quote, expiry checked before every transaction, session-drop rules tested; round 3: PASS, then the account checked before every transaction too; every new guard removed once and caught by a named test (20 of 20)
- [x] Run by hand in the browser (anvil test account #0): sign in, send → seen → mine → confirmed, quote, build (approve + swap + simulation), sign and send both, balances updated, expired quote → QUOTE_EXPIRED
- [x] Combined review of modules A–C and the web demo (four reviewers, report only, 2026-12-11; findings handled in the slice below)
- [x] Commit and push (a947d37, CI run 48599159205)
- [ ] The user runs it with MetaMask

## Slice R: fixes from the review of 2026-12-11
- [x] LI.FI redirects not followed (the API key header would go along); quote expiry checked again after the simulation
- [x] Sign-in: a nonce we never issued is refused before the signature check (a bad signature makes viem call the chain); IPv6 counted by its /64, `::ffff:a.b.c.d` as IPv4
- [x] Realtime: `{"type":"resync"}` to signed-in sockets after every successful subscription (also the first, for an instance that started without Redis); after a re-org, pending transfers whose block was replaced are `removed` at once
- [x] Web: `resync` re-reads the balances like `ready` (not tested: only the message parser is); a stopped send drops the build and Build is disabled while an outcome is unknown (not tested: App.tsx has no tests)
- [x] Mutation check (`tools/mutate.js P`): 10 of 10 caught, every file restored with a matching hash; web `controlMessage` caught by hand the same way. `mutate.js --check` (new): all 197 entries match the source once; B28, C01, C73 re-pointed at the changed code and B43 made unique, each caught
- [x] `pnpm typecheck`, `pnpm test` (190 passed), `pnpm build`; `web/`: typecheck, 73 tests, build (no test wallet or Mine button in the bundle)
- [x] `harness-review`: round 1 CHANGES_REQUIRED (R1 README claimed an untested re-read; R2 no resync after the first subscription; R3 the nonce check overclaimed; R4 three stale mutation entries; R5 SECURITY.md not updated), all handled; round 2 PASS, raising N1 (two comments still stating the old resync rule; fixed) and N2 (the shared counter for other mapped-address forms; documented)
- [ ] Commit and push (waiting for the user's go-ahead), CI green
- Not done, on purpose: stateless simulation (`eth_simulateV1`), Redis Streams, Nest feature modules (see `docs/NEXT_STEPS.md`)

## Verification gate
- [ ] Typecheck
- [ ] Tests, including failure cases
- [ ] Build
- [ ] CI green
- [ ] Ran it by hand
