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
| Account (JWT) | Its own transfers, quotes and proposals | Ask for quotes; subscribe to its own address | Other accounts' data; any signing or sending |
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
| Brute force and abuse | A, C | Redis fixed-window limits per IP (sign-in, /health) and per address (/auth/me); count and expiry in one Lua script | A: 429 with Retry-After past each limit; per address, not per IP |
| A client locked out for good (counter without expiry) | A | The script sets an expiry whenever the key has none | A: counter with its expiry removed gets one on the next request |
| Spoofed `X-Forwarded-For` | A | Express `trust proxy` = `TRUST_PROXY_HOPS` (default 0: header ignored); with N hops only the hops our proxies added count | A: new XFF value per request still limited; with 1 hop, the last entry counts, not the client's |
| Redis down during sign-in | A | Fail closed (503), except `/health`, which fails open to report it; limiter waits at most 250 ms | A: 503 for nonce, verify, /auth/me; skeleton: /health still reports |
| Audit trail altered or skipped | A | Trigger rejects UPDATE, DELETE, TRUNCATE; no token unless the audit row was written. Successful and check-refused sign-ins are audited; 400 (malformed body), 429 and 503 (Redis or RPC unavailable) are not; a refusal whose audit write fails is still 401 and only logged | A: each statement rejected; PostgreSQL down at sign-in gives 500, no token; PostgreSQL down at a refused sign-in gives 401; refusal reasons asserted per check |
| Reading another account's quote by id (IDOR) | C | Owner from JWT in every query | C |
| Aggregator returns a malicious router or spender | C | Must equal addresses pinned in config | C: substituted address refused |
| Unlimited approval drained later | C | Exact-amount approvals only | C |
| Swap that reverts or moves other tokens | C | Simulation on a fork, balance changes checked | C |
| Stale quote signed later | C | `valid_until`; expired quotes refused | C, fixed clock |
| Cross-chain transfer stuck: user told to retry and pays twice | C | Status stays pending until the bridge reports; never "failed, retry" | C |
| Unauthenticated WebSocket | B | First message must be a valid JWT within N seconds, else close | B |
| Prompt injection through token names | D | Chain strings passed as data; agent can only propose; proposal checked and signed by the user | D |
| Secrets in logs or responses | all | `describe()` for errors; filter returns a plain 500 | Skeleton: 500 without details |

## Privacy claims, per party
| Party | Already knows | Can infer from public data | Our claim |
| --- | --- | --- | --- |
| Our server | The address that signs in, its IP, the quotes it asks for | Everything public about that address on chain | We store the address, IP and actions in the audit log; no names, emails or keys |
| Chain observers | Every transaction the user broadcasts | The user's addresses and trades | Nothing beyond what the user's own transactions show; the gateway sends nothing on chain |
| The aggregator (LI.FI) | Our server's IP and the quote parameters, including the user's address | Which address asked for which trade | The user's address is sent to it, because the quote must name the sender |

## External services
| Service / SDK | Version | Network | Timeout | Rate limit | On failure |
| --- | --- | --- | --- | --- | --- |
| EVM RPC (anvil) | Foundry v1.10.1 | Local 31337; later a local fork | 5 s per attempt with 1 retry (viem), so about 10 s per call; 2 s in `/health` | — | `/health` reports `down`; requests answer with an error, not a hang |
| PostgreSQL | 17 | Local | 10 s connect; 10 s statement (server side); 12 s query (client side, for a server that stops answering) | — | Startup fails (it is the store of record) |
| Redis | 7 | Local | 5 s connect; commands fail at once once a disconnect is noticed, and after 2 s (`commandTimeout`) on a connection that stops answering | — | `/health` reports `down`; sign-in fails closed (module A) |
| LI.FI API | TODO (module C) | Public chains, quote only | TODO | Unauthenticated limits to be checked | TODO |
