-- PiNova PSTP durable storage.
-- Apply only to the intended Preview/Testnet Neon branch after review.
-- This file is NOT executed automatically by application startup.

CREATE TABLE IF NOT EXISTS public.pstp_disputes (
  id text PRIMARY KEY,
  order_id text NOT NULL,
  buyer_username text NOT NULL,
  seller_username text NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'seller_responded', 'under_review', 'resolved_refunded', 'resolved_rejected', 'closed')),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object')
);

CREATE INDEX IF NOT EXISTS pstp_disputes_order_created_idx
  ON public.pstp_disputes (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS pstp_disputes_status_created_idx
  ON public.pstp_disputes (status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.pstp_audit_logs (
  id text PRIMARY KEY,
  order_id text NULL,
  payment_id text NULL,
  occurred_at timestamptz NOT NULL,
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object')
);

CREATE INDEX IF NOT EXISTS pstp_audit_logs_order_occurred_idx
  ON public.pstp_audit_logs (order_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS pstp_audit_logs_payment_occurred_idx
  ON public.pstp_audit_logs (payment_id, occurred_at DESC);

CREATE OR REPLACE FUNCTION public.reject_pstp_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'PSTP_AUDIT_LOGS_APPEND_ONLY';
END;
$$;

DROP TRIGGER IF EXISTS pstp_audit_logs_no_update ON public.pstp_audit_logs;
CREATE TRIGGER pstp_audit_logs_no_update
  BEFORE UPDATE ON public.pstp_audit_logs
  FOR EACH ROW EXECUTE FUNCTION public.reject_pstp_audit_mutation();

DROP TRIGGER IF EXISTS pstp_audit_logs_no_delete ON public.pstp_audit_logs;
CREATE TRIGGER pstp_audit_logs_no_delete
  BEFORE DELETE ON public.pstp_audit_logs
  FOR EACH ROW EXECUTE FUNCTION public.reject_pstp_audit_mutation();

-- Row-level DELETE triggers do not protect against TRUNCATE.
CREATE OR REPLACE FUNCTION public.reject_pstp_audit_truncate()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'PSTP_AUDIT_LOGS_APPEND_ONLY';
END;
$$;

DROP TRIGGER IF EXISTS pstp_audit_logs_no_truncate ON public.pstp_audit_logs;
CREATE TRIGGER pstp_audit_logs_no_truncate
  BEFORE TRUNCATE ON public.pstp_audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_pstp_audit_truncate();
