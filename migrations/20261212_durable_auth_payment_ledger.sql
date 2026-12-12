-- PiNova Global Hub: additive durable auth + payment ledger schema.
-- Apply only after reviewing the target branch and taking a verified backup.
-- This migration is intentionally NOT executed by the application or CI.

BEGIN;

CREATE TABLE IF NOT EXISTS public.user_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL,
  pi_uid text,
  email text,
  roles jsonb NOT NULL DEFAULT '["PIONEER"]'::jsonb,
  institution_id text,
  guardian_id text,
  status text NOT NULL DEFAULT 'ACTIVE',
  session_version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT user_identities_roles_array CHECK (jsonb_typeof(roles) = 'array'),
  CONSTRAINT user_identities_session_version_check CHECK (session_version > 0),
  CONSTRAINT user_identities_status_check CHECK (status IN ('ACTIVE', 'SUSPENDED', 'PENDING_VERIFICATION')),
  CONSTRAINT user_identities_pi_uid_key UNIQUE (pi_uid)
);

CREATE UNIQUE INDEX IF NOT EXISTS user_identities_username_lower_uq
  ON public.user_identities (lower(username));

CREATE TABLE IF NOT EXISTS public.user_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash char(64) NOT NULL UNIQUE,
  user_id uuid NOT NULL REFERENCES public.user_identities(id) ON DELETE CASCADE,
  session_version bigint NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoke_reason text
);

CREATE INDEX IF NOT EXISTS user_sessions_expiry_idx
  ON public.user_sessions (expires_at);

CREATE INDEX IF NOT EXISTS user_sessions_user_active_idx
  ON public.user_sessions (user_id, expires_at)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS public.revoked_sessions (
  token_hash char(64) PRIMARY KEY,
  revoked_at timestamptz NOT NULL DEFAULT now(),
  reason text
);

CREATE TABLE IF NOT EXISTS public.payment_ledger (
  payment_id text PRIMARY KEY,
  order_id text,
  buyer_username text,
  seller_name text,
  amount_pi numeric,
  txid text,
  status text NOT NULL,
  approval_status text NOT NULL,
  completion_status text NOT NULL,
  idempotency_key text,
  verified_at timestamptz,
  timestamp_ms bigint NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_ledger_status_check
    CHECK (status IN ('APPROVED', 'COMPLETED', 'INCOMPLETE', 'FAILED', 'CANCELLED')),
  CONSTRAINT payment_ledger_approval_status_check
    CHECK (approval_status IN ('APPROVED', 'PENDING', 'REJECTED')),
  CONSTRAINT payment_ledger_completion_status_check
    CHECK (completion_status IN ('COMPLETED', 'PENDING', 'FAILED'))
);

CREATE INDEX IF NOT EXISTS payment_ledger_order_id_idx
  ON public.payment_ledger (order_id)
  WHERE order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS payment_ledger_status_idx
  ON public.payment_ledger (status, updated_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS payment_ledger_txid_unique
  ON public.payment_ledger (txid)
  WHERE txid IS NOT NULL AND txid <> '';

COMMIT;
