# Security: wallet-gateway

<!-- Any change to a claim here must be made in README, demo script and code comments in the same change. -->

## Assets to protect
- Users' funds, indirectly: the gateway holds no key, but the unsigned transactions it returns are what users sign
- Sessions: JWTs and the JWT signing secret
- The audit trail
- Our aggregator API key, if one is used (server-side only)

## Roles and permissions
| Role | Can read | Can change | Cannot |
| --- | --- | --- | --- |
| Anonymous | `/health`, a SIWE nonce | Sign in (submit a signed message) | Anything else |
| Account (JWT) | Its own balances (`/account/balances`), transfer events for its own address (`/ws`), quotes and proposals | Ask for quotes | Other accounts' data; any signing or sending |
| Agent (module D) | Read-only tools for the signed-in account | Create a proposal for that account | Sign, send, approve, or act for another account |
| Admin | — (none in this project) | — | — |

## Threats
| Threat | Where | Defence | Test |
| --- | --- | --- | --- |
| Replaying a captured sign-in signature | A | Nonce consumed atomically (`GETDEL`), 5-minute expiry; checked after the signature, so a failed attempt does not burn it | A: same signature twice; five at once, one succeeds; nonce TTL ≤ 300 s; refused attempt keeps the nonce |
| Signature made for a phishing site used here | A | SIWE `domain` and the host of `uri` must equal `SIWE_DOMAIN` | A: other domain, and other host in the URI only, refused |
| Old or other-chain signature | A | Check `expirationTime`, `notBefore` (injected clock) and `chainId` | A: expired, not yet valid, other chain refused |
| Signature by a key other than the address's | A | viem `verifyHash`, local ecrecover first (`mode: "eoa"`); contract wallets through ERC-1271 / 6492 on the RPC | A: other key refused; EOA sign-in with the RPC not answering. Contract wallets: not tested |
| Forged or algorithm-swapped JWT | A, B | HS256 always computed by us; header must say HS256; constant-time compare; `exp`, `iss`, `aud`, `sub` checked | A: `alg: none`, RS256 header with a valid HMAC, changed payload, other secret, other iss/aud, non-address sub, expired at 15 min |
| Stolen JWT | A | 15-minute lifetime (it cannot be revoked); only address and chain id inside | A: refused from 15 min on |
| Brute force and abuse | A, C | Redis fixed-window limits per IP (sign-in, /health) and per address (/auth/me, swaps); count and expiry in one Lua script | A: 429 with Retry-After past each limit; per address, not per IP. C: 429 past 20 swap requests, per address |
| A client locked out for good (counter without expiry) | A | The script sets an expiry whenever the key has none | A: counter with its expiry removed gets one on the next request |
| Spoofed `X-Forwarded-For` | A | Express `trust proxy` = `TRUST_PROXY_HOPS` (default 0: header ignored); with N hops only the hops our proxies added count | A: new XFF value per request still limited; with 1 hop, the last entry counts, not the client's |
| Redis down during sign-in | A | Fail closed (503), except `/health`, which fails open to report it; limiter waits at most 250 ms | A: 503 for nonce, verify, /auth/me; skeleton: /health still reports |
| Audit trail altered or skipped | A | Trigger rejects UPDATE, DELETE, TRUNCATE; no token unless the audit row was written. Successful and check-refused sign-ins are audited; 400 (malformed body), 429 and 503 (Redis or RPC unavailable) are not; a refusal whose audit write fails is still 401 and only logged | A: each statement rejected; PostgreSQL down at sign-in gives 500, no token; PostgreSQL down at a refused sign-in gives 401; refusal reasons asserted per check |
| Reading another account's quote by id (IDOR) | C | Random UUID ids; the address and chain id from the JWT are in the query; another's quote is 404 like an unknown one | C: other account, same address on another chain, unknown id, malformed id: all 404 |
| Aggregator returns a malicious router or spender | C | `transactionRequest.to` must equal `SWAP_ROUTER` and `estimate.approvalAddress` must equal `SWAP_SPENDER` (config); the swap is always sent to `SWAP_ROUTER` and approvals name `SWAP_SPENDER` | C: substituted router, substituted spender: each 502, nothing stored |
| Aggregator answer for another trade | C | Chain (source, destination, transaction), tokens, sell amount, sender, recipient, ETH value 0, minimum > 0, ≤ estimate and within the slippage asked: each checked against the request | C: one field of a good answer changed per case, reason asserted |
| Unlimited approval drained later | C | Exact-amount `approve`; none if the allowance covers it; `approve(0)` first only for `SWAP_RESET_APPROVAL_TOKENS` with an allowance left | C: exact amount (not unlimited, not the difference); USDT-like token reset and simulated; ordinary token not reset |
| Swap that reverts, pays someone else, takes more or moves other tokens | C | Simulation on anvil (snapshot, impersonate, revert): paid = quoted amount, received ≥ minimum, no `Transfer` of another token out of the user | C: one fake-router calldata per case, 422 with the reason; chain unchanged afterwards |
| Two simulations mixing state | C | One at a time per instance (promise queue): snapshot and revert are global to the anvil. Across instances not defended: each instance needs its own simulation node (README known limitation) | C: two builds at once through a delayed simulation node |
| A half-run simulation left on the node | C | A snapshot whose revert failed (node gone mid-run) is reverted, and the impersonation stopped, before the next simulation; until then simulations fail with 503 | C: node cut once the simulated approve is mined; the next user's build reverts it. A lost reply to the revert: the next build runs (the node is at the snapshot's block); with a block mined meanwhile it stays refused |
| Simulation queue growing without end | C | At most 10 waiting or running per instance; one more is 503 at once | C: 12 builds at once through a delayed node: 10 built, 2 refused; a refused one built after the queue drains |
| Router and spender confused | C | Allowance read and `approve` for `SWAP_SPENDER`; swap sent to `SWAP_ROUTER` | C: a router pulling through a separate spender contract; an allowance for the router does not count |
| Stale quote built later | C | `valid_until` = time of the LI.FI call + `QUOTE_TTL_MS`, also when served from the cache; 410 on a build from then on. Built transactions carry no expiry of their own: the price protection after that is the minimum in the router calldata (not decoded by the gateway); the web demo checks `valid_until` before every transaction it sends | C: fixed clock, at expiry and 1 ms before; cached quote keeps the first validity |
| Using up our LI.FI quota (shared by all users) | C | 20 swap requests a minute per address (fail closed); a cache of `QUOTE_CACHE_MS`; identical requests at once share one call; on 429 a cooldown shared through Redis, fail closed if it cannot be read | C: 429 past 20; 5 identical at once, one call; cooldown across two instances; cooldown read failing or hanging |
| Cross-chain transfer stuck: user told to retry and pays twice | C | Not built (cross-chain was cut). The design: "pending" until LI.FI `/v1/status` reports, never "failed, retry" | — |
| Unauthenticated WebSocket | B | First message must be `{"type":"auth","token"}` with a valid JWT within `WS_AUTH_TIMEOUT_MS`, else 4408; any other first message 4401; the URL is never read (a token there would end up in logs) | B: timeout even with a token in the URL; not JSON, other type, other secret, expired, binary frame each 4401 |
| A socket outliving its token | B | Closed with 4401 when the token's `exp` passes | B: a token expiring 1 to 2 s after sign-in: "ready", then closed with 4401 "Token expired" |
| Cross-site WebSocket hijacking | B | No cookies: the token is sent in the first message, so a page on another origin has nothing of the user's to ride on. `Origin` is not checked | — (by design) |
| Dead connections piling up | B | Heartbeat: dropped if the previous ping got no pong | B: silent socket dropped, answering one kept |
| Oversized messages | B | `maxPayload` 8 KiB, closed with 1009 | B: 10 KB message |
| Seeing another account's transfers | B | An event goes only to sockets whose JWT address is its sender or recipient | B: bystander on the same instance gets nothing |
| Duplicate or out-of-order notifications (two watchers, retries) | B | Leader lock (atomic Lua, renewed and released by its holder only); publish-once Lua (mark + PUBLISH); per-instance order filter | B: one leader under delayed Redis; two leaders publish once; re-scan sends nothing twice; late `seen` and repeats not forwarded |
| "Received" shown for a transfer a re-org removed | B | `seen` vs `confirmed`; `removed` published; cursor block hash checked every round; a different hash read twice; a missing block is "unknown" | B: scripted re-orgs (also during a scan), anvil snapshot / revert |
| Fake event published to our Redis channel | B | Not defended: messages are checked for shape only; Redis is assumed internal | — (README known limitation) |
| WebSocket connection flooding | B | Not limited per IP; an unauthenticated socket lasts at most `WS_AUTH_TIMEOUT_MS` | — (README known limitation) |
| Prompt injection through token names | D | Chain strings passed as data; agent can only propose; proposal checked and signed by the user | D |
| Web demo: a token stolen from the page | web | JWT in React state only (not localStorage or cookies), dropped on expiry, a disconnect, an account or chain switch, a 401 or a 4401 close | `web/` unit tests: the drop rules (`session.test.ts`), the Bearer header and the 401 error; the 401 and 4401 wiring is not tested |
| Web demo: signing something other than what was quoted | web | Before the wallet is asked, each built transaction is checked against the quote: approve amount and spender, router, tokens, amounts, minimum, recipient, sender, chain, no ETH; `valid_until` and the connected account checked before every transaction (a prompt left open past `valid_until` is not caught) | `web/` unit tests (`swapView.test.ts`): a refusal case per check, the expiry edge, a fake clock where the approve is mined past expiry and the swap is not sent, and an account switch after the approve |
| Web demo: a test wallet that signs without asking | web | "Anvil test account" wallets exist only on the Vite dev server (`import.meta.env.DEV`) and only sign through a local anvil's unlocked default accounts; no key in the code | Built bundle searched: neither the test wallet nor the Mine button is in it |
| Web demo: a forged `X-Forwarded-For` through the Vite proxy choosing the rate-limit key | web | `TRUST_PROXY_HOPS=0` for the demo: every request counts as 127.0.0.1 | A: `X-Forwarded-For` ignored by default |
| Secrets in logs or responses | all | `describe()` for errors; filter returns a plain 500. The LI.FI key only in the `x-lifi-api-key` header; LI.FI's own answers (bodies, headers) are never logged or returned, only their status | Skeleton: 500 without details. C: the key and LI.FI's error text absent from logs and responses on 5xx and 401, and the body of a 200 that is not JSON; the URL absent on a network error; the key absent from a config error; `LIFI_API_URL` must be https (except a local stub) |

## Privacy claims, per party
| Party | Already knows | Can infer from public data | Our claim |
| --- | --- | --- | --- |
| Our server | The address that signs in, its IP, the quotes it asks for | Everything public about that address on chain | We store the address, IP and actions in the audit log; no names, emails or keys |
| Chain observers | Every transaction the user broadcasts | The user's addresses and trades | Nothing beyond what the user's own transactions show; the gateway sends nothing on chain |
| The aggregator (LI.FI) | Our server's IP and the quote parameters, including the user's address | Which address asked for which trade | The user's address is sent to it, because the quote must name the sender |

## External services
| Service / SDK | Version | Network | Timeout | Rate limit | On failure |
| --- | --- | --- | --- | --- | --- |
| EVM RPC (anvil) | Foundry v1.10.1 | Local 31337; later a local fork | 5 s per attempt with 1 retry (viem), so about 10 s per call; 2 s in `/health` | — | `/health` reports `down`; requests answer with an error, not a hang; `/account/balances` 503; a watcher round fails and the next one retries from the same cursor |
| PostgreSQL | 17 | Local | 10 s connect; 10 s statement (server side); 12 s query (client side, for a server that stops answering) | — | Startup fails (it is the store of record) |
| Redis | 7 | Local | 5 s connect; commands fail at once once a disconnect is noticed, and after 2 s (`commandTimeout`) on a connection that stops answering | — | `/health` reports `down`; sign-in fails closed (module A); `/ws` sign-in still works (JWT only), delivery stops until the subscriber reconnects and subscribes again, and the watcher stops leading |
| LI.FI API | `GET /v1/quote` (docs read 2026-12-10); tests use a local stub | Public; quote only, nothing is sent on chain | `LIFI_TIMEOUT_MS` (5 s) per attempt, body included; 3 attempts with 200 / 400 ms backoff plus jitter | Per LI.FI's docs: without a key 75 quote requests per 2 h, with a key 100 a minute (counted over 2 h). On 429 no instance calls it until `ratelimit-reset` | Timeout, 5xx, unreachable: retried, then 503. 429: 503 with `Retry-After`. 404 / 400: 422 `NO_ROUTE`. Other: 503 |
| Simulation anvil (`SIM_RPC_URL`) | Foundry v1.10.1 | Local; in production an anvil fork | 5 s per call, no retry; 30 s per simulation | At most 10 simulations queued or running per instance | 503. A snapshot that could not be reverted is reverted before the next simulation, which fails with 503 until that works. One node per gateway instance |
