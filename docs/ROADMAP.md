# Roadmap: from interview demo to a self-custody mobile wallet

Decided 2026-12-11, after the interview. The gateway was an interview piece on a local anvil chain; it is now
the backend of the owner's own product: a **mobile self-custody wallet**. Keys stay on the phone; the server
never holds or uses a key. An independent review of the first draft of this plan (2026-12-11) found it
technically feasible with changes, of low potential as a business and high value as a career asset. This
version includes its changes. Its cost, revenue and timeline figures are estimates, not quotes.

## Decisions
- **No cross-chain in v1.** First one chain, then several chains side by side, cross-chain last and only
  through LI.FI (`/quote` with another `toChain`, then `/status`). No bridge or LayerZero contracts of our own.
  Reasons: a cross-chain swap spans two chains and minutes, can fail or refund half-way, our simulation can
  only check the source leg, and bridges are where most Web3 funds have been stolen.
- **Chain: Base.** Base Sepolia for staging, then Base mainnet. Cheap gas for approve + swap, LI.FI liquidity,
  supported by Alchemy.
- **Positioning (can change):** Base only, USDC and ETH, for Malaysia / South-East Asia (Malay and Chinese
  UI, prices in MYR, a "withdraw from Luno / Tokenize to here" guide, saved exchange deposit addresses
  checked for poisoning). Safety first: simulate before signing, exact approvals, pinned router and spender,
  list and revoke approvals, warn on lookalike addresses. Benchmark: Rabby.
- **The gateway is never on the critical path.** Balance, nonce and broadcast also work straight against a
  public RPC; the gateway adds value (cached reads, history, push, swap checks) but its outage must not stop a
  user from moving funds.

## Phases (one developer: about 5–8 months to a closed mainnet beta)

### 1. Phone core (about 6–8 weeks, first)
`mobile/`: Expo dev client (not Expo Go), TypeScript, viem.
- Keys: BIP39 mnemonic, BIP44 derivation. `react-native-quick-crypto` for PBKDF2 and `getRandomValues`;
  timed on a low-end Android phone.
- Storage: encrypted in `expo-secure-store`. With `requireAuthentication`, an item becomes unreadable
  (`null`) when biometrics change or, on Android, the lock screen is removed, so "key unreadable → restore
  from the mnemonic" is a required, tested flow. A read can also *reject* (prompt cancelled, biometrics
  locked out, timed out): that is not key loss and must never lead to the restore flow; tested too. Decide on
  `deviceCredentials`.
- Backup verified before the first receive; no cloud backup in v1, said so in the app; no screenshots on the
  mnemonic screens.
- Sending: our own nonce handling (approve then swap in order), speed-up and cancel of a stuck transaction
  (same nonce, higher fees, as in evm-tx-engine).
- Address poisoning: warn on lookalikes, mark zero-value and dust transfers, address book. Spam tokens hidden
  by default. List and revoke approvals.
- Supply chain: pinned lockfile, every new dependency reviewed, EAS Update code signing or no OTA updates.
- A `shared/` workspace package reusing the tested client rules: `web/src/feed.ts`, `web/src/swapView.ts`,
  `web/src/session.ts`.

### 2. Thin backend and Base Sepolia staging (about 4–6 weeks)
- NestJS feature modules (`docs/NEXT_STEPS.md` #3) and a separate worker entry point; existing tests pass
  unchanged.
- Chain registry: `src/config.ts` and `src/chain.ts` keyed by chain id, several RPCs behind viem `fallback`.
  Only Base configured.
- v1 backend: RPC proxy with cache (the RPC key stays off the phone); balances and history per address
  without sign-in (on-chain data is public); Alchemy Address Activity webhook (HMAC checked) → push. Push
  registration proves **one** address with SIWE; a device's addresses are never linked together server-side.
- Not in v1: refresh tokens, sessions per address, Redis Streams, our own transfer table.
- Check first: Alchemy's docs say the `internal` category of `alchemy_getAssetTransfers` is not supported on
  Base, so ETH sent by a contract may be missing from history. Test on Base before designing the indexer
  interface.
- Hosting: Fly.io or Railway, managed PostgreSQL and Redis, Sentry; `/health` split into a public `/livez`
  and an internal `/readyz`; log one real request's headers (masked) before setting `TRUST_PROXY_HOPS`.

### 3. Android closed test (about 4–6 weeks, overlapping phase 2)
- A new personal Google Play account needs a closed test with 12 testers for 14 days in a row, and the
  Financial features declaration (non-custodial software wallet).
- iOS after the company exists: Apple's guideline 3.1.5(i) requires wallets to come from developers enrolled
  as an organization (Sdn Bhd + D-U-N-S).
- Start now: company registration and a lawyer's opinion. Whether the Securities Commission's digital-asset
  rules cover a non-custodial wallet is not clear in public sources, and a swap fee could look like arranging
  or broking.
- Runbook and alerts.

### 4. Swap (after the lawyer, about 4–6 weeks)
- Stateless simulation with `eth_simulateV1` (`docs/NEXT_STEPS.md` #1). Alchemy lists it for Base;
  `traceTransfers` reports ETH transfers as logs. Tested live before relying on it.
- Real LI.FI quotes tested nightly on a Base mainnet fork (LI.FI has almost no testnet liquidity).
- Fee: LI.FI integrator fee through FeeForwarder, only once the lawyer says it may be charged.

### 5 and later
Several chains; then cross-chain through LI.FI (statuses including UNKNOWN; an unknown outcome shows the
transaction hash and is never "try again"), WalletConnect, the AI agent (module D).

## Running cost (review estimate, USD per month)
| Users | 100 | 1,000 | 10,000 |
| --- | --- | --- | --- |
| Total (RPC, hosting, databases, Sentry, store fees, Sdn Bhd upkeep) | 150–250 | 250–450 | 800–2,000 |

A third-party security review is a one-off of roughly 10k–60k. A 0.5% swap fee with 10–20% of users swapping
gives about 1k–2k a month at 10,000 users: roughly the running cost, not the review or a salary.

## Verification gates
- Every backend slice: real PostgreSQL, Redis and anvil, failure cases included; `tools/mutate.js`;
  `harness-review`; CI green.
- Phone, first gate of phase 1: a dev build on a real Android device generates a mnemonic and validates it
  (the scaffold checks derivation and generation only in jest, on Node's crypto. Its Android JS bundle check
  covers only what the entry imports, the polyfill and quick-crypto: viem, @scure/bip39 and @noble are not
  in the bundle until the app uses them, so bundling them under Metro/Hermes and native randomness are
  unverified until then).
- Phone: create, restore, and restore after a biometric change on real devices including a low-end Android;
  with the gateway stopped, balances still show and a transfer still goes through.
- Staging on Base Sepolia: create wallet → faucet → push received → send → in history; a poisoning address is
  warned about.
- Android closed test: 12 testers, 14 days, no loss-of-funds issue before production.
