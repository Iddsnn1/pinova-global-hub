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

-- Enforce one active dispute per order, while allowing a new dispute after
-- the previous one is resolved or closed. Fail safely if existing data
-- already violates the policy; do not silently choose or delete a dispute.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.pstp_disputes
    WHERE status IN ('open', 'seller_responded', 'under_review')
    GROUP BY order_id
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'PSTP_DUPLICATE_ACTIVE_DISPUTES_REQUIRE_REVIEW';
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS pstp_disputes_one_active_per_order_uidx
  ON public.pstp_disputes (order_id)
  WHERE status IN ('open', 'seller_responded', 'under_review');
