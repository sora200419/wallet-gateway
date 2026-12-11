# Brief: wallet-gateway

> **2026-12-11: the goal changed.** The interview is over (the owner confirmed on 2026-12-11 that it had
> already taken place, earlier than the 2026-12-12 date planned in the milestones below). This repository becomes the backend (and, in
> `mobile/`, the app) of the owner's own product: a self-custody mobile wallet on Base, keys on the phone only.
> The plan, its phases and the reasons are in [ROADMAP.md](ROADMAP.md). The sections below "Core user path"
> describe the interview build as it was and stay for its history.

## Goal
A self-custody (non-custodial) EVM wallet for phones. The phone creates and keeps the key and signs; the backend never holds or uses a key and is never needed to move funds (the app can go straight to an RPC). The backend adds cached reads, history, push notifications and, later, checked swap quotes returned as unsigned transactions. It complements `evm-tx-engine`, which is the custodial opposite (the server holds the key and signs).

## Who uses or judges it
First: testers in an Android closed test (Malaysia / South-East Asia, USDC and ETH on Base). Before that, it was judged by the interviewers for the Backend / Blockchain Engineer role at COINYEX / TUX WALLET.

## Deadline
No fixed date. Estimate for one developer: about 5–8 months to a closed mainnet beta (ROADMAP.md). The interview build ends at commit 153c669 (2026-12-11).

## Core user path
1. **Sign in** (module A): get a nonce, sign a SIWE (EIP-4361) message, receive a short-lived JWT. Rate limited; audited.
2. **Live updates** (module B): open a WebSocket, authenticate with the JWT, receive ERC-20 transfers to or from the address as `seen`, then `confirmed`.
3. **Swap quote** (module C): ask for a same-chain or cross-chain quote; receive an exact-amount approval (if needed) and the swap transaction, unsigned, after allowlist, slippage, router, spender and simulation checks.
4. **Agent** (module D, only if time allows): an AI assistant with read-only tools and one `propose_swap` tool that can only produce step 3's unsigned proposal.

## Acceptance criteria
- [ ] Skeleton: `/health` reports PostgreSQL, Redis and the chain separately; CI green
- [ ] A: replayed, expired, wrong-domain and wrong-chain sign-ins are refused; JWT with a pinned algorithm and expiry; 429 past the limit; audit rows written
- [ ] B: an unauthenticated socket is closed; a client on instance 2 receives an event seen by instance 1
- [ ] C: an aggregator response whose router or spender is not ours is refused; approvals are exact; a reverting swap is refused
- [ ] Every item above has an integration test against real PostgreSQL, Redis and anvil

## Scope now
In and out of scope for the product: the phases and the "Not in v1" lists in [ROADMAP.md](ROADMAP.md). The
list below is the interview build's, kept as history (the mobile app and, later, mainnet are now in scope).

## Out of scope for the interview build (history)
- A frontend or mobile app (tests and a script play the wallet)
- Holding keys, signing or broadcasting for the user
- Refresh tokens (explained, not built), KYC, fiat on/off-ramp, payments
- Mainnet funds; deployment to a hosting platform

## Milestones
The interview build's plan as written at the time; the interview itself came earlier than the last row.

| Date (UTC+8) | Milestone | Done when |
| --- | --- | --- |
| 2026-12-09 night | Skeleton | `/health` tests pass locally; repo pushed |
| 2026-12-10 morning | A: sign in | A's tests pass |
| 2026-12-10 midday | B: live updates | B's tests pass |
| 2026-12-10 afternoon | C: swap quote | C's tests pass |
| 2026-12-10 night | D (optional), CI, README, `harness-review` | Review passes |
| 2026-12-12 12:00 | Feature freeze | Only fixes and rehearsal after this |
| 2026-12-12 19:00 | Interview | — |

If time runs short, cut from the end: D, then C's cross-chain part, then C. A and B are required. (2026-12-10: C's cross-chain part is cut; same-chain C is built.)

## Deliverables
- [ ] Public GitHub repository with README and green CI
- [ ] Demo script that runs the core path end to end
- [ ] The user can explain each module and one failure case per module in English, without the code

## Open questions
- Which public RPC to fork for module C, and LI.FI's unauthenticated rate limit (to check before C).

## Demo / delivery script
1. `docker compose up -d --wait && pnpm test`
2. TODO after module A: sign-in script
