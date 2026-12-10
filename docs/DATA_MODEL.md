# Data model: wallet-gateway

<!-- Entities, relationships, ownership and invariants. Attributes are added per slice; once a migration
     exists, `migrations/*.sql` is the only source of truth for columns. -->

Schema files: `migrations/*.sql` (`001_audit_log.sql`: the audit table and its append-only trigger; `002_swap_quote.sql`: checked swap quotes).

## Entities
| Entity | What it is | Owned by | Slice |
| --- | --- | --- | --- |
| Account | A wallet address on a chain. Not a table: identified by the address in the verified JWT. | The key holder | A |
| SIWE nonce | One-time challenge for a sign-in. In Redis with a 5-minute expiry, not in PostgreSQL. | — | A |
| Audit entry | One security-relevant event: who, when, what, result, source IP | System (append-only) | A |
| Transfer event | An ERC-20 Transfer the watcher found, published on the Redis Pub/Sub channel `transfers` as `seen`, then `confirmed` or `removed` (`src/transfers.ts`). Not stored: Pub/Sub keeps nothing. Id: `chainId:txHash:token:n`, n = which Transfer of that token in the transaction | The sender and recipient addresses | B |
| Watcher state | In Redis only, rebuilt from the current block if lost: `watcher:leader` (lock, 15 s), `watcher:cursor` (last block scanned, number and hash), `watcher:pending` (seen, not yet settled), `transfer:sent:*` (published marks, 24 h) | System | B |
| Swap quote | A quote that passed our checks, as handed to an account: tokens, amounts, minimum, slippage, the router calldata and `valid_until`. Clients see only its random `public_id`. Kept after it expires. The approvals and transactions are built from it on request, not stored | Account (address and chain id from the JWT) | C |
| LI.FI cooldown | In Redis only: `lifi:cooldown`, set on a 429 for LI.FI's reset time; while it exists no instance asks LI.FI | System | C |
| Agent proposal | A swap proposed by the agent, waiting for the user to sign | Account | D |

## Relationships
```mermaid
erDiagram
  ACCOUNT ||--o{ AUDIT_ENTRY : "acts in"
  ACCOUNT ||--o{ SWAP_QUOTE : requests
  ACCOUNT ||--o{ AGENT_PROPOSAL : receives
  AGENT_PROPOSAL ||--|| SWAP_QUOTE : "is checked as"
```

## Invariants (rules that must never break)
- A SIWE nonce signs in at most once.
- Audit entries are never updated or deleted: a trigger rejects UPDATE, DELETE and TRUNCATE on `audit_log` (tested). In production the app's database role would also get only INSERT and SELECT on it; locally it connects as the superuser.
- An account reads only its own quotes and proposals (owner from the JWT), and receives transfer events only where its address is the sender or recipient.
- A transfer keeps its id when a re-org moves it to another block (the id does not use the log index).
- Each (transfer id, block hash, status) is published at most once while its "sent" mark lasts (24 h); per transfer and block, `seen` comes before `confirmed` or `removed`.
- An approval the gateway builds never exceeds the amount of its quote (tested), and names `SWAP_SPENDER` from config.
- A stored quote has `0 < to_amount_min ≤ to_amount` and positive amounts (CHECK constraints); it can be built only before `valid_until`.

## Ownership and access
See the role and permission table in `docs/SECURITY.md`.

## Conventions (apply to every table)
- [x] Primary key: `bigint generated always as identity`
- [x] Owner field: `address` (checksummed, `text`) together with `chain_id`
- [x] `created_at timestamptz` in UTC on every table
- [x] Token amounts: `numeric(78,0)` in the token's smallest unit, never float; the token address is stored next to the amount
- [x] Status fields: `text` with a CHECK constraint listing the allowed values; transitions written here when added
- [x] Delete: none for audit entries; quotes expire by `valid_until` and are kept
- [x] On-chain references (tx hash, contract and account addresses) stored with their `chain_id`
