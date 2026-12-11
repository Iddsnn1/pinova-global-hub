-- PiNova durable payment ledger. Apply to the intended Preview Neon branch first.
-- Do not run against Production until a separately approved rollout and data migration.
CREATE TABLE IF NOT EXISTS public.payment_ledger (
  payment_id text PRIMARY KEY,
  order_id text,
  buyer_username text,
  seller_name text,
  amount_pi numeric(24, 8),
  txid text,
  status text NOT NULL CHECK (status IN ('APPROVED', 'COMPLETED', 'INCOMPLETE', 'FAILED', 'CANCELLED')),
  approval_status text NOT NULL CHECK (approval_status IN ('APPROVED', 'PENDING', 'REJECTED')),
  completion_status text NOT NULL CHECK (completion_status IN ('COMPLETED', 'PENDING', 'FAILED')),
  idempotency_key text,
  verified_at timestamptz,
  timestamp_ms bigint NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- A Pi transaction can settle at most one app payment.
CREATE UNIQUE INDEX IF NOT EXISTS payment_ledger_txid_unique
  ON public.payment_ledger (txid)
  WHERE txid IS NOT NULL AND txid <> '';

CREATE INDEX IF NOT EXISTS payment_ledger_order_id_idx
  ON public.payment_ledger (order_id)
  WHERE order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS payment_ledger_status_idx
  ON public.payment_ledger (status, updated_at DESC);
