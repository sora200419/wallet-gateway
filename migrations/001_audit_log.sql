-- Append-only audit trail of security-relevant actions (module A: sign-in).
CREATE TABLE audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  action text NOT NULL CHECK (action IN ('sign_in')),
  result text NOT NULL CHECK (result IN ('ok', 'refused')),
  reason text, -- why it was refused; null when it succeeded
  address text, -- checksummed, as claimed or proved; null if the request had none
  chain_id bigint,
  ip text
);

CREATE INDEX audit_log_address_idx ON audit_log (address, created_at);

-- Nothing may change or remove a row, whatever role the app connects with. In production the app's
-- role would also get only INSERT and SELECT on this table; locally it connects as the superuser,
-- so this trigger is what enforces it here (a superuser can still drop the trigger).
CREATE FUNCTION audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END;
$$;

CREATE TRIGGER audit_log_no_update_delete BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only();
