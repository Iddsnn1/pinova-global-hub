-- PiNova Global Hub: durable append-only PSTP audit log storage.
-- Apply only to an isolated Neon Preview branch first. Never run against Production
-- without an approved backup, migration plan, and explicit Production authorization.
CREATE TABLE IF NOT EXISTS public.pstp_audit_logs (
  id text PRIMARY KEY, event_id text, order_id text, payment_id text,
  actor text NOT NULL, actor_id text, actor_role text NOT NULL, action text NOT NULL,
  resource_type text, resource_id text, correlation_id text, result text,
  details text NOT NULL, ip_address text NOT NULL, device_info text NOT NULL,
  event_timestamp timestamptz NOT NULL, metadata jsonb, previous_state_hash text,
  new_state_hash text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS pstp_audit_logs_event_id_uq
  ON public.pstp_audit_logs (event_id) WHERE event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pstp_audit_logs_timestamp_idx
  ON public.pstp_audit_logs (event_timestamp DESC, id DESC);
CREATE INDEX IF NOT EXISTS pstp_audit_logs_order_idx
  ON public.pstp_audit_logs (order_id, event_timestamp DESC) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pstp_audit_logs_payment_idx
  ON public.pstp_audit_logs (payment_id, event_timestamp DESC) WHERE payment_id IS NOT NULL;
CREATE OR REPLACE FUNCTION public.reject_pstp_audit_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'PSTP_AUDIT_LOGS_ARE_APPEND_ONLY'; END;
$$;
DO $pstp$
BEGIN
  PERFORM pg_advisory_xact_lock(81427351);
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'pstp_audit_logs_append_only'
    AND tgrelid = 'public.pstp_audit_logs'::regclass) THEN
    CREATE TRIGGER pstp_audit_logs_append_only BEFORE UPDATE OR DELETE ON public.pstp_audit_logs
    FOR EACH ROW EXECUTE FUNCTION public.reject_pstp_audit_mutation();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'pstp_audit_logs_no_truncate'
    AND tgrelid = 'public.pstp_audit_logs'::regclass) THEN
    CREATE TRIGGER pstp_audit_logs_no_truncate BEFORE TRUNCATE ON public.pstp_audit_logs
    FOR EACH STATEMENT EXECUTE FUNCTION public.reject_pstp_audit_mutation();
  END IF;
END;
$pstp$;
