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
- [ ] First commit, push to a public repo, CI green (waiting for the user's go-ahead)

## Next: slice A (sign in)
Waiting for the user's own answers to check questions 2.2, 2.3 and 2.4 in the logic doc.

## Verification gate
- [ ] Typecheck
- [ ] Tests, including failure cases
- [ ] Build
- [ ] CI green
- [ ] Ran it by hand
