-- PiNova Global Hub — Neon fulfillment storage schema.
-- Apply to Preview first. This migration creates dedicated durable stores;
-- it does not repurpose order_fulfillment because that table is FK-bound to orders.
-- Production requires a separate backup, duplicate-data preflight and approval.

CREATE TABLE IF NOT EXISTS public.flight_fulfillments (
  key text PRIMARY KEY,
  id text NOT NULL,
  payment_id text NOT NULL,
  booking_attempt_id text,
  offer_id text,
  idempotency_key text,
  pnr text,
  booking_reference text NOT NULL,
  duffel_order_id text,
  ticket_number text,
  booking_status text NOT NULL,
  reconciliation_status text NOT NULL DEFAULT 'NOT_REQUIRED',
  provider text,
  passenger_name text,
  timestamp timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  booking_mode text,
  is_live_booking boolean,
  message text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE UNIQUE INDEX IF NOT EXISTS flight_fulfillments_payment_id_uidx
  ON public.flight_fulfillments(payment_id);
CREATE UNIQUE INDEX IF NOT EXISTS flight_fulfillments_idempotency_key_uidx
  ON public.flight_fulfillments(idempotency_key)
  WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';
CREATE INDEX IF NOT EXISTS flight_fulfillments_duffel_order_id_idx
  ON public.flight_fulfillments(duffel_order_id)
  WHERE duffel_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS flight_fulfillments_pnr_idx
  ON public.flight_fulfillments(pnr) WHERE pnr IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.utility_fulfillments (
  key text PRIMARY KEY,
  id text NOT NULL,
  transaction_id text,
  payment_id text,
  txid text,
  status text NOT NULL,
  message text,
  category text,
  provider_id text,
  account_number text,
  fiat_amount numeric,
  pi_amount numeric,
  package_name text,
  timestamp timestamptz NOT NULL,
  provider_reference text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS utility_fulfillments_payment_id_uidx
  ON public.utility_fulfillments(payment_id)
  WHERE payment_id IS NOT NULL AND payment_id <> '';
CREATE UNIQUE INDEX IF NOT EXISTS utility_fulfillments_txid_uidx
  ON public.utility_fulfillments(txid)
  WHERE txid IS NOT NULL AND txid <> '';
CREATE INDEX IF NOT EXISTS utility_fulfillments_status_updated_idx
  ON public.utility_fulfillments(status, updated_at DESC);
