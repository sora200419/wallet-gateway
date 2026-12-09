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
| Replaying a captured sign-in signature | A | Nonce consumed atomically (`GETDEL`), 5-minute expiry | A: same signature twice, also concurrently |
| Signature made for a phishing site used here | A | Check SIWE `domain` and `uri` against ours | A: wrong domain refused |
| Old or other-chain signature | A | Check expiry and `chainId` | A: expired and wrong chain refused |
| Forged or algorithm-swapped JWT | A, B | Verify with a pinned algorithm, `exp`, `iss`, `aud` | A: `alg: none`, wrong secret, expired |
| Brute force and abuse | A, C | Redis rate limit per IP and per address; `INCR` + `EXPIRE` atomic | A: 429 past the limit |
| Spoofed `X-Forwarded-For` | A | Trust only the proxy hop we configure | A |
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
