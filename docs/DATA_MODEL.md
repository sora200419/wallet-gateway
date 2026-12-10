# Data model: wallet-gateway

<!-- Entities, relationships, ownership and invariants. Attributes are added per slice; once a migration
     exists, `migrations/*.sql` is the only source of truth for columns. -->

Schema files: `migrations/*.sql` (`001_audit_log.sql`: the audit table and its append-only trigger).

## Entities
| Entity | What it is | Owned by | Slice |
| --- | --- | --- | --- |
| Account | A wallet address on a chain. Not a table: identified by the address in the verified JWT. | The key holder | A |
| SIWE nonce | One-time challenge for a sign-in. In Redis with a 5-minute expiry, not in PostgreSQL. | — | A |
| Audit entry | One security-relevant event: who, when, what, result, source IP | System (append-only) | A |
| Swap quote | A checked quote and the unsigned transactions handed to an account | Account | C |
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
- An account reads only its own quotes and proposals (owner from the JWT).
- An approval the gateway builds never exceeds the amount of its quote.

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
