-- Backfill lease fields for installations where the original idempotency table
-- was created before lease support was added. Safe on fresh installs too.
-- Apply manually to the intended Preview/Testnet Neon branch after review.
-- This migration is not executed by application startup.

ALTER TABLE public.pstp_idempotency_records
  ADD COLUMN IF NOT EXISTS lease_token text,
  ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz;

UPDATE public.pstp_idempotency_records
SET
  lease_token = COALESCE(
    lease_token,
    md5(idempotency_key || clock_timestamp()::text || random()::text)
  ),
  lease_expires_at = COALESCE(
    lease_expires_at,
    CASE
      WHEN status = 'PENDING' THEN now()
      ELSE expires_at
    END
  )
WHERE lease_token IS NULL OR lease_expires_at IS NULL;

ALTER TABLE public.pstp_idempotency_records
  ALTER COLUMN lease_token SET NOT NULL,
  ALTER COLUMN lease_expires_at SET NOT NULL;

CREATE INDEX IF NOT EXISTS pstp_idempotency_lease_expiry_idx
  ON public.pstp_idempotency_records (lease_expires_at)
  WHERE status = 'PENDING';
