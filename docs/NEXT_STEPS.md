# Next steps: three design changes not made yet

Written 2026-12-11, after the review of modules A–C. None of these is built. Each one touches code the demo
depends on, so they were left for after the interview; the smaller fixes from the same review are in
`PLAN.md` (Slice R).

## 1. Stateless simulation instead of snapshot and revert

**Now.** `src/simulator.ts` simulates a swap on its own anvil: `evm_snapshot`, impersonate the user, send the
approve and the swap, read balances, `evm_revert`. The node holds state between those calls, so:
- one simulation at a time per instance (a promise queue, at most 10 waiting);
- each instance needs its own simulation node, and it must not be the chain the gateway reads (README, Known
  limitations);
- a failure half-way leaves state behind, which the next run must revert first (the "dirty" handling and the
  lost-revert-reply case in FAILURES.md).

**Change.** Simulate in one call that keeps no state: `eth_simulateV1` (a list of calls, run in order on top
of a block, with state overrides), or `eth_call` with state overrides for a single call. Nothing is mined, so
nothing needs reverting, simulations can run in parallel, and the node can be shared.

**Before starting.** Check that the nodes we would use support `eth_simulateV1` (the local anvil and the RPC
provider for each chain), and that it reports the token `Transfer` logs the checks read. Keep the same checks
and the same tests; only the way the simulation runs changes.

**Cost.** About a day: a rewrite of `src/simulator.ts` and its failure tests (most of the queue and revert
tests go away).

## 2. Redis Streams instead of Pub/Sub for transfer events

**Now.** The watcher publishes on Redis Pub/Sub. Pub/Sub keeps nothing: an instance that is reconnecting
misses what was published meanwhile. Since Slice R it tells its clients `resync`, and they read the balance
snapshot again, but the missed events themselves are gone, and a connection that goes silent without closing
is noticed only by TCP keepalive, hours later.

**Change.** The watcher appends each event to a Redis Stream (`XADD`, capped with `MAXLEN ~`). Each event gets
an id in order. A client sends the last id it saw when it reconnects; the instance reads from there
(`XREAD`) and then follows new entries. Missed events are delivered instead of only announced.

**Cost.** About a day: the watcher's publish (the publish-once script becomes an `XADD` with the same dedupe
key), the WebSocket protocol (a "since" id on reconnect), the web client, and tests for a reconnect with
events in between and for a trimmed stream (the client is told to resync when its id is older than the
oldest kept).

## 3. NestJS feature modules

**Now.** `src/app.module.ts` is one module that registers every controller and provider. The swap
providers are always created and stay idle when `SWAP_TOKENS` is empty.

**Change.** An `InfraModule` (config, PostgreSQL, Redis, chain client) exported to `AuthModule`,
`RealtimeModule` and `SwapModule`, each listing what it provides and what it uses. A module that is not
configured is not imported at all.

**Why.** Each module's dependencies become visible in one place, a module can be tested on its own, and
turning a feature off removes its code from the running app instead of leaving it idle.

**Cost.** Half a day to a day. No behaviour changes, so the existing gateway tests (190 at the time of writing) are the check: they must pass
unchanged.
