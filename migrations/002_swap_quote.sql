-- Module C: every quote the gateway checked and handed to an account. Kept after it expires, as the record
-- of what each account was offered. The owner (address, chain_id) comes from the JWT, never the request.
CREATE TABLE swap_quote (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- What clients see: random, so one account cannot guess another's quote ids.
  public_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  address text NOT NULL,
  chain_id bigint NOT NULL,
  from_token text NOT NULL,
  to_token text NOT NULL,
  from_amount numeric(78,0) NOT NULL CHECK (from_amount > 0),
  to_amount numeric(78,0) NOT NULL CHECK (to_amount > 0),
  to_amount_min numeric(78,0) NOT NULL CHECK (to_amount_min > 0 AND to_amount_min <= to_amount),
  slippage_bps integer NOT NULL CHECK (slippage_bps > 0),
  -- The router's calldata as the aggregator returned it; the router address itself comes from config.
  tx_data text NOT NULL,
  tool text,
  valid_until timestamptz NOT NULL
);

CREATE INDEX swap_quote_owner_idx ON swap_quote (address, chain_id, created_at);
