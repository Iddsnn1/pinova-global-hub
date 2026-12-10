-- Durable idempotency records for PSTP write operations.
-- Apply manually to the intended Preview/Testnet Neon branch after review.
-- This migration is not executed by application startup.

CREATE TABLE IF NOT EXISTS public.pstp_idempotency_records (
  idempotency_key text PRIMARY KEY,
  operation_fingerprint text NOT NULL,
  request_hash text NOT NULL,
  status text NOT NULL CHECK (status IN ('PENDING', 'RESOLVED')),
  response jsonb NULL CHECK (response IS NULL OR jsonb_typeof(response) IN ('object', 'array', 'string', 'number', 'boolean', 'null')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CHECK ((status = 'PENDING' AND response IS NULL) OR status = 'RESOLVED')
);

CREATE INDEX IF NOT EXISTS pstp_idempotency_expiry_idx
  ON public.pstp_idempotency_records (expires_at);
