-- PiNova Global Hub: durable PSTP dispute storage.
-- Apply to the isolated Neon Preview branch only after reviewing the migration.
-- Never apply to Production without explicit authorization and a rollback plan.
CREATE TABLE IF NOT EXISTS public.pstp_disputes (
  id text PRIMARY KEY,
  order_id text NOT NULL,
  buyer_username text NOT NULL,
  seller_username text NOT NULL,
  reason text NOT NULL,
  description text NOT NULL,
  amount_pi numeric(30, 12) NOT NULL CHECK (amount_pi > 0),
  status text NOT NULL CHECK (status IN (
    'open', 'seller_responded', 'under_review',
    'refund_approved_pending', 'resolved_refunded',
    'resolved_rejected', 'closed'
  )),
  evidence_files jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(evidence_files) = 'array'),
  comments jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(comments) = 'array'),
  admin_resolution jsonb,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT pstp_disputes_amount_finite CHECK (amount_pi < 'Infinity'::numeric)
);

CREATE INDEX IF NOT EXISTS pstp_disputes_order_created_idx
  ON public.pstp_disputes (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS pstp_disputes_buyer_created_idx
  ON public.pstp_disputes (lower(buyer_username), created_at DESC);
CREATE INDEX IF NOT EXISTS pstp_disputes_seller_created_idx
  ON public.pstp_disputes (lower(seller_username), created_at DESC);
CREATE INDEX IF NOT EXISTS pstp_disputes_status_created_idx
  ON public.pstp_disputes (status, created_at DESC);

-- Prevent concurrent duplicate active disputes for the same order/seller pair.
CREATE UNIQUE INDEX IF NOT EXISTS pstp_disputes_one_active_per_order_seller_idx
  ON public.pstp_disputes (order_id, lower(seller_username))
  WHERE status NOT IN ('refund_approved_pending','resolved_refunded','resolved_rejected','closed');
